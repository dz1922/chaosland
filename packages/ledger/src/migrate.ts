import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { backup, type DatabaseSync } from "node:sqlite";
import { type Instant, instantFromDate, parseInstant } from "@chaosland/kernel";
import { instantCheck, LEDGER_MIGRATIONS, type Migration } from "./schema.js";

const CREATE_SCHEMA_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS schema_migration (
  version INTEGER PRIMARY KEY CHECK (typeof(version) = 'integer' AND version >= 1),
  name TEXT NOT NULL CHECK (typeof(name) = 'text' AND length(name) > 0),
  checksum TEXT NOT NULL CHECK (typeof(checksum) = 'text' AND length(checksum) = 64 AND checksum NOT GLOB '*[^0-9a-f]*'),
  applied_at TEXT NOT NULL CHECK (${instantCheck("applied_at")})
);
`;

export type LedgerMigrationErrorCode =
  "unknown-migration-version" | "migration-checksum-mismatch" | "out-of-order-migration" | "invalid-migration";

export class LedgerMigrationError extends Error {
  readonly code: LedgerMigrationErrorCode;

  constructor(code: LedgerMigrationErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "LedgerMigrationError";
    this.code = code;
  }
}

export type MigrationBackupMeta = {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly pendingVersions: readonly number[];
  readonly createdAt: Instant;
  readonly dbPath: string;
  readonly backupPath: string;
  readonly pagesCopied: number;
};

export type MigrateOptions = {
  readonly dbPath?: string;
  readonly backupDir?: string;
  readonly migrations?: readonly Migration[];
  readonly now?: () => Instant;
};

export type MigrateResult = {
  readonly appliedVersions: readonly number[];
  readonly currentVersion: number;
  readonly backupPath: string | null;
  readonly backupMeta: MigrationBackupMeta | null;
};

type AppliedMigrationRow = {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly applied_at: string;
};

export function computeMigrationChecksum(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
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

function resolveNow(nowFn?: () => Instant): Instant {
  const value = nowFn ? nowFn() : instantFromDate(new Date());
  const parsed = parseInstant(value);
  if (!parsed.ok) {
    throw new LedgerMigrationError("invalid-migration", `Invalid migration timestamp: ${value}`);
  }
  return parsed.value;
}

function discoverMainDbFile(db: DatabaseSync): string | null {
  const rows = db.prepare("PRAGMA database_list").all() as unknown as Array<{ name?: string; file?: string }>;
  const main = rows.find((row) => row.name === "main");
  if (!main || typeof main.file !== "string" || main.file.trim().length === 0) {
    return null;
  }
  return main.file;
}

export async function migrateLedger(db: DatabaseSync, options?: MigrateOptions): Promise<MigrateResult> {
  const migrations = options?.migrations ?? LEDGER_MIGRATIONS;
  validateMigrations(migrations);

  const codeByVersion = new Map<number, { readonly migration: Migration; readonly checksum: string }>();
  for (const migration of migrations) {
    codeByVersion.set(migration.version, {
      migration,
      checksum: computeMigrationChecksum(migration.sql),
    });
  }

  const hasMigrationTable =
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migration'").get() !== undefined;

  const appliedRows = hasMigrationTable
    ? (db
        .prepare("SELECT version, name, checksum, applied_at FROM schema_migration ORDER BY version ASC")
        .all() as unknown as AppliedMigrationRow[])
    : [];

  const appliedByVersion = new Map<number, AppliedMigrationRow>();
  let currentVersion = 0;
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

  const pending: Array<{ readonly migration: Migration; readonly checksum: string }> = [];
  for (const migration of migrations) {
    if (appliedByVersion.has(migration.version)) {
      continue;
    }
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
    return { appliedVersions: [], currentVersion, backupPath: null, backupMeta: null };
  }

  const targetVersion = pending[pending.length - 1]?.migration.version ?? currentVersion;
  let backupPath: string | null = null;
  let backupMeta: MigrationBackupMeta | null = null;

  const discoveredFile = discoverMainDbFile(db);
  const effectiveDbPath =
    discoveredFile !== null ? (options?.dbPath && options.dbPath !== ":memory:" ? options.dbPath : discoveredFile) : null;

  if (effectiveDbPath !== null) {
    const backupDir = options?.backupDir ?? join(dirname(effectiveDbPath), "backups");
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    chmodSync(backupDir, 0o700);

    const createdAt = resolveNow(options?.now);
    const stamp = createdAt.replaceAll(":", "-").replaceAll(".", "-");
    backupPath = join(backupDir, `pre-migrate-v${currentVersion}-to-v${targetVersion}-${stamp}.db`);
    const pagesCopied = await backup(db, backupPath);
    chmodSync(backupPath, 0o600);

    backupMeta = {
      fromVersion: currentVersion,
      toVersion: targetVersion,
      pendingVersions: pending.map((entry) => entry.migration.version),
      createdAt,
      dbPath: effectiveDbPath,
      backupPath,
      pagesCopied,
    };
    const metaPath = `${backupPath}.meta.json`;
    writeFileSync(metaPath, `${JSON.stringify(backupMeta, null, 2)}\n`, { mode: 0o600 });
    chmodSync(metaPath, 0o600);
  }

  const appliedVersions: number[] = [];

  db.exec("BEGIN IMMEDIATE;");
  try {
    db.exec(CREATE_SCHEMA_MIGRATION_SQL);
    const insertMigration = db.prepare("INSERT INTO schema_migration (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)");
    for (const { migration, checksum } of pending) {
      db.exec(migration.sql);
      const appliedAt = resolveNow(options?.now);
      insertMigration.run(migration.version, migration.name, checksum, appliedAt);
      appliedVersions.push(migration.version);
    }
    db.exec("COMMIT;");
  } catch (error) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // SQLite may have already rolled back on a fatal constraint/IO error.
    }
    throw error;
  }

  return {
    appliedVersions,
    currentVersion: targetVersion,
    backupPath,
    backupMeta,
  };
}
