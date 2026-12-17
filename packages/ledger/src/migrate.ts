import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { backup, type DatabaseSync } from "node:sqlite";
import { type Instant, instantFromDate, parseInstant } from "@chaosland/kernel";
import { LEDGER_MIGRATIONS, type Migration } from "./schema.js";

const INSTANT_GLOB = "[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z";

const CREATE_SCHEMA_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS schema_migration (
  version INTEGER PRIMARY KEY CHECK (version >= 1),
  name TEXT NOT NULL CHECK (length(name) > 0),
  applied_at TEXT NOT NULL CHECK (applied_at GLOB '${INSTANT_GLOB}')
);
`;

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
  readonly applied_at: string;
};

function validateMigrations(migrations: readonly Migration[]): void {
  let previousVersion = 0;
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version < 1) {
      throw new Error(`Invalid migration version: ${String(migration.version)}`);
    }
    if (migration.version <= previousVersion) {
      throw new Error(
        `Migrations must be in strictly ascending version order (saw ${migration.version} after ${previousVersion})`,
      );
    }
    if (migration.name.trim().length === 0) {
      throw new Error(`Migration v${migration.version} must have a non-empty name`);
    }
    previousVersion = migration.version;
  }
}

function resolveNow(nowFn?: () => Instant): Instant {
  const value = nowFn ? nowFn() : instantFromDate(new Date());
  const parsed = parseInstant(value);
  if (!parsed.ok) {
    throw new Error(`Invalid migration timestamp: ${value}`);
  }
  return parsed.value;
}

export async function migrateLedger(db: DatabaseSync, options?: MigrateOptions): Promise<MigrateResult> {
  const migrations = options?.migrations ?? LEDGER_MIGRATIONS;
  validateMigrations(migrations);

  db.exec(CREATE_SCHEMA_MIGRATION_SQL);

  const appliedRows = db
    .prepare("SELECT version, name, applied_at FROM schema_migration ORDER BY version ASC")
    .all() as unknown as AppliedMigrationRow[];

  const appliedByVersion = new Map<number, AppliedMigrationRow>();
  let currentVersion = 0;
  for (const row of appliedRows) {
    appliedByVersion.set(row.version, row);
    if (row.version > currentVersion) currentVersion = row.version;
  }

  const pending: Migration[] = [];
  for (const migration of migrations) {
    const existing = appliedByVersion.get(migration.version);
    if (existing) {
      if (existing.name !== migration.name) {
        throw new Error(
          `Migration v${migration.version} name mismatch: database has '${existing.name}', code has '${migration.name}'`,
        );
      }
      continue;
    }
    if (migration.version < currentVersion) {
      throw new Error(`Out-of-order migration v${migration.version} ('${migration.name}') is below current v${currentVersion}`);
    }
    pending.push(migration);
  }

  if (pending.length === 0) {
    return { appliedVersions: [], currentVersion, backupPath: null, backupMeta: null };
  }

  const targetVersion = pending[pending.length - 1]?.version ?? currentVersion;
  let backupPath: string | null = null;
  let backupMeta: MigrationBackupMeta | null = null;

  if (options?.dbPath && options.dbPath !== ":memory:") {
    const backupDir = options.backupDir ?? join(dirname(options.dbPath), "backups");
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const createdAt = resolveNow(options.now);
    const stamp = createdAt.replaceAll(":", "-").replaceAll(".", "-");
    backupPath = join(backupDir, `pre-migrate-v${currentVersion}-to-v${targetVersion}-${stamp}.db`);
    const pagesCopied = await backup(db, backupPath);
    backupMeta = {
      fromVersion: currentVersion,
      toVersion: targetVersion,
      pendingVersions: pending.map((m) => m.version),
      createdAt,
      dbPath: options.dbPath,
      backupPath,
      pagesCopied,
    };
    writeFileSync(`${backupPath}.meta.json`, `${JSON.stringify(backupMeta, null, 2)}\n`, { mode: 0o600 });
  }

  const insertMigration = db.prepare("INSERT INTO schema_migration (version, name, applied_at) VALUES (?, ?, ?)");
  const appliedVersions: number[] = [];

  db.exec("BEGIN IMMEDIATE;");
  try {
    for (const migration of pending) {
      db.exec(migration.sql);
      const appliedAt = resolveNow(options?.now);
      insertMigration.run(migration.version, migration.name, appliedAt);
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
