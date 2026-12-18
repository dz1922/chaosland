import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { openReader, openWriter, pragma } from "@chaosland/host/db";
import { type Instant, instantFromDate, parseInstant } from "@chaosland/kernel";
import { LedgerMaintenanceError, type LedgerMaintenanceErrorCode, LedgerValidationError } from "./errors.js";
import { computeMigrationChecksum, LedgerMigrationError } from "./migrate.js";
import { instantCheck, LEDGER_MIGRATIONS, type Migration } from "./schema.js";
import type { AccountId, CaptureId, PurgeLogId } from "./types.js";

export { LedgerMaintenanceError, type LedgerMaintenanceErrorCode };

const CREATE_SCHEMA_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS schema_migration (
  version INTEGER PRIMARY KEY CHECK (typeof(version) = 'integer' AND version >= 1),
  name TEXT NOT NULL CHECK (typeof(name) = 'text' AND length(name) > 0),
  checksum TEXT NOT NULL CHECK (typeof(checksum) = 'text' AND length(checksum) = 64 AND checksum NOT GLOB '*[^0-9a-f]*'),
  applied_at TEXT NOT NULL CHECK (${instantCheck("applied_at")})
);
`;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Required core tables and required column sets introduced by each known ledger migration version
 * (matching `schema.ts` `0001_initial_ledger` and `0002_bitemporal_metadata` exactly).
 * Used by backup/restore verification to reject non-ledger or column-mismatched SQLite files
 * even if they forge `schema_migration`.
 */
const REQUIRED_SCHEMA_MIGRATION_COLUMNS: readonly string[] = ["version", "name", "checksum", "applied_at"];

const REQUIRED_TABLE_COLUMNS_BY_VERSION: Readonly<Record<number, Readonly<Record<string, readonly string[]>>>> = {
  1: {
    instrument: ["id", "class", "symbol", "venue", "market", "currency", "name"],
    account: ["id", "source_kind", "connector_id", "external_key", "label", "institution", "masked_number", "created_at"],
    purge_grant: ["account_id", "granted_at"],
    alias: ["id", "scope_kind", "scope_ref", "raw_key", "raw_name"],
    alias_binding: ["alias_id", "recorded_at", "instrument_id", "by_kind", "by_connector_id"],
    account_flag: ["account_id", "recorded_at", "hidden"],
    run: ["id", "schedule_id", "slot", "attempt", "trigger_kind", "state", "started_at", "ended_at", "boot_id", "error_json"],
    capture: [
      "id",
      "account_id",
      "as_of",
      "recorded_at",
      "slot",
      "source_as_of",
      "origin_kind",
      "run_id",
      "draft_id",
      "supersedes",
      "status",
      "line_count",
      "waiver_count",
      "reported_total_amount",
      "reported_total_ccy",
      "missing_json",
      "error_json",
    ],
    position_line: [
      "capture_id",
      "line_no",
      "alias_id",
      "bucket",
      "qty",
      "available_qty",
      "cost_amount",
      "cost_ccy",
      "rep_price_amount",
      "rep_price_ccy",
      "rep_value_amount",
      "rep_value_ccy",
    ],
    capture_waiver: ["capture_id", "line_no", "check_id"],
    price_point: ["instrument_id", "as_of", "connector_id", "recorded_at", "price_amount", "price_ccy"],
    price_fetch: ["id", "run_id", "connector_id", "at", "status", "got", "error_json", "wanted_json"],
    corporate_action: [
      "id",
      "instrument_id",
      "effective_date",
      "recorded_at",
      "kind",
      "ratio_num",
      "ratio_den",
      "connector_id",
      "note",
    ],
    fundamental_point: [
      "instrument_id",
      "metric",
      "period",
      "period_end",
      "as_of",
      "connector_id",
      "recorded_at",
      "value",
      "unit",
    ],
    setting: ["key", "value"],
    purge_log: ["id", "purged_at", "note"],
  },
  2: {
    price_fetch: ["recorded_at", "got_instruments_json"],
    account_label_history: ["account_id", "recorded_at", "label"],
    instrument_name_history: ["instrument_id", "recorded_at", "name"],
  },
  3: {
    note_revision: ["id", "note_path", "revision", "recorded_at", "source", "content_sha256", "content", "summary", "event_kind"],
  },
};

export const TIME_MACHINE_PURGE_NOTICE =
  "该账户在账本主库中的应用层记录已删除并完成 SQLite secure_delete/VACUUM 与 WAL 截断，匹配截图与历史本机备份目录中的旧副本已覆写删除并重建干净备份。请注意：应用层文件清理无法覆盖底层 SSD 磨损均衡区块、APFS 本地快照，或 macOS Time Machine 等外部系统级备份中的历史副本；如需进一步处理系统级历史备份，请手动在 Time Machine 或系统快照中删除对应副本。";

export const TIME_MACHINE_PURGE_NOTICE_SKIPPED_SCREENSHOTS =
  "该账户在账本主库中的应用层记录已删除并完成 SQLite secure_delete/VACUUM 与 WAL 截断，历史本机备份目录中的旧副本已覆写删除并重建干净备份；本次调用已按 allowSkipScreenshots 跳过截图清理，未清理本地截图文件。请注意：应用层文件清理无法覆盖底层 SSD 磨损均衡区块、APFS 本地快照，或 macOS Time Machine 等外部系统级备份中的历史副本；如需进一步处理系统级历史备份，请手动在 Time Machine 或系统快照中删除对应副本。";

export type LedgerBackupMeta = {
  readonly createdAt: Instant;
  readonly schemaVersion: number;
  readonly dbPath: string;
  readonly backupPath: string;
  readonly pagesCopied: number;
  readonly sha256: string;
  readonly reason: string;
};

export type BackupLedgerOptions = {
  readonly backupDir?: string;
  readonly backupPath?: string;
  readonly reason?: string;
  readonly now?: () => Instant;
  /**
   * Internal escape hatch for pre-migration backups of uninitialized (v0) SQLite files.
   * Defaults to `false`, which rejects empty or non-ledger SQLite files.
   */
  readonly allowUninitialized?: boolean;
  readonly migrations?: readonly Migration[];
};

export type BackupLedgerResult = LedgerBackupMeta & {
  readonly metaPath: string;
  readonly meta: LedgerBackupMeta;
};

export type RestoreLedgerOptions = {
  readonly preserveExistingBackupDir?: string;
  readonly verifyMetaSha256?: boolean;
  readonly now?: () => Instant;
  readonly migrations?: readonly Migration[];
};

export type RestoreLedgerResult = {
  readonly backupPath: string;
  readonly targetDbPath: string;
  readonly schemaVersion: number;
  readonly preservedBackupPath: string | null;
};

export type MigrateWithRollbackOptions = {
  readonly backupDir?: string;
  readonly migrations?: readonly Migration[];
  readonly now?: () => Instant;
};

export type MigrateWithRollbackResult = {
  readonly appliedVersions: readonly number[];
  readonly currentVersion: number;
  readonly fromVersion: number;
  readonly pendingVersions: readonly number[];
  readonly backupPath: string | null;
  readonly backupMeta: LedgerBackupMeta | null;
};

export class LedgerMigrationRollbackError extends Error {
  readonly rolledBack: boolean;
  readonly restoredFromBackupPath: string;
  readonly fromVersion: number;
  readonly targetVersion: number;
  override readonly cause: unknown;
  readonly rollbackError?: unknown;

  constructor(params: {
    readonly message: string;
    readonly rolledBack: boolean;
    readonly restoredFromBackupPath: string;
    readonly fromVersion: number;
    readonly targetVersion: number;
    readonly cause: unknown;
    readonly rollbackError?: unknown;
  }) {
    super(params.message, { cause: params.cause });
    this.name = "LedgerMigrationRollbackError";
    this.rolledBack = params.rolledBack;
    this.restoredFromBackupPath = params.restoredFromBackupPath;
    this.fromVersion = params.fromVersion;
    this.targetVersion = params.targetVersion;
    this.cause = params.cause;
    if (params.rollbackError !== undefined) {
      this.rollbackError = params.rollbackError;
    }
  }
}

export type PurgeAccountOptions = {
  readonly backupDir?: string;
  readonly screenshotsDir?: string;
  readonly allowSkipScreenshots?: boolean;
  readonly extraScreenshotRelativePaths?: readonly string[];
  readonly now?: () => Instant;
};

export type PurgeDeletedCounts = {
  readonly account: number;
  readonly capture: number;
  readonly positionLine: number;
  readonly captureWaiver: number;
  readonly accountFlag: number;
  readonly accountLabelHistory: number;
  readonly aliasBinding: number;
  readonly alias: number;
};

export type PurgeAccountResult = {
  readonly purgedAccountId: AccountId;
  readonly deletedCounts: PurgeDeletedCounts;
  readonly deletedBackupPaths: readonly string[];
  readonly deletedScreenshotPaths: readonly string[];
  readonly removedScreenshotFiles: number;
  readonly freshBackupPath: string;
  readonly purgeLogId: PurgeLogId;
  readonly timeMachineNotice: string;
};

export type SensitiveNeedleEncoding = "utf8" | "utf16le";

export type SensitiveNeedleMatch = {
  readonly filePath: string;
  readonly needle: string;
  readonly encoding: SensitiveNeedleEncoding;
  readonly byteOffset: number;
};

export type SensitiveScanResult = {
  readonly scannedFiles: readonly string[];
  readonly matches: readonly SensitiveNeedleMatch[];
  readonly clean: boolean;
};

type AppliedMigrationRow = {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly applied_at: string;
};

type FileInode = {
  readonly dev: number;
  readonly ino: number;
};

type CanonicalFileIdentity = {
  readonly resolvedPath: string;
  readonly canonicalPath: string;
  readonly inode: FileInode | null;
};

function inodeKey(inode: FileInode): string {
  return `${inode.dev}:${inode.ino}`;
}

function tryLstat(filePath: string) {
  try {
    return lstatSync(filePath);
  } catch {
    return null;
  }
}

function tryStat(filePath: string) {
  try {
    return statSync(filePath);
  } catch {
    return null;
  }
}

function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  chmodSync(dirPath, 0o700);
}

function ensurePrivateFile(filePath: string): void {
  chmodSync(filePath, 0o600);
}

function assertFilePath(value: string, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    throw new LedgerValidationError(`${field} must be a non-empty valid file path`, "INVALID_PATH", field);
  }
  if (value === ":memory:" || value.startsWith("file:")) {
    throw new LedgerValidationError(`${field} must be a filesystem path, got '${value}'`, "INVALID_PATH", field);
  }
  return resolve(value);
}

function resolveNow(nowFn?: () => Instant): Instant {
  const value = nowFn ? nowFn() : instantFromDate(new Date());
  const parsed = parseInstant(value);
  if (!parsed.ok) {
    throw new LedgerValidationError(`Invalid timestamp: ${String(value)}`, "INVALID_INSTANT", "now");
  }
  return parsed.value;
}

function computeFileSha256(filePath: string): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

function discoverMainDbFile(db: DatabaseSync): string | null {
  const rows = db.prepare("PRAGMA database_list").all() as unknown as Array<{ name?: string; file?: string }>;
  const main = rows.find((row) => row.name === "main");
  if (!main || typeof main.file !== "string" || main.file.trim().length === 0) {
    return null;
  }
  return main.file;
}

function sanitizeFileToken(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, "-")
    .replaceAll(/-+/g, "-")
    .replaceAll(/^-|-$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 48) : "backup";
}

function isSqliteBusyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const errcode = (error as { errcode?: unknown }).errcode;
  if (errcode === 5 || errcode === 6) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /database is locked|database table is locked|SQLITE_BUSY/i.test(message);
}

function canonicalRealpath(targetPath: string): string {
  return realpathSync.native(targetPath);
}

function splitPathRawSegments(rawPath: string): { readonly root: string; readonly segments: string[] } {
  const parsed = parsePath(rawPath);
  const root = parsed.root;
  const remainder = root.length > 0 ? rawPath.slice(root.length) : rawPath;
  const sepRe = process.platform === "win32" ? /[\\/]+/ : /\/+/;
  const segments = remainder.split(sepRe).filter((seg) => seg.length > 0);
  return { root, segments };
}

/**
 * Resolves a path component-by-component following POSIX namei() semantics so that
 * symlinked directories and relative targets containing `..` (e.g. `jump/../real.db`)
 * expand symlinks BEFORE folding `..`, even when the final target does not yet exist.
 */
function resolveCanonicalPathForMaybeMissing(targetPath: string): string {
  if (tryStat(targetPath) !== null) {
    return canonicalRealpath(targetPath);
  }

  let root: string;
  let resolvedStack: string[];
  const queue: string[] = [];

  if (isAbsolute(targetPath)) {
    const split = splitPathRawSegments(targetPath);
    root = split.root;
    resolvedStack = [];
    queue.push(...split.segments);
  } else {
    const cwdReal = canonicalRealpath(process.cwd());
    const cwdSplit = splitPathRawSegments(cwdReal);
    root = cwdSplit.root;
    resolvedStack = [...cwdSplit.segments];
    queue.push(...splitPathRawSegments(targetPath).segments);
  }

  let symlinkHops = 0;
  let missingPrefix = false;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (resolvedStack.length > 0) {
        resolvedStack.pop();
        // After stepping back up, re-check existence on the next component
        missingPrefix = false;
      }
      continue;
    }

    if (missingPrefix) {
      resolvedStack.push(seg);
      continue;
    }

    const candidate = join(root, ...resolvedStack, seg);
    const lst = tryLstat(candidate);
    if (lst === null) {
      missingPrefix = true;
      resolvedStack.push(seg);
      continue;
    }

    if (lst.isSymbolicLink()) {
      symlinkHops += 1;
      if (symlinkHops > 40) {
        resolvedStack.push(seg);
        break;
      }
      const linkTarget = readlinkSync(candidate);
      const targetSplit = splitPathRawSegments(linkTarget);
      if (isAbsolute(linkTarget)) {
        root = targetSplit.root;
        resolvedStack = [];
      }
      queue.unshift(...targetSplit.segments);
      missingPrefix = false;
      continue;
    }

    // Existing non-symlink entry: normalize casing via realpathSync.native
    const real = canonicalRealpath(candidate);
    const realSplit = splitPathRawSegments(real);
    root = realSplit.root;
    resolvedStack = [...realSplit.segments];
  }

  return join(root, ...resolvedStack);
}

function resolveTargetThroughSymlinks(filePath: string): {
  readonly resolvedPath: string;
  readonly entryExistedBefore: boolean;
  readonly entryWasSymlink: boolean;
  readonly finalTargetPath: string;
  readonly targetExistedBefore: boolean;
} {
  const resolvedPath = resolve(filePath);
  const firstLst = tryLstat(filePath);
  const entryExistedBefore = firstLst !== null;
  const entryWasSymlink = firstLst?.isSymbolicLink() === true;
  const finalTargetPath = resolveCanonicalPathForMaybeMissing(filePath);
  const targetExistedBefore = existsSync(finalTargetPath);
  return {
    resolvedPath,
    entryExistedBefore,
    entryWasSymlink,
    finalTargetPath,
    targetExistedBefore,
  };
}

function resolveCanonicalFileIdentity(filePath: string): CanonicalFileIdentity {
  const st = tryStat(filePath);
  const canonicalPath = resolveCanonicalPathForMaybeMissing(filePath);
  return {
    resolvedPath: canonicalPath,
    canonicalPath,
    inode: st ? { dev: st.dev, ino: st.ino } : null,
  };
}

function areSameFile(a: CanonicalFileIdentity, b: CanonicalFileIdentity): boolean {
  if (a.canonicalPath === b.canonicalPath) return true;
  if (CASE_INSENSITIVE_FS_DEFAULT && a.canonicalPath.toLowerCase() === b.canonicalPath.toLowerCase()) {
    return true;
  }
  if (a.inode !== null && b.inode !== null) {
    return a.inode.dev === b.inode.dev && a.inode.ino === b.inode.ino;
  }
  return false;
}

function assertDistinctFiles(pathA: string, pathB: string, fieldA: string, fieldB: string): void {
  const idA = resolveCanonicalFileIdentity(pathA);
  const idB = resolveCanonicalFileIdentity(pathB);
  if (areSameFile(idA, idB)) {
    throw new LedgerMaintenanceError(
      "SAME_FILE_PATH",
      `${fieldA} and ${fieldB} resolve to the same underlying file (${idA.canonicalPath})`,
      fieldB,
    );
  }
}

const activeLedgerConnections = new Map<string, Set<WeakRef<DatabaseSync>>>();

/**
 * Registers an in-process ledger DatabaseSync handle so destructive maintenance operations
 * (`restoreLedger`, `purgeAccount`) fail fast with `LEDGER_BUSY` even if the handle is idle.
 */
export function registerActiveLedgerConnection(dbPath: string, db: DatabaseSync): void {
  if (dbPath === ":memory:" || dbPath.startsWith("file:")) return;
  const canonical = resolveCanonicalPathForMaybeMissing(dbPath);
  let refs = activeLedgerConnections.get(canonical);
  if (!refs) {
    refs = new Set<WeakRef<DatabaseSync>>();
    activeLedgerConnections.set(canonical, refs);
  }
  for (const ref of refs) {
    const existing = ref.deref();
    if (!existing) {
      refs.delete(ref);
    } else if (existing === db) {
      return;
    }
  }
  refs.add(new WeakRef(db));
}

function hasActiveLedgerConnection(dbPath: string): boolean {
  const canonical = resolveCanonicalPathForMaybeMissing(dbPath);
  const refs = activeLedgerConnections.get(canonical);
  if (!refs) return false;
  let foundOpen = false;
  for (const ref of refs) {
    const db = ref.deref();
    if (!db) {
      refs.delete(ref);
      continue;
    }
    if (db.isOpen) {
      foundOpen = true;
    }
  }
  if (refs.size === 0) {
    activeLedgerConnections.delete(canonical);
  }
  return foundOpen;
}

const CASE_INSENSITIVE_FS_DEFAULT = process.platform === "darwin" || process.platform === "win32";

function isPathSameOrInside(parentReal: string, candidateReal: string): boolean {
  const rel = relative(parentReal, candidateReal);
  if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
    return true;
  }
  if (CASE_INSENSITIVE_FS_DEFAULT) {
    const relLower = relative(parentReal.toLowerCase(), candidateReal.toLowerCase());
    return relLower === "" || (relLower !== ".." && !relLower.startsWith(`..${sep}`) && !isAbsolute(relLower));
  }
  return false;
}

function isPathStrictlyInside(parentReal: string, candidateReal: string): boolean {
  const rel = relative(parentReal, candidateReal);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function createExclusiveTempPath(dir: string, prefix: string): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = join(dir, `.${prefix}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`);
    try {
      const fd = openSync(candidate, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR, 0o600);
      closeSync(fd);
      ensurePrivateFile(candidate);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  throw new LedgerMaintenanceError("INVALID_BACKUP_PATH", `Failed to allocate exclusive temporary file in ${dir}`, "backupPath");
}

function writeExclusivePrivateFile(dir: string, prefix: string, content: string): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = join(dir, `.${prefix}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`);
    let fd: number | null = null;
    try {
      fd = openSync(candidate, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
      const buf = Buffer.from(content, "utf8");
      let offset = 0;
      while (offset < buf.length) {
        offset += writeSync(fd, buf, offset, buf.length - offset);
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      ensurePrivateFile(candidate);
      return candidate;
    } catch (error) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      rmSync(candidate, { force: true });
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  throw new LedgerMaintenanceError("INVALID_BACKUP_PATH", `Failed to write exclusive temporary file in ${dir}`, "backupPath");
}

function assertNotDirectoryTarget(targetPath: string, field: string): void {
  const lst = tryLstat(targetPath);
  if (lst === null) return;
  if (lst.isDirectory()) {
    throw new LedgerMaintenanceError("INVALID_BACKUP_PATH", `${field} must not be a directory: ${targetPath}`, field);
  }
  if (lst.isSymbolicLink()) {
    const st = tryStat(targetPath);
    if (st?.isDirectory()) {
      throw new LedgerMaintenanceError(
        "INVALID_BACKUP_PATH",
        `${field} symlink target must not be a directory: ${targetPath}`,
        field,
      );
    }
  }
}

function assertDirectoryUsableOrCreatable(dirPath: string, field: string): string {
  const resolved = resolve(dirPath);
  const lst = tryLstat(resolved);
  if (lst !== null) {
    if (lst.isSymbolicLink()) {
      const targetStat = tryStat(resolved);
      if (!targetStat?.isDirectory()) {
        throw new LedgerMaintenanceError(
          "INVALID_BACKUP_DIR",
          `${field} is a dangling or non-directory symlink: ${resolved}`,
          field,
        );
      }
    } else if (!lst.isDirectory()) {
      throw new LedgerMaintenanceError("INVALID_BACKUP_DIR", `${field} exists and is not a directory: ${resolved}`, field);
    }
    const realDir = realpathSync(resolved);
    try {
      accessSync(realDir, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
    } catch {
      throw new LedgerMaintenanceError("INVALID_BACKUP_DIR", `${field} is not writable: ${realDir}`, field);
    }
    return realDir;
  }

  // Walk up to the nearest existing ancestor; ensure no non-directory blocks creation and ancestor is writable.
  const trailing: string[] = [];
  let cursor = resolved;
  while (true) {
    const curLst = tryLstat(cursor);
    if (curLst !== null) {
      const curStat = curLst.isSymbolicLink() ? tryStat(cursor) : curLst;
      if (!curStat?.isDirectory()) {
        throw new LedgerMaintenanceError("INVALID_BACKUP_DIR", `${field} ancestor is not a directory: ${cursor}`, field);
      }
      const realAncestor = realpathSync(cursor);
      try {
        accessSync(realAncestor, fsConstants.W_OK | fsConstants.X_OK);
      } catch {
        throw new LedgerMaintenanceError("INVALID_BACKUP_DIR", `${field} parent is not writable: ${realAncestor}`, field);
      }
      return trailing.length === 0 ? realAncestor : join(realAncestor, ...trailing.reverse());
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      throw new LedgerMaintenanceError("INVALID_BACKUP_DIR", `${field} has no accessible ancestor: ${resolved}`, field);
    }
    trailing.push(basename(cursor));
    cursor = parent;
  }
}

function cleanupOrphanedDbSidecars(dbPath: string): void {
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  rmSync(`${dbPath}-journal`, { force: true });
}

function openReadOnlySnapshot(filePath: string): DatabaseSync {
  const url = pathToFileURL(filePath);
  url.searchParams.set("mode", "ro");
  url.searchParams.set("immutable", "1");
  const db = new DatabaseSync(url.href, { readOnly: true });
  db.exec("PRAGMA query_only = ON;");
  return db;
}

function openReadableSourceForBackup(dbPath: string): DatabaseSync {
  try {
    return openReader(dbPath);
  } catch {
    // WAL files without an existing -shm file may fail mode=ro open; fall back to read-write handle solely for online backup.
    return new DatabaseSync(dbPath);
  }
}

function assertTargetDbNotBusy(targetDbPath: string): void {
  if (hasActiveLedgerConnection(targetDbPath)) {
    throw new LedgerMaintenanceError(
      "LEDGER_BUSY",
      `Target ledger database is currently open by an active connection in this process: ${targetDbPath}`,
      "targetDbPath",
    );
  }

  const st = tryStat(targetDbPath);
  if (!st?.isFile()) return;

  let probe: DatabaseSync | null = null;
  let inTx = false;
  try {
    probe = new DatabaseSync(targetDbPath);
    probe.exec("PRAGMA busy_timeout = 0;");
    // Read journal_mode in NORMAL mode first so SQLite maps -shm if WAL and detects active WAL connections.
    pragma(probe, "journal_mode");
    probe.exec("PRAGMA locking_mode = EXCLUSIVE;");
    probe.exec("BEGIN EXCLUSIVE;");
    inTx = true;
    probe.exec("ROLLBACK;");
    inTx = false;
  } catch (error) {
    if (isSqliteBusyError(error)) {
      throw new LedgerMaintenanceError(
        "LEDGER_BUSY",
        `Target ledger database is currently open or locked by another connection: ${targetDbPath}`,
        "targetDbPath",
      );
    }
    // Allow overwriting a corrupted/non-SQLite target file from a verified backup.
  } finally {
    if (probe !== null) {
      if (inTx) {
        try {
          probe.exec("ROLLBACK;");
        } catch {
          // ignore
        }
      }
      try {
        probe.close();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Inspects an existing target database under an exclusive SQLite lock before restore:
 * - Rejects immediately with `LEDGER_BUSY` if any in-process or cross-process SQLite connection holds the target
 *   (covering both non-empty and 0-byte SQLite files).
 * - If the target is in WAL mode, checkpoints cleanly (`busy === 0`) and switches to `PRAGMA journal_mode = DELETE`
 *   so SQLite itself safely removes `-wal` and `-shm` without any manual unlink window.
 */
function prepareTargetDbForRestore(targetDbPath: string): "missing" | "sqlite" | "corrupt" {
  if (hasActiveLedgerConnection(targetDbPath)) {
    throw new LedgerMaintenanceError(
      "LEDGER_BUSY",
      `Target ledger database is currently open by an active connection in this process: ${targetDbPath}`,
      "targetDbPath",
    );
  }

  const st = tryStat(targetDbPath);
  if (st === null) return "missing";
  if (!st.isFile()) {
    throw new LedgerMaintenanceError(
      "INVALID_BACKUP_PATH",
      `targetDbPath must be a regular file: ${targetDbPath}`,
      "targetDbPath",
    );
  }

  let probe: DatabaseSync | null = null;
  let inTx = false;
  try {
    probe = new DatabaseSync(targetDbPath);
    probe.exec("PRAGMA busy_timeout = 0;");
    // Read journal_mode in NORMAL locking mode first so SQLite maps -shm if the DB is in WAL mode.
    const currentMode = String(pragma(probe, "journal_mode") ?? "").toLowerCase();
    probe.exec("PRAGMA locking_mode = EXCLUSIVE;");
    probe.exec("BEGIN EXCLUSIVE;");
    inTx = true;
    probe.exec("ROLLBACK;");
    inTx = false;

    if (currentMode === "wal") {
      verifyExclusiveWalCheckpointTruncate(probe, targetDbPath);
      const afterMode = String(pragma(probe, "journal_mode = DELETE") ?? "").toLowerCase();
      if (afterMode !== "delete") {
        throw new LedgerMaintenanceError(
          "LEDGER_BUSY",
          `Target ledger database could not exit WAL mode cleanly before restore (journal_mode=${afterMode}): ${targetDbPath}`,
          "targetDbPath",
        );
      }
    }
    return "sqlite";
  } catch (error) {
    if (error instanceof LedgerMaintenanceError) {
      throw error;
    }
    if (isSqliteBusyError(error)) {
      throw new LedgerMaintenanceError(
        "LEDGER_BUSY",
        `Target ledger database is currently open or locked by another connection: ${targetDbPath}`,
        "targetDbPath",
      );
    }
    // Non-SQLite or corrupted target file can still be replaced atomically from a verified backup.
    return "corrupt";
  } finally {
    if (probe !== null) {
      if (inTx) {
        try {
          probe.exec("ROLLBACK;");
        } catch {
          // ignore
        }
      }
      try {
        probe.close();
      } catch {
        // ignore
      }
    }
  }
}

function verifyExclusiveWalCheckpointTruncate(db: DatabaseSync, dbPath: string): void {
  const cp = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
    | { busy?: number; log?: number; checkpointed?: number }
    | undefined;
  const busy = typeof cp?.busy === "number" ? cp.busy : 1;
  const log = typeof cp?.log === "number" ? cp.log : -1;
  const checkpointed = typeof cp?.checkpointed === "number" ? cp.checkpointed : -1;
  const cleanWalTruncated = busy === 0 && log === 0 && checkpointed === 0;
  const cleanNonWal = busy === 0 && log === -1 && checkpointed === -1;
  if (!cleanWalTruncated && !cleanNonWal) {
    throw new LedgerMaintenanceError(
      "WAL_CHECKPOINT_BUSY",
      `WAL checkpoint(TRUNCATE) did not truncate cleanly for ${dbPath} (busy=${busy}, log=${log}, checkpointed=${checkpointed})`,
      "dbPath",
    );
  }
}

function verifyBackupMetaFileStrict(backupPath: string, metaPath: string): LedgerBackupMeta | null {
  const lst = tryLstat(metaPath);
  if (lst === null) {
    return null;
  }
  const st = tryStat(metaPath);
  if (!st?.isFile()) {
    throw new LedgerMaintenanceError(
      "INVALID_BACKUP_META",
      `Backup metadata path exists but is not a regular file: ${metaPath}`,
      "backupPath",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(metaPath, "utf8"));
  } catch {
    throw new LedgerMaintenanceError("INVALID_BACKUP_META", `Backup metadata file is not valid JSON: ${metaPath}`, "backupPath");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new LedgerMaintenanceError(
      "INVALID_BACKUP_META",
      `Backup metadata file must be a JSON object: ${metaPath}`,
      "backupPath",
    );
  }

  const record = parsed as Record<string, unknown>;
  const expectedSha = record.sha256;
  if (typeof expectedSha !== "string" || !SHA256_HEX_RE.test(expectedSha)) {
    throw new LedgerMaintenanceError(
      "INVALID_BACKUP_META",
      `Backup metadata file must contain a valid 64-char hex sha256 field: ${metaPath}`,
      "backupPath",
    );
  }

  const actualSha = computeFileSha256(backupPath);
  if (actualSha !== expectedSha) {
    throw new LedgerMaintenanceError(
      "BACKUP_CHECKSUM_MISMATCH",
      `Backup checksum mismatch for ${backupPath}: expected ${expectedSha}, got ${actualSha}`,
      "backupPath",
    );
  }

  return record as LedgerBackupMeta;
}

type SchemaObjectRow = { readonly type: string; readonly name: string; readonly tbl_name: string; readonly sql: string | null };

function readSchemaObjects(db: DatabaseSync): Map<string, SchemaObjectRow> {
  const rows = db
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
    .all() as unknown as SchemaObjectRow[];
  const out = new Map<string, SchemaObjectRow>();
  for (const row of rows) out.set(`${row.type}:${row.name}`, row);
  return out;
}

/** Schema objects (`sqlite_master`) of an empty ledger built in memory from trusted migrations up to `version`. */
function trustedSchemaObjects(migrations: readonly Migration[], version: number): Map<string, SchemaObjectRow> {
  const mem = new DatabaseSync(":memory:");
  try {
    mem.exec(CREATE_SCHEMA_MIGRATION_SQL);
    for (const migration of migrations) {
      if (migration.version > version) break;
      mem.exec(migration.sql);
    }
    return readSchemaObjects(mem);
  } finally {
    mem.close();
  }
}

function assertSchemaObjectsMatchTrusted(
  db: DatabaseSync,
  filePath: string,
  migrations: readonly Migration[],
  version: number,
  field: string,
): void {
  const expected = trustedSchemaObjects(migrations, version);
  const actual = readSchemaObjects(db);
  const missing: string[] = [];
  const altered: string[] = [];
  for (const [key, want] of expected) {
    const got = actual.get(key);
    if (!got) {
      missing.push(key);
      continue;
    }
    if (got.tbl_name !== want.tbl_name || got.sql !== want.sql) altered.push(key);
  }
  // `sqlite_stat*` tables are created by ANALYZE / PRAGMA optimize and hold statistics only.
  const unexpected = [...actual.keys()].filter((key) => !expected.has(key) && !/^table:sqlite_stat\d$/.test(key));
  if (missing.length > 0 || altered.length > 0 || unexpected.length > 0) {
    const parts = [
      missing.length > 0 ? `missing: ${missing.join(", ")}` : null,
      altered.length > 0 ? `altered: ${altered.join(", ")}` : null,
      unexpected.length > 0 ? `unexpected: ${unexpected.join(", ")}` : null,
    ].filter((p): p is string => p !== null);
    throw new LedgerMaintenanceError(
      "INVALID_TABLE_SCHEMA",
      `SQLite file ${filePath} schema objects (tables, constraints, indexes, append-only triggers) do not match the trusted ledger schema v${version}: ${parts.join("; ")}`,
      field,
    );
  }
}

function verifySqliteSnapshot(
  filePath: string,
  options: {
    readonly requireInitializedLedger: boolean;
    readonly field: string;
    readonly migrations?: readonly Migration[];
  },
): { readonly schemaVersion: number; readonly hasSchemaMigrationTable: boolean } {
  if (!existsSync(filePath)) {
    throw new LedgerMaintenanceError("BACKUP_NOT_FOUND", `${options.field} does not exist: ${filePath}`, options.field);
  }
  const st = tryStat(filePath);
  if (!st?.isFile() || st.size === 0) {
    throw new LedgerMaintenanceError(
      "INVALID_BACKUP",
      `${options.field} must be a non-empty regular SQLite file: ${filePath}`,
      options.field,
    );
  }

  const migrations = options.migrations ?? LEDGER_MIGRATIONS;
  const knownByVersion = new Map<number, { readonly migration: Migration; readonly checksum: string }>();
  for (const migration of migrations) {
    knownByVersion.set(migration.version, {
      migration,
      checksum: computeMigrationChecksum(migration.sql),
    });
  }

  let db: DatabaseSync | null = null;
  try {
    db = openReadOnlySnapshot(filePath);
    const checkRows = db.prepare("PRAGMA integrity_check").all() as unknown as Array<Record<string, unknown>>;
    const firstVal = checkRows.length === 1 && checkRows[0] ? Object.values(checkRows[0])[0] : null;
    if (firstVal !== "ok") {
      throw new LedgerMaintenanceError(
        "INTEGRITY_CHECK_FAILED",
        `SQLite integrity_check failed for ${filePath}: ${JSON.stringify(checkRows)}`,
        options.field,
      );
    }

    const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    const existingTables = new Set(tableRows.map((row) => row.name));
    const hasMigrationTable = existingTables.has("schema_migration");

    if (!hasMigrationTable) {
      if (options.requireInitializedLedger) {
        throw new LedgerMaintenanceError(
          "MISSING_SCHEMA_MIGRATION",
          `SQLite file ${filePath} is missing required schema_migration table`,
          options.field,
        );
      }
      return { schemaVersion: 0, hasSchemaMigrationTable: false };
    }

    const migrationColRows = db.prepare(`PRAGMA table_xinfo("schema_migration")`).all() as Array<{
      name: string;
      hidden: number;
    }>;
    const hiddenMigrationCols = migrationColRows.filter((c) => c.hidden !== 0).map((c) => c.name);
    if (hiddenMigrationCols.length > 0) {
      throw new LedgerMaintenanceError(
        "INVALID_TABLE_SCHEMA",
        `SQLite file ${filePath} schema_migration table has hidden or generated columns: ${hiddenMigrationCols.join(", ")}`,
        options.field,
      );
    }
    const migrationCols = new Set(migrationColRows.map((c) => c.name));
    const missingMigrationCols = REQUIRED_SCHEMA_MIGRATION_COLUMNS.filter((col) => !migrationCols.has(col));
    if (missingMigrationCols.length > 0) {
      throw new LedgerMaintenanceError(
        "INVALID_TABLE_SCHEMA",
        `SQLite file ${filePath} schema_migration table is missing required columns: ${missingMigrationCols.join(", ")}`,
        options.field,
      );
    }
    const requiredMigrationColSet = new Set(REQUIRED_SCHEMA_MIGRATION_COLUMNS);
    const unexpectedMigrationCols = Array.from(migrationCols).filter((col) => !requiredMigrationColSet.has(col));
    if (unexpectedMigrationCols.length > 0) {
      throw new LedgerMaintenanceError(
        "INVALID_TABLE_SCHEMA",
        `SQLite file ${filePath} schema_migration table has unexpected extra columns: ${unexpectedMigrationCols.join(", ")}`,
        options.field,
      );
    }

    const rows = db
      .prepare("SELECT version, name, checksum, applied_at FROM schema_migration ORDER BY version ASC")
      .all() as unknown as AppliedMigrationRow[];

    if (options.requireInitializedLedger && rows.length === 0) {
      throw new LedgerMaintenanceError(
        "EMPTY_SCHEMA_MIGRATION",
        `SQLite file ${filePath} has an empty schema_migration table`,
        options.field,
      );
    }

    let maxVersion = 0;
    const appliedVersions = new Set<number>();
    for (const row of rows) {
      if (
        typeof row.version !== "number" ||
        !Number.isSafeInteger(row.version) ||
        row.version < 1 ||
        typeof row.name !== "string" ||
        row.name.trim().length === 0 ||
        typeof row.checksum !== "string" ||
        !SHA256_HEX_RE.test(row.checksum) ||
        typeof row.applied_at !== "string" ||
        !parseInstant(row.applied_at).ok
      ) {
        throw new LedgerMaintenanceError(
          "INVALID_SCHEMA_MIGRATION",
          `SQLite file ${filePath} contains malformed schema_migration row`,
          options.field,
        );
      }

      const known = knownByVersion.get(row.version);
      if (!known) {
        throw new LedgerMaintenanceError(
          "UNKNOWN_MIGRATION_VERSION",
          `SQLite file ${filePath} contains unknown migration version v${row.version} ('${row.name}')`,
          options.field,
        );
      }
      if (row.name !== known.migration.name || row.checksum !== known.checksum) {
        throw new LedgerMaintenanceError(
          "MIGRATION_CHECKSUM_MISMATCH",
          `SQLite file ${filePath} migration v${row.version} does not match known ledger migration definition`,
          options.field,
        );
      }
      appliedVersions.add(row.version);
      if (row.version > maxVersion) maxVersion = row.version;
    }

    if (options.requireInitializedLedger && maxVersion < 1) {
      throw new LedgerMaintenanceError(
        "UNINITIALIZED_LEDGER",
        `SQLite file ${filePath} is not an initialized ledger (schemaVersion=${maxVersion})`,
        options.field,
      );
    }

    // Ensure contiguous migrations up to maxVersion and all required core tables AND columns exist.
    const requiredColumnsByTable = new Map<string, Set<string>>();
    for (const migration of migrations) {
      if (migration.version > maxVersion) break;
      if (!appliedVersions.has(migration.version)) {
        throw new LedgerMaintenanceError(
          "INVALID_SCHEMA_MIGRATION",
          `SQLite file ${filePath} is missing migration v${migration.version} below v${maxVersion}`,
          options.field,
        );
      }
      const versionTables = REQUIRED_TABLE_COLUMNS_BY_VERSION[migration.version];
      if (versionTables) {
        const missingTables = Object.keys(versionTables).filter((tableName) => !existingTables.has(tableName));
        if (missingTables.length > 0) {
          throw new LedgerMaintenanceError(
            "MISSING_CORE_TABLES",
            `SQLite file ${filePath} is missing required ledger tables for v${migration.version}: ${missingTables.join(", ")}`,
            options.field,
          );
        }
        for (const [tableName, cols] of Object.entries(versionTables)) {
          let colSet = requiredColumnsByTable.get(tableName);
          if (!colSet) {
            colSet = new Set<string>();
            requiredColumnsByTable.set(tableName, colSet);
          }
          for (const col of cols) colSet.add(col);
        }
      }
    }

    for (const [tableName, requiredCols] of requiredColumnsByTable.entries()) {
      // Use PRAGMA table_xinfo (not table_info) and require hidden === 0 so VIRTUAL/STORED generated or hidden columns
      // (even with the exact same name as a real column) are rejected.
      const colRows = db.prepare(`PRAGMA table_xinfo("${tableName}")`).all() as Array<{
        name: string;
        hidden: number;
      }>;
      const hiddenCols = colRows.filter((c) => c.hidden !== 0).map((c) => c.name);
      if (hiddenCols.length > 0) {
        throw new LedgerMaintenanceError(
          "INVALID_TABLE_SCHEMA",
          `SQLite file ${filePath} table '${tableName}' has hidden or generated columns: ${hiddenCols.join(", ")}`,
          options.field,
        );
      }
      const existingCols = new Set(colRows.map((c) => c.name));
      const missingCols = Array.from(requiredCols).filter((col) => !existingCols.has(col));
      if (missingCols.length > 0) {
        throw new LedgerMaintenanceError(
          "INVALID_TABLE_SCHEMA",
          `SQLite file ${filePath} table '${tableName}' is missing required columns: ${missingCols.join(", ")}`,
          options.field,
        );
      }
      const unexpectedCols = Array.from(existingCols).filter((col) => !requiredCols.has(col));
      if (unexpectedCols.length > 0) {
        throw new LedgerMaintenanceError(
          "INVALID_TABLE_SCHEMA",
          `SQLite file ${filePath} table '${tableName}' has unexpected extra columns: ${unexpectedCols.join(", ")}`,
          options.field,
        );
      }
    }

    // Columns alone are not enough: a forged file could drop an append-only guard trigger, loosen a CHECK/UNIQUE
    // constraint or add its own triggers/views. Every schema object must match a fresh database built from the
    // trusted migration list up to the same version.
    assertSchemaObjectsMatchTrusted(db, filePath, migrations, maxVersion, options.field);

    return { schemaVersion: maxVersion, hasSchemaMigrationTable: true };
  } catch (error) {
    if (error instanceof LedgerValidationError) {
      throw error;
    }
    throw new LedgerMaintenanceError(
      "INVALID_SQLITE_FILE",
      `Failed to verify SQLite file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      options.field,
    );
  } finally {
    db?.close();
  }
}

function validateMigrations(migrations: readonly Migration[]): void {
  let previousVersion = 0;
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version < 1) {
      throw new LedgerMigrationError("invalid-migration", `Invalid migration version: ${String(migration.version)}`);
    }
    if (migration.version <= previousVersion) {
      throw new LedgerMigrationError(
        "invalid-migration",
        `Migrations must be in strictly ascending version order (saw ${migration.version} after ${previousVersion})`,
      );
    }
    if (migration.name.trim().length === 0) {
      throw new LedgerMigrationError("invalid-migration", `Migration v${migration.version} must have a non-empty name`);
    }
    previousVersion = migration.version;
  }
}

function secureOverwriteAndUnlink(filePath: string): void {
  const lst = lstatSync(filePath);
  if (lst.isSymbolicLink()) {
    unlinkSync(filePath);
    return;
  }
  if (!lst.isFile()) {
    return;
  }
  const size = lst.size;
  if (size > 0) {
    const fd = openSync(filePath, "r+");
    try {
      const chunkSize = Math.min(size, 64 * 1024);
      const zeros = Buffer.alloc(chunkSize, 0);
      let written = 0;
      while (written < size) {
        const toWrite = Math.min(chunkSize, size - written);
        writeSync(fd, zeros, 0, toWrite, written);
        written += toWrite;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  unlinkSync(filePath);
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function assertSafeIdentifierForFilename(value: string, field: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.includes("\0") ||
    value.includes("/") ||
    value.includes("\\") ||
    value === "." ||
    value === ".." ||
    value.includes("..")
  ) {
    throw new LedgerMaintenanceError("PATH_TRAVERSAL", `${field} contains unsafe path segments: '${String(value)}'`, field);
  }
  return value;
}

/**
 * Verifies every path segment from `rootReal` down to `candidatePath` so no intermediate symlink
 * can escape outside `rootReal`, and confirms the resolved physical file resides strictly inside `rootReal`.
 */
function assertNoSymlinkEscapeAndWithinRoot(rootReal: string, candidatePath: string, field: string): string {
  const resolvedCandidate = resolve(candidatePath);
  if (!isPathStrictlyInside(rootReal, resolvedCandidate)) {
    throw new LedgerMaintenanceError("PATH_TRAVERSAL", `${field} escapes allowed root directory (${rootReal})`, field);
  }

  const rel = relative(rootReal, resolvedCandidate);
  const parts = rel.split(sep).filter((p) => p.length > 0);
  let cursor = rootReal;
  for (const part of parts) {
    cursor = join(cursor, part);
    const lst = tryLstat(cursor);
    if (lst === null) {
      break;
    }
    if (lst.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = realpathSync(cursor);
      } catch {
        throw new LedgerMaintenanceError(
          "PATH_TRAVERSAL",
          `${field} traverses a broken symlink inside ${rootReal}: ${cursor}`,
          field,
        );
      }
      if (!isPathStrictlyInside(rootReal, realTarget)) {
        throw new LedgerMaintenanceError(
          "PATH_TRAVERSAL",
          `${field} traverses a symlink escaping allowed root directory (${rootReal}): ${cursor} -> ${realTarget}`,
          field,
        );
      }
    }
  }

  if (tryLstat(resolvedCandidate) !== null) {
    const realFile = realpathSync(resolvedCandidate);
    if (!isPathStrictlyInside(rootReal, realFile)) {
      throw new LedgerMaintenanceError(
        "PATH_TRAVERSAL",
        `${field} physical path escapes allowed root directory (${rootReal}): ${realFile}`,
        field,
      );
    }
  }

  return resolvedCandidate;
}

function collectFilesRecursively(targetPath: string, visitedRealDirs: Set<string>, out: string[]): void {
  if (!existsSync(targetPath)) return;
  const lst = tryLstat(targetPath);
  if (lst === null || lst.isSymbolicLink()) return;
  if (lst.isFile()) {
    out.push(resolve(targetPath));
    return;
  }
  if (!lst.isDirectory()) return;

  const realDir = realpathSync(targetPath);
  if (visitedRealDirs.has(realDir)) return;
  visitedRealDirs.add(realDir);

  const entries = readdirSync(targetPath, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    collectFilesRecursively(join(targetPath, entry.name), visitedRealDirs, out);
  }
}

/**
 * Creates a verified atomic online backup of a SQLite ledger using `node:sqlite`'s native `backup()`.
 * - Refuses same-file aliases between source DB, backup target, and `.meta.json`.
 * - Defaults to requiring an initialized ledger (`schema_version >= 1` + full core tables) unless `allowUninitialized: true`.
 * - Allocates temporary `.db` and `.meta.json` files with `O_CREAT | O_EXCL` (`0o600`), verifies `PRAGMA integrity_check`
 *   and schema integrity, and coordinates atomic publication so a `.db` is never left orphaned without `.meta.json`.
 */
export async function backupLedger(source: DatabaseSync | string, options?: BackupLedgerOptions): Promise<BackupLedgerResult> {
  let db: DatabaseSync | null = null;
  let ownsConnection = false;
  let dbPath: string;
  const allowUninitialized = options?.allowUninitialized === true;
  const migrations = options?.migrations ?? LEDGER_MIGRATIONS;

  if (typeof source === "string") {
    const resolvedSource = assertFilePath(source, "source");
    const srcStat = tryStat(resolvedSource);
    if (!srcStat?.isFile()) {
      throw new LedgerMaintenanceError("BACKUP_NOT_FOUND", `Source ledger database not found: ${resolvedSource}`, "source");
    }
    if (srcStat.size === 0 && !allowUninitialized) {
      throw new LedgerMaintenanceError("INVALID_BACKUP", `Source ledger database is empty: ${resolvedSource}`, "source");
    }
    dbPath = resolvedSource;
  } else if (typeof source === "object" && source !== null && typeof (source as { prepare?: unknown }).prepare === "function") {
    db = source;
    dbPath = discoverMainDbFile(db) ?? ":memory:";
  } else {
    throw new LedgerValidationError("source must be a DatabaseSync instance or filesystem path", "INVALID_SOURCE", "source");
  }

  const createdAt = resolveNow(options?.now);
  const reason = options?.reason?.trim() ? options.reason.trim() : "manual";

  let finalBackupPath: string;
  let backupDir: string;
  if (options?.backupPath !== undefined) {
    finalBackupPath = assertFilePath(options.backupPath, "options.backupPath");
    backupDir = dirname(finalBackupPath);
  } else {
    if (options?.backupDir !== undefined) {
      backupDir = assertFilePath(options.backupDir, "options.backupDir");
    } else if (dbPath !== ":memory:") {
      backupDir = join(dirname(dbPath), "backups");
    } else {
      throw new LedgerValidationError(
        "options.backupDir or options.backupPath is required when backing up an in-memory database",
        "MISSING_BACKUP_DIR",
        "options.backupDir",
      );
    }
    const stamp = createdAt.replaceAll(":", "-").replaceAll(".", "-");
    const uniqueSuffix = randomBytes(4).toString("hex");
    finalBackupPath = join(backupDir, `${sanitizeFileToken(reason)}-${stamp}-${uniqueSuffix}.db`);
  }

  const metaPath = `${finalBackupPath}.meta.json`;

  // Pre-flight checks before opening/mutating any target path
  assertDirectoryUsableOrCreatable(backupDir, "options.backupDir");
  assertNotDirectoryTarget(finalBackupPath, "backupPath");
  assertNotDirectoryTarget(metaPath, "metaPath");
  assertDistinctFiles(finalBackupPath, metaPath, "backupPath", "metaPath");

  if (dbPath !== ":memory:") {
    const sourceBases = Array.from(new Set([dbPath, resolveCanonicalPathForMaybeMissing(dbPath)]));
    for (const sourceBase of sourceBases) {
      assertDistinctFiles(sourceBase, finalBackupPath, "source", "backupPath");
      assertDistinctFiles(sourceBase, metaPath, "source", "metaPath");
      for (const suffix of ["-wal", "-shm", "-journal"] as const) {
        assertDistinctFiles(`${sourceBase}${suffix}`, finalBackupPath, `source${suffix}`, "backupPath");
        assertDistinctFiles(`${sourceBase}${suffix}`, metaPath, `source${suffix}`, "metaPath");
      }
    }
  }

  ensurePrivateDir(backupDir);

  if (db === null) {
    db = openReadableSourceForBackup(dbPath);
    ownsConnection = true;
  }

  let tmpDbPath: string | null = null;
  let tmpMetaPath: string | null = null;
  let dbPublished = false;
  let metaPublished = false;
  let priorMeta:
    | { readonly kind: "file"; readonly content: Buffer }
    | { readonly kind: "symlink"; readonly target: string }
    | null = null;

  try {
    tmpDbPath = createExclusiveTempPath(backupDir, basename(finalBackupPath));
    const pagesCopied = await backup(db, tmpDbPath);
    ensurePrivateFile(tmpDbPath);

    const verified = verifySqliteSnapshot(tmpDbPath, {
      requireInitializedLedger: !allowUninitialized,
      field: "backup.tmpPath",
      migrations,
    });
    const sha256 = computeFileSha256(tmpDbPath);

    const meta: LedgerBackupMeta = {
      createdAt,
      schemaVersion: verified.schemaVersion,
      dbPath,
      backupPath: finalBackupPath,
      pagesCopied,
      sha256,
      reason,
    };

    tmpMetaPath = writeExclusivePrivateFile(backupDir, basename(metaPath), `${JSON.stringify(meta, null, 2)}\n`);

    // Verify metadata file content against temp DB before publishing either artifact
    const metaParsed = JSON.parse(readFileSync(tmpMetaPath, "utf8")) as { sha256?: unknown };
    if (metaParsed.sha256 !== sha256) {
      throw new LedgerMaintenanceError(
        "INVALID_BACKUP_META",
        "Temporary backup metadata checksum verification failed",
        "metaPath",
      );
    }

    // Re-check targets right before publication so a directory target cannot orphan a published artifact
    assertNotDirectoryTarget(finalBackupPath, "backupPath");
    assertNotDirectoryTarget(metaPath, "metaPath");

    // Snapshot any prior metadata (regular file OR symlink) before overwriting so a failed DB rename restores the previous pair.
    const priorMetaLst = tryLstat(metaPath);
    if (priorMetaLst?.isSymbolicLink()) {
      priorMeta = { kind: "symlink", target: readlinkSync(metaPath) };
    } else if (priorMetaLst?.isFile()) {
      priorMeta = { kind: "file", content: readFileSync(metaPath) };
    }

    // Publish .meta.json FIRST: if this rename fails (e.g., EPERM/EISDIR), any prior finalBackupPath stays completely intact.
    renameSync(tmpMetaPath, metaPath);
    metaPublished = true;
    tmpMetaPath = null;
    ensurePrivateFile(metaPath);

    // Publish .db SECOND: if this rename fails, catch block restores prior metaPath (file or symlink) or removes newly created metaPath.
    renameSync(tmpDbPath, finalBackupPath);
    dbPublished = true;
    tmpDbPath = null;
    ensurePrivateFile(finalBackupPath);

    return {
      ...meta,
      metaPath,
      meta,
    };
  } catch (error) {
    if (tmpDbPath !== null) {
      rmSync(tmpDbPath, { force: true });
      cleanupOrphanedDbSidecars(tmpDbPath);
    }
    if (tmpMetaPath !== null) {
      rmSync(tmpMetaPath, { force: true });
    }
    if (metaPublished && !dbPublished) {
      try {
        if (priorMeta?.kind === "symlink") {
          const rollbackLink = join(
            backupDir,
            `.${basename(metaPath)}.rollback-link-${process.pid}-${randomBytes(8).toString("hex")}`,
          );
          try {
            symlinkSync(priorMeta.target, rollbackLink);
            renameSync(rollbackLink, metaPath);
          } catch {
            rmSync(rollbackLink, { force: true });
            rmSync(metaPath, { force: true });
            symlinkSync(priorMeta.target, metaPath);
          }
        } else if (priorMeta?.kind === "file") {
          const restoreTmp = writeExclusivePrivateFile(
            backupDir,
            `${basename(metaPath)}.rollback`,
            priorMeta.content.toString("utf8"),
          );
          try {
            renameSync(restoreTmp, metaPath);
            ensurePrivateFile(metaPath);
          } catch {
            rmSync(restoreTmp, { force: true });
          }
        } else {
          rmSync(metaPath, { force: true });
        }
      } catch {
        // Best-effort rollback of metadata when DB rename fails.
      }
    }
    throw error;
  } finally {
    if (ownsConnection && db !== null) {
      db.close();
    }
  }
}

async function restoreLedgerInternal(
  backupPath: string,
  targetDbPath: string,
  options: RestoreLedgerOptions & { readonly requireInitializedLedger: boolean },
): Promise<RestoreLedgerResult> {
  const resolvedBackupPath = assertFilePath(backupPath, "backupPath");
  const resolvedTargetPath = assertFilePath(targetDbPath, "targetDbPath");
  const metaPath = `${resolvedBackupPath}.meta.json`;
  const migrations = options.migrations ?? LEDGER_MIGRATIONS;

  // Reject same-file aliases via canonical realpath & (dev, ino) across BOTH alias & canonical target DB (both resolved & raw) and ALL sidecars (-wal/-shm/-journal)
  const targetBases = Array.from(
    new Set([
      resolvedTargetPath,
      resolveTargetThroughSymlinks(resolvedTargetPath).finalTargetPath,
      resolveTargetThroughSymlinks(targetDbPath.trim()).finalTargetPath,
    ]),
  );
  for (const targetBase of targetBases) {
    assertDistinctFiles(resolvedBackupPath, targetBase, "backupPath", "targetDbPath");
    assertDistinctFiles(metaPath, targetBase, "backupMetaPath", "targetDbPath");
    assertDistinctFiles(resolvedBackupPath, `${targetBase}.meta.json`, "backupPath", "targetMetaPath");
    for (const suffix of ["-wal", "-shm", "-journal"] as const) {
      assertDistinctFiles(resolvedBackupPath, `${targetBase}${suffix}`, "backupPath", `targetDbPath${suffix}`);
      assertDistinctFiles(metaPath, `${targetBase}${suffix}`, "backupMetaPath", `targetDbPath${suffix}`);
    }
  }
  assertNotDirectoryTarget(resolvedTargetPath, "targetDbPath");

  if (!existsSync(resolvedBackupPath)) {
    throw new LedgerMaintenanceError("BACKUP_NOT_FOUND", `Backup file does not exist: ${resolvedBackupPath}`, "backupPath");
  }

  // Eliminate TOCTOU: copy backupPath ONCE to a private staged file in targetDir, then run ALL verification strictly on stagedPath.
  const targetDir = dirname(resolvedTargetPath);
  ensurePrivateDir(targetDir);
  const stagedPath = createExclusiveTempPath(targetDir, `${basename(resolvedTargetPath)}.restore`);

  try {
    copyFileSync(resolvedBackupPath, stagedPath);
    ensurePrivateFile(stagedPath);

    // Whenever a sidecar .meta.json exists, strictly validate JSON structure, valid 64-hex sha256, and hash of stagedPath.
    verifyBackupMetaFileStrict(stagedPath, metaPath);

    const verifiedStaged = verifySqliteSnapshot(stagedPath, {
      requireInitializedLedger: options.requireInitializedLedger,
      field: "backupPath",
      migrations,
    });

    // Refuse replacing a target DB that is actively held open by another SQLite connection
    if (existsSync(resolvedTargetPath)) {
      assertTargetDbNotBusy(resolvedTargetPath);
    }

    let preservedBackupPath: string | null = null;
    if (options.preserveExistingBackupDir !== undefined && existsSync(resolvedTargetPath)) {
      const preserveDir = assertFilePath(options.preserveExistingBackupDir, "options.preserveExistingBackupDir");
      const preserved = await backupLedger(resolvedTargetPath, {
        backupDir: preserveDir,
        reason: "pre-restore",
        allowUninitialized: !options.requireInitializedLedger,
        migrations,
        ...(options.now !== undefined ? { now: options.now } : {}),
      });
      preservedBackupPath = preserved.backupPath;
    }

    // Re-verify target is still not busy right before publishing, and let SQLite itself remove -wal/-shm via journal_mode = DELETE.
    const targetKind = prepareTargetDbForRestore(resolvedTargetPath);

    if (targetKind === "sqlite") {
      // Restore into existing SQLite inode via SQLite's native online backup API (atomic, honors SQLite locks, no split-brain inode).
      let stagedDb: DatabaseSync | null = null;
      try {
        stagedDb = openReadOnlySnapshot(stagedPath);
        await backup(stagedDb, resolvedTargetPath);
      } catch (error) {
        if (isSqliteBusyError(error)) {
          throw new LedgerMaintenanceError(
            "LEDGER_BUSY",
            `Target ledger database became busy during restore: ${resolvedTargetPath}`,
            "targetDbPath",
          );
        }
        throw error;
      } finally {
        stagedDb?.close();
      }
      ensurePrivateFile(resolvedTargetPath);
      rmSync(stagedPath, { force: true });
      cleanupOrphanedDbSidecars(stagedPath);
    } else if (targetKind === "missing") {
      // Target DB file does not exist on disk, so any leftover sidecars are orphaned and safe to clear before atomic rename.
      cleanupOrphanedDbSidecars(resolvedTargetPath);
      renameSync(stagedPath, resolvedTargetPath);
      ensurePrivateFile(resolvedTargetPath);
    } else {
      // Target was a corrupted/non-SQLite regular file: replace atomically with the verified staged snapshot.
      renameSync(stagedPath, resolvedTargetPath);
      ensurePrivateFile(resolvedTargetPath);
    }

    const verifiedTarget = verifySqliteSnapshot(resolvedTargetPath, {
      requireInitializedLedger: options.requireInitializedLedger,
      field: "targetDbPath",
      migrations,
    });

    return {
      backupPath: resolvedBackupPath,
      targetDbPath: resolvedTargetPath,
      schemaVersion: verifiedTarget.schemaVersion || verifiedStaged.schemaVersion,
      preservedBackupPath,
    };
  } catch (error) {
    rmSync(stagedPath, { force: true });
    cleanupOrphanedDbSidecars(stagedPath);
    throw error;
  }
}

/**
 * Restores a ledger SQLite database from a verified backup file atomically after confirming
 * no active SQLite connection holds the target database.
 */
export async function restoreLedger(
  backupPath: string,
  targetDbPath: string,
  options?: RestoreLedgerOptions,
): Promise<RestoreLedgerResult> {
  return restoreLedgerInternal(backupPath, targetDbPath, {
    ...options,
    requireInitializedLedger: true,
  });
}

/**
 * Runs pending ledger migrations with a pre-migration online backup and automatic
 * file-level rollback if any migration statement fails (even after an internal `COMMIT`).
 * - If `dbPath` did not exist prior to the call and migration fails, removes the newly created
 *   empty SQLite file and sidecars so the filesystem returns to its pre-call state before reporting `rolledBack: true`.
 * - If rollback itself fails (e.g., pre-migration backup was corrupted/missing), preserves the original
 *   migration error in `cause`, attaches `rollbackError`, and sets `rolledBack: false`.
 */
export async function migrateLedgerWithRollback(
  dbPath: string,
  options?: MigrateWithRollbackOptions,
): Promise<MigrateWithRollbackResult> {
  const resolvedDbPath = assertFilePath(dbPath, "dbPath");
  const targetInfo = resolveTargetThroughSymlinks(resolvedDbPath);
  const existedBefore = targetInfo.targetExistedBefore;
  ensurePrivateDir(dirname(resolvedDbPath));
  if (targetInfo.entryWasSymlink) {
    ensurePrivateDir(dirname(targetInfo.finalTargetPath));
  }

  const backupDir = options?.backupDir ?? join(dirname(resolvedDbPath), "backups");
  // Pre-validate backupDir BEFORE creating/opening a new database so invalid backupDir never leaves an empty SQLite behind.
  assertDirectoryUsableOrCreatable(backupDir, "options.backupDir");

  const migrations = options?.migrations ?? LEDGER_MIGRATIONS;
  validateMigrations(migrations);

  const codeByVersion = new Map<number, { readonly migration: Migration; readonly checksum: string }>();
  for (const migration of migrations) {
    codeByVersion.set(migration.version, {
      migration,
      checksum: computeMigrationChecksum(migration.sql),
    });
  }

  let db: DatabaseSync | null = null;

  let currentVersion = 0;
  let targetVersion = 0;
  let preBackup: BackupLedgerResult | null = null;
  const pending: Array<{ readonly migration: Migration; readonly checksum: string }> = [];

  try {
    db = openWriter(resolvedDbPath);
    ensurePrivateFile(resolvedDbPath);

    const hasMigrationTable =
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migration'").get() !== undefined;
    const appliedRows = hasMigrationTable
      ? (db
          .prepare("SELECT version, name, checksum, applied_at FROM schema_migration ORDER BY version ASC")
          .all() as unknown as AppliedMigrationRow[])
      : [];

    const appliedByVersion = new Map<number, AppliedMigrationRow>();
    for (const row of appliedRows) {
      const known = codeByVersion.get(row.version);
      if (!known) {
        throw new LedgerMigrationError(
          "unknown-migration-version",
          `database contains unknown migration v${row.version} ('${row.name}') not present in current code`,
        );
      }
      if (row.name !== known.migration.name) {
        throw new LedgerMigrationError(
          "migration-checksum-mismatch",
          `migration v${row.version} name mismatch: database has '${row.name}', code has '${known.migration.name}'`,
        );
      }
      if (row.checksum !== known.checksum) {
        throw new LedgerMigrationError(
          "migration-checksum-mismatch",
          `migration v${row.version} ('${row.name}') checksum mismatch: database has '${row.checksum}', code has '${known.checksum}'`,
        );
      }
      appliedByVersion.set(row.version, row);
      if (row.version > currentVersion) currentVersion = row.version;
    }

    for (const migration of migrations) {
      if (appliedByVersion.has(migration.version)) continue;
      if (migration.version < currentVersion) {
        throw new LedgerMigrationError(
          "out-of-order-migration",
          `Out-of-order migration v${migration.version} ('${migration.name}') is below current v${currentVersion}`,
        );
      }
      const entry = codeByVersion.get(migration.version);
      if (entry) pending.push(entry);
    }

    if (pending.length === 0) {
      db.close();
      db = null;
      return {
        appliedVersions: [],
        currentVersion,
        fromVersion: currentVersion,
        pendingVersions: [],
        backupPath: null,
        backupMeta: null,
      };
    }

    const pendingVersions = pending.map((entry) => entry.migration.version);
    targetVersion = pendingVersions[pendingVersions.length - 1] ?? currentVersion;
    preBackup = await backupLedger(db, {
      backupDir,
      reason: `pre-migrate-v${currentVersion}-to-v${targetVersion}`,
      allowUninitialized: currentVersion === 0,
      migrations,
      ...(options?.now !== undefined ? { now: options.now } : {}),
    });

    const appliedVersions: number[] = [];
    db.exec("BEGIN IMMEDIATE;");
    try {
      db.exec(CREATE_SCHEMA_MIGRATION_SQL);
      const insertMigration = db.prepare(
        "INSERT INTO schema_migration (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
      );
      for (const { migration, checksum } of pending) {
        db.exec(migration.sql);
        const appliedAt = resolveNow(options?.now);
        insertMigration.run(migration.version, migration.name, checksum, appliedAt);
        appliedVersions.push(migration.version);
      }
      db.exec("COMMIT;");
    } catch (migrationError) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore if SQLite already terminated or committed the transaction.
      }

      // Close writer immediately before restoring or removing the database file.
      db.close();
      db = null;

      try {
        if (!existedBefore) {
          // Database did not exist before this call: remove the newly created target DB and sidecars (preserving pre-existing symlinks).
          rmSync(targetInfo.finalTargetPath, { force: true });
          cleanupOrphanedDbSidecars(targetInfo.finalTargetPath);
          if (!targetInfo.entryWasSymlink) {
            rmSync(resolvedDbPath, { force: true });
          }
          cleanupOrphanedDbSidecars(resolvedDbPath);
          if (existsSync(targetInfo.finalTargetPath)) {
            throw new LedgerMaintenanceError(
              "INVALID_SQLITE_FILE",
              `Failed to remove newly created database file during rollback: ${targetInfo.finalTargetPath}`,
              "dbPath",
            );
          }
        } else {
          await restoreLedgerInternal(preBackup.backupPath, resolvedDbPath, {
            requireInitializedLedger: currentVersion >= 1,
            migrations,
            ...(options?.now !== undefined ? { now: options.now } : {}),
          });

          const restored = verifySqliteSnapshot(resolvedDbPath, {
            requireInitializedLedger: currentVersion >= 1,
            field: "dbPath",
            migrations,
          });
          if (restored.schemaVersion !== currentVersion) {
            throw new LedgerMaintenanceError(
              "ROLLBACK_VERSION_MISMATCH",
              `Restored schema version mismatch: expected v${currentVersion}, got v${restored.schemaVersion}`,
              "dbPath",
            );
          }
        }
      } catch (rollbackError) {
        throw new LedgerMigrationRollbackError({
          message: `Migration v${currentVersion} -> v${targetVersion} failed (${migrationError instanceof Error ? migrationError.message : String(migrationError)}) and automatic rollback also failed (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`,
          rolledBack: false,
          restoredFromBackupPath: preBackup.backupPath,
          fromVersion: currentVersion,
          targetVersion,
          cause: migrationError,
          rollbackError,
        });
      }

      throw new LedgerMigrationRollbackError({
        message: `Migration v${currentVersion} -> v${targetVersion} failed and was rolled back${existedBefore ? ` from ${preBackup.backupPath}` : " by removing newly created database"}: ${migrationError instanceof Error ? migrationError.message : String(migrationError)}`,
        rolledBack: true,
        restoredFromBackupPath: preBackup.backupPath,
        fromVersion: currentVersion,
        targetVersion,
        cause: migrationError,
      });
    }

    db.close();
    db = null;
    ensurePrivateFile(resolvedDbPath);

    return {
      appliedVersions,
      currentVersion: targetVersion,
      fromVersion: currentVersion,
      pendingVersions,
      backupPath: preBackup.backupPath,
      backupMeta: preBackup.meta,
    };
  } catch (error) {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // ignore
      }
      db = null;
    }
    if (!existedBefore) {
      // Never leave behind a freshly created empty SQLite file or sidecars if pre-migration setup/backup/migration fails,
      // and never delete a pre-existing symlink entry pointing to that non-existent target.
      rmSync(targetInfo.finalTargetPath, { force: true });
      cleanupOrphanedDbSidecars(targetInfo.finalTargetPath);
      if (!targetInfo.entryWasSymlink) {
        rmSync(resolvedDbPath, { force: true });
      }
      cleanupOrphanedDbSidecars(resolvedDbPath);
    }
    throw error;
  } finally {
    if (db !== null) {
      db.close();
    }
  }
}

function splitFileStem(fileName: string): string {
  const ext = extname(fileName);
  if (ext.length === 0 || ext === fileName) {
    return fileName;
  }
  return fileName.slice(0, fileName.length - ext.length);
}

/**
 * Strict ownership matcher for direct subdirectories of `screenshotsDir`:
 * exact equality with `<accountId>`, `account-<accountId>`, or any `<draftId>` owned by the account
 * that does NOT collide with another surviving account's directory name (`<otherId>` or `account-<otherId>`).
 */
function isOwnedDirectScreenshotDir(
  dirName: string,
  accountId: AccountId,
  draftIds: ReadonlySet<string>,
  otherAccountDirNames: ReadonlySet<string>,
): boolean {
  if (dirName === String(accountId) || dirName === `account-${accountId}`) {
    return true;
  }
  if (otherAccountDirNames.has(dirName)) {
    return false;
  }
  return draftIds.has(dirName);
}

/**
 * Strict ownership matcher for screenshot files:
 * - Stem equals `<draftId>`, `<captureId>`, or `capture-<captureId>`;
 * - Or explicit pagination / account-draft naming patterns:
 *   `<draftId>_page<digits>.<ext>`, `<draftId>-page-<digits>.<ext>`,
 *   `<accountId>_<draftId>.*`, `account-<accountId>_<draftId>.*`.
 * Never uses loose `startsWith(draftId)` so e.g. `draft` never deletes `draft-2.png`.
 */
function buildAccountScreenshotFileMatcher(
  accountId: AccountId,
  captureIds: readonly CaptureId[],
  draftIds: readonly string[],
): (fileName: string) => boolean {
  const exactStems = new Set<string>();
  const exactFileNames = new Set<string>();
  const patterns: RegExp[] = [];
  const accountIdStr = String(accountId);

  for (const captureId of captureIds) {
    exactStems.add(String(captureId));
    exactStems.add(`capture-${captureId}`);
  }

  for (const draftId of draftIds) {
    exactStems.add(draftId);
    exactFileNames.add(draftId);
    const escapedDraft = escapeRegExp(draftId);
    const escapedAccount = escapeRegExp(accountIdStr);
    // <draftId>_page<digits> or <draftId>-page-<digits>
    patterns.push(new RegExp(`^${escapedDraft}_page\\d+$`));
    patterns.push(new RegExp(`^${escapedDraft}-page-\\d+$`));
    // <accountId>_<draftId> or <accountId>_<draftId>_page<digits> / -page-<digits>
    patterns.push(new RegExp(`^(?:account-)?${escapedAccount}_${escapedDraft}(?:(?:_page|-page-)\\d+)?$`));
  }

  return (fileName: string): boolean => {
    if (exactFileNames.has(fileName)) return true;
    const stem = splitFileStem(fileName);
    if (exactStems.has(stem)) return true;
    for (const pattern of patterns) {
      if (pattern.test(stem)) return true;
    }
    return false;
  };
}

type ScreenshotProtectionScope = {
  readonly dbProtectedCanonicalPaths: ReadonlySet<string>;
  readonly dbProtectedInodes: ReadonlySet<string>;
  readonly plannedRealBackupDir: string;
  readonly backupDirProtectedInodes: ReadonlySet<string>;
};

function collectDirectoryFileInodes(dirPath: string): Set<string> {
  const inodes = new Set<string>();
  const st = tryStat(dirPath);
  if (!st?.isDirectory()) return inodes;

  const visited = new Set<string>();
  const walk = (dir: string): void => {
    let realDir: string;
    try {
      realDir = realpathSync(dir);
    } catch {
      return;
    }
    if (visited.has(realDir)) return;
    visited.add(realDir);

    let names: string[];
    try {
      names = readdirSync(realDir);
    } catch {
      return;
    }
    for (const name of names) {
      const fullPath = join(realDir, name);
      const lst = tryLstat(fullPath);
      if (lst === null) continue;
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        walk(fullPath);
      } else if (lst.isFile()) {
        inodes.add(inodeKey({ dev: lst.dev, ino: lst.ino }));
      }
    }
  };
  walk(dirPath);
  return inodes;
}

function assertScreenshotTargetNotProtected(candidatePath: string, scope: ScreenshotProtectionScope, field: string): void {
  const canonical = resolveCanonicalPathForMaybeMissing(candidatePath);
  if (scope.dbProtectedCanonicalPaths.has(canonical)) {
    throw new LedgerMaintenanceError(
      "INVALID_SCREENSHOTS_DIR",
      `${field} resolves to the ledger database or one of its SQLite sidecars (${canonical})`,
      field,
    );
  }
  if (isPathSameOrInside(scope.plannedRealBackupDir, canonical)) {
    throw new LedgerMaintenanceError(
      "INVALID_SCREENSHOTS_DIR",
      `${field} resolves inside options.backupDir (${canonical})`,
      field,
    );
  }

  const lst = tryLstat(candidatePath);
  if (lst !== null) {
    const lKey = inodeKey({ dev: lst.dev, ino: lst.ino });
    if (scope.dbProtectedInodes.has(lKey)) {
      throw new LedgerMaintenanceError(
        "INVALID_SCREENSHOTS_DIR",
        `${field} shares an inode with the ledger database or one of its SQLite sidecars (${candidatePath})`,
        field,
      );
    }
    if (scope.backupDirProtectedInodes.has(lKey)) {
      throw new LedgerMaintenanceError(
        "INVALID_SCREENSHOTS_DIR",
        `${field} shares an inode with a file inside options.backupDir (${candidatePath})`,
        field,
      );
    }
  }

  const st = tryStat(candidatePath);
  if (st !== null) {
    const sKey = inodeKey({ dev: st.dev, ino: st.ino });
    if (scope.dbProtectedInodes.has(sKey)) {
      throw new LedgerMaintenanceError(
        "INVALID_SCREENSHOTS_DIR",
        `${field} target shares an inode with the ledger database or one of its SQLite sidecars (${candidatePath})`,
        field,
      );
    }
    if (scope.backupDirProtectedInodes.has(sKey)) {
      throw new LedgerMaintenanceError(
        "INVALID_SCREENSHOTS_DIR",
        `${field} target shares an inode with a file inside options.backupDir (${candidatePath})`,
        field,
      );
    }
  }
}

function assertScreenshotsDirSafe(screenshotsDir: string, scope: ScreenshotProtectionScope): string {
  const resolvedRoot = assertFilePath(screenshotsDir, "options.screenshotsDir");
  const lst = tryLstat(resolvedRoot);
  if (lst !== null) {
    const targetStat = lst.isSymbolicLink() ? tryStat(resolvedRoot) : lst;
    if (!targetStat?.isDirectory()) {
      throw new LedgerMaintenanceError(
        "INVALID_SCREENSHOTS_DIR",
        `options.screenshotsDir must be a directory: ${resolvedRoot}`,
        "options.screenshotsDir",
      );
    }
    if (scope.dbProtectedInodes.has(inodeKey({ dev: targetStat.dev, ino: targetStat.ino }))) {
      throw new LedgerMaintenanceError(
        "INVALID_SCREENSHOTS_DIR",
        `options.screenshotsDir resolves to the same inode as the ledger database`,
        "options.screenshotsDir",
      );
    }
  }

  const canonicalRoot = resolveCanonicalPathForMaybeMissing(resolvedRoot);
  for (const protectedDbPath of scope.dbProtectedCanonicalPaths) {
    if (isPathSameOrInside(canonicalRoot, protectedDbPath)) {
      throw new LedgerMaintenanceError(
        "INVALID_SCREENSHOTS_DIR",
        `options.screenshotsDir (${canonicalRoot}) must not contain the ledger database or its sidecars (${protectedDbPath})`,
        "options.screenshotsDir",
      );
    }
  }
  if (
    isPathSameOrInside(canonicalRoot, scope.plannedRealBackupDir) ||
    isPathSameOrInside(scope.plannedRealBackupDir, canonicalRoot)
  ) {
    throw new LedgerMaintenanceError(
      "INVALID_BACKUP_DIR",
      `options.backupDir (${scope.plannedRealBackupDir}) and options.screenshotsDir (${canonicalRoot}) must not overlap`,
      "options.backupDir",
    );
  }
  return canonicalRoot;
}

function collectAccountScreenshotTargets(
  screenshotsDir: string,
  accountId: AccountId,
  captureIds: readonly CaptureId[],
  draftIds: readonly string[],
  otherAccountDirNames: ReadonlySet<string>,
  extraRelativePaths: readonly string[],
  protectionScope: ScreenshotProtectionScope,
): { readonly rootReal: string | null; readonly filesToErase: string[]; readonly dirsToRemove: string[] } {
  const resolvedRoot = assertFilePath(screenshotsDir, "options.screenshotsDir");
  const canonicalRoot = assertScreenshotsDirSafe(resolvedRoot, protectionScope);

  const safeDraftIds: string[] = [];
  for (const draftId of draftIds) {
    safeDraftIds.push(assertSafeIdentifierForFilename(draftId, "capture.draft_id"));
  }
  const safeDraftSet = new Set<string>(safeDraftIds);

  if (!existsSync(resolvedRoot)) {
    // Still validate caller-supplied paths so traversal / protected targets are rejected even if directory doesn't exist yet.
    for (let i = 0; i < extraRelativePaths.length; i += 1) {
      const rel = extraRelativePaths[i] as string;
      const field = `options.extraScreenshotRelativePaths[${i}]`;
      if (typeof rel !== "string" || rel.trim().length === 0 || rel.includes("\0") || isAbsolute(rel)) {
        throw new LedgerMaintenanceError("PATH_TRAVERSAL", `${field} must be a safe relative path`, field);
      }
      const candidate = resolve(join(canonicalRoot, rel));
      if (!isPathStrictlyInside(canonicalRoot, candidate)) {
        throw new LedgerMaintenanceError("PATH_TRAVERSAL", `${field} escapes allowed root directory (${canonicalRoot})`, field);
      }
      assertScreenshotTargetNotProtected(candidate, protectionScope, field);
    }
    return { rootReal: null, filesToErase: [], dirsToRemove: [] };
  }

  const rootStat = tryStat(resolvedRoot);
  if (!rootStat?.isDirectory()) {
    throw new LedgerMaintenanceError(
      "INVALID_SCREENSHOTS_DIR",
      `options.screenshotsDir must be a directory: ${resolvedRoot}`,
      "options.screenshotsDir",
    );
  }
  const rootReal = realpathSync(resolvedRoot);
  const matchesOwnedFile = buildAccountScreenshotFileMatcher(accountId, captureIds, safeDraftIds);

  const filesSet = new Set<string>();
  const dirsSet = new Set<string>();

  const collectRealFilesInDirStrict = (dirPath: string): void => {
    const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name);
      const lst = lstatSync(fullPath);
      if (lst.isSymbolicLink()) {
        // Never follow symlinks escaping rootReal; reject if an owned subtree contains a symlink pointing outside rootReal.
        let realTarget: string;
        try {
          realTarget = realpathSync(fullPath);
        } catch {
          throw new LedgerMaintenanceError(
            "PATH_TRAVERSAL",
            `Broken symlink found in owned screenshot directory: ${fullPath}`,
            "options.screenshotsDir",
          );
        }
        if (!isPathStrictlyInside(rootReal, realTarget)) {
          throw new LedgerMaintenanceError(
            "PATH_TRAVERSAL",
            `Symlink inside owned screenshot directory escapes ${rootReal}: ${fullPath} -> ${realTarget}`,
            "options.screenshotsDir",
          );
        }
        // Even for an intra-root symlink, refuse following directory symlinks; only remove the symlink file itself if non-dir.
        const targetStat = statSync(realTarget);
        if (targetStat.isDirectory()) {
          throw new LedgerMaintenanceError(
            "PATH_TRAVERSAL",
            `Directory symlink inside owned screenshot directory is forbidden: ${fullPath}`,
            "options.screenshotsDir",
          );
        }
        assertScreenshotTargetNotProtected(fullPath, protectionScope, "options.screenshotsDir");
        assertScreenshotTargetNotProtected(realTarget, protectionScope, "options.screenshotsDir");
        filesSet.add(fullPath);
        continue;
      }
      if (lst.isDirectory()) {
        const realDir = realpathSync(fullPath);
        if (!isPathStrictlyInside(rootReal, realDir)) {
          throw new LedgerMaintenanceError(
            "PATH_TRAVERSAL",
            `Subdirectory escapes allowed root directory (${rootReal}): ${realDir}`,
            "options.screenshotsDir",
          );
        }
        if (
          isPathSameOrInside(realDir, protectionScope.plannedRealBackupDir) ||
          isPathSameOrInside(protectionScope.plannedRealBackupDir, realDir)
        ) {
          throw new LedgerMaintenanceError(
            "INVALID_SCREENSHOTS_DIR",
            `Owned screenshot directory overlaps options.backupDir: ${realDir}`,
            "options.screenshotsDir",
          );
        }
        collectRealFilesInDirStrict(realDir);
        dirsSet.add(realDir);
      } else if (lst.isFile()) {
        const realFile = realpathSync(fullPath);
        if (!isPathStrictlyInside(rootReal, realFile)) {
          throw new LedgerMaintenanceError(
            "PATH_TRAVERSAL",
            `File escapes allowed root directory (${rootReal}): ${realFile}`,
            "options.screenshotsDir",
          );
        }
        assertScreenshotTargetNotProtected(realFile, protectionScope, "options.screenshotsDir");
        filesSet.add(realFile);
      }
    }
  };

  for (let i = 0; i < extraRelativePaths.length; i += 1) {
    const rel = extraRelativePaths[i] as string;
    const field = `options.extraScreenshotRelativePaths[${i}]`;
    if (typeof rel !== "string" || rel.trim().length === 0 || rel.includes("\0") || isAbsolute(rel)) {
      throw new LedgerMaintenanceError("PATH_TRAVERSAL", `${field} must be a safe relative path`, field);
    }
    const safeCandidate = assertNoSymlinkEscapeAndWithinRoot(rootReal, join(rootReal, rel), field);
    assertScreenshotTargetNotProtected(safeCandidate, protectionScope, field);

    const lst = tryLstat(safeCandidate);
    if (lst !== null) {
      if (lst.isDirectory()) {
        throw new LedgerMaintenanceError(
          "INVALID_SCREENSHOTS_DIR",
          `${field} must not point to a directory: ${safeCandidate}`,
          field,
        );
      }
      if (lst.isSymbolicLink()) {
        const realTarget = realpathSync(safeCandidate);
        if (statSync(realTarget).isDirectory()) {
          throw new LedgerMaintenanceError(
            "INVALID_SCREENSHOTS_DIR",
            `${field} symlink target must not be a directory: ${safeCandidate} -> ${realTarget}`,
            field,
          );
        }
        assertScreenshotTargetNotProtected(realTarget, protectionScope, field);
        filesSet.add(safeCandidate);
      } else if (lst.isFile()) {
        const realFile = realpathSync(safeCandidate);
        assertScreenshotTargetNotProtected(realFile, protectionScope, field);
        filesSet.add(realFile);
      }
    }
  }

  // Strictly inspect ONLY depth-0 direct children of screenshotsDir:
  // - Direct subdirectories matching `<accountId>`, `account-<accountId>`, or `<draftId>` are collected recursively.
  // - Direct files in screenshotsDir root matching owned draftId/captureId patterns are collected.
  // - NEVER enter other subdirectories (e.g. `screenshotsDir/<otherAccountId>/draft.png`).
  const rootEntries = readdirSync(rootReal, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of rootEntries) {
    const fullPath = join(rootReal, entry.name);
    const lst = lstatSync(fullPath);

    if (lst.isSymbolicLink()) {
      const ownedDirName = isOwnedDirectScreenshotDir(entry.name, accountId, safeDraftSet, otherAccountDirNames);
      const ownedFileName = matchesOwnedFile(entry.name);
      if (ownedDirName || ownedFileName) {
        let realTarget: string;
        try {
          realTarget = realpathSync(fullPath);
        } catch {
          throw new LedgerMaintenanceError(
            "PATH_TRAVERSAL",
            `Matched screenshot symlink is broken: ${fullPath}`,
            "options.screenshotsDir",
          );
        }
        if (!isPathStrictlyInside(rootReal, realTarget)) {
          throw new LedgerMaintenanceError(
            "PATH_TRAVERSAL",
            `Matched screenshot symlink escapes root (${rootReal}): ${fullPath} -> ${realTarget}`,
            "options.screenshotsDir",
          );
        }
        const targetStat = statSync(realTarget);
        if (targetStat.isDirectory()) {
          throw new LedgerMaintenanceError(
            "PATH_TRAVERSAL",
            `Refusing to traverse matched directory symlink: ${fullPath}`,
            "options.screenshotsDir",
          );
        }
        assertScreenshotTargetNotProtected(fullPath, protectionScope, "options.screenshotsDir");
        assertScreenshotTargetNotProtected(realTarget, protectionScope, "options.screenshotsDir");
        filesSet.add(fullPath);
      }
      // Unmatched symlinks (including symlinks pointing outside rootReal) are never followed.
      continue;
    }

    if (lst.isDirectory()) {
      if (!isOwnedDirectScreenshotDir(entry.name, accountId, safeDraftSet, otherAccountDirNames)) {
        // Never descend into unrelated / other-account subdirectories.
        continue;
      }
      const realDir = realpathSync(fullPath);
      if (!isPathStrictlyInside(rootReal, realDir)) {
        throw new LedgerMaintenanceError(
          "PATH_TRAVERSAL",
          `Directory escapes root (${rootReal}): ${realDir}`,
          "options.screenshotsDir",
        );
      }
      if (
        isPathSameOrInside(realDir, protectionScope.plannedRealBackupDir) ||
        isPathSameOrInside(protectionScope.plannedRealBackupDir, realDir)
      ) {
        throw new LedgerMaintenanceError(
          "INVALID_SCREENSHOTS_DIR",
          `Owned screenshot directory overlaps options.backupDir: ${realDir}`,
          "options.screenshotsDir",
        );
      }
      collectRealFilesInDirStrict(realDir);
      dirsSet.add(realDir);
    } else if (lst.isFile() && matchesOwnedFile(entry.name)) {
      const realFile = realpathSync(fullPath);
      if (!isPathStrictlyInside(rootReal, realFile)) {
        throw new LedgerMaintenanceError(
          "PATH_TRAVERSAL",
          `File escapes root (${rootReal}): ${realFile}`,
          "options.screenshotsDir",
        );
      }
      assertScreenshotTargetNotProtected(realFile, protectionScope, "options.screenshotsDir");
      filesSet.add(realFile);
    }
  }

  const filesToErase = Array.from(filesSet).sort();
  // Remove deepest directories first
  const dirsToRemove = Array.from(dirsSet).sort((a, b) => b.split(sep).length - a.split(sep).length || (a < b ? -1 : 1));
  return { rootReal, filesToErase, dirsToRemove };
}

function purgeHistoricalBackupsRecursively(
  rootReal: string,
  skipDirReal: string,
  protectedInodes: ReadonlySet<string>,
): string[] {
  const deletedFiles: string[] = [];

  const walkAndPurge = (dir: string, isRoot: boolean): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const lst = tryLstat(fullPath);
      if (lst === null) continue;

      const entryKey = inodeKey({ dev: lst.dev, ino: lst.ino });
      if (protectedInodes.has(entryKey)) continue;

      if (lst.isSymbolicLink()) {
        // Never follow symlinks when wiping backupDir; unlink the symlink entry itself if inside rootReal
        if (isPathStrictlyInside(rootReal, fullPath)) {
          unlinkSync(fullPath);
          deletedFiles.push(fullPath);
        }
        continue;
      }

      if (lst.isDirectory()) {
        const realDir = realpathSync(fullPath);
        if (realDir === skipDirReal) continue;
        if (!isPathStrictlyInside(rootReal, realDir)) continue;
        walkAndPurge(realDir, false);
        continue;
      }

      if (lst.isFile()) {
        const realFile = realpathSync(fullPath);
        if (!isPathStrictlyInside(rootReal, realFile)) continue;
        const realStat = statSync(realFile);
        if (protectedInodes.has(inodeKey({ dev: realStat.dev, ino: realStat.ino }))) continue;
        secureOverwriteAndUnlink(realFile);
        deletedFiles.push(realFile);
      }
    }

    if (!isRoot && readdirSync(dir).length === 0) {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  walkAndPurge(rootReal, true);
  return deletedFiles;
}

function toChangeCount(value: number | bigint): number {
  return typeof value === "bigint" ? Number(value) : value;
}

/**
 * Permanently removes an account and all account-scoped data per 04-domain-model.md §8-G:
 * 1. Pre-flight validates `dbPath`, `backupDir` (must not be a file/broken symlink and must never contain
 *    the main DB or its WAL/SHM), `accountId`, and screenshot requirements BEFORE modifying a single byte.
 * 2. Acquires an exclusive SQLite lock (`PRAGMA busy_timeout = 0`, `PRAGMA locking_mode = EXCLUSIVE`,
 *    `BEGIN EXCLUSIVE`) so active readers/writers fail fast with `LEDGER_BUSY` instead of corrupting WAL/SHM.
 * 3. Deletes all account-scoped records gated by `purge_grant` and appends an anonymized `purge_log` row.
 *    Note: `run` is a shared immutable schedule table guarded by `run_no_delete` / `run_forward_only_update`
 *    triggers in `schema.ts`; shared `run.error_json` must NEVER persist account-level PII
 *    (`accountId`, `externalKey`, `label`, `maskedNumber`) — account-specific failures belong in `capture.error_json`.
 * 4. Runs `VACUUM` and `PRAGMA wal_checkpoint(TRUNCATE)` under the exclusive connection, strictly checking
 *    `busy === 0 && log === 0 && checkpointed === 0`, and closes cleanly before checking sidecars.
 * 5. Overwrites and removes strictly matched account screenshots inside `screenshotsDir`.
 * 6. Creates and verifies a fresh clean backup in a staging directory first; only after verification passes,
 *    recursively overwrites & removes all historical backups inside `backupDir` and atomically publishes the clean backup.
 */
export async function purgeAccount(
  dbPath: string,
  accountId: AccountId,
  options?: PurgeAccountOptions,
): Promise<PurgeAccountResult> {
  const resolvedDbPath = assertFilePath(dbPath, "dbPath");
  const dbStat = tryStat(resolvedDbPath);
  if (!dbStat?.isFile()) {
    throw new LedgerMaintenanceError("BACKUP_NOT_FOUND", `Ledger database not found: ${resolvedDbPath}`, "dbPath");
  }
  if (typeof accountId !== "number" || !Number.isSafeInteger(accountId) || accountId < 1) {
    throw new LedgerValidationError(
      `accountId must be a positive safe integer, got '${String(accountId)}'`,
      "INVALID_ACCOUNT_ID",
      "accountId",
    );
  }

  // Pre-flight 1: Resolve real DB path & protected inodes BEFORE touching the database
  const realDbPath = realpathSync(resolvedDbPath);
  const dbProtectedCanonicalPaths = new Set<string>([
    realDbPath,
    `${realDbPath}-wal`,
    `${realDbPath}-shm`,
    `${realDbPath}-journal`,
  ]);
  const dbProtectedInodes = new Set<string>();
  dbProtectedInodes.add(inodeKey({ dev: dbStat.dev, ino: dbStat.ino }));
  for (const sidecar of [
    `${resolvedDbPath}-wal`,
    `${resolvedDbPath}-shm`,
    `${resolvedDbPath}-journal`,
    `${realDbPath}-wal`,
    `${realDbPath}-shm`,
    `${realDbPath}-journal`,
  ]) {
    const s = tryStat(sidecar);
    if (s) dbProtectedInodes.add(inodeKey({ dev: s.dev, ino: s.ino }));
  }

  // Pre-flight 2: Strictly validate backupDir (not a file/bad symlink, writable, and NEVER contains main DB or sidecars)
  const backupDir =
    options?.backupDir !== undefined
      ? assertFilePath(options.backupDir, "options.backupDir")
      : join(dirname(resolvedDbPath), "backups");
  const plannedRealBackupDir = assertDirectoryUsableOrCreatable(backupDir, "options.backupDir");

  for (const protectedPath of dbProtectedCanonicalPaths) {
    if (isPathSameOrInside(plannedRealBackupDir, protectedPath)) {
      throw new LedgerMaintenanceError(
        "INVALID_BACKUP_DIR",
        `options.backupDir (${plannedRealBackupDir}) must not contain the ledger database or its sidecar files (${protectedPath})`,
        "options.backupDir",
      );
    }
  }
  const existingBackupDirStat = tryStat(backupDir);
  if (
    existingBackupDirStat &&
    dbProtectedInodes.has(inodeKey({ dev: existingBackupDirStat.dev, ino: existingBackupDirStat.ino }))
  ) {
    throw new LedgerMaintenanceError(
      "INVALID_BACKUP_DIR",
      `options.backupDir resolves to the same inode as the ledger database`,
      "options.backupDir",
    );
  }

  const extraScreenshots = options?.extraScreenshotRelativePaths ?? [];
  if (options?.screenshotsDir === undefined && extraScreenshots.length > 0) {
    throw new LedgerValidationError(
      "options.screenshotsDir is required when options.extraScreenshotRelativePaths is provided",
      "MISSING_SCREENSHOTS_DIR",
      "options.screenshotsDir",
    );
  }

  const screenshotProtectionScope: ScreenshotProtectionScope = {
    dbProtectedCanonicalPaths,
    dbProtectedInodes,
    plannedRealBackupDir,
    backupDirProtectedInodes: collectDirectoryFileInodes(backupDir),
  };

  if (options?.screenshotsDir !== undefined) {
    assertScreenshotsDirSafe(options.screenshotsDir, screenshotProtectionScope);
  }

  // Pre-flight 3 (strictly READ-ONLY): verify account existence, gather capture/draft metadata,
  // enforce screenshotsDir requirements, and validate all screenshot targets BEFORE opening a writer
  // or executing any mutating PRAGMA (e.g., PRAGMA journal_mode = WAL).
  let screenshotTargets: { readonly rootReal: string | null; readonly filesToErase: string[]; readonly dirsToRemove: string[] } =
    {
      rootReal: null,
      filesToErase: [],
      dirsToRemove: [],
    };

  let roDb: DatabaseSync | null = null;
  try {
    roDb = new DatabaseSync(resolvedDbPath, { readOnly: true });
    roDb.exec("PRAGMA query_only = ON;");
    roDb.exec("PRAGMA busy_timeout = 0;");

    const existsRow = roDb.prepare("SELECT id FROM account WHERE id = ?").get(accountId);
    if (!existsRow) {
      throw new LedgerValidationError(`Account ${accountId} does not exist`, "ACCOUNT_NOT_FOUND", "accountId");
    }

    const captureColumns = roDb.prepare("PRAGMA table_info(capture)").all() as Array<{ name: string }>;
    const hasSourceTypeColumn = captureColumns.some((col) => col.name === "source_type");

    const captureRows = (
      hasSourceTypeColumn
        ? roDb.prepare("SELECT id, draft_id, source_type FROM capture WHERE account_id = ?").all(accountId)
        : roDb.prepare("SELECT id, draft_id FROM capture WHERE account_id = ?").all(accountId)
    ) as Array<{ id: number; draft_id: string | null; source_type?: string | null }>;

    const captureIds = captureRows.map((row) => row.id);
    const draftIds = Array.from(
      new Set(captureRows.map((row) => row.draft_id).filter((d): d is string => typeof d === "string" && d.length > 0)),
    );
    const hasScreenshotCaptures = captureRows.some(
      (row) => row.source_type === "screenshot" || (typeof row.draft_id === "string" && row.draft_id.length > 0),
    );

    if (hasScreenshotCaptures && options?.screenshotsDir === undefined && options?.allowSkipScreenshots !== true) {
      throw new LedgerMaintenanceError(
        "SCREENSHOTS_DIR_REQUIRED",
        `Account ${accountId} has screenshot/import captures; provide options.screenshotsDir or explicitly pass allowSkipScreenshots: true`,
        "options.screenshotsDir",
      );
    }

    if (options?.screenshotsDir !== undefined) {
      const otherAccountRows = roDb.prepare("SELECT id FROM account WHERE id <> ?").all(accountId) as Array<{ id: number }>;
      const otherAccountDirNames = new Set<string>();
      for (const row of otherAccountRows) {
        otherAccountDirNames.add(String(row.id));
        otherAccountDirNames.add(`account-${row.id}`);
      }
      screenshotTargets = collectAccountScreenshotTargets(
        options.screenshotsDir,
        accountId,
        captureIds,
        draftIds,
        otherAccountDirNames,
        extraScreenshots,
        screenshotProtectionScope,
      );
    }
  } catch (error) {
    if (error instanceof LedgerValidationError) {
      throw error;
    }
    if (isSqliteBusyError(error)) {
      throw new LedgerMaintenanceError(
        "LEDGER_BUSY",
        `Ledger database is currently locked by another connection: ${resolvedDbPath}`,
        "dbPath",
      );
    }
    throw error;
  } finally {
    if (roDb !== null) {
      roDb.close();
    }
  }

  // Reject before opening writer if any in-process reader/writer handle is still open.
  if (hasActiveLedgerConnection(resolvedDbPath)) {
    throw new LedgerMaintenanceError(
      "LEDGER_BUSY",
      `Cannot purge account ${accountId}: ledger database is currently open by another active connection in this process`,
      "dbPath",
    );
  }

  let db: DatabaseSync | null = null;
  let dbClosed = false;
  let deletedCounts: PurgeDeletedCounts;
  let purgeLogId: PurgeLogId;

  try {
    try {
      db = openWriter(resolvedDbPath);
    } catch (error) {
      if (isSqliteBusyError(error)) {
        throw new LedgerMaintenanceError(
          "LEDGER_BUSY",
          `Ledger database is currently locked by another connection: ${resolvedDbPath}`,
          "dbPath",
        );
      }
      throw error;
    }

    if (pragma(db, "secure_delete") !== 1) {
      throw new LedgerValidationError("PRAGMA secure_delete must be ON (1) before purgeAccount", "UNSAFE_PRAGMA", "db");
    }
    if (pragma(db, "foreign_keys") !== 1) {
      throw new LedgerValidationError("PRAGMA foreign_keys must be ON (1) before purgeAccount", "UNSAFE_PRAGMA", "db");
    }
    if (pragma(db, "recursive_triggers") !== 1) {
      throw new LedgerValidationError("PRAGMA recursive_triggers must be ON (1) before purgeAccount", "UNSAFE_PRAGMA", "db");
    }

    // Acquire exclusive lock BEFORE mutating anything to guarantee no active reader/writer holds the ledger.
    db.exec("PRAGMA busy_timeout = 0;");
    db.exec("PRAGMA locking_mode = EXCLUSIVE;");
    try {
      db.exec("BEGIN EXCLUSIVE;");
    } catch (error) {
      if (isSqliteBusyError(error)) {
        throw new LedgerMaintenanceError(
          "LEDGER_BUSY",
          `Cannot purge account ${accountId}: ledger database has another active connection or transaction`,
          "dbPath",
        );
      }
      throw error;
    }

    try {
      const existsRow = db.prepare("SELECT id FROM account WHERE id = ?").get(accountId);
      if (!existsRow) {
        throw new LedgerValidationError(`Account ${accountId} does not exist`, "ACCOUNT_NOT_FOUND", "accountId");
      }

      const captureColumns = db.prepare("PRAGMA table_info(capture)").all() as Array<{ name: string }>;
      const hasSourceTypeColumn = captureColumns.some((col) => col.name === "source_type");

      const captureRows = (
        hasSourceTypeColumn
          ? db.prepare("SELECT id, draft_id, source_type FROM capture WHERE account_id = ?").all(accountId)
          : db.prepare("SELECT id, draft_id FROM capture WHERE account_id = ?").all(accountId)
      ) as Array<{ id: number; draft_id: string | null; source_type?: string | null }>;

      const captureIds = captureRows.map((row) => row.id);
      const draftIds = Array.from(
        new Set(captureRows.map((row) => row.draft_id).filter((d): d is string => typeof d === "string" && d.length > 0)),
      );
      const hasScreenshotCaptures = captureRows.some(
        (row) => row.source_type === "screenshot" || (typeof row.draft_id === "string" && row.draft_id.length > 0),
      );

      if (hasScreenshotCaptures && options?.screenshotsDir === undefined && options?.allowSkipScreenshots !== true) {
        throw new LedgerMaintenanceError(
          "SCREENSHOTS_DIR_REQUIRED",
          `Account ${accountId} has screenshot/import captures; provide options.screenshotsDir or explicitly pass allowSkipScreenshots: true`,
          "options.screenshotsDir",
        );
      }

      // Re-validate screenshot targets under the exclusive lock before modifying any table row.
      if (options?.screenshotsDir !== undefined) {
        const otherAccountRows = db.prepare("SELECT id FROM account WHERE id <> ?").all(accountId) as Array<{ id: number }>;
        const otherAccountDirNames = new Set<string>();
        for (const row of otherAccountRows) {
          otherAccountDirNames.add(String(row.id));
          otherAccountDirNames.add(`account-${row.id}`);
        }
        screenshotTargets = collectAccountScreenshotTargets(
          options.screenshotsDir,
          accountId,
          captureIds,
          draftIds,
          otherAccountDirNames,
          extraScreenshots,
          screenshotProtectionScope,
        );
      }

      const accountRef = String(accountId);
      const purgedAt = resolveNow(options?.now);

      db.prepare("INSERT INTO purge_grant (account_id, granted_at) VALUES (?, ?)").run(accountId, purgedAt);

      const waiverRes = db
        .prepare("DELETE FROM capture_waiver WHERE capture_id IN (SELECT id FROM capture WHERE account_id = ?)")
        .run(accountId);
      const lineRes = db
        .prepare("DELETE FROM position_line WHERE capture_id IN (SELECT id FROM capture WHERE account_id = ?)")
        .run(accountId);
      const captureRes = db.prepare("DELETE FROM capture WHERE account_id = ?").run(accountId);
      const flagRes = db.prepare("DELETE FROM account_flag WHERE account_id = ?").run(accountId);

      let labelHistoryDeleted = 0;
      const hasLabelHistory =
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'account_label_history'").get() !== undefined;
      if (hasLabelHistory) {
        const labelRes = db.prepare("DELETE FROM account_label_history WHERE account_id = ?").run(accountId);
        labelHistoryDeleted = toChangeCount(labelRes.changes);
      }

      const aliasBindingRes = db
        .prepare(
          "DELETE FROM alias_binding WHERE alias_id IN (SELECT id FROM alias WHERE scope_kind = 'account' AND scope_ref = ?)",
        )
        .run(accountRef);
      const aliasRes = db.prepare("DELETE FROM alias WHERE scope_kind = 'account' AND scope_ref = ?").run(accountRef);
      const accountRes = db.prepare("DELETE FROM account WHERE id = ?").run(accountId);

      // Explicitly ensure purge_grant was cascade-removed
      db.prepare("DELETE FROM purge_grant WHERE account_id = ?").run(accountId);

      const logRes = db.prepare("INSERT INTO purge_log (purged_at, note) VALUES (?, ?)").run(purgedAt, "account purged");
      purgeLogId = toChangeCount(logRes.lastInsertRowid);

      deletedCounts = {
        account: toChangeCount(accountRes.changes),
        capture: toChangeCount(captureRes.changes),
        positionLine: toChangeCount(lineRes.changes),
        captureWaiver: toChangeCount(waiverRes.changes),
        accountFlag: toChangeCount(flagRes.changes),
        accountLabelHistory: labelHistoryDeleted,
        aliasBinding: toChangeCount(aliasBindingRes.changes),
        alias: toChangeCount(aliasRes.changes),
      };

      db.exec("COMMIT;");
    } catch (error) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // ignore rollback error
      }
      throw error;
    }

    // Under exclusive lock: truncate WAL, rebuild entire DB via VACUUM, verify WAL truncate strictly,
    // then let SQLite itself remove `-wal` and `-shm` cleanly via `journal_mode = DELETE -> WAL` (zero manual unlink).
    verifyExclusiveWalCheckpointTruncate(db, resolvedDbPath);
    db.exec("VACUUM;");
    verifyExclusiveWalCheckpointTruncate(db, resolvedDbPath);

    const deleteMode = String(pragma(db, "journal_mode = DELETE") ?? "").toLowerCase();
    if (deleteMode !== "delete") {
      throw new LedgerMaintenanceError(
        "WAL_CHECKPOINT_BUSY",
        `Failed to switch ${resolvedDbPath} to DELETE journal_mode to clean WAL/SHM sidecars (got '${deleteMode}')`,
        "dbPath",
      );
    }
    const walMode = String(pragma(db, "journal_mode = WAL") ?? "").toLowerCase();
    if (walMode !== "wal") {
      throw new LedgerMaintenanceError(
        "WAL_CHECKPOINT_BUSY",
        `Failed to restore ${resolvedDbPath} to WAL journal_mode after sidecar cleanup (got '${walMode}')`,
        "dbPath",
      );
    }

    db.close();
    dbClosed = true;
  } finally {
    if (db !== null && !dbClosed) {
      db.close();
    }
  }

  // Read-only verification only (never manually unlink -wal/-shm after closing).
  const walPath = `${resolvedDbPath}-wal`;
  const walStat = tryStat(walPath);
  if (walStat !== null && walStat.size > 0) {
    throw new LedgerMaintenanceError(
      "WAL_CHECKPOINT_BUSY",
      `WAL file ${walPath} is still non-empty (${walStat.size} bytes) after exclusive VACUUM and journal_mode cleanup`,
      "dbPath",
    );
  }
  ensurePrivateFile(resolvedDbPath);

  // Overwrite with zeros and remove strictly verified screenshots inside screenshotsDir.
  const deletedScreenshotPaths: string[] = [];
  for (const filePath of screenshotTargets.filesToErase) {
    const lst = tryLstat(filePath);
    if (lst === null) continue;
    assertScreenshotTargetNotProtected(filePath, screenshotProtectionScope, "options.screenshotsDir");
    if (screenshotTargets.rootReal !== null && !lst.isSymbolicLink()) {
      const realFile = realpathSync(filePath);
      if (!isPathStrictlyInside(screenshotTargets.rootReal, realFile)) {
        throw new LedgerMaintenanceError(
          "PATH_TRAVERSAL",
          `Refusing to delete file outside screenshotsDir: ${realFile}`,
          "options.screenshotsDir",
        );
      }
      assertScreenshotTargetNotProtected(realFile, screenshotProtectionScope, "options.screenshotsDir");
    }
    secureOverwriteAndUnlink(filePath);
    deletedScreenshotPaths.push(filePath);
  }
  for (const dirPath of screenshotTargets.dirsToRemove) {
    if (existsSync(dirPath)) {
      rmSync(dirPath, { recursive: true, force: true });
    }
  }

  // Safe clean backup replacement order:
  // 1) Create and verify the new clean backup inside a private staging dir first.
  // 2) Only after the clean backup passes integrity/schema/meta verification, recursively wipe old backups.
  // 3) Atomically publish the new clean backup + .meta.json into backupDir.
  ensurePrivateDir(backupDir);
  const realBackupDir = realpathSync(backupDir);
  for (const protectedPath of dbProtectedCanonicalPaths) {
    if (isPathSameOrInside(realBackupDir, protectedPath)) {
      throw new LedgerMaintenanceError(
        "INVALID_BACKUP_DIR",
        `options.backupDir (${realBackupDir}) must not contain the ledger database (${protectedPath})`,
        "options.backupDir",
      );
    }
  }

  const createdAt = resolveNow(options?.now);
  const stamp = createdAt.replaceAll(":", "-").replaceAll(".", "-");
  const finalBackupFileName = `post-purge-${stamp}-${randomBytes(4).toString("hex")}.db`;
  const finalBackupPath = join(realBackupDir, finalBackupFileName);
  const finalMetaPath = `${finalBackupPath}.meta.json`;

  const stagingDir = join(realBackupDir, `.purge-staging-${process.pid}-${randomBytes(6).toString("hex")}`);
  ensurePrivateDir(stagingDir);
  const realStagingDir = realpathSync(stagingDir);
  const stagedDbPath = join(realStagingDir, finalBackupFileName);

  let deletedBackupPaths: string[] = [];
  let publishedDb = false;
  let publishedMeta = false;
  let publishedMetaTmp: string | null = null;

  try {
    const stagedBackup = await backupLedger(resolvedDbPath, {
      backupPath: stagedDbPath,
      reason: "post-purge",
      now: () => createdAt,
    });

    // Protect main DB, WAL/SHM/journal, and staged backup files by (dev, ino) before recursive cleanup.
    const protectedInodes = new Set<string>(dbProtectedInodes);
    for (const p of [realStagingDir, stagedBackup.backupPath, stagedBackup.metaPath]) {
      const s = tryStat(p);
      if (s) protectedInodes.add(inodeKey({ dev: s.dev, ino: s.ino }));
    }

    deletedBackupPaths = purgeHistoricalBackupsRecursively(realBackupDir, realStagingDir, protectedInodes);

    const finalMeta: LedgerBackupMeta = {
      ...stagedBackup.meta,
      backupPath: finalBackupPath,
    };
    publishedMetaTmp = writeExclusivePrivateFile(
      realStagingDir,
      basename(finalMetaPath),
      `${JSON.stringify(finalMeta, null, 2)}\n`,
    );

    renameSync(publishedMetaTmp, finalMetaPath);
    publishedMeta = true;
    publishedMetaTmp = null;
    ensurePrivateFile(finalMetaPath);

    renameSync(stagedBackup.backupPath, finalBackupPath);
    publishedDb = true;
    ensurePrivateFile(finalBackupPath);

    // Final verification of published clean backup + metadata
    verifyBackupMetaFileStrict(finalBackupPath, finalMetaPath);
  } catch (error) {
    if (publishedMetaTmp !== null) {
      rmSync(publishedMetaTmp, { force: true });
    }
    if (publishedMeta && !publishedDb) {
      rmSync(finalMetaPath, { force: true });
    }
    throw error;
  } finally {
    rmSync(realStagingDir, { recursive: true, force: true });
  }

  const skippedScreenshots = options?.allowSkipScreenshots === true && options?.screenshotsDir === undefined;

  return {
    purgedAccountId: accountId,
    deletedCounts,
    deletedBackupPaths,
    deletedScreenshotPaths,
    removedScreenshotFiles: deletedScreenshotPaths.length,
    freshBackupPath: finalBackupPath,
    purgeLogId,
    timeMachineNotice: skippedScreenshots ? TIME_MACHINE_PURGE_NOTICE_SKIPPED_SCREENSHOTS : TIME_MACHINE_PURGE_NOTICE,
  };
}

/**
 * Recursively scans files/directories as raw byte buffers for any sensitive needle encoded in UTF-8 or UTF-16LE.
 * Used by V14 to verify zero raw-byte remnants after §8-G account purge.
 */
export function scanFilesForSensitiveNeedles(paths: readonly string[], needles: readonly string[]): SensitiveScanResult {
  if (!Array.isArray(paths)) {
    throw new LedgerValidationError("paths must be an array of file or directory paths", "INVALID_PATHS", "paths");
  }
  if (!Array.isArray(needles) || needles.length === 0) {
    throw new LedgerValidationError("needles must be a non-empty array of strings", "INVALID_NEEDLES", "needles");
  }

  const uniqueNeedles: string[] = [];
  const seenNeedles = new Set<string>();
  for (let i = 0; i < needles.length; i += 1) {
    const needle = needles[i];
    if (typeof needle !== "string" || needle.length === 0) {
      throw new LedgerValidationError(`needles[${i}] must be a non-empty string`, "INVALID_NEEDLE", `needles[${i}]`);
    }
    if (!seenNeedles.has(needle)) {
      seenNeedles.add(needle);
      uniqueNeedles.push(needle);
    }
  }

  const preparedNeedles = uniqueNeedles.map((needle) => ({
    needle,
    utf8: Buffer.from(needle, "utf8"),
    utf16le: Buffer.from(needle, "utf16le"),
  }));

  const collectedFiles: string[] = [];
  const visitedDirs = new Set<string>();
  for (const p of paths) {
    if (typeof p !== "string" || p.trim().length === 0) continue;
    collectFilesRecursively(p, visitedDirs, collectedFiles);
  }
  const scannedFiles = Array.from(new Set(collectedFiles)).sort();

  const matches: SensitiveNeedleMatch[] = [];
  for (const filePath of scannedFiles) {
    const content = readFileSync(filePath);
    if (content.length === 0) continue;

    for (const entry of preparedNeedles) {
      let offset = content.indexOf(entry.utf8, 0);
      while (offset !== -1) {
        matches.push({ filePath, needle: entry.needle, encoding: "utf8", byteOffset: offset });
        offset = content.indexOf(entry.utf8, offset + 1);
      }

      let offset16 = content.indexOf(entry.utf16le, 0);
      while (offset16 !== -1) {
        matches.push({ filePath, needle: entry.needle, encoding: "utf16le", byteOffset: offset16 });
        offset16 = content.indexOf(entry.utf16le, offset16 + 1);
      }
    }
  }

  return {
    scannedFiles,
    matches,
    clean: matches.length === 0,
  };
}
