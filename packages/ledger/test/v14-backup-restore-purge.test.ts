import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  asUntrusted,
  type Currency,
  type Decimal,
  type Instant,
  parseCurrency,
  parseDecimal,
  parseInstant,
} from "@chaosland/kernel";
import { afterEach, describe, expect, it } from "vitest";
import {
  backupLedger,
  holdingsAt,
  LEDGER_MIGRATIONS,
  LedgerMigrationRollbackError,
  LedgerValidationError,
  type Migration,
  migrateLedgerWithRollback,
  openLedgerReader,
  openLedgerWriter,
  purgeAccount,
  restoreLedger,
  scanFilesForSensitiveNeedles,
  serializeHoldingsView,
  type ViewKey,
} from "../src/index.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-v14-test-"));
  tempDirs.push(dir);
  return dir;
}

function dec(v: string): Decimal {
  const r = parseDecimal(v);
  if (!r.ok) throw new Error(`bad dec: ${v}`);
  return r.value;
}

function ccy(v: string): Currency {
  const r = parseCurrency(v);
  if (!r.ok) throw new Error(`bad ccy: ${v}`);
  return r.value;
}

function inst(v: string): Instant {
  const r = parseInstant(v);
  if (!r.ok) throw new Error(`bad inst: ${v}`);
  return r.value;
}

type DatabaseSnapshot = {
  readonly schemaVersion: number;
  readonly schemaObjects: ReadonlyArray<{ readonly type: string; readonly name: string; readonly sql: string | null }>;
  readonly tables: Readonly<Record<string, readonly Record<string, unknown>[]>>;
};

function snapshotDatabase(dbPath: string): DatabaseSnapshot {
  const db = openLedgerReader(dbPath);
  try {
    const schemaObjects = db
      .prepare(
        `SELECT type, name, sql FROM sqlite_master
         WHERE name NOT LIKE 'sqlite_%'
         ORDER BY type ASC, name ASC`,
      )
      .all() as Array<{ type: string; name: string; sql: string | null }>;

    const tableNames = schemaObjects.filter((o) => o.type === "table").map((o) => o.name);
    const tables: Record<string, readonly Record<string, unknown>[]> = {};
    for (const table of tableNames) {
      const rows = db.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[];
      rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      tables[table] = rows;
    }

    const versionRow = db.prepare("SELECT COALESCE(MAX(version), 0) AS v FROM schema_migration").get() as { v: number };
    return {
      schemaVersion: versionRow.v,
      schemaObjects,
      tables,
    };
  } finally {
    db.close();
  }
}

async function seedTwoAccountLedger(dbPath: string): Promise<{
  readonly targetAccountId: number;
  readonly keepAccountId: number;
  readonly sharedConnectorAliasId: number;
  readonly targetDraftId: string;
  readonly viewKey: ViewKey;
  readonly canaryNeedles: readonly string[];
}> {
  const writer = await openLedgerWriter(dbPath, {
    now: () => inst("2026-06-01T00:00:00.000Z"),
  });

  try {
    const { repo } = writer;

    const instAapl = repo.insertInstrument({
      class: "equity",
      symbol: "AAPL",
      venue: "NASDAQ",
      market: "US",
      currency: ccy("USD"),
      name: "Apple Inc.",
    });
    const instMsft = repo.insertInstrument({
      class: "equity",
      symbol: "MSFT",
      venue: "NASDAQ",
      market: "US",
      currency: ccy("USD"),
      name: "Microsoft Corp.",
    });

    const canaryLabel = "CANARY_LABEL_OMEGA_918273";
    const canaryLabelUpdated = "CANARY_LABEL_V2_OMEGA_664422";
    const canaryInstitution = "CANARY_INSTITUTION_ZETA_551920";
    const canaryExternalKey = "CANARY_EXTKEY_SIGMA_338811";
    const canaryMasked = "****7491";
    const canaryRawKey = "CANARY_RAWKEY_DELTA_882244";
    const canaryRawName = "CANARY_RAWNAME_EPSILON_773399";
    const targetDraftId = "CANARY_DRAFT_KAPPA_449900";

    const targetAcc = repo.insertAccount({
      source: { kind: "connector", connectorId: 10, externalKey: canaryExternalKey },
      label: canaryLabel,
      institution: canaryInstitution,
      maskedNumber: canaryMasked,
      createdAt: inst("2026-06-01T01:00:00.000Z"),
    });
    repo.updateAccountMetadata(targetAcc.id, { label: canaryLabelUpdated }, inst("2026-06-02T01:00:00.000Z"));
    repo.insertAccountFlag({
      accountId: targetAcc.id,
      recordedAt: inst("2026-06-02T02:00:00.000Z"),
      hidden: false,
    });

    const keepAcc = repo.insertAccount({
      source: { kind: "connector", connectorId: 10, externalKey: "keep-broker-acct-01" },
      label: "保留账户 Alpha",
      institution: "保留券商机构",
      maskedNumber: "****1234",
      createdAt: inst("2026-06-01T01:00:00.000Z"),
    });

    // Shared connector-scoped alias (must NEVER be deleted when purging targetAcc)
    const sharedConnectorAlias = repo.insertAlias({
      scope: { kind: "connector", ref: "10" },
      rawKey: "SHARED.MSFT",
      rawName: asUntrusted("Shared MSFT"),
    });
    repo.insertAliasBinding({
      aliasId: sharedConnectorAlias.id,
      recordedAt: inst("2026-06-01T02:00:00.000Z"),
      instrumentId: instMsft.id,
      by: { kind: "user" },
    });

    // Target account-scoped alias (MUST be purged along with its alias_binding)
    const targetScopedAlias = repo.insertAlias({
      scope: { kind: "account", ref: String(targetAcc.id) },
      rawKey: canaryRawKey,
      rawName: asUntrusted(canaryRawName),
    });
    repo.insertAliasBinding({
      aliasId: targetScopedAlias.id,
      recordedAt: inst("2026-06-01T02:00:00.000Z"),
      instrumentId: instAapl.id,
      by: { kind: "user" },
    });

    // Captures for target account: import (with draftId & waiver) + correction chain (supersedes)
    const targetImport = repo.insertCapture({
      accountId: targetAcc.id,
      asOf: inst("2026-06-10T21:00:00.000Z"),
      recordedAt: inst("2026-06-10T21:05:00.000Z"),
      origin: { kind: "import", draftId: targetDraftId },
      outcome: {
        status: "ok",
        lines: [
          {
            aliasId: targetScopedAlias.id,
            bucket: "main",
            qty: dec("50"),
            acceptedWarnings: ["WARN_QTY_SPIKE"],
          },
        ],
      },
    });
    repo.insertCapture({
      accountId: targetAcc.id,
      asOf: inst("2026-06-10T21:00:00.000Z"),
      recordedAt: inst("2026-06-11T09:00:00.000Z"),
      origin: { kind: "correction", supersedes: targetImport.id },
      outcome: {
        status: "ok",
        lines: [
          {
            aliasId: targetScopedAlias.id,
            bucket: "main",
            qty: dec("55"),
            acceptedWarnings: ["WARN_CORRECTION_CONFIRMED"],
          },
        ],
      },
    });

    // Capture for keep account using shared connector alias
    const run = repo.insertRun({
      scheduleId: "daily",
      slot: "2026-06-10",
      attempt: 1,
      triggerKind: "scheduled",
      state: "succeeded",
      startedAt: inst("2026-06-10T21:00:00.000Z"),
      endedAt: inst("2026-06-10T21:01:00.000Z"),
    });
    repo.insertCapture({
      accountId: keepAcc.id,
      asOf: inst("2026-06-10T21:00:00.000Z"),
      recordedAt: inst("2026-06-10T21:01:00.000Z"),
      slot: "2026-06-10",
      sourceAsOf: inst("2026-06-10T21:00:00.000Z"),
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: [{ aliasId: sharedConnectorAlias.id, bucket: "main", qty: dec("20") }],
      },
    });

    repo.insertPricePoint({
      instrumentId: instAapl.id,
      asOf: inst("2026-06-10T21:00:00.000Z"),
      connectorId: 20,
      recordedAt: inst("2026-06-10T21:00:00.000Z"),
      price: { amount: dec("200"), currency: ccy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: instMsft.id,
      asOf: inst("2026-06-10T21:00:00.000Z"),
      connectorId: 20,
      recordedAt: inst("2026-06-10T21:00:00.000Z"),
      price: { amount: dec("450"), currency: ccy("USD") },
    });

    const viewKey: ViewKey = {
      cutoff: inst("2026-06-10T23:59:59.000Z"),
      knownAt: null,
      mode: "day",
      slot: "2026-06-10",
      policy: {
        staleRule: "market-calendar",
        manualMaxAgeDays: 14,
        captureMaxAgeHours: 36,
        hidden: [],
        display: ccy("USD"),
        dayTz: "UTC",
      },
    };

    return {
      targetAccountId: targetAcc.id,
      keepAccountId: keepAcc.id,
      sharedConnectorAliasId: sharedConnectorAlias.id,
      targetDraftId,
      viewKey,
      canaryNeedles: [
        canaryLabel,
        canaryLabelUpdated,
        canaryInstitution,
        canaryExternalKey,
        canaryMasked,
        canaryRawKey,
        canaryRawName,
        targetDraftId,
      ],
    };
  } finally {
    writer.close();
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("[V14] online backup, restore, migration rollback & §8-G account purge", () => {
  it("backs up online, deletes DB and WAL/SHM, restores atomically, and preserves every table, trigger, index, and query result", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "ledger.db");
    const backupDir = join(dir, "backups");
    const preservedDir = join(dir, "preserved");

    const seeded = await seedTwoAccountLedger(dbPath);
    const beforeSnapshot = snapshotDatabase(dbPath);

    let beforeViewJson = "";
    const readerBefore = openLedgerReader(dbPath);
    try {
      beforeViewJson = serializeHoldingsView(holdingsAt(readerBefore, seeded.viewKey));
    } finally {
      readerBefore.close();
    }

    // Create online backup from file path
    const backupRes = await backupLedger(dbPath, {
      backupDir,
      reason: "v14-drill",
      now: () => inst("2026-06-12T00:00:00.000Z"),
    });
    expect(existsSync(backupRes.backupPath)).toBe(true);
    expect(existsSync(backupRes.metaPath)).toBe(true);
    expect(backupRes.schemaVersion).toBe(2);
    expect(backupRes.pagesCopied).toBeGreaterThan(0);
    expect(backupRes.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(backupDir).mode & 0o777).toBe(0o700);
    expect(statSync(backupRes.backupPath).mode & 0o777).toBe(0o600);
    expect(statSync(backupRes.metaPath).mode & 0o777).toBe(0o600);

    const parsedMeta = JSON.parse(readFileSync(backupRes.metaPath, "utf8")) as Record<string, unknown>;
    expect(parsedMeta.createdAt).toBe("2026-06-12T00:00:00.000Z");
    expect(parsedMeta.schemaVersion).toBe(2);
    expect(parsedMeta.sha256).toBe(backupRes.sha256);
    expect(parsedMeta.reason).toBe("v14-drill");

    // Delete original DB and plant bogus stale -wal/-shm sidecars to prove restore wipes them cleanly
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    writeFileSync(`${dbPath}-wal`, Buffer.from("CORRUPT_STALE_WAL_FRAMES_SHOULD_BE_REMOVED"), { mode: 0o600 });
    writeFileSync(`${dbPath}-shm`, Buffer.from("CORRUPT_STALE_SHM_FRAMES_SHOULD_BE_REMOVED"), { mode: 0o600 });

    const restoreRes = await restoreLedger(backupRes.backupPath, dbPath, {
      now: () => inst("2026-06-12T00:05:00.000Z"),
    });
    expect(restoreRes.schemaVersion).toBe(2);
    expect(restoreRes.preservedBackupPath).toBeNull();
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);

    const afterSnapshot = snapshotDatabase(dbPath);
    expect(afterSnapshot).toEqual(beforeSnapshot);

    const readerAfter = openLedgerReader(dbPath);
    try {
      const afterViewJson = serializeHoldingsView(holdingsAt(readerAfter, seeded.viewKey));
      expect(afterViewJson).toBe(beforeViewJson);
    } finally {
      readerAfter.close();
    }

    // Verify preserveExistingBackupDir snapshots current DB before overwriting
    const restoreWithPreserve = await restoreLedger(backupRes.backupPath, dbPath, {
      preserveExistingBackupDir: preservedDir,
      now: () => inst("2026-06-12T00:10:00.000Z"),
    });
    expect(restoreWithPreserve.preservedBackupPath).not.toBeNull();
    if (restoreWithPreserve.preservedBackupPath) {
      expect(existsSync(restoreWithPreserve.preservedBackupPath)).toBe(true);
    }
  });

  it("automatically rolls back database file from pre-migration backup on migration failure with 100% table parity", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "ledger.db");
    const backupDir = join(dir, "backups");

    await seedTwoAccountLedger(dbPath);
    const beforeSnapshot = snapshotDatabase(dbPath);

    // Intentionally craft a migration that breaks out of SQLite's transaction via COMMIT before failing,
    // proving file-level restoreLedger rollback still restores the DB to 100% pre-migration state!
    const brokenMigrations: readonly Migration[] = [
      ...LEDGER_MIGRATIONS,
      {
        version: 3,
        name: "0003_broken_midflight_migration",
        sql: `
          CREATE TABLE rogue_v3_table (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
          INSERT INTO rogue_v3_table (id, payload) VALUES (1, 'leaked-before-failure');
          COMMIT;
          INSERT INTO setting (key, value) VALUES ('broken_flag', 'should_be_rolled_back');
          THIS_IS_INTENTIONALLY_INVALID_SQL_TO_TRIGGER_ROLLBACK;
        `,
      },
    ];

    let caught: unknown = null;
    try {
      await migrateLedgerWithRollback(dbPath, {
        backupDir,
        migrations: brokenMigrations,
        now: () => inst("2026-06-13T00:00:00.000Z"),
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(LedgerMigrationRollbackError);
    const rollbackErr = caught as LedgerMigrationRollbackError;
    expect(rollbackErr.rolledBack).toBe(true);
    expect(existsSync(rollbackErr.restoredFromBackupPath)).toBe(true);
    expect(rollbackErr.fromVersion).toBe(2);
    expect(rollbackErr.targetVersion).toBe(3);
    expect(rollbackErr.cause).toBeTruthy();

    const afterSnapshot = snapshotDatabase(dbPath);
    expect(afterSnapshot).toEqual(beforeSnapshot);
    expect(afterSnapshot.tables.rogue_v3_table).toBeUndefined();
  });

  it("purges an account completely per §8-G and leaves zero raw-byte canary remnants across DB, WAL, backups, and screenshots", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "ledger.db");
    const backupDir = join(dir, "backups");
    const screenshotsDir = join(dir, "screenshots");

    const seeded = await seedTwoAccountLedger(dbPath);

    // Measure keep-account view BEFORE purge (hiding target account so we can compare keep-account holdings 100% identically)
    const keepOnlyKey: ViewKey = {
      ...seeded.viewKey,
      policy: { ...seeded.viewKey.policy, hidden: [seeded.targetAccountId] },
    };
    let keepBeforeJson = "";
    const readerBefore = openLedgerReader(dbPath);
    try {
      keepBeforeJson = serializeHoldingsView(holdingsAt(readerBefore, keepOnlyKey));
    } finally {
      readerBefore.close();
    }

    // Plant target account screenshots (both account-dir and draft-named file) + a keep-account screenshot that MUST survive
    const targetScreenshotCanary = "CANARY_SCREENSHOT_BYTES_99887766";
    const targetAccDir = join(screenshotsDir, `account-${seeded.targetAccountId}`);
    const keepAccDir = join(screenshotsDir, `account-${seeded.keepAccountId}`);
    mkdirSync(targetAccDir, { recursive: true, mode: 0o700 });
    mkdirSync(keepAccDir, { recursive: true, mode: 0o700 });
    const targetShotA = join(targetAccDir, "holding-shot.png");
    const targetShotB = join(screenshotsDir, `${seeded.targetDraftId}.png`);
    const keepShot = join(keepAccDir, "keep-shot.png");
    writeFileSync(targetShotA, Buffer.from(`PNG_MOCK_${targetScreenshotCanary}_UTF8`), { mode: 0o600 });
    writeFileSync(targetShotB, Buffer.from(targetScreenshotCanary, "utf16le"), { mode: 0o600 });
    writeFileSync(keepShot, Buffer.from("KEEP_ACCOUNT_SCREENSHOT_INTACT"), { mode: 0o600 });

    // Create a historical pre-purge backup and confirm canaries ARE genuinely present before purge
    const prePurgeBackup = await backupLedger(dbPath, {
      backupDir,
      reason: "pre-purge-history",
      now: () => inst("2026-06-14T00:00:00.000Z"),
    });
    const allCanaries = [...seeded.canaryNeedles, targetScreenshotCanary];
    const preScan = scanFilesForSensitiveNeedles([dbPath, backupDir, screenshotsDir], allCanaries);
    expect(preScan.clean).toBe(false);
    expect(preScan.matches.some((m) => m.filePath === prePurgeBackup.backupPath)).toBe(true);
    expect(preScan.matches.some((m) => m.filePath === targetShotA)).toBe(true);
    expect(preScan.matches.some((m) => m.filePath === targetShotB && m.encoding === "utf16le")).toBe(true);

    // Execute §8-G account purge
    const expectedDeletedShots = [realpathSync(targetShotA), realpathSync(targetShotB)].sort();
    const purgeRes = await purgeAccount(dbPath, seeded.targetAccountId, {
      backupDir,
      screenshotsDir,
      now: () => inst("2026-06-15T00:00:00.000Z"),
    });

    expect(purgeRes.purgedAccountId).toBe(seeded.targetAccountId);
    expect(purgeRes.deletedCounts.account).toBe(1);
    expect(purgeRes.deletedCounts.capture).toBe(2);
    expect(purgeRes.deletedCounts.positionLine).toBe(2);
    expect(purgeRes.deletedCounts.captureWaiver).toBe(2);
    expect(purgeRes.deletedCounts.accountFlag).toBe(1);
    expect(purgeRes.deletedCounts.accountLabelHistory).toBe(2);
    expect(purgeRes.deletedCounts.aliasBinding).toBe(1);
    expect(purgeRes.deletedCounts.alias).toBe(1);
    expect(purgeRes.deletedBackupPaths).toContain(prePurgeBackup.backupPath);
    expect(purgeRes.deletedScreenshotPaths.sort()).toEqual(expectedDeletedShots);
    expect(existsSync(prePurgeBackup.backupPath)).toBe(false);
    expect(existsSync(prePurgeBackup.metaPath)).toBe(false);
    expect(existsSync(purgeRes.freshBackupPath)).toBe(true);
    expect(existsSync(targetShotA)).toBe(false);
    expect(existsSync(targetShotB)).toBe(false);
    expect(existsSync(keepShot)).toBe(true);
    expect(readFileSync(keepShot, "utf8")).toBe("KEEP_ACCOUNT_SCREENSHOT_INTACT");
    expect(purgeRes.timeMachineNotice).toContain("Time Machine");

    // Verify fresh backup integrity_check === "ok"
    const freshBackupDb = openLedgerReader(purgeRes.freshBackupPath);
    try {
      expect(freshBackupDb.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    } finally {
      freshBackupDb.close();
    }

    // Verify SQL state: target account completely gone, shared connector alias & keep account 100% intact, purge_log clean
    const readerAfter = openLedgerReader(dbPath);
    try {
      expect(readerAfter.prepare("SELECT COUNT(*) AS c FROM account WHERE id = ?").get(seeded.targetAccountId)).toEqual({
        c: 0,
      });
      expect(readerAfter.prepare("SELECT COUNT(*) AS c FROM capture WHERE account_id = ?").get(seeded.targetAccountId)).toEqual({
        c: 0,
      });
      expect(
        readerAfter
          .prepare("SELECT COUNT(*) AS c FROM alias WHERE scope_kind = 'account' AND scope_ref = ?")
          .get(String(seeded.targetAccountId)),
      ).toEqual({ c: 0 });
      expect(readerAfter.prepare("SELECT COUNT(*) AS c FROM purge_grant").get()).toEqual({ c: 0 });

      // Shared connector alias and keep account untouched
      expect(readerAfter.prepare("SELECT COUNT(*) AS c FROM alias WHERE id = ?").get(seeded.sharedConnectorAliasId)).toEqual({
        c: 1,
      });
      expect(readerAfter.prepare("SELECT COUNT(*) AS c FROM account WHERE id = ?").get(seeded.keepAccountId)).toEqual({
        c: 1,
      });

      // purge_log entry exists and contains zero sensitive data
      const purgeLogs = readerAfter.prepare("SELECT id, purged_at, note FROM purge_log").all() as Array<{
        id: number;
        purged_at: string;
        note: string | null;
      }>;
      expect(purgeLogs).toHaveLength(1);
      expect(purgeLogs[0]?.id).toBe(purgeRes.purgeLogId);
      expect(purgeLogs[0]?.note).toBe("account purged");
      for (const needle of allCanaries) {
        expect(purgeLogs[0]?.note ?? "").not.toContain(needle);
      }

      // Keep account holdingsAt result is 100% identical to pre-purge
      const keepAfterView = holdingsAt(readerAfter, seeded.viewKey);
      const keepBeforeView = JSON.parse(keepBeforeJson) as {
        accounts: unknown;
        positions: unknown;
        holdings: unknown;
        total: unknown;
      };
      expect(keepAfterView.accounts).toEqual(keepBeforeView.accounts);
      expect(keepAfterView.positions).toEqual(keepBeforeView.positions);
      expect(keepAfterView.holdings).toEqual(keepBeforeView.holdings);
      expect(keepAfterView.total).toEqual(keepBeforeView.total);
    } finally {
      readerAfter.close();
    }

    // Core V14 raw-byte assertion: zero canary matches across DB, WAL/SHM, entire backups/, and entire screenshots/
    const postScan = scanFilesForSensitiveNeedles(
      [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, backupDir, screenshotsDir],
      allCanaries,
    );
    expect(postScan.scannedFiles).toContain(dbPath);
    expect(postScan.scannedFiles).toContain(purgeRes.freshBackupPath);
    expect(postScan.matches).toEqual([]);
    expect(postScan.clean).toBe(true);
  });

  it("safely rejects invalid accountId, missing or corrupted backups, and screenshot path-traversal attempts", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "ledger.db");
    const backupDir = join(dir, "backups");
    const screenshotsDir = join(dir, "screenshots");
    mkdirSync(screenshotsDir, { recursive: true, mode: 0o700 });

    const seeded = await seedTwoAccountLedger(dbPath);

    // 1. Non-existent or invalid accountId
    await expect(purgeAccount(dbPath, 999_999, { backupDir })).rejects.toThrow(LedgerValidationError);
    await expect(purgeAccount(dbPath, 0, { backupDir })).rejects.toThrow(LedgerValidationError);
    await expect(purgeAccount(dbPath, -1, { backupDir })).rejects.toThrow(LedgerValidationError);
    await expect(purgeAccount(dbPath, 1.5, { backupDir })).rejects.toThrow(LedgerValidationError);

    // 2. Missing backup path & corrupted backup file & SQLite DB missing schema_migration table
    await expect(restoreLedger(join(dir, "does-not-exist.db"), dbPath)).rejects.toThrow(LedgerValidationError);

    const corruptBackup = join(dir, "corrupt.db");
    writeFileSync(corruptBackup, Buffer.from("NOT_A_VALID_SQLITE_FILE_0123456789"), { mode: 0o600 });
    await expect(restoreLedger(corruptBackup, dbPath)).rejects.toThrow(LedgerValidationError);

    const emptySqlite = join(dir, "no-migrations.db");
    const bareDb = new DatabaseSync(emptySqlite);
    bareDb.exec("CREATE TABLE dummy (id INTEGER PRIMARY KEY);");
    bareDb.close();
    chmodSync(emptySqlite, 0o600);
    await expect(restoreLedger(emptySqlite, dbPath)).rejects.toThrow(LedgerValidationError);

    // 3. Tampered backup failing .meta.json sha256 verification
    const validBackup = await backupLedger(dbPath, {
      backupDir,
      reason: "tamper-test",
      now: () => inst("2026-06-16T00:00:00.000Z"),
    });
    const tamperedMeta = JSON.parse(readFileSync(validBackup.metaPath, "utf8")) as Record<string, unknown>;
    tamperedMeta.sha256 = "0".repeat(64);
    writeFileSync(validBackup.metaPath, `${JSON.stringify(tamperedMeta, null, 2)}\n`, { mode: 0o600 });
    await expect(restoreLedger(validBackup.backupPath, join(dir, "restored-tamper.db"))).rejects.toThrow(LedgerValidationError);

    // 4. Screenshot path-traversal attempts must fail BEFORE modifying the DB or touching outside files
    const outsideSecret = join(dir, "outside-secret.txt");
    writeFileSync(outsideSecret, "DO_NOT_DELETE", { mode: 0o600 });

    await expect(
      purgeAccount(dbPath, seeded.targetAccountId, {
        backupDir,
        screenshotsDir,
        extraScreenshotRelativePaths: ["../outside-secret.txt"],
      }),
    ).rejects.toThrow(LedgerValidationError);

    await expect(
      purgeAccount(dbPath, seeded.targetAccountId, {
        backupDir,
        screenshotsDir,
        extraScreenshotRelativePaths: [outsideSecret],
      }),
    ).rejects.toThrow(LedgerValidationError);

    // Outside file and target account must still be completely untouched
    expect(existsSync(outsideSecret)).toBe(true);
    expect(readFileSync(outsideSecret, "utf8")).toBe("DO_NOT_DELETE");
    const reader = openLedgerReader(dbPath);
    try {
      expect(reader.prepare("SELECT COUNT(*) AS c FROM account WHERE id = ?").get(seeded.targetAccountId)).toEqual({ c: 1 });
    } finally {
      reader.close();
    }
  });
});
