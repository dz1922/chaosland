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
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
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
 * Required core tables introduced by each known ledger migration version.
 * Used by backup/restore verification to reject non-ledger SQLite files even if they forge `schema_migration`.
 */
const REQUIRED_TABLES_BY_VERSION: Readonly<Record<number, readonly string[]>> = {
  1: [
    "instrument",
    "account",
    "purge_grant",
    "alias",
    "alias_binding",
    "account_flag",
    "run",
    "capture",
    "position_line",
    "capture_waiver",
    "price_point",
    "price_fetch",
    "corporate_action",
    "fundamental_point",
    "setting",
    "purge_log",
  ],
  2: ["account_label_history", "instrument_name_history"],
};

export const TIME_MACHINE_PURGE_NOTICE =
  "该账户在账本主库中的应用层记录已删除并完成 SQLite secure_delete/VACUUM 与 WAL 截断，匹配截图与历史本机备份目录中的旧副本已覆写删除并重建干净备份。请注意：应用层文件清理无法覆盖底层 SSD 磨损均衡区块、APFS 本地快照，或 macOS Time Machine 等外部系统级备份中的历史副本；如需进一步处理系统级历史备份，请手动在 Time Machine 或系统快照中删除对应副本。";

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

function resolveCanonicalPathForMaybeMissing(targetPath: string): string {
  const resolved = resolve(targetPath);
  const existingStat = tryStat(resolved);
  if (existingStat !== null) {
    return realpathSync(resolved);
  }
  // If path is a dangling symlink or does not exist, walk up to the nearest existing ancestor
  const trailingSegments: string[] = [];
  let cursor = resolved;
  while (true) {
    const parent = dirname(cursor);
    if (tryStat(cursor) !== null) {
      const realAncestor = realpathSync(cursor);
      return trailingSegments.length === 0 ? realAncestor : join(realAncestor, ...trailingSegments.reverse());
    }
    if (parent === cursor) {
      return resolved;
    }
    trailingSegments.push(basename(cursor));
    cursor = parent;
  }
}

function resolveCanonicalFileIdentity(filePath: string): CanonicalFileIdentity {
  const resolvedPath = resolve(filePath);
  const st = tryStat(resolvedPath);
  const canonicalPath = resolveCanonicalPathForMaybeMissing(resolvedPath);
  return {
    resolvedPath,
    canonicalPath,
    inode: st ? { dev: st.dev, ino: st.ino } : null,
  };
}

function areSameFile(a: CanonicalFileIdentity, b: CanonicalFileIdentity): boolean {
  if (a.canonicalPath === b.canonicalPath) return true;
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

function isPathSameOrInside(parentReal: string, candidateReal: string): boolean {
  const rel = relative(parentReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isPathStrictlyInside(parentReal: string, candidateReal: string): boolean {
  const rel = relative(parentReal, candidateReal);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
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

function cleanupWalSidecars(dbPath: string): void {
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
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
  const st = tryStat(targetDbPath);
  if (!st?.isFile() || st.size === 0) return;

  let probe: DatabaseSync | null = null;
  let inTx = false;
  try {
    probe = new DatabaseSync(targetDbPath);
    probe.exec("PRAGMA busy_timeout = 0;");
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

    // Ensure contiguous migrations up to maxVersion and all required core tables exist
    for (const migration of migrations) {
      if (migration.version > maxVersion) break;
      if (!appliedVersions.has(migration.version)) {
        throw new LedgerMaintenanceError(
          "INVALID_SCHEMA_MIGRATION",
          `SQLite file ${filePath} is missing migration v${migration.version} below v${maxVersion}`,
          options.field,
        );
      }
      const requiredTables = REQUIRED_TABLES_BY_VERSION[migration.version];
      if (requiredTables) {
        const missingTables = requiredTables.filter((tableName) => !existingTables.has(tableName));
        if (missingTables.length > 0) {
          throw new LedgerMaintenanceError(
            "MISSING_CORE_TABLES",
            `SQLite file ${filePath} is missing required ledger tables for v${migration.version}: ${missingTables.join(", ")}`,
            options.field,
          );
        }
      }
    }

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
    assertDistinctFiles(dbPath, finalBackupPath, "source", "backupPath");
    assertDistinctFiles(dbPath, metaPath, "source", "metaPath");
    assertDistinctFiles(`${dbPath}-wal`, finalBackupPath, "source-wal", "backupPath");
    assertDistinctFiles(`${dbPath}-shm`, finalBackupPath, "source-shm", "backupPath");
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

    // Re-check targets right before publication so a directory target cannot orphan a published .db
    assertNotDirectoryTarget(finalBackupPath, "backupPath");
    assertNotDirectoryTarget(metaPath, "metaPath");

    renameSync(tmpDbPath, finalBackupPath);
    dbPublished = true;
    tmpDbPath = null;
    ensurePrivateFile(finalBackupPath);

    renameSync(tmpMetaPath, metaPath);
    metaPublished = true;
    tmpMetaPath = null;
    ensurePrivateFile(metaPath);

    return {
      ...meta,
      metaPath,
      meta,
    };
  } catch (error) {
    if (tmpDbPath !== null) {
      rmSync(tmpDbPath, { force: true });
      cleanupWalSidecars(tmpDbPath);
    }
    if (tmpMetaPath !== null) {
      rmSync(tmpMetaPath, { force: true });
    }
    if (dbPublished && !metaPublished) {
      rmSync(finalBackupPath, { force: true });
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

  // Reject same-file aliases via canonical realpath & (dev, ino)
  assertDistinctFiles(resolvedBackupPath, resolvedTargetPath, "backupPath", "targetDbPath");
  assertDistinctFiles(metaPath, resolvedTargetPath, "backupMetaPath", "targetDbPath");
  assertDistinctFiles(resolvedBackupPath, `${resolvedTargetPath}.meta.json`, "backupPath", "targetMetaPath");
  assertNotDirectoryTarget(resolvedTargetPath, "targetDbPath");

  if (!existsSync(resolvedBackupPath)) {
    throw new LedgerMaintenanceError("BACKUP_NOT_FOUND", `Backup file does not exist: ${resolvedBackupPath}`, "backupPath");
  }

  // Whenever a sidecar .meta.json exists, strictly validate JSON structure, valid 64-hex sha256, and file hash match.
  verifyBackupMetaFileStrict(resolvedBackupPath, metaPath);

  const verifiedSource = verifySqliteSnapshot(resolvedBackupPath, {
    requireInitializedLedger: options.requireInitializedLedger,
    field: "backupPath",
    migrations,
  });

  // Refuse replacing a target DB that is actively held open by another SQLite connection (never unlink WAL/SHM under live handles)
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

  const targetDir = dirname(resolvedTargetPath);
  ensurePrivateDir(targetDir);
  const tmpTarget = createExclusiveTempPath(targetDir, `${basename(resolvedTargetPath)}.restore`);

  try {
    copyFileSync(resolvedBackupPath, tmpTarget);
    ensurePrivateFile(tmpTarget);

    verifySqliteSnapshot(tmpTarget, {
      requireInitializedLedger: options.requireInitializedLedger,
      field: "targetDbPath.tmp",
      migrations,
    });

    // Re-verify target is still not busy right before swapping
    if (existsSync(resolvedTargetPath)) {
      assertTargetDbNotBusy(resolvedTargetPath);
    }

    // Remove stale WAL/SHM sidecars only after verifying no live connection holds the target database
    cleanupWalSidecars(resolvedTargetPath);
    renameSync(tmpTarget, resolvedTargetPath);
    ensurePrivateFile(resolvedTargetPath);
    cleanupWalSidecars(resolvedTargetPath);

    const verifiedTarget = verifySqliteSnapshot(resolvedTargetPath, {
      requireInitializedLedger: options.requireInitializedLedger,
      field: "targetDbPath",
      migrations,
    });

    return {
      backupPath: resolvedBackupPath,
      targetDbPath: resolvedTargetPath,
      schemaVersion: verifiedTarget.schemaVersion || verifiedSource.schemaVersion,
      preservedBackupPath,
    };
  } catch (error) {
    rmSync(tmpTarget, { force: true });
    cleanupWalSidecars(tmpTarget);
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
  const existedBefore = existsSync(resolvedDbPath);
  ensurePrivateDir(dirname(resolvedDbPath));

  const migrations = options?.migrations ?? LEDGER_MIGRATIONS;
  validateMigrations(migrations);

  const codeByVersion = new Map<number, { readonly migration: Migration; readonly checksum: string }>();
  for (const migration of migrations) {
    codeByVersion.set(migration.version, {
      migration,
      checksum: computeMigrationChecksum(migration.sql),
    });
  }

  let db: DatabaseSync | null = openWriter(resolvedDbPath);
  ensurePrivateFile(resolvedDbPath);

  let currentVersion = 0;
  let targetVersion = 0;
  let preBackup: BackupLedgerResult | null = null;
  const pending: Array<{ readonly migration: Migration; readonly checksum: string }> = [];

  try {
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
    const backupDir = options?.backupDir ?? join(dirname(resolvedDbPath), "backups");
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
          // Database did not exist before this call: remove the newly created DB and sidecars to restore pre-call filesystem state.
          rmSync(resolvedDbPath, { force: true });
          cleanupWalSidecars(resolvedDbPath);
          if (existsSync(resolvedDbPath)) {
            throw new LedgerMaintenanceError(
              "INVALID_SQLITE_FILE",
              `Failed to remove newly created database file during rollback: ${resolvedDbPath}`,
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
 * exact equality with `<accountId>`, `account-<accountId>`, or any `<draftId>` owned by the account (never prefix match).
 */
function isOwnedDirectScreenshotDir(dirName: string, accountId: AccountId, draftIds: ReadonlySet<string>): boolean {
  if (dirName === String(accountId) || dirName === `account-${accountId}`) {
    return true;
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

function collectAccountScreenshotTargets(
  screenshotsDir: string,
  accountId: AccountId,
  captureIds: readonly CaptureId[],
  draftIds: readonly string[],
  extraRelativePaths: readonly string[],
): { readonly rootReal: string | null; readonly filesToErase: string[]; readonly dirsToRemove: string[] } {
  const resolvedRoot = assertFilePath(screenshotsDir, "options.screenshotsDir");
  const safeDraftIds: string[] = [];
  for (const draftId of draftIds) {
    safeDraftIds.push(assertSafeIdentifierForFilename(draftId, "capture.draft_id"));
  }
  const safeDraftSet = new Set<string>(safeDraftIds);

  if (!existsSync(resolvedRoot)) {
    // Still validate caller-supplied paths so traversal attempts are rejected even if directory doesn't exist yet.
    for (let i = 0; i < extraRelativePaths.length; i += 1) {
      const rel = extraRelativePaths[i] as string;
      if (typeof rel !== "string" || rel.trim().length === 0 || rel.includes("\0") || isAbsolute(rel)) {
        throw new LedgerMaintenanceError(
          "PATH_TRAVERSAL",
          `options.extraScreenshotRelativePaths[${i}] must be a safe relative path`,
          `options.extraScreenshotRelativePaths[${i}]`,
        );
      }
      if (!isPathStrictlyInside(resolvedRoot, resolve(join(resolvedRoot, rel)))) {
        throw new LedgerMaintenanceError(
          "PATH_TRAVERSAL",
          `options.extraScreenshotRelativePaths[${i}] escapes allowed root directory (${resolvedRoot})`,
          `options.extraScreenshotRelativePaths[${i}]`,
        );
      }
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
        filesSet.add(realFile);
      }
    }
  };

  for (let i = 0; i < extraRelativePaths.length; i += 1) {
    const rel = extraRelativePaths[i] as string;
    if (typeof rel !== "string" || rel.trim().length === 0 || rel.includes("\0") || isAbsolute(rel)) {
      throw new LedgerMaintenanceError(
        "PATH_TRAVERSAL",
        `options.extraScreenshotRelativePaths[${i}] must be a safe relative path`,
        `options.extraScreenshotRelativePaths[${i}]`,
      );
    }
    const safeCandidate = assertNoSymlinkEscapeAndWithinRoot(
      rootReal,
      join(rootReal, rel),
      `options.extraScreenshotRelativePaths[${i}]`,
    );
    const lst = tryLstat(safeCandidate);
    if (lst !== null) {
      if (lst.isSymbolicLink() || lst.isFile()) {
        filesSet.add(lst.isSymbolicLink() ? safeCandidate : realpathSync(safeCandidate));
      } else if (lst.isDirectory()) {
        const realDir = realpathSync(safeCandidate);
        collectRealFilesInDirStrict(realDir);
        dirsSet.add(realDir);
      }
    }
  }

  // Walk screenshotsDir checking every entry via lstatSync (never following directory symlinks).
  const walk = (dir: string, depth: number): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const lst = lstatSync(fullPath);

      if (lst.isSymbolicLink()) {
        // Check whether this symlink has a matching owned name (direct subdir or file) or escapes rootReal.
        const ownedDirName = depth === 0 && isOwnedDirectScreenshotDir(entry.name, accountId, safeDraftSet);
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
          filesSet.add(fullPath);
        }
        // Unmatched symlinks (including symlinks pointing outside rootReal) are never followed.
        continue;
      }

      if (lst.isDirectory()) {
        const realDir = realpathSync(fullPath);
        if (!isPathStrictlyInside(rootReal, realDir)) {
          throw new LedgerMaintenanceError(
            "PATH_TRAVERSAL",
            `Directory escapes root (${rootReal}): ${realDir}`,
            "options.screenshotsDir",
          );
        }
        if (depth === 0 && isOwnedDirectScreenshotDir(entry.name, accountId, safeDraftSet)) {
          collectRealFilesInDirStrict(realDir);
          dirsSet.add(realDir);
        } else {
          walk(realDir, depth + 1);
        }
      } else if (lst.isFile() && matchesOwnedFile(entry.name)) {
        const realFile = realpathSync(fullPath);
        if (!isPathStrictlyInside(rootReal, realFile)) {
          throw new LedgerMaintenanceError(
            "PATH_TRAVERSAL",
            `File escapes root (${rootReal}): ${realFile}`,
            "options.screenshotsDir",
          );
        }
        filesSet.add(realFile);
      }
    }
  };

  walk(rootReal, 0);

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
  const dbProtectedInodes = new Set<string>();
  dbProtectedInodes.add(inodeKey({ dev: dbStat.dev, ino: dbStat.ino }));
  for (const sidecar of [`${resolvedDbPath}-wal`, `${resolvedDbPath}-shm`, `${realDbPath}-wal`, `${realDbPath}-shm`]) {
    const s = tryStat(sidecar);
    if (s) dbProtectedInodes.add(inodeKey({ dev: s.dev, ino: s.ino }));
  }

  // Pre-flight 2: Strictly validate backupDir (not a file/bad symlink, writable, and NEVER contains main DB or WAL/SHM)
  const backupDir =
    options?.backupDir !== undefined
      ? assertFilePath(options.backupDir, "options.backupDir")
      : join(dirname(resolvedDbPath), "backups");
  const plannedRealBackupDir = assertDirectoryUsableOrCreatable(backupDir, "options.backupDir");

  for (const protectedPath of [realDbPath, `${realDbPath}-wal`, `${realDbPath}-shm`]) {
    if (isPathSameOrInside(plannedRealBackupDir, protectedPath)) {
      throw new LedgerMaintenanceError(
        "INVALID_BACKUP_DIR",
        `options.backupDir (${plannedRealBackupDir}) must not contain the ledger database or its WAL/SHM files (${protectedPath})`,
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

  let db: DatabaseSync | null = null;
  let dbClosed = false;
  let screenshotTargets: { readonly rootReal: string | null; readonly filesToErase: string[]; readonly dirsToRemove: string[] } =
    {
      rootReal: null,
      filesToErase: [],
      dirsToRemove: [],
    };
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

      // Blocker 3: Refuse silently skipping screenshot cleanup when screenshot/import captures exist.
      if (hasScreenshotCaptures && options?.screenshotsDir === undefined && options?.allowSkipScreenshots !== true) {
        throw new LedgerMaintenanceError(
          "SCREENSHOTS_DIR_REQUIRED",
          `Account ${accountId} has screenshot/import captures; provide options.screenshotsDir or explicitly pass allowSkipScreenshots: true`,
          "options.screenshotsDir",
        );
      }

      // Pre-validate screenshot targets BEFORE modifying any table row so path-traversal / symlink escapes abort cleanly.
      if (options?.screenshotsDir !== undefined) {
        screenshotTargets = collectAccountScreenshotTargets(
          options.screenshotsDir,
          accountId,
          captureIds,
          draftIds,
          extraScreenshots,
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

    // Under exclusive lock: truncate WAL, rebuild entire DB via VACUUM, and verify WAL truncate strictly.
    verifyExclusiveWalCheckpointTruncate(db, resolvedDbPath);
    db.exec("VACUUM;");
    verifyExclusiveWalCheckpointTruncate(db, resolvedDbPath);

    db.close();
    dbClosed = true;
  } finally {
    if (db !== null && !dbClosed) {
      db.close();
    }
  }

  // Only inspect/clean WAL/SHM after the exclusive connection has closed cleanly.
  const walPath = `${resolvedDbPath}-wal`;
  const shmPath = `${resolvedDbPath}-shm`;
  const walStat = tryStat(walPath);
  if (walStat !== null) {
    if (walStat.size > 0) {
      throw new LedgerMaintenanceError(
        "WAL_CHECKPOINT_BUSY",
        `WAL file ${walPath} is still non-empty (${walStat.size} bytes) after exclusive VACUUM and close`,
        "dbPath",
      );
    }
    rmSync(walPath, { force: true });
  }
  if (existsSync(shmPath)) {
    rmSync(shmPath, { force: true });
  }
  ensurePrivateFile(resolvedDbPath);

  // Overwrite with zeros and remove strictly verified screenshots inside screenshotsDir.
  const deletedScreenshotPaths: string[] = [];
  for (const filePath of screenshotTargets.filesToErase) {
    const lst = tryLstat(filePath);
    if (lst === null) continue;
    if (screenshotTargets.rootReal !== null && !lst.isSymbolicLink()) {
      const realFile = realpathSync(filePath);
      if (!isPathStrictlyInside(screenshotTargets.rootReal, realFile)) {
        throw new LedgerMaintenanceError(
          "PATH_TRAVERSAL",
          `Refusing to delete file outside screenshotsDir: ${realFile}`,
          "options.screenshotsDir",
        );
      }
    }
    secureOverwriteAndUnlink(filePath);
    deletedScreenshotPaths.push(filePath);
  }
  for (const dirPath of screenshotTargets.dirsToRemove) {
    if (existsSync(dirPath)) {
      rmSync(dirPath, { recursive: true, force: true });
    }
  }

  // Blocker 2 & Important 1: Safe clean backup replacement order:
  // 1) Create and verify the new clean backup inside a private staging dir first.
  // 2) Only after the clean backup passes integrity/schema/meta verification, recursively wipe old backups.
  // 3) Atomically publish the new clean backup + .meta.json into backupDir.
  ensurePrivateDir(backupDir);
  const realBackupDir = realpathSync(backupDir);
  for (const protectedPath of [realDbPath, `${realDbPath}-wal`, `${realDbPath}-shm`]) {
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

    // Protect main DB, WAL/SHM, and staged backup files by (dev, ino) before recursive cleanup.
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

    renameSync(stagedBackup.backupPath, finalBackupPath);
    publishedDb = true;
    ensurePrivateFile(finalBackupPath);

    renameSync(publishedMetaTmp, finalMetaPath);
    publishedMeta = true;
    publishedMetaTmp = null;
    ensurePrivateFile(finalMetaPath);

    // Final verification of published clean backup + metadata
    verifyBackupMetaFileStrict(finalBackupPath, finalMetaPath);
  } catch (error) {
    if (publishedMetaTmp !== null) {
      rmSync(publishedMetaTmp, { force: true });
    }
    if (publishedDb && !publishedMeta) {
      rmSync(finalBackupPath, { force: true });
    }
    throw error;
  } finally {
    rmSync(realStagingDir, { recursive: true, force: true });
  }

  return {
    purgedAccountId: accountId,
    deletedCounts,
    deletedBackupPaths,
    deletedScreenshotPaths,
    removedScreenshotFiles: deletedScreenshotPaths.length,
    freshBackupPath: finalBackupPath,
    purgeLogId,
    timeMachineNotice: TIME_MACHINE_PURGE_NOTICE,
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
