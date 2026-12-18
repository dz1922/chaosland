import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { asUntrusted, type Currency, type Instant, instantFromDate, isDecimal, type SafeError } from "@chaosland/kernel";
import {
  type AccountId,
  assertValidTimeZone,
  type CaptureRecord,
  type CorporateActionRecord,
  type FundamentalPointRecord,
  type InstrumentClass,
  type InstrumentId,
  instantToLocalDate,
  type LedgerRepository,
  type Market,
  type NewPositionLine,
  parseCalendarDate,
  type RunId,
  type RunTriggerKind,
  type TerminalRunState,
} from "@chaosland/ledger";
import { describeConnectorError, isNonZeroDecimal, redactAndSanitizeError } from "./adapters/shared.js";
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
  /** OS process ID recorded alongside `bootId` in `run.boot_id` for multi-instance crash recovery. Default: `process.pid`. */
  readonly ownerPid?: number;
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

function encodeRunOwner(ownerPid: number, bootId: string): string {
  return `pid:${ownerPid}:${bootId}`;
}

function parseRunOwner(raw: string | null): { readonly pid: number | null; readonly bootId: string | null } {
  if (raw === null) return { pid: null, bootId: null };
  const match = /^pid:(\d+):(.+)$/.exec(raw);
  if (!match) {
    return { pid: null, bootId: raw };
  }
  return { pid: Number(match[1]), bootId: match[2] as string };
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
  readonly #ownerTag: string;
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
    this.#ownerTag = encodeRunOwner(this.#ownerPid, this.#bootId);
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
      if (parsed.pid === this.#ownerPid && parsed.bootId === this.#bootId) {
        // Same instance would be in `#activeRunIds` if still running.
        return false;
      }
      if (parsed.pid !== this.#ownerPid) {
        return this.#isProcessAlive(parsed.pid);
      }
      // Same PID, older bootId => previous in-process engine instance finished/restarted.
      return false;
    }
    // Legacy plain boot_id without `pid:` prefix: only alive if matching this instance's bootId.
    return parsed.bootId === this.#bootId;
  }

  /**
   * Recovers any orphaned `state = 'running'` runs left behind by dead processes (`!isProcessAlive(ownerPid)`
   * or prior inactive boot) by transitioning them forward-only to `'abandoned'`.
   * Live runs owned by another active PID are preserved untouched.
   */
  recoverInterruptedRuns(): readonly RunId[] {
    const recovered: RunId[] = [];
    this.#withWriteTransaction(() => {
      const rows = this.#db.prepare("SELECT id, boot_id FROM run WHERE state = 'running' ORDER BY id ASC").all() as {
        readonly id: number;
        readonly boot_id: string | null;
      }[];

      const now = this.#clock.now();
      for (const row of rows) {
        if (this.#isOwnerAlive(row.boot_id, row.id)) continue;

        this.#repo.finishRun({
          id: row.id,
          state: "abandoned",
          endedAt: now,
          error: redactAndSanitizeError("internal-error", "上次同步进程异常中断，已自动标记为中止", this.#redactor),
        });
        recovered.push(row.id);
      }
    });
    return recovered;
  }

  /**
   * Starts or deduplicates a manual sync (`triggerKind: "manual"`, `slot: null`, C12 / §8-N).
   * - Never occupies a daily scheduled slot.
   * - Managed independently under key `"manual"` so scheduled runs never overwrite a manual handle.
   * - Atomically checks/inserts via SQLite `BEGIN IMMEDIATE` to prevent multi-instance duplicate manual runs.
   */
  runManualSync(options?: { readonly signal?: AbortSignal }): SyncRunHandle {
    const runKey = makeManualRunKey();
    const existingLocal = this.#activeRuns.get(runKey);
    if (existingLocal) {
      return this.#wrapHandle(existingLocal, true);
    }

    type ManualClaim = { readonly kind: "claimed"; readonly runId: RunId } | { readonly kind: "running"; readonly runId: RunId };

    const claim: ManualClaim = this.#withWriteTransaction((): ManualClaim => {
      const runningRows = this.#db
        .prepare("SELECT id, boot_id FROM run WHERE trigger_kind = 'manual' AND state = 'running' ORDER BY id DESC")
        .all() as { readonly id: number; readonly boot_id: string | null }[];

      const now = this.#clock.now();
      for (const row of runningRows) {
        if (this.#isOwnerAlive(row.boot_id, row.id)) {
          return { kind: "running", runId: row.id };
        }
        this.#repo.finishRun({
          id: row.id,
          state: "abandoned",
          endedAt: now,
          error: redactAndSanitizeError("internal-error", "前序手动同步进程已退出，已自动标记为中止", this.#redactor),
        });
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
      return { kind: "claimed", runId: runRecord.id };
    });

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

    const claim: SlotClaim = this.#withWriteTransaction((): SlotClaim => {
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
        this.#repo.finishRun({
          id: row.id,
          state: "abandoned",
          endedAt: now,
          error: redactAndSanitizeError("internal-error", "前序定时同步进程已退出，已自动标记为中止", this.#redactor),
        });
      }

      const nextAttempt = existingRows.length > 0 ? Math.max(...existingRows.map((r) => r.attempt)) + 1 : 1;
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

      return {
        kind: "claimed",
        runId: runRecord.id,
        attempt: nextAttempt,
        triggerKind,
        backfill,
      };
    });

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
   * - Any due slot older than `maxBackfillDays` (default 7) is permanently marked `missed` and NEVER attributed
   *   today's live holdings snapshot.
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

    const dueSlots: { readonly slot: string; readonly scheduledMs: number }[] = [];
    let cursor = startDate;
    for (let guard = 0; guard < 366 && cursor <= todayLocalDate; guard += 1) {
      const scheduledInstant = localWallTimeToInstant(cursor, schedule.time, schedule.timeZone);
      const scheduledMs = Date.parse(scheduledInstant);
      if (scheduledMs <= nowMs) {
        const existing = this.#db
          .prepare("SELECT state FROM run WHERE schedule_id = ? AND slot = ?")
          .all(schedule.scheduleId, cursor) as { readonly state: string }[];
        const alreadySettled = existing.some((r) => r.state === "succeeded" || r.state === "missed");
        if (!alreadySettled) {
          dueSlots.push({ slot: cursor, scheduledMs });
        }
      }
      cursor = addDaysToCalendarDate(cursor, 1);
    }

    const missedSlots: { readonly slot: string; readonly runId: RunId }[] = [];
    const executedRuns: SyncRunResult[] = [];

    if (dueSlots.length === 0) {
      return { recoveredRunIds, missedSlots, executedRuns };
    }

    // Separate slots outside the backfill window (always permanently `missed`) from eligible recent slots.
    const expiredSlots: { readonly slot: string; readonly scheduledMs: number }[] = [];
    const eligibleSlots: { readonly slot: string; readonly scheduledMs: number }[] = [];
    for (const entry of dueSlots) {
      if (entry.slot < minBackfillDate) {
        expiredSlots.push(entry);
      } else {
        eligibleSlots.push(entry);
      }
    }

    const slotsToMarkMissed = [...expiredSlots];
    const latestEligible = eligibleSlots.length > 0 ? eligibleSlots[eligibleSlots.length - 1] : undefined;
    for (let i = 0; i < eligibleSlots.length - 1; i += 1) {
      const entry = eligibleSlots[i];
      if (entry) slotsToMarkMissed.push(entry);
    }

    for (const entry of slotsToMarkMissed) {
      const inserted = this.#withWriteTransaction((): { readonly slot: string; readonly runId: RunId } | null => {
        const existing = this.#db
          .prepare("SELECT state FROM run WHERE schedule_id = ? AND slot = ?")
          .all(schedule.scheduleId, entry.slot) as { readonly state: string }[];
        if (existing.some((r) => r.state === "succeeded" || r.state === "missed")) {
          return null;
        }
        const attemptRow = this.#db
          .prepare("SELECT MAX(attempt) AS max_attempt FROM run WHERE schedule_id = ? AND slot = ?")
          .get(schedule.scheduleId, entry.slot) as { readonly max_attempt: number | null } | undefined;
        const nextAttempt = (attemptRow?.max_attempt ?? 0) + 1;
        const missedRun = this.#repo.insertRun({
          scheduleId: schedule.scheduleId,
          slot: entry.slot,
          attempt: nextAttempt,
          triggerKind: "catch-up",
          state: "missed",
          startedAt: now,
          endedAt: now,
          bootId: this.#ownerTag,
        });
        return { slot: entry.slot, runId: missedRun.id };
      });
      if (inserted) {
        missedSlots.push(inserted);
      }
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
      completion: Promise.resolve() as unknown as Promise<SyncRunResult>,
    };

    // Reserve independent per-runKey lock synchronously before any async work begins.
    this.#activeRuns.set(params.runKey, ctx);
    this.#activeRunIds.add(params.runId);

    ctx.completion = this.#executeRun(ctx, params.signal);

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

  #emitProgress(ctx: ActiveRunContext, rawEvent: SyncProgressEvent): void {
    const event = this.#redactor.redactValue(rawEvent);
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
    const notification = this.#redactor.redactValue(rawNotification);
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
   * Merges active non-zero holdings and bound instruments across ALL non-hidden ledger accounts
   * (including manual / screenshot accounts) into price & corporate-action targets (C3 / §8-O).
   */
  #collectLedgerTrackedInstruments(
    trackedQuoteRequests: Map<InstrumentId, PriceQuoteRequest>,
    nonUsdCurrencies: Set<Currency>,
  ): void {
    const visibleAccounts = this.#db
      .prepare(
        `SELECT a.id AS account_id
           FROM account a
          WHERE COALESCE(
            (SELECT af.hidden FROM account_flag af WHERE af.account_id = a.id ORDER BY af.recorded_at DESC LIMIT 1),
            0
          ) = 0`,
      )
      .all() as { readonly account_id: number }[];

    const latestCaptureStmt = this.#db.prepare(
      `SELECT c.id
         FROM capture c
        WHERE c.account_id = ?
          AND c.status IN ('ok', 'partial')
          AND NOT EXISTS (SELECT 1 FROM capture sup WHERE sup.supersedes = c.id)
        ORDER BY c.as_of DESC, c.recorded_at DESC, c.id DESC
        LIMIT 1`,
    );

    const boundLinesStmt = this.#db.prepare(
      `SELECT pl.qty,
              i.id AS instrument_id,
              i.symbol,
              i.market,
              i.venue,
              i.currency,
              i.class AS instrument_class
         FROM position_line pl
         JOIN alias_binding ab
           ON ab.alias_id = pl.alias_id
          AND ab.recorded_at = (
                SELECT MAX(ab2.recorded_at)
                  FROM alias_binding ab2
                 WHERE ab2.alias_id = pl.alias_id
              )
         JOIN instrument i ON i.id = ab.instrument_id
        WHERE pl.capture_id = ?`,
    );

    for (const acc of visibleAccounts) {
      const latestCap = latestCaptureStmt.get(acc.account_id) as { readonly id: number } | undefined;
      if (!latestCap) continue;

      const rows = boundLinesStmt.all(latestCap.id) as {
        readonly qty: string;
        readonly instrument_id: number;
        readonly symbol: string;
        readonly market: Market;
        readonly venue: string;
        readonly currency: Currency;
        readonly instrument_class: InstrumentClass;
      }[];

      for (const row of rows) {
        if (!isDecimal(row.qty) || !isNonZeroDecimal(row.qty)) continue;
        if (row.currency !== "USD") {
          nonUsdCurrencies.add(row.currency);
        }
        if (row.instrument_class === "cash") continue;
        if (!trackedQuoteRequests.has(row.instrument_id)) {
          trackedQuoteRequests.set(row.instrument_id, {
            instrumentId: row.instrument_id,
            symbol: row.symbol,
            market: row.market,
            currency: row.currency,
            instrumentClass: row.instrument_class,
            ...(row.venue.length > 0 ? { venue: row.venue } : {}),
          });
        }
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

    let succeededSources = 0;
    let partialSources = 0;
    let failedSources = 0;
    let priceResult: PriceRoutingResult | null = null;
    let finalized = false;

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

      // On retry attempts (attempt > 1) of a scheduled slot, skip accounts that already succeeded in earlier attempts (§7).
      const priorOkAccountIds: Set<AccountId> =
        ctx.scheduleId !== null && ctx.slot !== null && ctx.attempt > 1
          ? this.#getPriorSucceededAccountsForSlot(ctx.scheduleId, ctx.slot)
          : new Set<AccountId>();

      // 1. Fetch holdings from every holdings-capable connector independently (per-source + per-account isolation)
      for (const src of holdingsSources) {
        const connector = src.connector;
        if (!connector.fetchHoldings) continue;

        const knownAccounts = this.#db
          .prepare("SELECT id FROM account WHERE connector_id = ? ORDER BY id ASC")
          .all(connector.id) as { readonly id: number }[];

        if (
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

        try {
          const result = await connector.fetchHoldings(signal);
          let sourceHasPartial = false;
          let sourceHasFailed = false;
          let sourceHasOk = false;
          let totalLines = 0;
          const missingBuckets: string[] = [];
          let firstError: SafeError | undefined;
          const seenAccountIdsInSource = new Set<AccountId>();

          for (const acc of result.accounts) {
            let accountId: AccountId | null = null;
            try {
              const recordedAt = this.#clock.now();
              accountId = this.#ensureAccount(connector.id, acc, recordedAt);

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
              for (const line of acc.lines) {
                const instrumentId = this.#ensureInstrument({
                  class: line.instrumentClass,
                  symbol: line.symbol,
                  venue: line.venue ?? "",
                  market: line.market,
                  currency: line.currency,
                  name: line.rawName ?? line.symbol,
                });

                if (line.currency !== "USD") {
                  nonUsdCurrencies.add(line.currency);
                }

                if (line.instrumentClass !== "cash") {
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
            } catch (accountError) {
              sourceHasFailed = true;
              const safeAccErr = extractSafeError(accountError, this.#redactor);
              firstError ??= safeAccErr;
              failedSourceDetails.push(`${connector.kind}:${safeAccErr.code}`);

              // Fallback failed capture ONLY if this account has NOT yet written a capture in this run (C12).
              if (
                accountId !== null &&
                !capturedAccountIds.has(accountId) &&
                !this.#hasCaptureForRunAccount(ctx.runId, accountId)
              ) {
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
            }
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
          const safeError = extractSafeError(error, this.#redactor);
          const desc = describeConnectorError(safeError);
          failedSourceDetails.push(`${connector.kind}:${safeError.code}`);
          const recordedAt = this.#clock.now();

          // Write failed captures ONLY for known accounts of this connector that have NOT already written a capture
          // in this run AND did NOT already succeed in an earlier attempt of this slot (C12).
          for (const accRow of knownAccounts) {
            if (priorOkAccountIds.has(accRow.id)) continue;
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

      // 5. Finalize Run in ledger & dispatch summary notification payload
      const finishedAt = this.#clock.now();
      const hasUnresolvedPrices = Boolean(priceResult && priceResult.failedInstrumentIds.length > 0);
      const hasHoldingsFailureOrPartial = failedSourceDetails.length > 0;
      const allSourcesFailed = succeededSources === 0 && partialSources === 0 && (failedSources > 0 || hasUnresolvedPrices);
      const isPartial = !allSourcesFailed && (hasHoldingsFailureOrPartial || hasUnresolvedPrices);

      const logicalState: TerminalRunState | "partial" = allSourcesFailed ? "failed" : isPartial ? "partial" : "succeeded";

      // SQLite `run.state` CHECK allows `'succeeded' | 'failed' | 'abandoned' | 'missed'`.
      // A `partial` run persists `state = 'failed'` with sanitized failure details in `error_json` so the slot remains retryable (§7).
      const persistedRunState: TerminalRunState = logicalState === "succeeded" ? "succeeded" : "failed";
      const detailText = failedSourceDetails.length > 0 ? `（异常项：${[...new Set(failedSourceDetails)].join(", ")}）` : "";
      const persistedError =
        logicalState === "succeeded"
          ? null
          : redactAndSanitizeError(
              logicalState === "partial" ? "sync-partial-failure" : "connector-error",
              logicalState === "partial"
                ? `本次同步部分数据源失败或部分成功${detailText}`
                : `本次同步全部数据源均失败${detailText}`,
              this.#redactor,
            );

      this.#repo.finishRun({
        id: ctx.runId,
        state: persistedRunState,
        endedAt: finishedAt,
        error: persistedError,
      });
      finalized = true;

      const notification = this.#dispatchNotification({
        runId: ctx.runId,
        triggerKind: ctx.triggerKind,
        slot: ctx.slot,
        backfill: ctx.backfill,
        state: logicalState,
        succeeded: succeededSources,
        partial: partialSources,
        failed: failedSources,
        summaryText: buildSummaryText(succeededSources, partialSources, failedSources),
        finishedAt,
      });

      return {
        runId: ctx.runId,
        triggerKind: ctx.triggerKind,
        slot: ctx.slot,
        attempt: ctx.attempt,
        backfill: ctx.backfill,
        reused: false,
        skipped: false,
        state: logicalState,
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

      if (!finalized) {
        try {
          this.#repo.finishRun({
            id: ctx.runId,
            state: "failed",
            endedAt: finishedAt,
            error: safeError,
          });
          finalized = true;
        } catch {
          // Best-effort finalization; finally still releases in-memory active locks.
        }
      }

      const notification = this.#dispatchNotification({
        runId: ctx.runId,
        triggerKind: ctx.triggerKind,
        slot: ctx.slot,
        backfill: ctx.backfill,
        state: effectiveState,
        succeeded: succeededSources,
        partial: partialSources,
        failed: Math.max(failedSources, 1),
        summaryText: buildSummaryText(succeededSources, partialSources, Math.max(failedSources, 1)),
        finishedAt,
      });

      return {
        runId: ctx.runId,
        triggerKind: ctx.triggerKind,
        slot: ctx.slot,
        attempt: ctx.attempt,
        backfill: ctx.backfill,
        reused: false,
        skipped: false,
        state: effectiveState,
        captures,
        priceResult,
        corporateActions,
        fundamentals,
        events: [...ctx.events],
        notification,
      };
    } finally {
      if (!finalized) {
        try {
          this.#repo.finishRun({
            id: ctx.runId,
            state: "failed",
            endedAt: this.#clock.now(),
            error: redactAndSanitizeError("internal-error", "同步任务异常终止", this.#redactor),
          });
        } catch {
          // Ignore secondary cleanup error.
        }
      }
      if (this.#activeRuns.get(ctx.runKey) === ctx) {
        this.#activeRuns.delete(ctx.runKey);
      }
      this.#activeRunIds.delete(ctx.runId);
    }
  }
}
