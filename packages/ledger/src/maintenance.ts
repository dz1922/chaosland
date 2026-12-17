import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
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
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { openReader, openWriter, pragma } from "@chaosland/host/db";
import { type Instant, instantFromDate, parseInstant } from "@chaosland/kernel";
import { computeMigrationChecksum, LedgerMigrationError } from "./migrate.js";
import { LedgerValidationError } from "./repository.js";
import { instantCheck, LEDGER_MIGRATIONS, type Migration } from "./schema.js";
import type { AccountId, PurgeLogId } from "./types.js";

const CREATE_SCHEMA_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS schema_migration (
  version INTEGER PRIMARY KEY CHECK (typeof(version) = 'integer' AND version >= 1),
  name TEXT NOT NULL CHECK (typeof(name) = 'text' AND length(name) > 0),
  checksum TEXT NOT NULL CHECK (typeof(checksum) = 'text' AND length(checksum) = 64 AND checksum NOT GLOB '*[^0-9a-f]*'),
  applied_at TEXT NOT NULL CHECK (${instantCheck("applied_at")})
);
`;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const BACKUP_ARTIFACT_SUFFIXES = [".db", ".db-wal", ".db-shm", ".meta.json"] as const;

export const TIME_MACHINE_PURGE_NOTICE =
  "该账户的账本数据、关联截图及本机历史备份已物理清除并重建新备份。请注意：如果你开启了 macOS Time Machine 或其他系统级外部备份，其中的历史副本 chaosland 无法自动删除，如需彻底清除请手动在 Time Machine 中删除对应历史备份。";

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
};

export type BackupLedgerResult = LedgerBackupMeta & {
  readonly metaPath: string;
  readonly meta: LedgerBackupMeta;
};

export type RestoreLedgerOptions = {
  readonly preserveExistingBackupDir?: string;
  readonly verifyMetaSha256?: boolean;
  readonly now?: () => Instant;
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
  readonly backupPath: string | null;
  readonly backupMeta: LedgerBackupMeta | null;
};

export class LedgerMigrationRollbackError extends Error {
  readonly rolledBack: boolean;
  readonly restoredFromBackupPath: string;
  readonly fromVersion: number;
  readonly targetVersion: number;
  override readonly cause: unknown;

  constructor(params: {
    readonly message: string;
    readonly rolledBack: boolean;
    readonly restoredFromBackupPath: string;
    readonly fromVersion: number;
    readonly targetVersion: number;
    readonly cause: unknown;
  }) {
    super(params.message, { cause: params.cause });
    this.name = "LedgerMigrationRollbackError";
    this.rolledBack = params.rolledBack;
    this.restoredFromBackupPath = params.restoredFromBackupPath;
    this.fromVersion = params.fromVersion;
    this.targetVersion = params.targetVersion;
    this.cause = params.cause;
  }
}

export type PurgeAccountOptions = {
  readonly backupDir?: string;
  readonly screenshotsDir?: string;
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

function atomicWritePrivateFile(targetPath: string, content: string): void {
  const dir = dirname(targetPath);
  ensurePrivateDir(dir);
  const tmpPath = join(dir, `.${basename(targetPath)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    ensurePrivateFile(tmpPath);
    renameSync(tmpPath, targetPath);
    ensurePrivateFile(targetPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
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

function verifySqliteSnapshot(
  filePath: string,
  options: { readonly requireSchemaMigrationTable: boolean; readonly field: string },
): { readonly schemaVersion: number; readonly hasSchemaMigrationTable: boolean } {
  if (!existsSync(filePath)) {
    throw new LedgerValidationError(`${options.field} does not exist: ${filePath}`, "BACKUP_NOT_FOUND", options.field);
  }
  const st = statSync(filePath);
  if (!st.isFile() || st.size === 0) {
    throw new LedgerValidationError(
      `${options.field} must be a non-empty regular SQLite file: ${filePath}`,
      "INVALID_BACKUP",
      options.field,
    );
  }

  let db: DatabaseSync | null = null;
  try {
    db = openReadOnlySnapshot(filePath);
    const checkRows = db.prepare("PRAGMA integrity_check").all() as unknown as Array<Record<string, unknown>>;
    const firstVal = checkRows.length === 1 && checkRows[0] ? Object.values(checkRows[0])[0] : null;
    if (firstVal !== "ok") {
      throw new LedgerValidationError(
        `SQLite integrity_check failed for ${filePath}: ${JSON.stringify(checkRows)}`,
        "INTEGRITY_CHECK_FAILED",
        options.field,
      );
    }

    const hasMigrationTable =
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migration'").get() !== undefined;
    if (!hasMigrationTable) {
      if (options.requireSchemaMigrationTable) {
        throw new LedgerValidationError(
          `SQLite file ${filePath} is missing required schema_migration table`,
          "MISSING_SCHEMA_MIGRATION",
          options.field,
        );
      }
      return { schemaVersion: 0, hasSchemaMigrationTable: false };
    }

    const rows = db
      .prepare("SELECT version, name, checksum, applied_at FROM schema_migration ORDER BY version ASC")
      .all() as unknown as AppliedMigrationRow[];

    if (options.requireSchemaMigrationTable && rows.length === 0) {
      throw new LedgerValidationError(
        `SQLite file ${filePath} has an empty schema_migration table`,
        "EMPTY_SCHEMA_MIGRATION",
        options.field,
      );
    }

    let maxVersion = 0;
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
        throw new LedgerValidationError(
          `SQLite file ${filePath} contains malformed schema_migration row`,
          "INVALID_SCHEMA_MIGRATION",
          options.field,
        );
      }
      if (row.version > maxVersion) maxVersion = row.version;
    }

    return { schemaVersion: maxVersion, hasSchemaMigrationTable: true };
  } catch (error) {
    if (error instanceof LedgerValidationError) {
      throw error;
    }
    throw new LedgerValidationError(
      `Failed to verify SQLite file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      "INVALID_SQLITE_FILE",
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

function assertPathStrictlyWithinRoot(rootReal: string, candidatePath: string, field: string): string {
  const resolvedCandidate = resolve(candidatePath);
  const rel = relative(rootReal, resolvedCandidate);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new LedgerValidationError(`${field} escapes allowed root directory (${rootReal})`, "PATH_TRAVERSAL", field);
  }
  if (existsSync(resolvedCandidate)) {
    const lst = lstatSync(resolvedCandidate);
    if (lst.isSymbolicLink()) {
      const realTarget = realpathSync(resolvedCandidate);
      const realRel = relative(rootReal, realTarget);
      if (realRel === "" || realRel.startsWith("..") || isAbsolute(realRel)) {
        throw new LedgerValidationError(
          `${field} symlink target escapes allowed root directory (${rootReal})`,
          "PATH_TRAVERSAL",
          field,
        );
      }
    }
  }
  return resolvedCandidate;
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
    throw new LedgerValidationError(`${field} contains unsafe path segments: '${String(value)}'`, "PATH_TRAVERSAL", field);
  }
  return value;
}

function collectFilesRecursively(targetPath: string, visitedRealDirs: Set<string>, out: string[]): void {
  if (!existsSync(targetPath)) return;
  const lst = lstatSync(targetPath);
  if (lst.isSymbolicLink()) return;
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
 * Writes to a sibling temporary file, verifies `PRAGMA integrity_check === "ok"`, atomically renames to
 * final `0o600` file inside a `0o700` directory, and atomically writes `.meta.json`.
 */
export async function backupLedger(source: DatabaseSync | string, options?: BackupLedgerOptions): Promise<BackupLedgerResult> {
  let db: DatabaseSync;
  let ownsConnection = false;
  let dbPath: string;

  if (typeof source === "string") {
    const resolvedSource = assertFilePath(source, "source");
    if (!existsSync(resolvedSource) || !statSync(resolvedSource).isFile()) {
      throw new LedgerValidationError(`Source ledger database not found: ${resolvedSource}`, "DB_NOT_FOUND", "source");
    }
    db = openReadableSourceForBackup(resolvedSource);
    ownsConnection = true;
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
      if (ownsConnection) db.close();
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

  ensurePrivateDir(backupDir);
  const tmpPath = join(backupDir, `.${basename(finalBackupPath)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);

  try {
    const pagesCopied = await backup(db, tmpPath);
    ensurePrivateFile(tmpPath);

    const verified = verifySqliteSnapshot(tmpPath, {
      requireSchemaMigrationTable: false,
      field: "backup.tmpPath",
    });
    const sha256 = computeFileSha256(tmpPath);

    renameSync(tmpPath, finalBackupPath);
    ensurePrivateFile(finalBackupPath);

    const meta: LedgerBackupMeta = {
      createdAt,
      schemaVersion: verified.schemaVersion,
      dbPath,
      backupPath: finalBackupPath,
      pagesCopied,
      sha256,
      reason,
    };
    const metaPath = `${finalBackupPath}.meta.json`;
    atomicWritePrivateFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`);

    return {
      ...meta,
      metaPath,
      meta,
    };
  } catch (error) {
    rmSync(tmpPath, { force: true });
    cleanupWalSidecars(tmpPath);
    throw error;
  } finally {
    if (ownsConnection) {
      db.close();
    }
  }
}

async function restoreLedgerInternal(
  backupPath: string,
  targetDbPath: string,
  options: RestoreLedgerOptions & { readonly requireSchemaMigrationTable: boolean },
): Promise<RestoreLedgerResult> {
  const resolvedBackupPath = assertFilePath(backupPath, "backupPath");
  const resolvedTargetPath = assertFilePath(targetDbPath, "targetDbPath");

  if (resolvedBackupPath === resolvedTargetPath) {
    throw new LedgerValidationError(
      "backupPath and targetDbPath must be distinct paths",
      "INVALID_RESTORE_TARGET",
      "targetDbPath",
    );
  }

  // Optional .meta.json sha256 verification when sidecar metadata exists
  const metaPath = `${resolvedBackupPath}.meta.json`;
  if (options.verifyMetaSha256 !== false && existsSync(metaPath)) {
    let expectedSha: unknown;
    try {
      const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as { sha256?: unknown };
      expectedSha = parsed.sha256;
    } catch {
      throw new LedgerValidationError(`Backup metadata file is corrupted: ${metaPath}`, "INVALID_BACKUP_META", "backupPath");
    }
    if (typeof expectedSha === "string" && SHA256_HEX_RE.test(expectedSha)) {
      const actualSha = computeFileSha256(resolvedBackupPath);
      if (actualSha !== expectedSha) {
        throw new LedgerValidationError(
          `Backup checksum mismatch for ${resolvedBackupPath}: expected ${expectedSha}, got ${actualSha}`,
          "BACKUP_CHECKSUM_MISMATCH",
          "backupPath",
        );
      }
    }
  }

  const verifiedSource = verifySqliteSnapshot(resolvedBackupPath, {
    requireSchemaMigrationTable: options.requireSchemaMigrationTable,
    field: "backupPath",
  });

  let preservedBackupPath: string | null = null;
  if (options.preserveExistingBackupDir !== undefined && existsSync(resolvedTargetPath)) {
    const preserveDir = assertFilePath(options.preserveExistingBackupDir, "options.preserveExistingBackupDir");
    const preserved = await backupLedger(resolvedTargetPath, {
      backupDir: preserveDir,
      reason: "pre-restore",
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
    preservedBackupPath = preserved.backupPath;
  }

  const targetDir = dirname(resolvedTargetPath);
  ensurePrivateDir(targetDir);
  const tmpTarget = join(
    targetDir,
    `.${basename(resolvedTargetPath)}.restore-tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );

  try {
    copyFileSync(resolvedBackupPath, tmpTarget);
    ensurePrivateFile(tmpTarget);

    verifySqliteSnapshot(tmpTarget, {
      requireSchemaMigrationTable: options.requireSchemaMigrationTable,
      field: "targetDbPath.tmp",
    });

    // Remove stale WAL/SHM sidecars before and after atomic swap so old WAL frames can never replay onto the restored DB.
    cleanupWalSidecars(resolvedTargetPath);
    renameSync(tmpTarget, resolvedTargetPath);
    ensurePrivateFile(resolvedTargetPath);
    cleanupWalSidecars(resolvedTargetPath);

    const verifiedTarget = verifySqliteSnapshot(resolvedTargetPath, {
      requireSchemaMigrationTable: options.requireSchemaMigrationTable,
      field: "targetDbPath",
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
 * Restores a ledger SQLite database from a verified backup file atomically, clearing any stale `-wal`/`-shm` sidecars.
 */
export async function restoreLedger(
  backupPath: string,
  targetDbPath: string,
  options?: RestoreLedgerOptions,
): Promise<RestoreLedgerResult> {
  return restoreLedgerInternal(backupPath, targetDbPath, {
    ...options,
    requireSchemaMigrationTable: true,
  });
}

/**
 * Runs pending ledger migrations with a guaranteed pre-migration online backup and automatic
 * file-level rollback via `restoreLedger()` if any migration statement fails.
 */
export async function migrateLedgerWithRollback(
  dbPath: string,
  options?: MigrateWithRollbackOptions,
): Promise<MigrateWithRollbackResult> {
  const resolvedDbPath = assertFilePath(dbPath, "dbPath");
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
        backupPath: null,
        backupMeta: null,
      };
    }

    targetVersion = pending[pending.length - 1]?.migration.version ?? currentVersion;
    const backupDir = options?.backupDir ?? join(dirname(resolvedDbPath), "backups");
    preBackup = await backupLedger(db, {
      backupDir,
      reason: `pre-migrate-v${currentVersion}-to-v${targetVersion}`,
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

      // Close writer immediately before restoring the database file from pre-migration backup.
      db.close();
      db = null;

      await restoreLedgerInternal(preBackup.backupPath, resolvedDbPath, {
        requireSchemaMigrationTable: currentVersion >= 1,
        verifyMetaSha256: true,
        ...(options?.now !== undefined ? { now: options.now } : {}),
      });

      const restored = verifySqliteSnapshot(resolvedDbPath, {
        requireSchemaMigrationTable: currentVersion >= 1,
        field: "dbPath",
      });
      if (restored.schemaVersion !== currentVersion) {
        throw new LedgerValidationError(
          `Restored schema version mismatch: expected v${currentVersion}, got v${restored.schemaVersion}`,
          "ROLLBACK_VERSION_MISMATCH",
          "dbPath",
        );
      }

      throw new LedgerMigrationRollbackError({
        message: `Migration v${currentVersion} -> v${targetVersion} failed and was rolled back from ${preBackup.backupPath}: ${migrationError instanceof Error ? migrationError.message : String(migrationError)}`,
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
      backupPath: preBackup.backupPath,
      backupMeta: preBackup.meta,
    };
  } finally {
    if (db !== null) {
      db.close();
    }
  }
}

function isAccountScreenshotMatch(name: string, accountId: AccountId, draftIds: ReadonlySet<string>): boolean {
  const accountToken = `account-${accountId}`;
  if (
    name === accountToken ||
    name.startsWith(`${accountToken}-`) ||
    name.startsWith(`${accountToken}_`) ||
    name.startsWith(`${accountToken}.`)
  ) {
    return true;
  }
  for (const draftId of draftIds) {
    if (name === draftId || name.startsWith(`${draftId}-`) || name.startsWith(`${draftId}_`) || name.startsWith(`${draftId}.`)) {
      return true;
    }
  }
  return false;
}

function collectAccountScreenshotTargets(
  screenshotsDir: string,
  accountId: AccountId,
  draftIds: readonly string[],
  extraRelativePaths: readonly string[],
): { readonly filesToErase: string[]; readonly dirsToRemove: string[] } {
  const resolvedRoot = assertFilePath(screenshotsDir, "options.screenshotsDir");
  if (!existsSync(resolvedRoot)) {
    // Still validate caller-supplied paths so traversal attempts are rejected even if directory doesn't exist yet.
    for (const draftId of draftIds) {
      assertSafeIdentifierForFilename(draftId, "capture.draft_id");
    }
    for (let i = 0; i < extraRelativePaths.length; i += 1) {
      const rel = extraRelativePaths[i] as string;
      if (typeof rel !== "string" || rel.trim().length === 0 || rel.includes("\0") || isAbsolute(rel)) {
        throw new LedgerValidationError(
          `options.extraScreenshotRelativePaths[${i}] must be a safe relative path`,
          "PATH_TRAVERSAL",
          `options.extraScreenshotRelativePaths[${i}]`,
        );
      }
      assertPathStrictlyWithinRoot(resolvedRoot, join(resolvedRoot, rel), `options.extraScreenshotRelativePaths[${i}]`);
    }
    return { filesToErase: [], dirsToRemove: [] };
  }

  const rootStat = statSync(resolvedRoot);
  if (!rootStat.isDirectory()) {
    throw new LedgerValidationError(
      `options.screenshotsDir must be a directory: ${resolvedRoot}`,
      "INVALID_SCREENSHOTS_DIR",
      "options.screenshotsDir",
    );
  }
  const rootReal = realpathSync(resolvedRoot);

  const safeDraftSet = new Set<string>();
  for (const draftId of draftIds) {
    safeDraftSet.add(assertSafeIdentifierForFilename(draftId, "capture.draft_id"));
  }

  const filesSet = new Set<string>();
  const dirsSet = new Set<string>();

  for (let i = 0; i < extraRelativePaths.length; i += 1) {
    const rel = extraRelativePaths[i] as string;
    if (typeof rel !== "string" || rel.trim().length === 0 || rel.includes("\0") || isAbsolute(rel)) {
      throw new LedgerValidationError(
        `options.extraScreenshotRelativePaths[${i}] must be a safe relative path`,
        "PATH_TRAVERSAL",
        `options.extraScreenshotRelativePaths[${i}]`,
      );
    }
    const safeCandidate = assertPathStrictlyWithinRoot(
      rootReal,
      join(rootReal, rel),
      `options.extraScreenshotRelativePaths[${i}]`,
    );
    if (existsSync(safeCandidate)) {
      const st = lstatSync(safeCandidate);
      if (st.isFile() || st.isSymbolicLink()) {
        filesSet.add(safeCandidate);
      } else if (st.isDirectory()) {
        dirsSet.add(safeCandidate);
        const nested: string[] = [];
        collectFilesRecursively(safeCandidate, new Set<string>(), nested);
        for (const f of nested) filesSet.add(assertPathStrictlyWithinRoot(rootReal, f, "screenshot"));
      }
    }
  }

  const walk = (dir: string, insideMatchedDir: boolean): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const matched = insideMatchedDir || isAccountScreenshotMatch(entry.name, accountId, safeDraftSet);
      if (entry.isSymbolicLink()) {
        if (matched) {
          filesSet.add(assertPathStrictlyWithinRoot(rootReal, fullPath, "screenshot"));
        }
        continue;
      }
      if (entry.isDirectory()) {
        const safeDir = assertPathStrictlyWithinRoot(rootReal, fullPath, "screenshot");
        walk(safeDir, matched);
        if (matched) {
          dirsSet.add(safeDir);
        }
      } else if (entry.isFile() && matched) {
        filesSet.add(assertPathStrictlyWithinRoot(rootReal, fullPath, "screenshot"));
      }
    }
  };

  walk(rootReal, false);

  const filesToErase = Array.from(filesSet).sort();
  // Remove deepest directories first
  const dirsToRemove = Array.from(dirsSet).sort((a, b) => b.split(sep).length - a.split(sep).length || (a < b ? -1 : 1));
  return { filesToErase, dirsToRemove };
}

function isBackupArtifactName(name: string): boolean {
  return BACKUP_ARTIFACT_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function toChangeCount(value: number | bigint): number {
  return typeof value === "bigint" ? Number(value) : value;
}

/**
 * Permanently purges an account and all of its private data per 04-domain-model.md §8-G:
 * 1. Opens writer and verifies `secure_delete=1`, `foreign_keys=1`, `recursive_triggers=1`.
 * 2. Deletes all account-scoped records in one transaction gated by `purge_grant`, records an anonymized `purge_log` row.
 * 3. Runs `PRAGMA wal_checkpoint(TRUNCATE)`, `VACUUM`, `PRAGMA wal_checkpoint(TRUNCATE)`, closes DB and cleans zero-byte sidecars.
 * 4. Overwrites with zeros and unlinks matching account screenshots inside `screenshotsDir` (with strict path-traversal guards).
 * 5. Overwrites and removes all pre-purge backups inside `backupDir`, then immediately creates a fresh verified backup.
 */
export async function purgeAccount(
  dbPath: string,
  accountId: AccountId,
  options?: PurgeAccountOptions,
): Promise<PurgeAccountResult> {
  const resolvedDbPath = assertFilePath(dbPath, "dbPath");
  if (!existsSync(resolvedDbPath) || !statSync(resolvedDbPath).isFile()) {
    throw new LedgerValidationError(`Ledger database not found: ${resolvedDbPath}`, "DB_NOT_FOUND", "dbPath");
  }
  if (typeof accountId !== "number" || !Number.isSafeInteger(accountId) || accountId < 1) {
    throw new LedgerValidationError(
      `accountId must be a positive safe integer, got '${String(accountId)}'`,
      "INVALID_ACCOUNT_ID",
      "accountId",
    );
  }

  const backupDir =
    options?.backupDir !== undefined
      ? assertFilePath(options.backupDir, "options.backupDir")
      : join(dirname(resolvedDbPath), "backups");

  const extraScreenshots = options?.extraScreenshotRelativePaths ?? [];
  const db = openWriter(resolvedDbPath);
  let dbClosed = false;

  let draftIds: string[] = [];
  let screenshotTargets: { readonly filesToErase: string[]; readonly dirsToRemove: string[] } = {
    filesToErase: [],
    dirsToRemove: [],
  };
  let deletedCounts: PurgeDeletedCounts;
  let purgeLogId: PurgeLogId;

  try {
    if (pragma(db, "secure_delete") !== 1) {
      throw new LedgerValidationError("PRAGMA secure_delete must be ON (1) before purgeAccount", "UNSAFE_PRAGMA", "db");
    }
    if (pragma(db, "foreign_keys") !== 1) {
      throw new LedgerValidationError("PRAGMA foreign_keys must be ON (1) before purgeAccount", "UNSAFE_PRAGMA", "db");
    }
    if (pragma(db, "recursive_triggers") !== 1) {
      throw new LedgerValidationError("PRAGMA recursive_triggers must be ON (1) before purgeAccount", "UNSAFE_PRAGMA", "db");
    }

    const existsRow = db.prepare("SELECT id FROM account WHERE id = ?").get(accountId);
    if (!existsRow) {
      throw new LedgerValidationError(`Account ${accountId} does not exist`, "ACCOUNT_NOT_FOUND", "accountId");
    }

    const draftRows = db
      .prepare("SELECT DISTINCT draft_id FROM capture WHERE account_id = ? AND draft_id IS NOT NULL")
      .all(accountId) as Array<{ draft_id: string }>;
    draftIds = draftRows.map((row) => row.draft_id);

    // Pre-validate screenshot targets BEFORE mutating the database so path-traversal attempts fail atomically.
    if (options?.screenshotsDir !== undefined) {
      screenshotTargets = collectAccountScreenshotTargets(options.screenshotsDir, accountId, draftIds, extraScreenshots);
    } else if (extraScreenshots.length > 0) {
      throw new LedgerValidationError(
        "options.screenshotsDir is required when options.extraScreenshotRelativePaths is provided",
        "MISSING_SCREENSHOTS_DIR",
        "options.screenshotsDir",
      );
    }

    const accountRef = String(accountId);
    const purgedAt = resolveNow(options?.now);

    db.exec("BEGIN IMMEDIATE;");
    try {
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

    // Outside transaction: truncate WAL, physically rebuild entire DB via VACUUM, and truncate WAL again.
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.exec("VACUUM;");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");

    db.close();
    dbClosed = true;
  } finally {
    if (!dbClosed) {
      db.close();
    }
  }

  // Clean up any leftover 0-byte WAL/SHM sidecar files after closing the connection.
  for (const sidecar of [`${resolvedDbPath}-wal`, `${resolvedDbPath}-shm`]) {
    if (existsSync(sidecar)) {
      const st = statSync(sidecar);
      if (st.size === 0 || sidecar.endsWith("-shm")) {
        rmSync(sidecar, { force: true });
      }
    }
  }
  ensurePrivateFile(resolvedDbPath);

  // Overwrite with zeros and remove matched screenshots inside screenshotsDir.
  const deletedScreenshotPaths: string[] = [];
  for (const filePath of screenshotTargets.filesToErase) {
    if (existsSync(filePath)) {
      secureOverwriteAndUnlink(filePath);
      deletedScreenshotPaths.push(filePath);
    }
  }
  for (const dirPath of screenshotTargets.dirsToRemove) {
    if (existsSync(dirPath)) {
      rmSync(dirPath, { recursive: true, force: true });
    }
  }

  // Purge all pre-existing backup artifacts in backupDir, then immediately create a fresh clean backup.
  ensurePrivateDir(backupDir);
  const deletedBackupPaths: string[] = [];
  const existingBackups = readdirSync(backupDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of existingBackups) {
    if (!entry.isFile()) continue;
    if (!isBackupArtifactName(entry.name)) continue;
    const artifactPath = join(backupDir, entry.name);
    secureOverwriteAndUnlink(artifactPath);
    deletedBackupPaths.push(artifactPath);
  }

  const freshBackup = await backupLedger(resolvedDbPath, {
    backupDir,
    reason: "post-purge",
    ...(options?.now !== undefined ? { now: options.now } : {}),
  });

  return {
    purgedAccountId: accountId,
    deletedCounts,
    deletedBackupPaths,
    deletedScreenshotPaths,
    freshBackupPath: freshBackup.backupPath,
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
