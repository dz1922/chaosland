import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { threadId as CURRENT_THREAD_ID } from "node:worker_threads";
import { asUntrusted, type Currency, type Instant, instantFromDate, type Money, type SafeError } from "@chaosland/kernel";
import {
  type AccountId,
  assertValidTimeZone,
  type CaptureRecord,
  type CorporateActionRecord,
  type FundamentalPointRecord,
  holdingsAt,
  type InstrumentClass,
  type InstrumentId,
  instantToLocalDate,
  type LedgerRepository,
  type Market,
  type NewPositionLine,
  parseCalendarDate,
  type RunId,
  type RunTriggerKind,
  resolveHiddenAccountsAt,
  type TerminalRunState,
} from "@chaosland/ledger";
import {
  describeConnectorError,
  isBrokerReportedSummaryInstrument,
  isNonZeroDecimal,
  redactAndSanitizeError,
} from "./adapters/shared.js";
import { type PriceRoutingResult, PriceSourceRouter } from "./price-router.js";
import { SecretRedactor } from "./secrets.js";
import { localWallTimeToInstant } from "./snapshot-time.js";
import type { Clock, ConnectorAccountHoldings, ConnectorKind, PriceQuoteRequest, ReadOnlyConnector } from "./types.js";

export type SyncSourceStatus = "waiting" | "fetching" | "succeeded" | "partial" | "failed";

export type SyncRunState = TerminalRunState | "partial" | "skipped" | "running";

export type SyncProgressEvent = {
  readonly runId: RunId;
  readonly triggerKind: RunTriggerKind;
  readonly slot: string | null;
  readonly backfill: boolean;
  readonly connectorId: number;
  readonly connectorKind: ConnectorKind;
  readonly connectorName: string;
  readonly capability: "holdings" | "prices" | "corporate-actions" | "fundamentals";
  readonly status: SyncSourceStatus;
  readonly timestamp: Instant;
  readonly message: string;
  readonly remediation?: string;
  readonly error?: SafeError;
  readonly detail?: {
    readonly accountCount?: number;
    readonly lineCount?: number;
    readonly missingBuckets?: readonly string[];
    readonly quoteCount?: number;
  };
};

export type SyncNotificationPayload = {
  readonly runId: RunId;
  readonly triggerKind: RunTriggerKind;
  readonly slot: string | null;
  readonly backfill: boolean;
  readonly state: TerminalRunState | "partial";
  readonly succeeded: number;
  readonly partial: number;
  readonly failed: number;
  readonly summaryText: string;
  readonly finishedAt: Instant;
  readonly persistenceError?: SafeError;
};

export type SyncSourceRegistration = {
  readonly connector: ReadOnlyConnector;
  readonly pricePriority?: number;
  readonly fetchCorporateActions?: boolean;
  readonly fetchFundamentals?: boolean;
};

export type ScheduleConfig = {
  readonly scheduleId: string;
  readonly time: string;
  readonly timeZone: string;
  /** On-time grace window in minutes; slots older than this are marked catch-up / backfill. Default: 15. */
  readonly onTimeGraceMinutes?: number;
  /** Maximum backfill window in calendar days before today; older slots are permanently marked `missed`. Default: 7. */
  readonly maxBackfillDays?: number;
};

export type SyncRunResult = {
  readonly runId: RunId;
  readonly triggerKind: RunTriggerKind;
  readonly slot: string | null;
  readonly attempt: number;
  readonly backfill: boolean;
  readonly reused: boolean;
  readonly skipped: boolean;
  readonly skipReason?: "already-succeeded" | "already-missed" | "outside-backfill-window";
  readonly state: SyncRunState;
  readonly runPersisted?: boolean;
  readonly persistenceError?: SafeError;
  readonly captures: readonly CaptureRecord[];
  readonly priceResult: PriceRoutingResult | null;
  readonly corporateActions: readonly CorporateActionRecord[];
  readonly fundamentals: readonly FundamentalPointRecord[];
  readonly events: readonly SyncProgressEvent[];
  readonly notification: SyncNotificationPayload | null;
};

export type SyncRunHandle = {
  readonly runId: RunId;
  readonly triggerKind: RunTriggerKind;
  readonly slot: string | null;
  readonly backfill: boolean;
  readonly reused: boolean;
  readonly subscribe: (listener: (event: SyncProgressEvent) => void) => () => void;
  readonly getEvents: () => readonly SyncProgressEvent[];
  readonly completion: Promise<SyncRunResult>;
};

export type ReconcileMissedSlotsResult = {
  readonly recoveredRunIds: readonly RunId[];
  readonly missedSlots: readonly { readonly slot: string; readonly runId: RunId }[];
  readonly executedRuns: readonly SyncRunResult[];
};

export type SyncEngineOptions = {
  readonly db: DatabaseSync;
  readonly repo: LedgerRepository;
  readonly sources: readonly SyncSourceRegistration[];
  readonly redactor?: SecretRedactor;
  readonly clock?: Clock;
  readonly bootId?: string;
  /** OS process ID recorded alongside `ownerThreadId` and `bootId` in `run.boot_id` for multi-instance crash recovery. Default: `process.pid`. */
  readonly ownerPid?: number;
  /** Worker thread ID (`node:worker_threads` `threadId`) recorded in `run.boot_id`. Default: `threadId`. */
  readonly ownerThreadId?: number;
  /** Injectable PID liveness probe for multi-instance recovery tests. Default: `process.kill(pid, 0)`. */
  readonly isProcessAlive?: (pid: number) => boolean;
  /** Default maximum backfill window in days for missed scheduled slots. Default: 7. */
  readonly maxBackfillDays?: number;
  readonly onProgress?: (event: SyncProgressEvent) => void;
  readonly onComplete?: (payload: SyncNotificationPayload) => void;
};

type ActiveRunContext = {
  readonly runKey: string;
  readonly runId: RunId;
  readonly triggerKind: RunTriggerKind;
  readonly scheduleId: string | null;
  readonly slot: string | null;
  readonly attempt: number;
  readonly backfill: boolean;
  readonly events: SyncProgressEvent[];
  readonly listeners: Set<(event: SyncProgressEvent) => void>;
  completion: Promise<SyncRunResult>;
};

const DEFAULT_MAX_BACKFILL_DAYS = 7;

// Per-JS-thread registry of currently executing runs (scoped per database identity) so concurrent engines
// inside the same thread never misclassify each other's active runs as abandoned, while finished/unfinalized
// runs are immediately deregistered in `finally` regardless of whether `finishRun()` succeeded.
const MEMORY_DB_IDS = new WeakMap<DatabaseSync, number>();
let nextMemoryDbId = 1;
const THREAD_ACTIVE_RUNS = new Set<string>();
const THREAD_RUN_LOCKS = new Map<string, { readonly db: DatabaseSync; readonly path: string }>();
const KNOWN_LOCK_DIRS = new Set<string>();

function lockPathForRun(dbFilePath: string, runKey: string, pid: number, tid: number): string {
  const digest = createHash("sha256").update(runKey).digest("hex").slice(0, 24);
  return `${dbFilePath}.sync-lock-p${pid}-t${tid}-${digest}.lock`;
}

function removeLockFiles(lockPath: string): void {
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    try {
      rmSync(`${lockPath}${suffix}`, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

function registerActiveRun(dbFilePath: string | null, runKey: string, pid: number, tid: number): void {
  if (dbFilePath !== null && pid === process.pid && !THREAD_RUN_LOCKS.has(runKey)) {
    const lockDir = dirname(dbFilePath);
    KNOWN_LOCK_DIRS.add(lockDir);
    const filePath = lockPathForRun(dbFilePath, runKey, pid, tid);
    let lockDb: DatabaseSync | null = null;
    try {
      lockDb = new DatabaseSync(filePath);
      try {
        chmodSync(filePath, 0o600);
      } catch {
        // Ignore chmod error on platforms without POSIX mode support.
      }
      // Hold an exclusive SQLite lock beside the shared ledger DB for the entire lifetime of this run.
      // Placing the lock adjacent to `dbFilePath` guarantees main thread and worker_threads always
      // resolve the exact same path regardless of TMPDIR; fail-closed if lock creation fails so an
      // unguarded `running` row is never committed to SQLite.
      lockDb.exec(
        "PRAGMA journal_mode = DELETE; PRAGMA synchronous = OFF; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS run_lock (id INTEGER PRIMARY KEY); INSERT OR REPLACE INTO run_lock (id) VALUES (1);",
      );
      THREAD_RUN_LOCKS.set(runKey, { db: lockDb, path: filePath });
    } catch (error) {
      if (lockDb !== null) {
        try {
          lockDb.close();
        } catch {
          // Ignore close errors.
        }
      }
      removeLockFiles(filePath);
      throw new Error(
        `无法创建同步运行锁文件（${basename(filePath)}）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  THREAD_ACTIVE_RUNS.add(runKey);
}

function deregisterActiveRun(runKey: string): void {
  THREAD_ACTIVE_RUNS.delete(runKey);
  const entry = THREAD_RUN_LOCKS.get(runKey);
  if (entry !== undefined) {
    THREAD_RUN_LOCKS.delete(runKey);
    try {
      entry.db.close();
    } catch {
      // Ignore close errors.
    }
    removeLockFiles(entry.path);
  }
}

function hasLiveRunLock(dbFilePath: string | null, runKey: string, pid: number, tid: number): boolean {
  if (dbFilePath === null) return false;
  KNOWN_LOCK_DIRS.add(dirname(dbFilePath));
  const filePath = lockPathForRun(dbFilePath, runKey, pid, tid);
  try {
    if (!existsSync(filePath)) return false;
    const probe = new DatabaseSync(filePath);
    let acquired = false;
    try {
      probe.exec("PRAGMA busy_timeout = 5; BEGIN IMMEDIATE;");
      acquired = true;
      probe.exec("ROLLBACK;");
    } catch {
      // SQLITE_BUSY / locked => owning worker thread still holds EXCLUSIVE lock -> alive!
      return true;
    } finally {
      try {
        probe.close();
      } catch {
        // Ignore close errors.
      }
    }
    if (acquired) {
      // Owning thread is dead (its DatabaseSync handle was closed on exit/terminate); clean up orphaned lock file.
      removeLockFiles(filePath);
      return false;
    }
    return false;
  } catch {
    return false;
  }
}

function cleanupLocksForThread(pid: number, tid: number): void {
  const marker = `.sync-lock-p${pid}-t${tid}-`;
  for (const dir of KNOWN_LOCK_DIRS) {
    try {
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir)) {
        if (entry.includes(marker) && entry.endsWith(".lock")) {
          removeLockFiles(join(dir, entry));
        }
      }
    } catch {
      // Ignore directory read errors.
    }
  }
}

// Proactive cleanup when child workers spawned after module load exit or are terminated.
process.on("worker", (worker: { readonly threadId: number; once: (event: "exit", cb: () => void) => void }) => {
  const childTid = worker.threadId;
  if (Number.isInteger(childTid) && childTid > 0) {
    worker.once("exit", () => {
      cleanupLocksForThread(process.pid, childTid);
    });
  }
});

process.once("exit", () => {
  for (const entry of THREAD_RUN_LOCKS.values()) {
    try {
      entry.db.close();
    } catch {
      // Ignore exit close errors.
    }
    removeLockFiles(entry.path);
  }
  THREAD_RUN_LOCKS.clear();
});

function resolveDatabaseIdentity(db: DatabaseSync): { readonly dbKey: string; readonly dbFilePath: string | null } {
  try {
    const rows = db.prepare("PRAGMA database_list").all() as Array<{
      readonly name?: string;
      readonly file?: string;
    }>;
    const main = rows.find((r) => r.name === "main");
    if (main && typeof main.file === "string" && main.file.length > 0) {
      let canonicalPath = main.file;
      try {
        canonicalPath = realpathSync.native(main.file);
      } catch {
        // Keep raw path if file cannot be resolved.
      }
      KNOWN_LOCK_DIRS.add(dirname(canonicalPath));
      return { dbKey: `file:${canonicalPath}`, dbFilePath: canonicalPath };
    }
  } catch {
    // Fall back to connection-scoped identity if PRAGMA cannot be queried.
  }
  let id = MEMORY_DB_IDS.get(db);
  if (id === undefined) {
    id = nextMemoryDbId++;
    MEMORY_DB_IDS.set(db, id);
  }
  return { dbKey: `mem:${id}`, dbFilePath: null };
}

function makeRunRegistryKey(dbKey: string, pid: number, ownerThreadId: number, bootId: string, runId: RunId): string {
  return `${dbKey}|${pid}|${ownerThreadId}|${bootId}|${runId}`;
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EPERM") return true;
    return false;
  }
}

function encodeRunOwner(ownerPid: number, ownerThreadId: number, bootId: string): string {
  return `pid:${ownerPid}:tid:${ownerThreadId}:${bootId}`;
}

function parseRunOwner(raw: string | null): {
  readonly pid: number | null;
  readonly threadId: number | null;
  readonly bootId: string | null;
} {
  if (raw === null) return { pid: null, threadId: null, bootId: null };
  const withTid = /^pid:(\d+):tid:(\d+):(.+)$/.exec(raw);
  if (withTid) {
    return { pid: Number(withTid[1]), threadId: Number(withTid[2]), bootId: withTid[3] as string };
  }
  const legacyPid = /^pid:(\d+):(.+)$/.exec(raw);
  if (legacyPid) {
    return { pid: Number(legacyPid[1]), threadId: null, bootId: legacyPid[2] as string };
  }
  return { pid: null, threadId: null, bootId: raw };
}

const MAX_RETRY_CAUSE_MESSAGE_CHARS = 420;

const HASH_FINGERPRINT_PATTERN = /^[a-p]{4}(?:\.[a-p]{4}){1,7}$/;

function hashExternalAccountKey(connectorId: number, externalKey: string): string {
  // Encode 128 bits (16 bytes) of SHA-256 as 8 dot-grouped 4-char lowercase letter chunks [a-p]
  // (39 chars, zero digits, zero long token runs) for cryptographically exact non-PII account distinction
  // that generic account-number / secret-token sanitizers never corrupt.
  const digest = createHash("sha256").update(`${connectorId}\0${externalKey}`).digest();
  const chunks: string[] = [];
  for (let i = 0; i < 16; i += 2) {
    const b0 = digest[i] ?? 0;
    const b1 = digest[i + 1] ?? 0;
    chunks.push(String.fromCharCode(97 + ((b0 >> 4) & 0x0f), 97 + (b0 & 0x0f), 97 + ((b1 >> 4) & 0x0f), 97 + (b1 & 0x0f)));
  }
  return chunks.join(".");
}

interface UnpersistedSourceRetryRecord {
  readonly totalCount: number;
  readonly hashes: ReadonlySet<string>;
}

const RETRY_UNPERSISTED_SETTING_PREFIX = "sync.retry.unpersisted.run.";

function retryUnpersistedSettingKey(runId: RunId): string {
  return `${RETRY_UNPERSISTED_SETTING_PREFIX}${runId}`;
}

/**
 * Encodes a non-negative safe integer into lowercase letters `[a-z]` grouped by `.` (max 4 letters per segment).
 * Contains zero digits and no long token runs, so error sanitizers / PII redactors can never corrupt it
 * even for 8+ digit sourceIds (e.g. `10000000`) or large failure counts.
 */
function encodeLetterInt(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) return "a";
  let n = value;
  const digits: string[] = [];
  do {
    digits.push(String.fromCharCode(97 + (n % 26)));
    n = Math.floor(n / 26);
  } while (n > 0);
  digits.reverse();
  const raw = digits.join("");
  if (raw.length <= 4) return raw;
  const chunks: string[] = [];
  for (let i = 0; i < raw.length; i += 4) {
    chunks.push(raw.slice(i, i + 4));
  }
  return chunks.join(".");
}

function decodeLetterInt(encoded: string): number | null {
  const raw = encoded.replace(/\./g, "");
  if (raw.length === 0 || !/^[a-z]+$/.test(raw)) return null;
  let value = 0;
  for (let i = 0; i < raw.length; i += 1) {
    value = value * 26 + (raw.charCodeAt(i) - 97);
    if (!Number.isSafeInteger(value)) return null;
  }
  return value;
}

function encodeSourceTag(sourceId: number): string {
  return `k${encodeLetterInt(sourceId)}`;
}

function parseSourceTag(token: string): number | null {
  const trimmed = token.trim();
  if (trimmed.startsWith("k")) {
    return decodeLetterInt(trimmed.slice(1));
  }
  const legacy = /^s(\d+)$/.exec(trimmed);
  if (legacy?.[1]) {
    const id = Number(legacy[1]);
    return Number.isSafeInteger(id) && id >= 0 ? id : null;
  }
  return null;
}

function parseCountTag(token: string): number | null {
  const trimmed = token.trim();
  if (trimmed.startsWith("n")) {
    return decodeLetterInt(trimmed.slice(1));
  }
  if (/^\d+$/.test(trimmed)) {
    const count = Number(trimmed);
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
  }
  return null;
}

type SerializedRetryMetadataV2 = {
  readonly v: 2;
  readonly failedSourceIds: readonly number[];
  readonly unpersisted: readonly [number, number, readonly string[]][];
  readonly overflowSourceIds: readonly number[];
  readonly slotOverflow: boolean;
};

// Compact v3 tuple `[3, failedSourceIds, unpersisted, overflowSourceIds, slotOverflowFlag]` uses only JSON
// delimiters, numbers, and `[a-p]{4}` 128-bit fingerprints (no English field names) so persisted metadata
// cannot collide with arbitrary registered secrets under V11 redaction.
type SerializedRetryMetadataV3 = readonly [
  3,
  readonly number[],
  readonly [number, number, readonly string[]][],
  readonly number[],
  0 | 1,
];

function serializeUnpersistedRetryRecords(params: {
  readonly failedSourceIds: ReadonlySet<number>;
  readonly unpersistedBySource: ReadonlyMap<number, UnpersistedSourceRetryRecord>;
  readonly overflowSourceIds: ReadonlySet<number>;
  readonly slotOverflow: boolean;
}): string | null {
  const unpersisted: [number, number, string[]][] = [];
  for (const [sourceId, rec] of [...params.unpersistedBySource.entries()].sort((a, b) => a[0] - b[0])) {
    const hashes = [...rec.hashes].sort();
    const totalCount = Math.max(rec.totalCount, hashes.length);
    if (totalCount > 0 || hashes.length > 0) {
      unpersisted.push([sourceId, totalCount, hashes]);
    }
  }
  const failedSourceIds = [...params.failedSourceIds].sort((a, b) => a - b);
  const overflowSourceIds = [...params.overflowSourceIds].sort((a, b) => a - b);
  if (failedSourceIds.length === 0 && unpersisted.length === 0 && overflowSourceIds.length === 0 && !params.slotOverflow) {
    return null;
  }
  const payload: SerializedRetryMetadataV3 = [3, failedSourceIds, unpersisted, overflowSourceIds, params.slotOverflow ? 1 : 0];
  return JSON.stringify(payload);
}

function parseUnpersistedRetryRecords(
  raw: string | null,
  failedSourceIds: Set<number>,
  unpersistedHashes: Map<number, Set<string>>,
  unpersistedCounts: Map<number, number>,
  unpersistedOverflowSources: Set<number>,
): { readonly loadedAny: boolean; readonly slotOverflow: boolean } {
  if (!raw) return { loadedAny: false, slotOverflow: false };
  try {
    const parsed = JSON.parse(raw) as unknown;
    let loadedAny = false;
    let slotOverflow = false;

    const loadEntries = (items: readonly unknown[]): void => {
      for (const item of items) {
        if (!Array.isArray(item) || item.length < 3) continue;
        const sourceId = item[0];
        const totalCount = item[1];
        const hashes = item[2];
        if (
          typeof sourceId !== "number" ||
          !Number.isSafeInteger(sourceId) ||
          sourceId < 0 ||
          typeof totalCount !== "number" ||
          !Number.isSafeInteger(totalCount) ||
          totalCount < 0 ||
          !Array.isArray(hashes)
        ) {
          continue;
        }
        const set = unpersistedHashes.get(sourceId) ?? new Set<string>();
        for (const h of hashes) {
          if (typeof h === "string" && HASH_FINGERPRINT_PATTERN.test(h)) {
            set.add(h);
          }
        }
        const effectiveCount = Math.max(totalCount, set.size);
        if (effectiveCount > 0 || set.size > 0) {
          failedSourceIds.add(sourceId);
          if (set.size > 0) {
            unpersistedHashes.set(sourceId, set);
          }
          unpersistedCounts.set(sourceId, Math.max(unpersistedCounts.get(sourceId) ?? 0, effectiveCount));
          loadedAny = true;
        }
      }
    };

    if (Array.isArray(parsed)) {
      if (parsed.length === 5 && parsed[0] === 3) {
        const [, v3Failed, v3Unpersisted, v3Overflow, v3SlotOverflow] = parsed;
        if (Array.isArray(v3Failed)) {
          for (const id of v3Failed) {
            if (typeof id === "number" && Number.isSafeInteger(id) && id >= 0) {
              failedSourceIds.add(id);
              loadedAny = true;
            }
          }
        }
        if (Array.isArray(v3Unpersisted)) {
          loadEntries(v3Unpersisted);
        }
        if (Array.isArray(v3Overflow)) {
          for (const id of v3Overflow) {
            if (typeof id === "number" && Number.isSafeInteger(id) && id >= 0) {
              failedSourceIds.add(id);
              unpersistedOverflowSources.add(id);
              loadedAny = true;
            }
          }
        }
        if (v3SlotOverflow === 1 || v3SlotOverflow === true) {
          slotOverflow = true;
          loadedAny = true;
        }
        return { loadedAny, slotOverflow };
      }
      loadEntries(parsed);
      return { loadedAny, slotOverflow: false };
    }

    if (typeof parsed === "object" && parsed !== null) {
      const obj = parsed as Partial<SerializedRetryMetadataV2>;
      if (Array.isArray(obj.failedSourceIds)) {
        for (const id of obj.failedSourceIds) {
          if (typeof id === "number" && Number.isSafeInteger(id) && id >= 0) {
            failedSourceIds.add(id);
            loadedAny = true;
          }
        }
      }
      if (Array.isArray(obj.unpersisted)) {
        loadEntries(obj.unpersisted);
      }
      if (Array.isArray(obj.overflowSourceIds)) {
        for (const id of obj.overflowSourceIds) {
          if (typeof id === "number" && Number.isSafeInteger(id) && id >= 0) {
            failedSourceIds.add(id);
            unpersistedOverflowSources.add(id);
            loadedAny = true;
          }
        }
      }
      if (obj.slotOverflow === true) {
        slotOverflow = true;
        loadedAny = true;
      }
    }
    return { loadedAny, slotOverflow };
  } catch {
    return { loadedAny: false, slotOverflow: false };
  }
}

function encodeRetryFailureCause(
  failedSourceIds: ReadonlySet<number>,
  unpersistedBySource: ReadonlyMap<number, UnpersistedSourceRetryRecord>,
  explicitOverflowSources?: ReadonlySet<number>,
  includeOverflowMarker = false,
  slotOverflow = false,
): { readonly cause: SafeError; readonly overflowSourceIds: ReadonlySet<number>; readonly firstFrameTruncated: boolean } {
  // Always place `retryOverflow=y;` at byte 0 of Frame 0 when set so SanitizeError's 500-char cap can NEVER truncate it.
  const slotOverflowPrefix = slotOverflow ? "retryOverflow=y;" : "";
  const headerPart =
    failedSourceIds.size > 0
      ? `failedSourceIds=${[...failedSourceIds]
          .sort((a, b) => a - b)
          .map((id) => encodeSourceTag(id))
          .join(",")}`
      : "failedSourceIds=none";

  const activeSources = [...unpersistedBySource.entries()]
    .filter(([, rec]) => rec.totalCount > 0 || rec.hashes.size > 0)
    .sort((a, b) => a[0] - b[0]);

  const initialOverflow = new Set<number>(explicitOverflowSources ?? []);
  const overflowPrefix =
    includeOverflowMarker && initialOverflow.size > 0
      ? `failedAccountOverflow=${[...initialOverflow]
          .sort((a, b) => a - b)
          .map((id) => encodeSourceTag(id))
          .join(",")};`
      : "";

  if (activeSources.length === 0) {
    const msg = `${slotOverflowPrefix}${overflowPrefix}${headerPart}`;
    return {
      cause: { code: "connector-error", message: msg },
      overflowSourceIds: initialOverflow,
      firstFrameTruncated: msg.length > MAX_RETRY_CAUSE_MESSAGE_CHARS,
    };
  }

  // Always preserve exact totalCount per source (`failedAccountCounts=<sourceTag>:n<letterCount>,...`),
  // then pack as many exact fingerprints as fit cleanly below sanitizeError's 500-char limit across up to 3 cause frames.
  const countPart = `failedAccountCounts=${activeSources
    .map(([id, rec]) => `${encodeSourceTag(id)}:n${encodeLetterInt(Math.max(rec.totalCount, rec.hashes.size))}`)
    .join(",")}`;

  const hashTokens: { readonly sourceId: number; readonly hash: string }[] = [];
  for (const [id, rec] of activeSources) {
    for (const h of [...rec.hashes].sort()) {
      hashTokens.push({ sourceId: id, hash: h });
    }
  }

  // Pack hash chunks across up to 3 cause messages (root retryCause + 2 nested causes, total depth <= 3 < MAX_CAUSE_DEPTH=4).
  const chunks: string[] = [];
  const firstFramePrefix = `${slotOverflowPrefix}${overflowPrefix}${headerPart};${countPart}`;
  const firstFrameTruncated = firstFramePrefix.length > MAX_RETRY_CAUSE_MESSAGE_CHARS;
  let currentFramePrefix = firstFramePrefix;
  let tokenIdx = 0;

  for (let frame = 0; frame < 3; frame += 1) {
    const budget = MAX_RETRY_CAUSE_MESSAGE_CHARS - currentFramePrefix.length - ";failedAccountHashes=".length;
    const perSourcePacked = new Map<number, string[]>();
    let used = 0;

    while (tokenIdx < hashTokens.length) {
      const item = hashTokens[tokenIdx];
      if (!item) break;
      const existing = perSourcePacked.get(item.sourceId);
      const sourcePrefix = `${encodeSourceTag(item.sourceId)}:`;
      const addedLen = existing
        ? 1 + item.hash.length
        : (perSourcePacked.size > 0 ? 1 : 0) + sourcePrefix.length + item.hash.length;
      if (used + addedLen > budget) break;
      if (existing) {
        existing.push(item.hash);
      } else {
        perSourcePacked.set(item.sourceId, [item.hash]);
      }
      used += addedLen;
      tokenIdx += 1;
    }

    if (perSourcePacked.size > 0) {
      const hashSegment = [...perSourcePacked.entries()]
        .map(([id, list]) => `${encodeSourceTag(id)}:${list.join("|")}`)
        .join(",");
      chunks.push(
        currentFramePrefix.length > 0
          ? `${currentFramePrefix};failedAccountHashes=${hashSegment}`
          : `failedAccountHashes=${hashSegment}`,
      );
    } else if (frame === 0) {
      chunks.push(currentFramePrefix);
    }

    if (tokenIdx >= hashTokens.length) break;
    currentFramePrefix = "";
  }

  const overflowSourceIds = new Set<number>(initialOverflow);
  for (let i = tokenIdx; i < hashTokens.length; i += 1) {
    const item = hashTokens[i];
    if (item) overflowSourceIds.add(item.sourceId);
  }

  let causeChain: SafeError | undefined;
  for (let i = chunks.length - 1; i >= 0; i -= 1) {
    const msg = chunks[i] ?? "";
    causeChain = causeChain
      ? { code: "connector-error", message: msg, cause: causeChain }
      : { code: "connector-error", message: msg };
  }
  return {
    cause: causeChain ?? { code: "connector-error", message: firstFramePrefix },
    overflowSourceIds,
    firstFrameTruncated,
  };
}

function parseRetryFailureText(
  text: string,
  failedSourceIds: Set<number>,
  unpersistedHashes: Map<number, Set<string>>,
  unpersistedCounts: Map<number, number>,
  unpersistedOverflowSources: Set<number>,
): { readonly foundMarker: boolean; readonly redactedMarker: boolean; readonly slotOverflow: boolean } {
  let foundMarker = false;
  let redactedMarker = false;
  let slotOverflow = false;

  if (/\bretryOverflow=y\b/.test(text)) {
    foundMarker = true;
    slotOverflow = true;
  }

  const srcMatch = /failedSourceIds=([^;\s]+)/.exec(text);
  if (srcMatch?.[1]) {
    foundMarker = true;
    const rawList = srcMatch[1];
    if (rawList.includes("[redacted]")) {
      redactedMarker = true;
    } else if (rawList !== "none") {
      for (const token of rawList.split(",")) {
        const sourceId = parseSourceTag(token);
        if (sourceId !== null) {
          failedSourceIds.add(sourceId);
        }
      }
    }
  }

  const overflowMatch = /failedAccountOverflow=([^;\s]+)/.exec(text);
  if (overflowMatch?.[1]) {
    foundMarker = true;
    const rawList = overflowMatch[1];
    if (rawList.includes("[redacted]")) {
      redactedMarker = true;
    } else {
      for (const token of rawList.split(",")) {
        const sourceId = parseSourceTag(token);
        if (sourceId !== null) {
          failedSourceIds.add(sourceId);
          unpersistedOverflowSources.add(sourceId);
        }
      }
    }
  }

  const countMatch = /failedAccountCounts=([^;\s]+)/.exec(text);
  if (countMatch?.[1]) {
    foundMarker = true;
    const rawList = countMatch[1];
    if (rawList.includes("[redacted]")) {
      redactedMarker = true;
    } else {
      for (const token of rawList.split(",")) {
        const sep = token.indexOf(":");
        if (sep > 0) {
          const sourceId = parseSourceTag(token.slice(0, sep));
          const count = parseCountTag(token.slice(sep + 1));
          if (sourceId !== null && count !== null && count > 0) {
            failedSourceIds.add(sourceId);
            unpersistedCounts.set(sourceId, Math.max(unpersistedCounts.get(sourceId) ?? 0, count));
          }
        }
      }
    }
  }

  const hashMatch = /failedAccountHashes=([^;\s]+)/.exec(text);
  if (hashMatch?.[1]) {
    foundMarker = true;
    const rawList = hashMatch[1];
    if (rawList.includes("[redacted]")) {
      redactedMarker = true;
    } else {
      // Tolerate any trailing truncation ellipsis ("…" or "...") by parsing every complete hash prefix
      // instead of discarding the whole group.
      const cleaned = rawList.replace(/[….]+$/u, "");
      for (const token of cleaned.split(",")) {
        const sep = token.indexOf(":");
        if (sep > 0) {
          const sourceId = parseSourceTag(token.slice(0, sep));
          const rawHashes = token.slice(sep + 1);
          if (sourceId !== null && rawHashes.length > 0) {
            const set = unpersistedHashes.get(sourceId) ?? new Set<string>();
            for (const h of rawHashes.split("|")) {
              if (HASH_FINGERPRINT_PATTERN.test(h)) {
                set.add(h);
              }
            }
            if (set.size > 0) {
              failedSourceIds.add(sourceId);
              unpersistedHashes.set(sourceId, set);
              unpersistedCounts.set(sourceId, Math.max(unpersistedCounts.get(sourceId) ?? 0, set.size));
            }
          }
        }
      }
    }
  }

  // Backward-compatible marker check for legacy count-based metadata.
  const accMatch = /failedAccounts=([^;\s]+)/.exec(text);
  if (accMatch?.[1]) {
    foundMarker = true;
    const rawList = accMatch[1];
    if (rawList.includes("[redacted]")) {
      redactedMarker = true;
    } else {
      for (const token of rawList.split(",")) {
        const m = /^s(\d+):(\d+)$/.exec(token.trim());
        if (m?.[1] && m[2]) {
          const sourceId = Number(m[1]);
          const count = Number(m[2]);
          if (count > 0) {
            failedSourceIds.add(sourceId);
            unpersistedCounts.set(sourceId, Math.max(unpersistedCounts.get(sourceId) ?? 0, count));
          }
        }
      }
    }
  }

  return { foundMarker, redactedMarker, slotOverflow };
}

function makeManualRunKey(): string {
  return "manual";
}

function makeScheduledRunKey(scheduleId: string, slot: string): string {
  return `scheduled:${scheduleId}::${slot}`;
}

function addDaysToCalendarDate(date: string, deltaDays: number): string {
  const { year, month, day } = parseCalendarDate(date, "date");
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return `${String(shifted.getUTCFullYear()).padStart(4, "0")}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}-${String(shifted.getUTCDate()).padStart(2, "0")}`;
}

function daysBetweenCalendarDates(olderDate: string, newerDate: string): number {
  const a = parseCalendarDate(olderDate, "olderDate");
  const b = parseCalendarDate(newerDate, "newerDate");
  return Math.floor((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86_400_000);
}

function buildSummaryText(succeeded: number, partial: number, failed: number): string {
  const parts: string[] = [`${succeeded} 个来源成功`];
  if (partial > 0) parts.push(`${partial} 个部分成功`);
  if (failed > 0) parts.push(`${failed} 个失败`);
  return parts.join("，");
}

function extractSafeError(error: unknown, redactor: SecretRedactor): SafeError {
  if (typeof error === "object" && error !== null && "safeError" in error) {
    const candidate = (error as { safeError?: SafeError }).safeError;
    if (candidate && typeof candidate.code === "string" && typeof candidate.message === "string") {
      return redactor.redactSafeError(candidate);
    }
  }
  return redactor.redactError(error, "capture-failed");
}

/**
 * Sync & scheduling engine writing directly to the P1 SQLite `LedgerRepository` (C10 / C12 / §8-C / §8-N / V10).
 */
export class SyncEngine {
  readonly #db: DatabaseSync;
  readonly #repo: LedgerRepository;
  readonly #sources: readonly SyncSourceRegistration[];
  readonly #redactor: SecretRedactor;
  readonly #clock: Clock;
  readonly #bootId: string;
  readonly #ownerPid: number;
  readonly #ownerThreadId: number;
  readonly #ownerTag: string;
  readonly #dbKey: string;
  readonly #dbFilePath: string | null;
  #disposed = false;
  readonly #isProcessAlive: (pid: number) => boolean;
  readonly #defaultMaxBackfillDays: number;
  readonly #progressListeners = new Set<(event: SyncProgressEvent) => void>();
  readonly #completeListeners = new Set<(payload: SyncNotificationPayload) => void>();

  readonly #activeRuns = new Map<string, ActiveRunContext>();
  readonly #activeRunIds = new Set<RunId>();

  constructor(options: SyncEngineOptions) {
    this.#db = options.db;
    this.#repo = options.repo;
    this.#sources = options.sources;
    this.#redactor = options.redactor ?? new SecretRedactor();
    this.#clock = options.clock ?? { now: () => instantFromDate(new Date()) };
    this.#bootId = options.bootId ?? randomUUID();
    this.#ownerPid = options.ownerPid ?? process.pid;
    this.#ownerThreadId = options.ownerThreadId ?? CURRENT_THREAD_ID;
    this.#ownerTag = encodeRunOwner(this.#ownerPid, this.#ownerThreadId, this.#bootId);
    const dbIdentity = resolveDatabaseIdentity(options.db);
    this.#dbKey = dbIdentity.dbKey;
    this.#dbFilePath = dbIdentity.dbFilePath;
    this.#isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
    this.#defaultMaxBackfillDays = options.maxBackfillDays ?? DEFAULT_MAX_BACKFILL_DAYS;
    if (options.onProgress) this.#progressListeners.add(options.onProgress);
    if (options.onComplete) this.#completeListeners.add(options.onComplete);
  }

  get bootId(): string {
    return this.#bootId;
  }

  get ownerPid(): number {
    return this.#ownerPid;
  }

  get ownerThreadId(): number {
    return this.#ownerThreadId;
  }

  /**
   * Marks this engine instance as disposed on shutdown.
   * Note: individual runs always deregister themselves from `THREAD_ACTIVE_RUNS` in `finally`.
   */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
  }

  onProgress(listener: (event: SyncProgressEvent) => void): () => void {
    this.#progressListeners.add(listener);
    return () => {
      this.#progressListeners.delete(listener);
    };
  }

  onComplete(listener: (payload: SyncNotificationPayload) => void): () => void {
    this.#completeListeners.add(listener);
    return () => {
      this.#completeListeners.delete(listener);
    };
  }

  #withWriteTransaction<T>(fn: () => T): T {
    let usedSavepoint = false;
    const spName = `sp_sync_${Date.now()}_${Math.floor(Math.random() * 100_000)}`;
    try {
      this.#db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.toLowerCase().includes("within a transaction")) {
        usedSavepoint = true;
        this.#db.exec(`SAVEPOINT ${spName}`);
      } else {
        throw error;
      }
    }
    try {
      const result = fn();
      if (usedSavepoint) {
        this.#db.exec(`RELEASE SAVEPOINT ${spName}`);
      } else {
        this.#db.exec("COMMIT");
      }
      return result;
    } catch (error) {
      try {
        if (usedSavepoint) {
          this.#db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
          this.#db.exec(`RELEASE SAVEPOINT ${spName}`);
        } else {
          this.#db.exec("ROLLBACK");
        }
      } catch {
        // Ignore rollback cleanup failure if SQLite already aborted transaction.
      }
      throw error;
    }
  }

  #isOwnerAlive(rawBootId: string | null, runId: RunId): boolean {
    if (this.#activeRunIds.has(runId)) return true;
    const parsed = parseRunOwner(rawBootId);
    if (parsed.pid !== null) {
      if (parsed.pid === process.pid) {
        if (parsed.bootId === null) return false;
        const effectiveTid = parsed.threadId ?? CURRENT_THREAD_ID;
        const runKey = makeRunRegistryKey(this.#dbKey, parsed.pid, effectiveTid, parsed.bootId, runId);
        if (parsed.threadId !== null && parsed.threadId !== CURRENT_THREAD_ID) {
          // Same OS PID in a different worker_threads isolate: probe the per-run exclusive SQLite lock
          // co-located beside the ledger DB file (held from BEFORE transaction COMMIT until `finally` or Worker exit/terminate).
          return hasLiveRunLock(this.#dbFilePath, runKey, parsed.pid, parsed.threadId);
        }
        return THREAD_ACTIVE_RUNS.has(runKey);
      }
      if (parsed.pid === this.#ownerPid) {
        if (parsed.bootId === this.#bootId && (parsed.threadId === null || parsed.threadId === this.#ownerThreadId)) {
          // Same instance would be in `#activeRunIds` if still running.
          return false;
        }
        if (parsed.threadId !== null && parsed.threadId !== this.#ownerThreadId) {
          return this.#isProcessAlive(parsed.pid);
        }
        const effectiveTid = parsed.threadId ?? this.#ownerThreadId;
        if (parsed.bootId !== null) {
          return THREAD_ACTIVE_RUNS.has(makeRunRegistryKey(this.#dbKey, parsed.pid, effectiveTid, parsed.bootId, runId));
        }
        return false;
      }
      return this.#isProcessAlive(parsed.pid);
    }
    // Legacy plain boot_id without `pid:` prefix.
    if (parsed.bootId === null || parsed.bootId === this.#bootId) {
      return false;
    }
    const candidatePids = this.#ownerPid === process.pid ? [process.pid] : [this.#ownerPid, process.pid];
    const candidateTids =
      this.#ownerThreadId === CURRENT_THREAD_ID ? [CURRENT_THREAD_ID] : [this.#ownerThreadId, CURRENT_THREAD_ID];
    for (const candidatePid of candidatePids) {
      for (const candidateTid of candidateTids) {
        if (THREAD_ACTIVE_RUNS.has(makeRunRegistryKey(this.#dbKey, candidatePid, candidateTid, parsed.bootId, runId))) {
          return true;
        }
      }
    }
    return false;
  }

  #cleanupRunLockForDeadOwner(rawBootId: string | null, runId: RunId): void {
    if (this.#dbFilePath === null) return;
    const parsed = parseRunOwner(rawBootId);
    if (parsed.pid === null) return;
    if (parsed.bootId !== null && parsed.threadId !== null) {
      const runKey = makeRunRegistryKey(this.#dbKey, parsed.pid, parsed.threadId, parsed.bootId, runId);
      removeLockFiles(lockPathForRun(this.#dbFilePath, runKey, parsed.pid, parsed.threadId));
    }
    if (parsed.pid !== process.pid && !this.#isProcessAlive(parsed.pid)) {
      const dbDir = dirname(this.#dbFilePath);
      const dbPrefix = `${basename(this.#dbFilePath)}.sync-lock-p${parsed.pid}-`;
      try {
        if (existsSync(dbDir)) {
          for (const entry of readdirSync(dbDir)) {
            if (entry.startsWith(dbPrefix) && entry.endsWith(".lock")) {
              removeLockFiles(join(dbDir, entry));
            }
          }
        }
      } catch {
        // Ignore directory cleanup errors.
      }
    }
  }

  #tryAbandonRun(runId: RunId, endedAt: Instant, message: string, rawBootId: string | null = null): boolean {
    try {
      this.#withWriteTransaction(() => {
        this.#repo.finishRun({
          id: runId,
          state: "abandoned",
          endedAt,
          error: redactAndSanitizeError("internal-error", message, this.#redactor),
        });
      });
      this.#cleanupRunLockForDeadOwner(rawBootId, runId);
      return true;
    } catch {
      // Isolate per-row recovery persistence errors so one bad historical run never wedges recovery or future syncs.
      return false;
    }
  }

  #tryFinishRunWithRetry(params: {
    readonly id: RunId;
    readonly state: TerminalRunState;
    readonly endedAt: Instant;
    readonly error: SafeError | null;
  }): { readonly persisted: true } | { readonly persisted: false; readonly error: SafeError } {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        this.#repo.finishRun(params);
        return { persisted: true };
      } catch (err) {
        lastError = err;
      }
    }
    return {
      persisted: false,
      error: extractSafeError(lastError, this.#redactor),
    };
  }

  /**
   * Recovers any orphaned `state = 'running'` runs left behind by dead processes (`!isProcessAlive(ownerPid)`
   * or prior inactive boot) by transitioning them forward-only to `'abandoned'`.
   * Live runs owned by another active PID or another live in-process engine are preserved untouched.
   * Each stale run is recovered independently so one persistence error never aborts recovery of other runs.
   */
  recoverInterruptedRuns(): readonly RunId[] {
    const recovered: RunId[] = [];
    const rows = this.#db.prepare("SELECT id, boot_id FROM run WHERE state = 'running' ORDER BY id ASC").all() as {
      readonly id: number;
      readonly boot_id: string | null;
    }[];

    const now = this.#clock.now();
    for (const row of rows) {
      if (this.#isOwnerAlive(row.boot_id, row.id)) continue;
      if (this.#tryAbandonRun(row.id, now, "上次同步进程异常中断，已自动标记为中止", row.boot_id)) {
        recovered.push(row.id);
      }
    }
    return recovered;
  }

  /**
   * Starts or deduplicates a manual sync (`triggerKind: "manual"`, `slot: null`, C12 / §8-N).
   * - Never occupies a daily scheduled slot.
   * - Managed independently under key `"manual"` so scheduled runs never overwrite a manual handle.
   * - Recovers stale dead manual runs in independent committed transactions BEFORE claiming the new run
   *   so a rollback during new-run insertion never reverts zombie recovery or corrupts in-memory state.
   */
  runManualSync(options?: { readonly signal?: AbortSignal }): SyncRunHandle {
    const runKey = makeManualRunKey();
    const existingLocal = this.#activeRuns.get(runKey);
    if (existingLocal) {
      return this.#wrapHandle(existingLocal, true);
    }

    // Phase 1: recover dead manual runs in their own committed transactions (separate from claim transaction).
    const preScanRows = this.#db
      .prepare("SELECT id, boot_id FROM run WHERE trigger_kind = 'manual' AND state = 'running' ORDER BY id ASC")
      .all() as { readonly id: number; readonly boot_id: string | null }[];
    const preScanNow = this.#clock.now();
    for (const row of preScanRows) {
      if (!this.#isOwnerAlive(row.boot_id, row.id)) {
        this.#tryAbandonRun(row.id, preScanNow, "前序手动同步进程已退出，已自动标记为中止", row.boot_id);
      }
    }

    type ManualClaim = { readonly kind: "claimed"; readonly runId: RunId } | { readonly kind: "running"; readonly runId: RunId };

    // Phase 2: atomically check for live manual runs, insert the new run, AND acquire the per-run
    // liveness lock BEFORE COMMIT so no sibling worker can ever observe the committed `running` row
    // before its lock exists.
    let preRegisteredRunKey: string | null = null;
    let claim: ManualClaim;
    try {
      claim = this.#withWriteTransaction((): ManualClaim => {
        const runningRows = this.#db
          .prepare("SELECT id, boot_id FROM run WHERE trigger_kind = 'manual' AND state = 'running' ORDER BY id DESC")
          .all() as { readonly id: number; readonly boot_id: string | null }[];

        const now = this.#clock.now();
        for (const row of runningRows) {
          if (this.#isOwnerAlive(row.boot_id, row.id)) {
            return { kind: "running", runId: row.id };
          }
          this.#tryAbandonRun(row.id, now, "前序手动同步进程已退出，已自动标记为中止", row.boot_id);
        }

        const runRecord = this.#repo.insertRun({
          scheduleId: null,
          slot: null,
          attempt: 1,
          triggerKind: "manual",
          state: "running",
          startedAt: now,
          bootId: this.#ownerTag,
        });
        preRegisteredRunKey = makeRunRegistryKey(this.#dbKey, this.#ownerPid, this.#ownerThreadId, this.#bootId, runRecord.id);
        registerActiveRun(this.#dbFilePath, preRegisteredRunKey, this.#ownerPid, this.#ownerThreadId);
        return { kind: "claimed", runId: runRecord.id };
      });
    } catch (err) {
      if (preRegisteredRunKey !== null) {
        deregisterActiveRun(preRegisteredRunKey);
      }
      throw err;
    }

    if (claim.kind === "running") {
      return this.#makeExternalRunningHandle(claim.runId, "manual", null, 1, false);
    }

    const ctx = this.#createActiveContext({
      runKey,
      runId: claim.runId,
      triggerKind: "manual",
      scheduleId: null,
      slot: null,
      attempt: 1,
      backfill: false,
      ...(options?.signal ? { signal: options.signal } : {}),
    });

    return this.#wrapHandle(ctx, false);
  }

  /**
   * Executes a single scheduled `(scheduleId, slot)` at most once with atomic SQLite slot claiming (V10 / C10 / §8-C).
   * - Concurrent calls (same process or across live instances) share/respect the active run without double-writing.
   * - If the slot already has a `succeeded` run -> skips (`already-succeeded`).
   * - If the slot is older than `maxBackfillDays` -> rejects execution (`outside-backfill-window`) and records durable `missed` if not yet recorded.
   * - If the slot already has a `missed` run -> skips (`already-missed`) unless `allowMissedBackfill: true` AND within `maxBackfillDays`.
   * - After a crashed, failed, or partial attempt -> increments `attempt` and retries ONLY failed/missing accounts until all succeed.
   */
  runScheduledSlot(
    scheduleId: string,
    slot: string,
    options?: {
      readonly backfill?: boolean;
      readonly allowMissedBackfill?: boolean;
      readonly maxBackfillDays?: number;
      readonly timeZone?: string;
      readonly signal?: AbortSignal;
    },
  ): SyncRunHandle {
    parseCalendarDate(slot, "slot");
    const runKey = makeScheduledRunKey(scheduleId, slot);
    const existingInFlight = this.#activeRuns.get(runKey);
    if (existingInFlight) {
      return this.#wrapHandle(existingInFlight, true);
    }

    const maxBackfillDays = options?.maxBackfillDays ?? this.#defaultMaxBackfillDays;
    const todayLocalDate = instantToLocalDate(this.#clock.now(), options?.timeZone ?? "UTC");
    const ageDays = daysBetweenCalendarDates(slot, todayLocalDate);

    type SlotClaim =
      | {
          readonly kind: "claimed";
          readonly runId: RunId;
          readonly attempt: number;
          readonly triggerKind: RunTriggerKind;
          readonly backfill: boolean;
        }
      | {
          readonly kind: "running";
          readonly runId: RunId;
          readonly attempt: number;
          readonly triggerKind: RunTriggerKind;
          readonly backfill: boolean;
        }
      | {
          readonly kind: "skipped";
          readonly runId: RunId;
          readonly attempt: number;
          readonly triggerKind: RunTriggerKind;
          readonly skipReason: "already-succeeded" | "already-missed" | "outside-backfill-window";
        };

    // Phase 1: recover any dead `running` rows for this slot in independent committed transactions
    // before claiming the next attempt so a claim rollback never reverts zombie recovery.
    const preSlotRunningRows = this.#db
      .prepare("SELECT id, boot_id FROM run WHERE schedule_id = ? AND slot = ? AND state = 'running' ORDER BY id ASC")
      .all(scheduleId, slot) as { readonly id: number; readonly boot_id: string | null }[];
    const preSlotNow = this.#clock.now();
    for (const row of preSlotRunningRows) {
      if (!this.#isOwnerAlive(row.boot_id, row.id)) {
        this.#tryAbandonRun(row.id, preSlotNow, "前序定时同步进程已退出，已自动标记为中止", row.boot_id);
      }
    }

    let preRegisteredScheduledRunKey: string | null = null;
    let claim: SlotClaim;
    try {
      claim = this.#withWriteTransaction((): SlotClaim => {
        const existingRows = this.#db
          .prepare(
            "SELECT id, attempt, state, trigger_kind, boot_id FROM run WHERE schedule_id = ? AND slot = ? ORDER BY attempt ASC",
          )
          .all(scheduleId, slot) as {
          readonly id: number;
          readonly attempt: number;
          readonly state: string;
          readonly trigger_kind: RunTriggerKind;
          readonly boot_id: string | null;
        }[];

        const succeeded = existingRows.find((r) => r.state === "succeeded");
        if (succeeded) {
          return {
            kind: "skipped",
            runId: succeeded.id,
            attempt: succeeded.attempt,
            triggerKind: succeeded.trigger_kind,
            skipReason: "already-succeeded",
          };
        }

        const now = this.#clock.now();
        for (const row of existingRows) {
          if (row.state !== "running") continue;
          if (this.#isOwnerAlive(row.boot_id, row.id)) {
            return {
              kind: "running",
              runId: row.id,
              attempt: row.attempt,
              triggerKind: row.trigger_kind,
              backfill: row.trigger_kind === "catch-up",
            };
          }
          this.#tryAbandonRun(row.id, now, "前序定时同步进程已退出，已自动标记为中止", row.boot_id);
        }

        const missed = existingRows.find((r) => r.state === "missed");
        if (missed) {
          if (!options?.allowMissedBackfill) {
            return {
              kind: "skipped",
              runId: missed.id,
              attempt: missed.attempt,
              triggerKind: missed.trigger_kind,
              skipReason: "already-missed",
            };
          }
          if (ageDays > maxBackfillDays) {
            return {
              kind: "skipped",
              runId: missed.id,
              attempt: missed.attempt,
              triggerKind: missed.trigger_kind,
              skipReason: "outside-backfill-window",
            };
          }
        }

        const nextAttempt = existingRows.length > 0 ? Math.max(...existingRows.map((r) => r.attempt)) + 1 : 1;

        // Unified backfill window enforcement regardless of whether a `missed` row already exists:
        // never attribute today's live holdings snapshot to an ancient slot older than `maxBackfillDays`.
        if (ageDays > maxBackfillDays) {
          const missedRun = this.#repo.insertRun({
            scheduleId,
            slot,
            attempt: nextAttempt,
            triggerKind: "catch-up",
            state: "missed",
            startedAt: now,
            endedAt: now,
            bootId: this.#ownerTag,
          });
          return {
            kind: "skipped",
            runId: missedRun.id,
            attempt: nextAttempt,
            triggerKind: "catch-up",
            skipReason: "outside-backfill-window",
          };
        }

        const backfill = options?.backfill === true || Boolean(missed && options?.allowMissedBackfill);
        const triggerKind: RunTriggerKind = backfill ? "catch-up" : "scheduled";

        const runRecord = this.#repo.insertRun({
          scheduleId,
          slot,
          attempt: nextAttempt,
          triggerKind,
          state: "running",
          startedAt: now,
          bootId: this.#ownerTag,
        });
        preRegisteredScheduledRunKey = makeRunRegistryKey(
          this.#dbKey,
          this.#ownerPid,
          this.#ownerThreadId,
          this.#bootId,
          runRecord.id,
        );
        registerActiveRun(this.#dbFilePath, preRegisteredScheduledRunKey, this.#ownerPid, this.#ownerThreadId);

        return {
          kind: "claimed",
          runId: runRecord.id,
          attempt: nextAttempt,
          triggerKind,
          backfill,
        };
      });
    } catch (err) {
      if (preRegisteredScheduledRunKey !== null) {
        deregisterActiveRun(preRegisteredScheduledRunKey);
      }
      throw err;
    }

    if (claim.kind === "skipped") {
      const skippedResult: SyncRunResult = {
        runId: claim.runId,
        triggerKind: claim.triggerKind,
        slot,
        attempt: claim.attempt,
        backfill: claim.triggerKind === "catch-up",
        reused: false,
        skipped: true,
        skipReason: claim.skipReason,
        state: "skipped",
        captures: [],
        priceResult: null,
        corporateActions: [],
        fundamentals: [],
        events: [],
        notification: null,
      };
      return {
        runId: claim.runId,
        triggerKind: claim.triggerKind,
        slot,
        backfill: claim.triggerKind === "catch-up",
        reused: false,
        subscribe: () => () => {},
        getEvents: () => [],
        completion: Promise.resolve(skippedResult),
      };
    }

    if (claim.kind === "running") {
      return this.#makeExternalRunningHandle(claim.runId, claim.triggerKind, slot, claim.attempt, claim.backfill);
    }

    const ctx = this.#createActiveContext({
      runKey,
      runId: claim.runId,
      triggerKind: claim.triggerKind,
      scheduleId,
      slot,
      attempt: claim.attempt,
      backfill: claim.backfill,
      ...(options?.signal ? { signal: options.signal } : {}),
    });

    return this.#wrapHandle(ctx, false);
  }

  /**
   * Reconciles all due scheduled slots up to `clock.now()` (V10 / C10):
   * - Recovers crashed `running` runs from dead processes first.
   * - When `fromDate` is omitted, starts from the earliest unsettled slot (never skipping unresolved slots earlier
   *   than `MAX(slot)`), falling back to the latest recorded slot or today.
   * - Scans the full `[startDate, todayLocalDate]` range with no 366-day gap truncation.
   * - Any due slot older than `maxBackfillDays` (default 7) is permanently marked `missed` and NEVER attributed
   *   today's live holdings snapshot.
   * - Never writes `missed` on a slot that currently has an active `running` Run owned by a live process/engine.
   * - Within the backfill window, marks all older due slots as `missed` and runs ONLY the latest due slot once.
   */
  async reconcileMissedSlots(
    schedule: ScheduleConfig,
    options?: {
      readonly fromDate?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<ReconcileMissedSlotsResult> {
    assertValidTimeZone(schedule.timeZone, "schedule.timeZone");
    const recoveredRunIds = this.recoverInterruptedRuns();

    const now = this.#clock.now();
    const nowMs = Date.parse(now);
    const todayLocalDate = instantToLocalDate(now, schedule.timeZone);
    const graceMs = (schedule.onTimeGraceMinutes ?? 15) * 60_000;
    const maxBackfillDays = schedule.maxBackfillDays ?? this.#defaultMaxBackfillDays;
    const minBackfillDate = addDaysToCalendarDate(todayLocalDate, -maxBackfillDays);

    let startDate = options?.fromDate;
    if (!startDate) {
      const earliestUnsettledRow = this.#db
        .prepare(
          `SELECT MIN(r.slot) AS min_unsettled
             FROM run r
            WHERE r.schedule_id = ?
              AND r.slot IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM run r2
                 WHERE r2.schedule_id = r.schedule_id
                   AND r2.slot = r.slot
                   AND r2.state IN ('succeeded', 'missed')
              )`,
        )
        .get(schedule.scheduleId) as { readonly min_unsettled: string | null } | undefined;

      const latestSlotRow = this.#db
        .prepare("SELECT MAX(slot) AS last_slot FROM run WHERE schedule_id = ? AND slot IS NOT NULL")
        .get(schedule.scheduleId) as { readonly last_slot: string | null } | undefined;

      startDate = earliestUnsettledRow?.min_unsettled ?? latestSlotRow?.last_slot ?? todayLocalDate;
    }
    parseCalendarDate(startDate, "fromDate");

    const totalDays = daysBetweenCalendarDates(startDate, todayLocalDate);
    if (totalDays < 0) {
      return { recoveredRunIds, missedSlots: [], executedRuns: [] };
    }

    // Load all already-settled slots in [startDate, todayLocalDate] in one query so multi-year gaps scan cleanly without truncation.
    const settledRows = this.#db
      .prepare(
        `SELECT DISTINCT slot
           FROM run
          WHERE schedule_id = ?
            AND slot >= ?
            AND slot <= ?
            AND state IN ('succeeded', 'missed')`,
      )
      .all(schedule.scheduleId, startDate, todayLocalDate) as { readonly slot: string }[];
    const settledSlots = new Set<string>(settledRows.map((r) => r.slot));

    const expiredSlots: string[] = [];
    const eligibleSlots: { readonly slot: string; readonly scheduledMs: number }[] = [];

    for (let offset = 0; offset <= totalDays; offset += 1) {
      const cursor = addDaysToCalendarDate(startDate, offset);
      if (settledSlots.has(cursor)) continue;

      if (cursor < minBackfillDate) {
        // Any date strictly earlier than todayLocalDate (and minBackfillDate <= todayLocalDate) is strictly due in schedule.timeZone.
        if (cursor < todayLocalDate) {
          expiredSlots.push(cursor);
        } else {
          const scheduledMs = Date.parse(localWallTimeToInstant(cursor, schedule.time, schedule.timeZone));
          if (scheduledMs <= nowMs) {
            expiredSlots.push(cursor);
          }
        }
      } else {
        const scheduledMs = Date.parse(localWallTimeToInstant(cursor, schedule.time, schedule.timeZone));
        if (scheduledMs <= nowMs) {
          eligibleSlots.push({ slot: cursor, scheduledMs });
        }
      }
    }

    const missedSlots: { readonly slot: string; readonly runId: RunId }[] = [];
    const executedRuns: SyncRunResult[] = [];

    if (expiredSlots.length === 0 && eligibleSlots.length === 0) {
      return { recoveredRunIds, missedSlots, executedRuns };
    }

    const slotsToMarkMissed: string[] = [...expiredSlots];
    const latestEligible = eligibleSlots.length > 0 ? eligibleSlots[eligibleSlots.length - 1] : undefined;
    for (let i = 0; i < eligibleSlots.length - 1; i += 1) {
      const entry = eligibleSlots[i];
      if (entry) slotsToMarkMissed.push(entry.slot);
    }

    // Batch-mark missed slots inside a write transaction while strictly protecting any slot with an active live `running` Run.
    if (slotsToMarkMissed.length > 0) {
      this.#withWriteTransaction(() => {
        const existingStmt = this.#db.prepare(
          "SELECT id, attempt, state, boot_id FROM run WHERE schedule_id = ? AND slot = ? ORDER BY attempt ASC",
        );

        for (const slotDate of slotsToMarkMissed) {
          if (this.#activeRuns.has(makeScheduledRunKey(schedule.scheduleId, slotDate))) {
            continue;
          }
          const existing = existingStmt.all(schedule.scheduleId, slotDate) as {
            readonly id: number;
            readonly attempt: number;
            readonly state: string;
            readonly boot_id: string | null;
          }[];
          if (existing.some((r) => r.state === "succeeded" || r.state === "missed")) {
            continue;
          }
          // Protect slots currently held by a live `running` run (either another process or another live in-process engine).
          if (existing.some((r) => r.state === "running" && this.#isOwnerAlive(r.boot_id, r.id))) {
            continue;
          }
          for (const row of existing) {
            if (row.state === "running") {
              this.#tryAbandonRun(row.id, now, "前序定时同步进程已退出，已自动标记为中止", row.boot_id);
            }
          }
          const nextAttempt = existing.length > 0 ? Math.max(...existing.map((r) => r.attempt)) + 1 : 1;
          const missedRun = this.#repo.insertRun({
            scheduleId: schedule.scheduleId,
            slot: slotDate,
            attempt: nextAttempt,
            triggerKind: "catch-up",
            state: "missed",
            startedAt: now,
            endedAt: now,
            bootId: this.#ownerTag,
          });
          missedSlots.push({ slot: slotDate, runId: missedRun.id });
        }
      });
    }

    if (latestEligible) {
      const isLate = nowMs - latestEligible.scheduledMs > graceMs || missedSlots.length > 0;
      const handle = this.runScheduledSlot(schedule.scheduleId, latestEligible.slot, {
        backfill: isLate,
        maxBackfillDays,
        timeZone: schedule.timeZone,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const runResult = await handle.completion;
      executedRuns.push(runResult);
    }

    return { recoveredRunIds, missedSlots, executedRuns };
  }

  #makeExternalRunningHandle(
    runId: RunId,
    triggerKind: RunTriggerKind,
    slot: string | null,
    attempt: number,
    backfill: boolean,
  ): SyncRunHandle {
    const reusedResult: SyncRunResult = {
      runId,
      triggerKind,
      slot,
      attempt,
      backfill,
      reused: true,
      skipped: false,
      state: "running",
      captures: [],
      priceResult: null,
      corporateActions: [],
      fundamentals: [],
      events: [],
      notification: null,
    };
    return {
      runId,
      triggerKind,
      slot,
      backfill,
      reused: true,
      subscribe: () => () => {},
      getEvents: () => [],
      completion: Promise.resolve(reusedResult),
    };
  }

  #createActiveContext(params: {
    readonly runKey: string;
    readonly runId: RunId;
    readonly triggerKind: RunTriggerKind;
    readonly scheduleId: string | null;
    readonly slot: string | null;
    readonly attempt: number;
    readonly backfill: boolean;
    readonly signal?: AbortSignal;
  }): ActiveRunContext {
    let resolveCompletion!: (value: SyncRunResult) => void;
    let rejectCompletion!: (reason?: unknown) => void;
    const completion = new Promise<SyncRunResult>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });

    const ctx: ActiveRunContext = {
      runKey: params.runKey,
      runId: params.runId,
      triggerKind: params.triggerKind,
      scheduleId: params.scheduleId,
      slot: params.slot,
      attempt: params.attempt,
      backfill: params.backfill,
      events: [],
      listeners: new Set(),
      completion,
    };

    // Reserve independent per-runKey lock AND real terminal completion Promise synchronously
    // BEFORE #executeRun emits its first synchronous "waiting" progress event.
    const threadRunKey = makeRunRegistryKey(this.#dbKey, this.#ownerPid, this.#ownerThreadId, this.#bootId, params.runId);
    this.#activeRuns.set(params.runKey, ctx);
    this.#activeRunIds.add(params.runId);
    registerActiveRun(this.#dbFilePath, threadRunKey, this.#ownerPid, this.#ownerThreadId);

    this.#executeRun(ctx, params.signal).then(resolveCompletion, rejectCompletion);

    return ctx;
  }

  #wrapHandle(ctx: ActiveRunContext, reused: boolean): SyncRunHandle {
    return {
      runId: ctx.runId,
      triggerKind: ctx.triggerKind,
      slot: ctx.slot,
      backfill: ctx.backfill,
      reused,
      subscribe: (listener) => {
        for (const existing of ctx.events) {
          try {
            listener(existing);
          } catch {
            // Isolate subscriber errors.
          }
        }
        ctx.listeners.add(listener);
        return () => {
          ctx.listeners.delete(listener);
        };
      },
      getEvents: () => [...ctx.events],
      completion: ctx.completion.then((res) => (reused ? { ...res, reused: true } : res)),
    };
  }

  #redactProgressDetail(detail: NonNullable<SyncProgressEvent["detail"]>): NonNullable<SyncProgressEvent["detail"]> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(detail)) {
      if (k === "accountCount" || k === "lineCount" || k === "quoteCount") {
        out[k] = v;
      } else if (k === "missingBuckets" && Array.isArray(v)) {
        out[k] = v.map((item) => (typeof item === "string" ? this.#redactor.redactText(item) : this.#redactor.redactValue(item)));
      } else {
        out[this.#redactor.redactText(k)] = this.#redactor.redactValue(v);
      }
    }
    return out as NonNullable<SyncProgressEvent["detail"]>;
  }

  #redactProgressEvent(rawEvent: SyncProgressEvent): SyncProgressEvent {
    return {
      runId: rawEvent.runId,
      triggerKind: this.#redactor.redactText(rawEvent.triggerKind) as RunTriggerKind,
      slot: rawEvent.slot !== null ? this.#redactor.redactText(rawEvent.slot) : null,
      backfill: rawEvent.backfill,
      connectorId: rawEvent.connectorId,
      connectorKind: this.#redactor.redactText(rawEvent.connectorKind) as ConnectorKind,
      connectorName: this.#redactor.redactText(rawEvent.connectorName),
      capability: this.#redactor.redactText(rawEvent.capability) as SyncProgressEvent["capability"],
      status: this.#redactor.redactText(rawEvent.status) as SyncSourceStatus,
      timestamp: this.#redactor.redactText(rawEvent.timestamp) as Instant,
      message: this.#redactor.redactText(rawEvent.message),
      ...(rawEvent.remediation !== undefined ? { remediation: this.#redactor.redactText(rawEvent.remediation) } : {}),
      ...(rawEvent.error !== undefined ? { error: this.#redactor.redactSafeError(rawEvent.error) } : {}),
      ...(rawEvent.detail !== undefined ? { detail: this.#redactProgressDetail(rawEvent.detail) } : {}),
    };
  }

  #redactNotificationPayload(rawNotification: SyncNotificationPayload): SyncNotificationPayload {
    return {
      runId: rawNotification.runId,
      triggerKind: this.#redactor.redactText(rawNotification.triggerKind) as RunTriggerKind,
      slot: rawNotification.slot !== null ? this.#redactor.redactText(rawNotification.slot) : null,
      backfill: rawNotification.backfill,
      state: this.#redactor.redactText(rawNotification.state) as TerminalRunState | "partial",
      succeeded: rawNotification.succeeded,
      partial: rawNotification.partial,
      failed: rawNotification.failed,
      summaryText: this.#redactor.redactText(rawNotification.summaryText),
      finishedAt: this.#redactor.redactText(rawNotification.finishedAt) as Instant,
      ...(rawNotification.persistenceError !== undefined
        ? { persistenceError: this.#redactor.redactSafeError(rawNotification.persistenceError) }
        : {}),
    };
  }

  #emitProgress(ctx: ActiveRunContext, rawEvent: SyncProgressEvent): void {
    const event = this.#redactProgressEvent(rawEvent);
    ctx.events.push(event);
    for (const listener of ctx.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors so run completion is never disrupted.
      }
    }
    for (const listener of this.#progressListeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  #dispatchNotification(rawNotification: SyncNotificationPayload): SyncNotificationPayload {
    const notification = this.#redactNotificationPayload(rawNotification);
    for (const listener of this.#completeListeners) {
      try {
        listener(notification);
      } catch {
        // Isolate completion listener errors.
      }
    }
    return notification;
  }

  #hasCaptureForRunAccount(runId: RunId, accountId: AccountId): boolean {
    const row = this.#db.prepare("SELECT 1 FROM capture WHERE run_id = ? AND account_id = ? LIMIT 1").get(runId, accountId);
    return Boolean(row);
  }

  #getPriorSucceededAccountsForSlot(scheduleId: string, slot: string): Set<AccountId> {
    const rows = this.#db
      .prepare(
        `SELECT DISTINCT c.account_id
           FROM capture c
           JOIN run r ON r.id = c.run_id
          WHERE r.schedule_id = ?
            AND r.slot = ?
            AND c.status = 'ok'`,
      )
      .all(scheduleId, slot) as { readonly account_id: number }[];
    return new Set(rows.map((r) => r.account_id));
  }

  #getPriorRetryFailureMetadata(
    scheduleId: string,
    slot: string,
  ): {
    readonly forceRerunAllSources: boolean;
    readonly failedSourceIds: ReadonlySet<number>;
    readonly unpersistedFailedAccountHashes: ReadonlyMap<number, ReadonlySet<string>>;
    readonly unpersistedFailedAccountCounts: ReadonlyMap<number, number>;
    readonly unpersistedOverflowSources: ReadonlySet<number>;
    readonly slotOverflow: boolean;
  } {
    const rows = this.#db
      .prepare(
        `SELECT id, state, error_json
           FROM run
          WHERE schedule_id = ?
            AND slot = ?
            AND state IN ('failed', 'abandoned')
          ORDER BY attempt DESC`,
      )
      .all(scheduleId, slot) as { readonly id: number; readonly state: string; readonly error_json: string | null }[];

    const failedSourceIds = new Set<number>();
    const unpersistedFailedAccountHashes = new Map<number, Set<string>>();
    const unpersistedFailedAccountCounts = new Map<number, number>();
    const unpersistedOverflowSources = new Set<number>();
    let slotOverflow = false;
    if (rows.length === 0) {
      return {
        forceRerunAllSources: false,
        failedSourceIds,
        unpersistedFailedAccountHashes,
        unpersistedFailedAccountCounts,
        unpersistedOverflowSources,
        slotOverflow,
      };
    }

    const latest = rows[0];
    let forceRerunAllSources = !latest || latest.state === "abandoned";

    const loadUnpersistedSetting = (
      runId: RunId,
      targetFailed: Set<number>,
      targetHashes: Map<number, Set<string>>,
      targetCounts: Map<number, number>,
      targetOverflow: Set<number>,
    ): { readonly loadedAny: boolean; readonly slotOverflow: boolean } => {
      try {
        const raw = this.#repo.getSetting(retryUnpersistedSettingKey(runId));
        return parseUnpersistedRetryRecords(raw, targetFailed, targetHashes, targetCounts, targetOverflow);
      } catch {
        return { loadedAny: false, slotOverflow: false };
      }
    };

    const extractFromErrorJson = (
      rawJson: string | null,
      targetFailed: Set<number>,
      targetHashes: Map<number, Set<string>>,
      targetCounts: Map<number, number>,
      targetOverflow: Set<number>,
    ): {
      readonly found: boolean;
      readonly redacted: boolean;
      readonly retryCauseRedacted: boolean;
      readonly slotOverflow: boolean;
    } => {
      if (!rawJson) return { found: false, redacted: false, retryCauseRedacted: false, slotOverflow: false };
      try {
        type ErrorNode = { readonly message?: unknown; readonly cause?: ErrorNode };
        let node: ErrorNode | undefined = JSON.parse(rawJson) as ErrorNode;
        let found = false;
        let redacted = false;
        let retryCauseRedacted = false;
        let nodeSlotOverflow = false;
        let depth = 0;
        while (node && depth < 8) {
          if (typeof node.message === "string") {
            const r = parseRetryFailureText(node.message, targetFailed, targetHashes, targetCounts, targetOverflow);
            found = found || r.foundMarker;
            redacted = redacted || r.redactedMarker;
            nodeSlotOverflow = nodeSlotOverflow || r.slotOverflow;
            if (depth >= 1 && node.message.includes("[redacted]")) {
              retryCauseRedacted = true;
            }
          }
          node = node.cause;
          depth += 1;
        }
        return { found, redacted, retryCauseRedacted, slotOverflow: nodeSlotOverflow };
      } catch {
        return { found: false, redacted: false, retryCauseRedacted: false, slotOverflow: false };
      }
    };

    if (latest && latest.state === "failed") {
      // Merge unbounded exact non-PII retry metadata from `setting` AND structured retry metadata from `error_json`.
      const loadedSetting = loadUnpersistedSetting(
        latest.id,
        failedSourceIds,
        unpersistedFailedAccountHashes,
        unpersistedFailedAccountCounts,
        unpersistedOverflowSources,
      );
      const latestParsed = extractFromErrorJson(
        latest.error_json,
        failedSourceIds,
        unpersistedFailedAccountHashes,
        unpersistedFailedAccountCounts,
        unpersistedOverflowSources,
      );
      const unrecoverableRedaction = !loadedSetting.loadedAny && (latestParsed.redacted || latestParsed.retryCauseRedacted);
      if (loadedSetting.slotOverflow || latestParsed.slotOverflow || unrecoverableRedaction) {
        slotOverflow = true;
      }
      if (latestParsed.redacted || latestParsed.retryCauseRedacted || (!latestParsed.found && !loadedSetting.loadedAny)) {
        forceRerunAllSources = true;
      }
    } else if (latest) {
      // Latest prior attempt was abandoned (e.g. crashed mid-flight OR `setting` persisted but `finishRun()` failed).
      // Load `latest`'s own `setting` first so fingerprints written before `finishRun()` failed are enforced;
      // if `latest` had no `setting`, fall back to the most recent prior `failed` or `abandoned` run that did.
      const loadedLatestSetting = loadUnpersistedSetting(
        latest.id,
        failedSourceIds,
        unpersistedFailedAccountHashes,
        unpersistedFailedAccountCounts,
        unpersistedOverflowSources,
      );
      if (loadedLatestSetting.slotOverflow) {
        slotOverflow = true;
      }
      if (!loadedLatestSetting.loadedAny) {
        for (const prev of rows.slice(1)) {
          const loadedPrevSetting = loadUnpersistedSetting(
            prev.id,
            failedSourceIds,
            unpersistedFailedAccountHashes,
            unpersistedFailedAccountCounts,
            unpersistedOverflowSources,
          );
          const parsedPrevError =
            prev.state === "failed"
              ? extractFromErrorJson(
                  prev.error_json,
                  failedSourceIds,
                  unpersistedFailedAccountHashes,
                  unpersistedFailedAccountCounts,
                  unpersistedOverflowSources,
                )
              : { found: false, redacted: false, retryCauseRedacted: false, slotOverflow: false };
          const prevUnrecoverableRedaction =
            !loadedPrevSetting.loadedAny && (parsedPrevError.redacted || parsedPrevError.retryCauseRedacted);
          if (loadedPrevSetting.slotOverflow || parsedPrevError.slotOverflow || prevUnrecoverableRedaction) {
            slotOverflow = true;
          }
          if (loadedPrevSetting.loadedAny || parsedPrevError.found || parsedPrevError.retryCauseRedacted) {
            break;
          }
        }
      }
    }

    // Overflow is a monotone fail-closed property of the slot: once any earlier failed/abandoned attempt
    // lost unpersisted account fingerprints (overflowSourceIds, slotOverflow, or redacted retryCause without setting),
    // ALWAYS propagate it across subsequent abandoned/failed runs so a later attempt can never drop prior overflow.
    for (const row of rows.slice(1)) {
      const dummyFailed = new Set<number>();
      const dummyHashes = new Map<number, Set<string>>();
      const dummyCounts = new Map<number, number>();
      const rowOverflow = new Set<number>();
      const s = loadUnpersistedSetting(row.id, dummyFailed, dummyHashes, dummyCounts, rowOverflow);
      const e =
        row.state === "failed"
          ? extractFromErrorJson(row.error_json, dummyFailed, dummyHashes, dummyCounts, rowOverflow)
          : { found: false, redacted: false, retryCauseRedacted: false, slotOverflow: false };
      for (const srcId of rowOverflow) {
        failedSourceIds.add(srcId);
        unpersistedOverflowSources.add(srcId);
      }
      if (s.slotOverflow || e.slotOverflow || (!s.loadedAny && (e.redacted || e.retryCauseRedacted))) {
        slotOverflow = true;
      }
    }

    if (slotOverflow) {
      forceRerunAllSources = true;
    }

    return {
      forceRerunAllSources,
      failedSourceIds,
      unpersistedFailedAccountHashes,
      unpersistedFailedAccountCounts,
      unpersistedOverflowSources,
      slotOverflow,
    };
  }

  #ensureAccount(connectorId: number, acc: ConnectorAccountHoldings, createdAt: Instant): AccountId {
    const existing = this.#db
      .prepare("SELECT id FROM account WHERE connector_id = ? AND external_key = ?")
      .get(connectorId, acc.externalKey) as { readonly id: number } | undefined;
    if (existing) {
      return existing.id;
    }
    const inserted = this.#repo.insertAccount({
      source: { kind: "connector", connectorId, externalKey: acc.externalKey },
      label: acc.label,
      institution: acc.institution ?? null,
      maskedNumber: acc.maskedNumber ?? null,
      createdAt,
    });
    return inserted.id;
  }

  #ensureInstrument(params: {
    readonly class: InstrumentClass;
    readonly symbol: string;
    readonly venue: string;
    readonly market: Market;
    readonly currency: Currency;
    readonly name: string;
  }): InstrumentId {
    const venue = params.class === "cash" ? "" : params.venue;
    const existing = this.#db
      .prepare("SELECT id FROM instrument WHERE class = ? AND symbol = ? AND venue = ?")
      .get(params.class, params.symbol, venue) as { readonly id: number } | undefined;
    if (existing) {
      return existing.id;
    }
    const inserted = this.#repo.insertInstrument({
      class: params.class,
      symbol: params.symbol,
      venue,
      market: params.market,
      currency: params.currency,
      name: params.name,
    });
    return inserted.id;
  }

  #ensureAliasAndBinding(params: {
    readonly connectorId: number;
    readonly rawKey: string;
    readonly rawName: string | null;
    readonly instrumentId: InstrumentId;
    readonly recordedAt: Instant;
  }): number {
    const scopeRef = String(params.connectorId);
    let aliasRow = this.#db
      .prepare("SELECT id FROM alias WHERE scope_kind = 'connector' AND scope_ref = ? AND raw_key = ?")
      .get(scopeRef, params.rawKey) as { readonly id: number } | undefined;

    if (!aliasRow) {
      const inserted = this.#repo.insertAlias({
        scope: { kind: "connector", ref: scopeRef },
        rawKey: params.rawKey,
        rawName: params.rawName !== null ? asUntrusted(params.rawName) : null,
      });
      aliasRow = { id: inserted.id };
    }

    const latestBinding = this.#db
      .prepare("SELECT instrument_id FROM alias_binding WHERE alias_id = ? ORDER BY recorded_at DESC LIMIT 1")
      .get(aliasRow.id) as { readonly instrument_id: number | null } | undefined;

    if (!latestBinding || latestBinding.instrument_id !== params.instrumentId) {
      this.#repo.insertAliasBinding({
        aliasId: aliasRow.id,
        recordedAt: params.recordedAt,
        instrumentId: params.instrumentId,
        by: { kind: "connector", connectorId: params.connectorId },
      });
    }

    return aliasRow.id;
  }

  /**
   * Merges active effective non-zero holdings (including per-bucket carried-forward positions from
   * partial/failed captures and manual/screenshot accounts) across ALL non-hidden ledger accounts
   * via `holdingsAt` into price & corporate-action targets (C3 / §8-O).
   */
  #collectLedgerTrackedInstruments(
    trackedQuoteRequests: Map<InstrumentId, PriceQuoteRequest>,
    nonUsdCurrencies: Set<Currency>,
  ): void {
    const nowIso = this.#clock.now();
    const hidden = resolveHiddenAccountsAt(this.#db, nowIso);
    const view = holdingsAt(this.#db, {
      cutoff: nowIso,
      knownAt: nowIso,
      mode: "now",
      policy: {
        staleRule: "market-calendar",
        manualMaxAgeDays: 3650,
        captureMaxAgeHours: 87_600,
        hidden,
        display: "USD" as Currency,
        dayTz: "UTC",
      },
    });

    const venueStmt = this.#db.prepare("SELECT venue FROM instrument WHERE id = ?");

    for (const pos of view.positions) {
      if (!isNonZeroDecimal(pos.qty)) continue;
      if (pos.currency !== null && pos.currency !== "USD") {
        nonUsdCurrencies.add(pos.currency);
      }
      if (
        pos.instrumentId === null ||
        pos.instrumentClass === null ||
        pos.instrumentClass === "cash" ||
        pos.symbol === null ||
        pos.market === null ||
        pos.currency === null
      ) {
        continue;
      }
      if (!trackedQuoteRequests.has(pos.instrumentId)) {
        const instRow = venueStmt.get(pos.instrumentId) as { readonly venue: string } | undefined;
        const venue = instRow?.venue ?? "";
        if (isBrokerReportedSummaryInstrument(pos.instrumentClass, venue)) {
          continue;
        }
        trackedQuoteRequests.set(pos.instrumentId, {
          instrumentId: pos.instrumentId,
          symbol: pos.symbol,
          market: pos.market,
          currency: pos.currency,
          instrumentClass: pos.instrumentClass,
          ...(venue.length > 0 ? { venue } : {}),
        });
      }
    }
  }

  async #executeRun(ctx: ActiveRunContext, signal?: AbortSignal): Promise<SyncRunResult> {
    const captures: CaptureRecord[] = [];
    const corporateActions: CorporateActionRecord[] = [];
    const fundamentals: FundamentalPointRecord[] = [];
    const trackedQuoteRequests = new Map<InstrumentId, PriceQuoteRequest>();
    const nonUsdCurrencies = new Set<Currency>();
    const capturedAccountIds = new Set<AccountId>();
    const failedSourceDetails: string[] = [];
    const failedHoldingsSourceIds = new Set<number>();
    const unpersistedBySource = new Map<number, UnpersistedSourceRetryRecord>();

    let succeededSources = 0;
    let partialSources = 0;
    let failedSources = 0;
    let priceResult: PriceRoutingResult | null = null;
    let finalized = false;
    let finishAttempted = false;
    const threadRunKey = makeRunRegistryKey(this.#dbKey, this.#ownerPid, this.#ownerThreadId, this.#bootId, ctx.runId);

    const emitBase = (
      connector: ReadOnlyConnector,
      capability: SyncProgressEvent["capability"],
      status: SyncSourceStatus,
      message: string,
      extra?: Partial<Pick<SyncProgressEvent, "remediation" | "error" | "detail">>,
    ) => {
      this.#emitProgress(ctx, {
        runId: ctx.runId,
        triggerKind: ctx.triggerKind,
        slot: ctx.slot,
        backfill: ctx.backfill,
        connectorId: connector.id,
        connectorKind: connector.kind,
        connectorName: connector.name,
        capability,
        status,
        timestamp: this.#clock.now(),
        message,
        ...extra,
      });
    };

    try {
      const holdingsSources = this.#sources.filter((s) => typeof s.connector.fetchHoldings === "function");
      const priceSources = [...this.#sources]
        .filter((s) => typeof s.connector.fetchPrices === "function")
        .sort((a, b) => (a.pricePriority ?? 100) - (b.pricePriority ?? 100));
      const corporateActionSources = this.#sources.filter(
        (s) => s.fetchCorporateActions !== false && typeof s.connector.fetchCorporateActions === "function",
      );
      const fundamentalSources = this.#sources.filter(
        (s) => s.fetchFundamentals !== false && typeof s.connector.fetchFundamentals === "function",
      );

      for (const src of holdingsSources) {
        emitBase(src.connector, "holdings", "waiting", `${src.connector.name} 等待拉取持仓`);
      }
      for (const src of priceSources) {
        emitBase(src.connector, "prices", "waiting", `${src.connector.name} 等待拉取行情`);
      }

      // On retry attempts (attempt > 1) of a scheduled slot, skip accounts that already succeeded in earlier attempts (§7),
      // while NEVER skipping any source that previously recorded failures or unpersisted failed accounts (e.g. INSERT account failure).
      const isScheduledRetry = ctx.scheduleId !== null && ctx.slot !== null && ctx.attempt > 1;
      const priorOkAccountIds: Set<AccountId> =
        isScheduledRetry && ctx.scheduleId !== null && ctx.slot !== null
          ? this.#getPriorSucceededAccountsForSlot(ctx.scheduleId, ctx.slot)
          : new Set<AccountId>();
      const priorRetryMeta =
        isScheduledRetry && ctx.scheduleId !== null && ctx.slot !== null
          ? this.#getPriorRetryFailureMetadata(ctx.scheduleId, ctx.slot)
          : {
              forceRerunAllSources: false,
              failedSourceIds: new Set<number>() as ReadonlySet<number>,
              unpersistedFailedAccountHashes: new Map<number, ReadonlySet<string>>() as ReadonlyMap<number, ReadonlySet<string>>,
              unpersistedFailedAccountCounts: new Map<number, number>() as ReadonlyMap<number, number>,
              unpersistedOverflowSources: new Set<number>() as ReadonlySet<number>,
              slotOverflow: false,
            };
      const propagatedOverflowSources = new Set<number>();

      // 1. Fetch holdings from every holdings-capable connector independently (per-source + per-account isolation)
      for (const src of holdingsSources) {
        const connector = src.connector;
        if (!connector.fetchHoldings) continue;

        const knownAccounts = this.#db
          .prepare("SELECT id FROM account WHERE connector_id = ? ORDER BY id ASC")
          .all(connector.id) as { readonly id: number }[];
        const knownAccountIdsBeforeFetch = new Set<AccountId>(knownAccounts.map((acc) => acc.id));
        const priorUnpersistedHashes = priorRetryMeta.unpersistedFailedAccountHashes.get(connector.id);
        const priorUnpersistedTotal = Math.max(
          priorRetryMeta.unpersistedFailedAccountCounts.get(connector.id) ?? 0,
          priorUnpersistedHashes?.size ?? 0,
        );
        const priorUnpersistedOverflow =
          priorRetryMeta.slotOverflow || priorRetryMeta.unpersistedOverflowSources.has(connector.id);
        const mustRetrySource =
          priorRetryMeta.forceRerunAllSources ||
          priorRetryMeta.failedSourceIds.has(connector.id) ||
          priorUnpersistedTotal > 0 ||
          priorUnpersistedOverflow;

        if (
          !mustRetrySource &&
          priorOkAccountIds.size > 0 &&
          knownAccounts.length > 0 &&
          knownAccounts.every((acc) => priorOkAccountIds.has(acc.id))
        ) {
          succeededSources += 1;
          emitBase(connector, "holdings", "succeeded", `${connector.name} 前序尝试已成功，跳过重复拉取`, {
            detail: { accountCount: knownAccounts.length },
          });
          continue;
        }

        emitBase(connector, "holdings", "fetching", `正在从 ${connector.name} 拉取持仓`);

        // On retry attempts (attempt > 1) of a scheduled slot, track all known accounts that still need
        // a successful capture so an omitted account in the retry response is never mistaken as recovered.
        const pendingAccountIds = new Set<AccountId>(
          isScheduledRetry ? knownAccounts.map((acc) => acc.id).filter((id) => !priorOkAccountIds.has(id)) : [],
        );

        try {
          const result = await connector.fetchHoldings(signal);
          let sourceHasPartial = false;
          let sourceHasFailed = false;
          let sourceHasOk = false;
          const remainingPriorUnpersistedHashes = new Set<string>(priorUnpersistedHashes ?? []);
          const sourceUnpersistedFailedHashes = new Set<string>();
          let newlyPersistedAccountCount = 0;
          let totalLines = 0;
          const missingBuckets: string[] = [];
          let firstError: SafeError | undefined;
          const seenAccountIdsInSource = new Set<AccountId>();

          for (const acc of result.accounts) {
            let accountId: AccountId | null = null;
            const accExtHash = hashExternalAccountKey(connector.id, acc.externalKey);
            try {
              const recordedAt = this.#clock.now();
              const accountCreatedAt = acc.asOf.localeCompare(recordedAt) < 0 ? acc.asOf : recordedAt;
              accountId = this.#ensureAccount(connector.id, acc, accountCreatedAt);
              if (!knownAccountIdsBeforeFetch.has(accountId)) {
                knownAccountIdsBeforeFetch.add(accountId);
                newlyPersistedAccountCount += 1;
              }
              pendingAccountIds.delete(accountId);
              remainingPriorUnpersistedHashes.delete(accExtHash);

              // Skip account if it already succeeded in an earlier attempt of this scheduled slot.
              if (priorOkAccountIds.has(accountId)) {
                sourceHasOk = true;
                continue;
              }

              // Gracefully deduplicate duplicate accountId entries from a single connector response (C12).
              if (seenAccountIdsInSource.has(accountId) || this.#hasCaptureForRunAccount(ctx.runId, accountId)) {
                sourceHasPartial = true;
                const dupErr = redactAndSanitizeError(
                  "duplicate-account-response",
                  `${connector.name} 返回重复账户数据，已自动去重`,
                  this.#redactor,
                );
                firstError ??= dupErr;
                failedSourceDetails.push(`${connector.kind}:duplicate-account`);
                continue;
              }
              seenAccountIdsInSource.add(accountId);

              if (acc.status === "failed") {
                sourceHasFailed = true;
                const errObj = acc.error
                  ? this.#redactor.redactSafeError(acc.error)
                  : redactAndSanitizeError("capture-failed", `${connector.name} 账户拉取失败`, this.#redactor);
                firstError ??= errObj;
                failedSourceDetails.push(`${connector.kind}:${errObj.code}`);
                const cap = this.#repo.insertCapture({
                  accountId,
                  asOf: acc.asOf,
                  recordedAt,
                  slot: ctx.slot,
                  sourceAsOf: null,
                  origin: { kind: "run", runId: ctx.runId },
                  outcome: { status: "failed", error: errObj },
                });
                capturedAccountIds.add(accountId);
                captures.push(cap);
                continue;
              }

              const lines: NewPositionLine[] = [];
              const parPricePoints: { readonly instrumentId: InstrumentId; readonly asOf: Instant; readonly price: Money }[] = [];
              for (const line of acc.lines) {
                const venue = line.venue ?? "";
                const instrumentId = this.#ensureInstrument({
                  class: line.instrumentClass,
                  symbol: line.symbol,
                  venue,
                  market: line.market,
                  currency: line.currency,
                  name: line.rawName ?? line.symbol,
                });

                if (line.currency !== "USD") {
                  nonUsdCurrencies.add(line.currency);
                }

                const isBrokerSummary = isBrokerReportedSummaryInstrument(line.instrumentClass, venue);
                if (isBrokerSummary) {
                  if (line.reportedPrice && line.reportedPrice.currency === line.currency) {
                    parPricePoints.push({
                      instrumentId,
                      asOf: acc.sourceAsOf ?? acc.asOf,
                      price: line.reportedPrice,
                    });
                  }
                } else if (line.instrumentClass !== "cash") {
                  trackedQuoteRequests.set(instrumentId, {
                    instrumentId,
                    symbol: line.symbol,
                    market: line.market,
                    currency: line.currency,
                    instrumentClass: line.instrumentClass,
                    ...(line.venue !== undefined ? { venue: line.venue } : {}),
                  });
                }

                const aliasId = this.#ensureAliasAndBinding({
                  connectorId: connector.id,
                  rawKey: line.rawKey,
                  rawName: line.rawName ?? null,
                  instrumentId,
                  recordedAt,
                });

                lines.push({
                  aliasId,
                  bucket: line.bucket,
                  qty: line.qty,
                  availableQty: line.availableQty ?? null,
                  costBasis: line.costBasis ?? null,
                  reportedPrice: line.reportedPrice ?? null,
                  reportedValue: line.reportedValue ?? null,
                });
              }

              totalLines += lines.length;

              if (acc.status === "partial" && acc.missing && acc.missing.length > 0) {
                sourceHasPartial = true;
                for (const m of acc.missing) {
                  missingBuckets.push(m.bucket);
                  const redactedErr = this.#redactor.redactSafeError(m.error);
                  firstError ??= redactedErr;
                  failedSourceDetails.push(`${connector.kind}:bucket-${m.bucket}-${redactedErr.code}`);
                }
                const cap = this.#repo.insertCapture({
                  accountId,
                  asOf: acc.asOf,
                  recordedAt,
                  slot: ctx.slot,
                  sourceAsOf: acc.sourceAsOf,
                  origin: { kind: "run", runId: ctx.runId },
                  outcome: {
                    status: "partial",
                    lines,
                    reportedTotal: acc.reportedTotal ?? null,
                    missing: acc.missing.map((m) => ({
                      bucket: m.bucket,
                      error: this.#redactor.redactSafeError(m.error),
                    })),
                  },
                });
                capturedAccountIds.add(accountId);
                captures.push(cap);
              } else {
                sourceHasOk = true;
                const cap = this.#repo.insertCapture({
                  accountId,
                  asOf: acc.asOf,
                  recordedAt,
                  slot: ctx.slot,
                  sourceAsOf: acc.sourceAsOf,
                  origin: { kind: "run", runId: ctx.runId },
                  outcome: {
                    status: "ok",
                    lines,
                    reportedTotal: acc.reportedTotal ?? null,
                  },
                });
                capturedAccountIds.add(accountId);
                captures.push(cap);
              }

              // Record par price points for broker-reported summary funds so cross-day carried-forward valuation
              // never drops to unpriced ($0) before the next capture arrives.
              for (const par of parPricePoints) {
                const existing = this.#db
                  .prepare(
                    "SELECT 1 FROM price_point WHERE instrument_id = ? AND as_of = ? AND connector_id = ? AND recorded_at = ?",
                  )
                  .get(par.instrumentId, par.asOf, connector.id, recordedAt);
                if (!existing) {
                  this.#repo.insertPricePoint({
                    instrumentId: par.instrumentId,
                    asOf: par.asOf,
                    connectorId: connector.id,
                    recordedAt,
                    price: par.price,
                  });
                }
              }
            } catch (accountError) {
              sourceHasFailed = true;
              const safeAccErr = extractSafeError(accountError, this.#redactor);
              firstError ??= safeAccErr;
              failedSourceDetails.push(`${connector.kind}:${safeAccErr.code}`);
              if (accountId === null) {
                // Account itself failed before INSERT into `account` table; track its exact hashed externalKey
                // so retries MUST recover this specific account rather than accepting a different new account.
                sourceUnpersistedFailedHashes.add(accExtHash);
              }

              // Fallback failed capture ONLY if this account has NOT yet written a capture in this run (C12).
              // Isolated in its own try/catch so persistent write errors on one account NEVER abort sibling accounts or later sources.
              if (accountId !== null) {
                try {
                  if (!capturedAccountIds.has(accountId) && !this.#hasCaptureForRunAccount(ctx.runId, accountId)) {
                    const nowAt = this.#clock.now();
                    const failedCap = this.#repo.insertCapture({
                      accountId,
                      asOf: nowAt,
                      recordedAt: nowAt,
                      slot: ctx.slot,
                      sourceAsOf: null,
                      origin: { kind: "run", runId: ctx.runId },
                      outcome: { status: "failed", error: safeAccErr },
                    });
                    capturedAccountIds.add(accountId);
                    captures.push(failedCap);
                  }
                } catch (fallbackError) {
                  const safeFallbackErr = extractSafeError(fallbackError, this.#redactor);
                  failedSourceDetails.push(`${connector.kind}:fallback-capture-${safeFallbackErr.code}`);
                }
              }
            }
          }

          // If any specific unpersisted failed account from a prior attempt (e.g. account B whose INSERT account failed)
          // was still omitted in this retry response (even if a different new account C succeeded), OR if fewer total
          // new accounts were persisted than the prior unpersisted total (e.g. 25 failed, only 20 recovered), keep
          // the source marked failed and carry remaining hashes & shortfall forward so the slot is NEVER sealed succeeded.
          const countShortfall = Math.max(0, priorUnpersistedTotal - newlyPersistedAccountCount);
          const remainingUnpersistedTotal = Math.max(
            sourceUnpersistedFailedHashes.size,
            remainingPriorUnpersistedHashes.size,
            countShortfall,
          );
          if (remainingPriorUnpersistedHashes.size > 0 || countShortfall > 0 || priorUnpersistedOverflow) {
            for (const missingHash of remainingPriorUnpersistedHashes) {
              sourceUnpersistedFailedHashes.add(missingHash);
            }
            if (priorUnpersistedOverflow) {
              propagatedOverflowSources.add(connector.id);
            }
            if (!sourceHasFailed) {
              sourceHasFailed = true;
              const omittedUnpersistedErr = redactAndSanitizeError(
                "missing-retry-account",
                priorUnpersistedOverflow
                  ? `${connector.name} 前序未入账账户指纹持久化受限，无法确认遗漏账户已全部补齐`
                  : `${connector.name} 重试响应仍缺少前序未入账账户`,
                this.#redactor,
              );
              firstError ??= omittedUnpersistedErr;
              failedSourceDetails.push(`${connector.kind}:missing-retry-account`);
            }
          }

          // Any pending retry account omitted from this connector's response MUST be recorded as failed
          // so the retry attempt accurately remains partial/failed and NEVER seals the slot as succeeded.
          for (const omittedAccountId of pendingAccountIds) {
            sourceHasFailed = true;
            const omittedErr = redactAndSanitizeError(
              "missing-retry-account",
              `${connector.name} 重试响应遗漏待补拉账户`,
              this.#redactor,
            );
            firstError ??= omittedErr;
            failedSourceDetails.push(`${connector.kind}:missing-retry-account`);
            try {
              if (!capturedAccountIds.has(omittedAccountId) && !this.#hasCaptureForRunAccount(ctx.runId, omittedAccountId)) {
                const recordedAt = this.#clock.now();
                const failedCap = this.#repo.insertCapture({
                  accountId: omittedAccountId,
                  asOf: recordedAt,
                  recordedAt,
                  slot: ctx.slot,
                  sourceAsOf: null,
                  origin: { kind: "run", runId: ctx.runId },
                  outcome: { status: "failed", error: omittedErr },
                });
                capturedAccountIds.add(omittedAccountId);
                captures.push(failedCap);
              }
            } catch (fallbackError) {
              const safeFallbackErr = extractSafeError(fallbackError, this.#redactor);
              failedSourceDetails.push(`${connector.kind}:fallback-capture-${safeFallbackErr.code}`);
            }
          }

          if (sourceHasFailed || sourceHasPartial) {
            failedHoldingsSourceIds.add(connector.id);
          }
          if (remainingUnpersistedTotal > 0 || sourceUnpersistedFailedHashes.size > 0) {
            unpersistedBySource.set(connector.id, {
              totalCount: Math.max(remainingUnpersistedTotal, sourceUnpersistedFailedHashes.size),
              hashes: sourceUnpersistedFailedHashes,
            });
          }

          if (sourceHasFailed && !sourceHasOk && !sourceHasPartial) {
            failedSources += 1;
            const errObj =
              firstError ?? redactAndSanitizeError("capture-failed", `${connector.name} 持仓拉取失败`, this.#redactor);
            const desc = describeConnectorError(errObj);
            emitBase(connector, "holdings", "failed", `${connector.name} 拉取失败：${desc.reason}`, {
              remediation: desc.remediation,
              error: errObj,
            });
          } else if (sourceHasPartial || sourceHasFailed) {
            partialSources += 1;
            const desc = firstError ? describeConnectorError(firstError) : null;
            emitBase(
              connector,
              "holdings",
              "partial",
              `${connector.name} 部分成功（缺失分桶：${missingBuckets.join("、") || "部分账户或重复账户"}）`,
              {
                ...(desc ? { remediation: desc.remediation } : {}),
                ...(firstError ? { error: firstError } : {}),
                detail: { accountCount: result.accounts.length, lineCount: totalLines, missingBuckets },
              },
            );
          } else {
            succeededSources += 1;
            emitBase(connector, "holdings", "succeeded", `${connector.name} 持仓拉取成功`, {
              detail: { accountCount: result.accounts.length, lineCount: totalLines },
            });
          }
        } catch (error) {
          failedSources += 1;
          failedHoldingsSourceIds.add(connector.id);
          if (priorUnpersistedOverflow) {
            propagatedOverflowSources.add(connector.id);
          }
          if (priorUnpersistedTotal > 0 || (priorUnpersistedHashes && priorUnpersistedHashes.size > 0)) {
            unpersistedBySource.set(connector.id, {
              totalCount: priorUnpersistedTotal,
              hashes: new Set(priorUnpersistedHashes ?? []),
            });
          }
          const safeError = extractSafeError(error, this.#redactor);
          const desc = describeConnectorError(safeError);
          failedSourceDetails.push(`${connector.kind}:${safeError.code}`);
          const recordedAt = this.#clock.now();

          // Write failed captures ONLY for known accounts of this connector that have NOT already written a capture
          // in this run AND did NOT already succeed in an earlier attempt of this slot (C12).
          // Each fallback write is isolated so a persistent write failure on one account never interrupts others.
          for (const accRow of knownAccounts) {
            if (priorOkAccountIds.has(accRow.id)) continue;
            try {
              if (capturedAccountIds.has(accRow.id) || this.#hasCaptureForRunAccount(ctx.runId, accRow.id)) continue;
              const cap = this.#repo.insertCapture({
                accountId: accRow.id,
                asOf: recordedAt,
                recordedAt,
                slot: ctx.slot,
                sourceAsOf: null,
                origin: { kind: "run", runId: ctx.runId },
                outcome: { status: "failed", error: safeError },
              });
              capturedAccountIds.add(accRow.id);
              captures.push(cap);
            } catch (fallbackError) {
              const safeFallbackErr = extractSafeError(fallbackError, this.#redactor);
              failedSourceDetails.push(`${connector.kind}:fallback-capture-${safeFallbackErr.code}`);
            }
          }

          emitBase(connector, "holdings", "failed", `${connector.name} 拉取失败：${desc.reason}`, {
            remediation: desc.remediation,
            error: safeError,
          });
        }
      }

      // 1b. Merge all non-hidden ledger accounts (including manual / screenshot accounts) into price & split targets (C3 / §8-O)
      this.#collectLedgerTrackedInstruments(trackedQuoteRequests, nonUsdCurrencies);

      // Ensure FX cash instruments exist for non-USD holdings so PriceSourceRouter can fetch FX rates into USD.
      for (const ccy of nonUsdCurrencies) {
        const market: Market = ccy === "HKD" ? "HK" : ccy === "CNY" ? "CN" : "OTHER";
        const fxInstrumentId = this.#ensureInstrument({
          class: "cash",
          symbol: ccy,
          venue: "",
          market,
          currency: ccy,
          name: `${ccy} Cash`,
        });
        trackedQuoteRequests.set(fxInstrumentId, {
          instrumentId: fxInstrumentId,
          symbol: ccy,
          market,
          currency: ccy,
          instrumentClass: "cash",
          venue: "",
        });
      }

      // 2. Fetch prices via PriceSourceRouter in priority order with automatic failover (C3)
      const allQuoteRequests = [...trackedQuoteRequests.values()];

      if (priceSources.length > 0 && allQuoteRequests.length > 0) {
        const router = new PriceSourceRouter({
          connectors: priceSources.map((s) => s.connector),
          repo: this.#repo,
          db: this.#db,
          redactor: this.#redactor,
          clock: this.#clock,
        });

        for (const src of priceSources) {
          emitBase(src.connector, "prices", "fetching", `正在准备从 ${src.connector.name} 拉取行情`);
        }

        priceResult = await router.fetchAndRecordPrices({
          runId: ctx.runId,
          requests: allQuoteRequests,
          ...(signal ? { signal } : {}),
          onSourceAttempt: (attempt) => {
            const connector = priceSources.find((s) => s.connector.id === attempt.connectorId)?.connector;
            if (!connector) return;
            if (attempt.status === "succeeded") {
              succeededSources += 1;
              emitBase(connector, "prices", "succeeded", `${connector.name} 行情拉取成功（${attempt.fetchedCount} 条）`, {
                detail: { quoteCount: attempt.fetchedCount },
              });
            } else if (attempt.status === "partial") {
              partialSources += 1;
              emitBase(
                connector,
                "prices",
                "partial",
                `${connector.name} 行情部分成功（${attempt.fetchedCount}/${attempt.requestedCount}）`,
                {
                  detail: { quoteCount: attempt.fetchedCount },
                },
              );
            } else {
              failedSources += 1;
              const errMsg = attempt.error ? describeConnectorError(attempt.error).reason : "行情拉取失败";
              emitBase(connector, "prices", "failed", `${connector.name} 行情拉取失败：${errMsg}`, {
                ...(attempt.remediation ? { remediation: attempt.remediation } : {}),
                ...(attempt.error ? { error: attempt.error } : {}),
              });
            }
          },
        });
      }

      // 3. Fetch corporate actions (§8-O) — includes both connector and manual/screenshot holdings
      const nonCashRequests = allQuoteRequests.filter((r) => r.instrumentClass !== "cash");
      for (const src of corporateActionSources) {
        const connector = src.connector;
        if (!connector.fetchCorporateActions || nonCashRequests.length === 0) continue;
        try {
          const actions = await connector.fetchCorporateActions(nonCashRequests, signal);
          const recordedAt = this.#clock.now();
          for (const action of actions) {
            const existing = this.#db
              .prepare(
                "SELECT id FROM corporate_action WHERE instrument_id = ? AND effective_date = ? AND kind = ? AND connector_id = ?",
              )
              .get(action.instrumentId, action.effectiveDate, action.kind, connector.id);
            if (existing) continue;
            const record = this.#repo.insertCorporateAction({
              instrumentId: action.instrumentId,
              effectiveDate: action.effectiveDate,
              recordedAt,
              kind: action.kind,
              ratioNum: action.ratioNum,
              ratioDen: action.ratioDen,
              connectorId: connector.id,
              note: action.note ?? null,
            });
            corporateActions.push(record);
          }
        } catch (error) {
          const safeError = extractSafeError(error, this.#redactor);
          const desc = describeConnectorError(safeError);
          emitBase(connector, "corporate-actions", "failed", `${connector.name} 公司行动拉取失败：${desc.reason}`, {
            remediation: desc.remediation,
            error: safeError,
          });
        }
      }

      // 4. Fetch fundamentals (Futu OpenD)
      for (const src of fundamentalSources) {
        const connector = src.connector;
        if (!connector.fetchFundamentals || nonCashRequests.length === 0) continue;
        try {
          const items = await connector.fetchFundamentals(nonCashRequests, signal);
          const recordedAt = this.#clock.now();
          for (const item of items) {
            const existing = this.#db
              .prepare(
                "SELECT 1 FROM fundamental_point WHERE instrument_id = ? AND metric = ? AND period = ? AND as_of = ? AND connector_id = ? AND recorded_at = ?",
              )
              .get(item.instrumentId, item.metric, item.period, item.asOf, connector.id, recordedAt);
            if (existing) continue;
            const record = this.#repo.insertFundamentalPoint({
              instrumentId: item.instrumentId,
              metric: item.metric,
              period: item.period,
              periodEnd: item.periodEnd,
              asOf: item.asOf,
              connectorId: connector.id,
              recordedAt,
              value: item.value,
              unit: item.unit,
            });
            fundamentals.push(record);
          }
        } catch (error) {
          const safeError = extractSafeError(error, this.#redactor);
          const desc = describeConnectorError(safeError);
          emitBase(connector, "fundamentals", "failed", `${connector.name} 财报指标拉取失败：${desc.reason}`, {
            remediation: desc.remediation,
            error: safeError,
          });
        }
      }

      if (priorRetryMeta.slotOverflow && !failedSourceDetails.includes("slot:retry-metadata-overflow")) {
        failedSourceDetails.push("slot:retry-metadata-overflow");
      }

      // 5. Finalize Run in ledger & dispatch summary notification payload
      const finishedAt = this.#clock.now();
      const hasUnresolvedPrices = Boolean(priceResult && priceResult.failedInstrumentIds.length > 0);
      const hasHoldingsFailureOrPartial = failedSourceDetails.length > 0;
      const allSourcesFailed = succeededSources === 0 && partialSources === 0 && (failedSources > 0 || hasUnresolvedPrices);
      const isPartial = !allSourcesFailed && (hasHoldingsFailureOrPartial || hasUnresolvedPrices);

      const logicalState: TerminalRunState | "partial" = allSourcesFailed ? "failed" : isPartial ? "partial" : "succeeded";

      // SQLite `run.state` CHECK allows `'succeeded' | 'failed' | 'abandoned' | 'missed'`.
      // A `partial` run persists `state = 'failed'` with sanitized failure details & retry metadata in `error_json` so the slot remains retryable (§7).
      const persistedRunState: TerminalRunState = logicalState === "succeeded" ? "succeeded" : "failed";
      const detailText = failedSourceDetails.length > 0 ? `（异常项：${[...new Set(failedSourceDetails)].join(", ")}）` : "";

      // Persist unbounded exact 128-bit non-PII fingerprints & overflow markers in `setting` (keyed by runId)
      // BEFORE finalizing the run so large-scale retries (120+ failed accounts or 48+ failing sources) never lose
      // metadata even if `finishRun()` later fails. If `setting` write fails AND `error_json` cannot fit every
      // source/count/hash losslessly, prepend `retryOverflow=y;` at byte 0 of Frame 0 so subsequent retries fail closed.
      let settingPersisted = true;
      if (logicalState !== "succeeded") {
        const serializedRetryMeta = serializeUnpersistedRetryRecords({
          failedSourceIds: failedHoldingsSourceIds,
          unpersistedBySource,
          overflowSourceIds: propagatedOverflowSources,
          slotOverflow: priorRetryMeta.slotOverflow,
        });
        if (serializedRetryMeta !== null) {
          const settingKey = retryUnpersistedSettingKey(ctx.runId);
          // V11 redaction gate: never persist raw key/value bytes that match any registered secret.
          if (
            this.#redactor.redactText(settingKey) !== settingKey ||
            this.#redactor.redactText(serializedRetryMeta) !== serializedRetryMeta
          ) {
            settingPersisted = false;
          } else {
            try {
              this.#repo.setSetting(settingKey, serializedRetryMeta);
              // Read-back verification catches silent write suppression (e.g. SQLite RAISE(IGNORE) triggers).
              if (this.#repo.getSetting(settingKey) !== serializedRetryMeta) {
                settingPersisted = false;
              }
            } catch {
              settingPersisted = false;
            }
          }
        }
      }

      const initialEncoded = encodeRetryFailureCause(
        failedHoldingsSourceIds,
        unpersistedBySource,
        propagatedOverflowSources,
        false,
        priorRetryMeta.slotOverflow,
      );
      const effectiveOverflowSources = new Set<number>(propagatedOverflowSources);
      if (!settingPersisted) {
        for (const srcId of initialEncoded.overflowSourceIds) {
          effectiveOverflowSources.add(srcId);
        }
      }
      let effectiveSlotOverflow =
        priorRetryMeta.slotOverflow ||
        (!settingPersisted && (initialEncoded.firstFrameTruncated || initialEncoded.overflowSourceIds.size > 0));

      let retryEncoded = initialEncoded;
      if (effectiveOverflowSources.size > 0 || effectiveSlotOverflow) {
        retryEncoded = encodeRetryFailureCause(
          failedHoldingsSourceIds,
          unpersistedBySource,
          effectiveOverflowSources,
          effectiveOverflowSources.size > 0,
          effectiveSlotOverflow,
        );
        if (!effectiveSlotOverflow && retryEncoded.firstFrameTruncated) {
          effectiveSlotOverflow = true;
          retryEncoded = encodeRetryFailureCause(
            failedHoldingsSourceIds,
            unpersistedBySource,
            effectiveOverflowSources,
            effectiveOverflowSources.size > 0,
            true,
          );
        }
      }
      const retryCause = retryEncoded.cause;

      const persistedError =
        logicalState === "succeeded"
          ? null
          : redactAndSanitizeError(
              logicalState === "partial" ? "sync-partial-failure" : "connector-error",
              logicalState === "partial"
                ? `本次同步部分数据源失败或部分成功${detailText}`
                : `本次同步全部数据源均失败${detailText}`,
              this.#redactor,
              retryCause,
            );

      finishAttempted = true;
      const finishOutcome = this.#tryFinishRunWithRetry({
        id: ctx.runId,
        state: persistedRunState,
        endedAt: finishedAt,
        error: persistedError,
      });
      finalized = finishOutcome.persisted;

      const reportedState: TerminalRunState | "partial" = finishOutcome.persisted ? logicalState : "failed";
      const baseSummary = buildSummaryText(succeededSources, partialSources, failedSources);
      const summaryText = finishOutcome.persisted ? baseSummary : `${baseSummary}（终态落库失败）`;

      const notification = this.#dispatchNotification({
        runId: ctx.runId,
        triggerKind: ctx.triggerKind,
        slot: ctx.slot,
        backfill: ctx.backfill,
        state: reportedState,
        succeeded: succeededSources,
        partial: partialSources,
        failed: finishOutcome.persisted ? failedSources : Math.max(failedSources, 1),
        summaryText,
        finishedAt,
        ...(!finishOutcome.persisted ? { persistenceError: finishOutcome.error } : {}),
      });

      return {
        runId: ctx.runId,
        triggerKind: ctx.triggerKind,
        slot: ctx.slot,
        attempt: ctx.attempt,
        backfill: ctx.backfill,
        reused: false,
        skipped: false,
        state: reportedState,
        runPersisted: finishOutcome.persisted,
        ...(!finishOutcome.persisted ? { persistenceError: finishOutcome.error } : {}),
        captures,
        priceResult,
        corporateActions,
        fundamentals,
        events: [...ctx.events],
        notification,
      };
    } catch (unexpectedError) {
      const finishedAt = this.#clock.now();
      const safeError = extractSafeError(unexpectedError, this.#redactor);
      const effectiveState: TerminalRunState | "partial" = succeededSources > 0 || partialSources > 0 ? "partial" : "failed";

      let persistenceError: SafeError | undefined;
      if (!finalized) {
        finishAttempted = true;
        const finishOutcome = this.#tryFinishRunWithRetry({
          id: ctx.runId,
          state: "failed",
          endedAt: finishedAt,
          error: safeError,
        });
        finalized = finishOutcome.persisted;
        if (!finishOutcome.persisted) {
          persistenceError = finishOutcome.error;
        }
      }

      const reportedState: TerminalRunState | "partial" = finalized ? effectiveState : "failed";
      const baseSummary = buildSummaryText(succeededSources, partialSources, Math.max(failedSources, 1));
      const summaryText = finalized ? baseSummary : `${baseSummary}（终态落库失败）`;

      const notification = this.#dispatchNotification({
        runId: ctx.runId,
        triggerKind: ctx.triggerKind,
        slot: ctx.slot,
        backfill: ctx.backfill,
        state: reportedState,
        succeeded: succeededSources,
        partial: partialSources,
        failed: Math.max(failedSources, 1),
        summaryText,
        finishedAt,
        ...(persistenceError ? { persistenceError } : {}),
      });

      return {
        runId: ctx.runId,
        triggerKind: ctx.triggerKind,
        slot: ctx.slot,
        attempt: ctx.attempt,
        backfill: ctx.backfill,
        reused: false,
        skipped: false,
        state: reportedState,
        runPersisted: finalized,
        ...(persistenceError ? { persistenceError } : {}),
        captures,
        priceResult,
        corporateActions,
        fundamentals,
        events: [...ctx.events],
        notification,
      };
    } finally {
      if (!finalized && !finishAttempted) {
        const cleanupOutcome = this.#tryFinishRunWithRetry({
          id: ctx.runId,
          state: "failed",
          endedAt: this.#clock.now(),
          error: redactAndSanitizeError("internal-error", "同步任务异常终止", this.#redactor),
        });
        finalized = cleanupOutcome.persisted;
      }
      if (this.#activeRuns.get(ctx.runKey) === ctx) {
        this.#activeRuns.delete(ctx.runKey);
      }
      this.#activeRunIds.delete(ctx.runId);
      // Always deregister this run on exit (even if finishRun failed) so subsequent recovery can abandon it.
      deregisterActiveRun(threadRunKey);
    }
  }
}
