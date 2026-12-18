import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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
  computeMigrationChecksum,
  holdingsAt,
  LEDGER_MIGRATIONS,
  LedgerMaintenanceError,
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
  TIME_MACHINE_PURGE_NOTICE_SKIPPED_SCREENSHOTS,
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

/**
 * Extracts all rows belonging to `keepAccountId` or shared non-target tables for exact row-by-row parity checks after purge.
 */
function snapshotRetainedAccountState(
  dbPath: string,
  keepAccountId: number,
  targetAccountId: number,
): Record<string, readonly Record<string, unknown>[]> {
  const db = openLedgerReader(dbPath);
  try {
    const sortRows = (rows: Record<string, unknown>[]) => rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

    const keepAccountStr = String(keepAccountId);
    const targetAccountStr = String(targetAccountId);

    return {
      account: sortRows(db.prepare("SELECT * FROM account WHERE id = ?").all(keepAccountId) as Record<string, unknown>[]),
      account_label_history: sortRows(
        db.prepare("SELECT * FROM account_label_history WHERE account_id = ?").all(keepAccountId) as Record<string, unknown>[],
      ),
      account_flag: sortRows(
        db.prepare("SELECT * FROM account_flag WHERE account_id = ?").all(keepAccountId) as Record<string, unknown>[],
      ),
      alias: sortRows(
        db.prepare("SELECT * FROM alias WHERE NOT (scope_kind = 'account' AND scope_ref = ?)").all(targetAccountStr) as Record<
          string,
          unknown
        >[],
      ),
      alias_binding: sortRows(
        db
          .prepare(
            `SELECT ab.* FROM alias_binding ab
             JOIN alias a ON a.id = ab.alias_id
             WHERE NOT (a.scope_kind = 'account' AND a.scope_ref = ?)`,
          )
          .all(targetAccountStr) as Record<string, unknown>[],
      ),
      capture: sortRows(db.prepare("SELECT * FROM capture WHERE account_id = ?").all(keepAccountId) as Record<string, unknown>[]),
      position_line: sortRows(
        db
          .prepare(
            `SELECT pl.* FROM position_line pl
             JOIN capture c ON c.id = pl.capture_id
             WHERE c.account_id = ?`,
          )
          .all(keepAccountId) as Record<string, unknown>[],
      ),
      capture_waiver: sortRows(
        db
          .prepare(
            `SELECT cw.* FROM capture_waiver cw
             JOIN capture c ON c.id = cw.capture_id
             WHERE c.account_id = ?`,
          )
          .all(keepAccountId) as Record<string, unknown>[],
      ),
      keep_account_aliases: sortRows(
        db.prepare("SELECT * FROM alias WHERE scope_kind = 'account' AND scope_ref = ?").all(keepAccountStr) as Record<
          string,
          unknown
        >[],
      ),
      instrument: sortRows(db.prepare("SELECT * FROM instrument").all() as Record<string, unknown>[]),
      instrument_name_history: sortRows(db.prepare("SELECT * FROM instrument_name_history").all() as Record<string, unknown>[]),
      price_point: sortRows(db.prepare("SELECT * FROM price_point").all() as Record<string, unknown>[]),
      price_fetch: sortRows(db.prepare("SELECT * FROM price_fetch").all() as Record<string, unknown>[]),
      corporate_action: sortRows(db.prepare("SELECT * FROM corporate_action").all() as Record<string, unknown>[]),
      fundamental_point: sortRows(db.prepare("SELECT * FROM fundamental_point").all() as Record<string, unknown>[]),
      run: sortRows(db.prepare("SELECT * FROM run").all() as Record<string, unknown>[]),
      setting: sortRows(db.prepare("SELECT * FROM setting").all() as Record<string, unknown>[]),
      // The user's thesis history is not account data: purging an account must keep every note revision
      note_revision: sortRows(db.prepare("SELECT * FROM note_revision").all() as Record<string, unknown>[]),
    };
  } finally {
    db.close();
  }
}

async function seedTwoAccountLedger(dbPath: string): Promise<{
  readonly targetAccountId: number;
  readonly keepAccountId: number;
  readonly sharedConnectorAliasId: number;
  readonly instAaplId: number;
  readonly instMsftId: number;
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
    repo.insertAccountFlag({
      accountId: keepAcc.id,
      recordedAt: inst("2026-06-02T02:00:00.000Z"),
      hidden: false,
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
        lines: [{ aliasId: sharedConnectorAlias.id, bucket: "main", qty: dec("20"), acceptedWarnings: ["KEEP_WARN"] }],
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
    repo.setSetting("display_currency", "USD");

    // v3 note_revision history (04 §8-Q): the user's thesis versions must ride along with every backup/restore/rollback
    repo.insertNoteRevision({
      notePath: "theses/AAPL.md",
      content:
        "---\ninstrument: AAPL\nstatus: holding\nsince: 2026-06-01\nreview_by: null\nfalsifiers: []\n---\n## 为什么买\n第一版\n",
      source: "user",
      recordedAt: inst("2026-06-05T00:00:00.000Z"),
    });
    repo.insertNoteRevision({
      notePath: "theses/AAPL.md",
      content:
        "---\ninstrument: AAPL\nstatus: holding\nsince: 2026-06-01\nreview_by: null\nfalsifiers: []\n---\n## 为什么买\n第二版\n",
      source: "proposal_accepted",
      summary: "确认修改建议",
      recordedAt: inst("2026-06-06T00:00:00.000Z"),
    });

    // Flush main DB pages so the .db file itself holds every ledger canary before any WAL test
    writer.db.prepare("PRAGMA wal_checkpoint(FULL)").get();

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
      instAaplId: instAapl.id,
      instMsftId: instMsft.id,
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

/**
 * Populates an uncheckpointed `-wal` file containing every target-account canary page
 * via a short-lived child process that exits without checkpointing/closing (leaving no active lock).
 */
function plantUncheckpointedWalWithAllCanaries(dbPath: string, targetAccountId: number): void {
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(dbPath)});
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON;");
    db.exec("BEGIN IMMEDIATE;");
    // Force a real write to the account B-tree page so label/institution/external_key/masked_number are framed in -wal
    const row = db.prepare("SELECT institution FROM account WHERE id = ?").get(${targetAccountId});
    db.prepare("UPDATE account SET institution = ? WHERE id = ?").run(row.institution + "_WAL", ${targetAccountId});
    db.prepare("UPDATE account SET institution = ? WHERE id = ?").run(row.institution, ${targetAccountId});
    // Touch account_label_history page (brings both initial and updated canary labels into WAL)
    db.prepare("INSERT INTO account_label_history (account_id, recorded_at, label) VALUES (?, '2026-06-03T01:00:00.000Z', 'WAL_TOUCH_LABEL')").run(${targetAccountId});
    // Touch alias page (brings account-scoped canaryRawKey & canaryRawName page into WAL)
    db.prepare("INSERT INTO alias (scope_kind, scope_ref, raw_key, raw_name) VALUES ('account', ?, 'WAL_TOUCH_KEY', 'WAL_TOUCH_NAME')").run(${JSON.stringify(String(targetAccountId))});
    // Touch capture page (brings targetDraftId page into WAL)
    db.prepare(\`
      INSERT INTO capture (account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count, waiver_count, error_json)
      VALUES (?, '2026-06-11T21:00:00.000Z', '2026-06-11T21:05:00.000Z', 'import', 'WAL_TOUCH_DRAFT', 'failed', 0, 0, '{"code":"E","message":"M"}')
    \`).run(${targetAccountId});
    db.exec("COMMIT;");
    process.exit(0);
  `;
  execFileSync(process.execPath, ["-e", script], { stdio: "pipe" });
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

    const backupRes = await backupLedger(dbPath, {
      backupDir,
      reason: "v14-drill",
      now: () => inst("2026-06-12T00:00:00.000Z"),
    });
    expect(existsSync(backupRes.backupPath)).toBe(true);
    expect(existsSync(backupRes.metaPath)).toBe(true);
    expect(backupRes.schemaVersion).toBe(3);
    expect(backupRes.pagesCopied).toBeGreaterThan(0);
    expect(backupRes.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(backupDir).mode & 0o777).toBe(0o700);
    expect(statSync(backupRes.backupPath).mode & 0o777).toBe(0o600);
    expect(statSync(backupRes.metaPath).mode & 0o777).toBe(0o600);

    const parsedMeta = JSON.parse(readFileSync(backupRes.metaPath, "utf8")) as Record<string, unknown>;
    expect(parsedMeta.createdAt).toBe("2026-06-12T00:00:00.000Z");
    expect(parsedMeta.schemaVersion).toBe(3);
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
    expect(restoreRes.schemaVersion).toBe(3);
    expect(restoreRes.preservedBackupPath).toBeNull();
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);

    const afterSnapshot = snapshotDatabase(dbPath);
    expect(afterSnapshot).toEqual(beforeSnapshot);
    // note_revision (v3) is part of the parity check and is non-empty, with its append-only triggers restored
    expect(afterSnapshot.tables.note_revision?.length).toBe(2);
    expect(afterSnapshot.schemaObjects.map((o) => o.name)).toEqual(
      expect.arrayContaining([
        "note_revision",
        "note_revision_no_update",
        "note_revision_no_delete",
        "note_revision_no_replace_pk",
        "note_revision_no_replace_unique",
        "note_revision_monotonic_revision",
        "idx_note_revision_path_rev",
      ]),
    );

    const readerAfter = openLedgerReader(dbPath);
    try {
      const afterViewJson = serializeHoldingsView(holdingsAt(readerAfter, seeded.viewKey));
      expect(afterViewJson).toBe(beforeViewJson);
    } finally {
      readerAfter.close();
    }

    const restoreWithPreserve = await restoreLedger(backupRes.backupPath, dbPath, {
      preserveExistingBackupDir: preservedDir,
      now: () => inst("2026-06-12T00:10:00.000Z"),
    });
    expect(restoreWithPreserve.preservedBackupPath).not.toBeNull();
    if (restoreWithPreserve.preservedBackupPath) {
      expect(existsSync(restoreWithPreserve.preservedBackupPath)).toBe(true);
    }
  });

  it("purges an account completely per §8-G and leaves zero raw-byte canary remnants across DB, WAL, backups, and screenshots", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "ledger.db");
    const backupDir = join(dir, "backups");
    const screenshotsDir = join(dir, "screenshots");

    const seeded = await seedTwoAccountLedger(dbPath);
    const retainedBefore = snapshotRetainedAccountState(dbPath, seeded.keepAccountId, seeded.targetAccountId);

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

    // Plant screenshots: target account subdir + draft file + keep account file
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

    // Create historical pre-purge backup + nested archive & non-.db backup copies (Important 1 / Regression #5)
    const prePurgeBackup = await backupLedger(dbPath, {
      backupDir,
      reason: "pre-purge-history",
      now: () => inst("2026-06-14T00:00:00.000Z"),
    });
    const archiveDir = join(backupDir, "archive");
    mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
    const nestedArchiveDb = join(archiveDir, "archive.db");
    const manualSqliteCopy = join(backupDir, "manual.sqlite");
    writeFileSync(nestedArchiveDb, readFileSync(prePurgeBackup.backupPath), { mode: 0o600 });
    writeFileSync(manualSqliteCopy, readFileSync(prePurgeBackup.backupPath), { mode: 0o600 });

    // Plant an uncheckpointed active -wal file containing every ledger canary
    plantUncheckpointedWalWithAllCanaries(dbPath, seeded.targetAccountId);
    const walPath = `${dbPath}-wal`;
    expect(existsSync(walPath)).toBe(true);
    expect(statSync(walPath).size).toBeGreaterThan(0);

    // Pre-purge strict assertions: DB, uncheckpointed WAL, and old backup EACH hit ALL ledger canaries
    const dbPreScan = scanFilesForSensitiveNeedles([dbPath], seeded.canaryNeedles);
    const walPreScan = scanFilesForSensitiveNeedles([walPath], seeded.canaryNeedles);
    const backupPreScan = scanFilesForSensitiveNeedles([prePurgeBackup.backupPath], seeded.canaryNeedles);

    for (const needle of seeded.canaryNeedles) {
      expect(
        dbPreScan.matches.some((m) => m.needle === needle),
        `main DB should contain canary ${needle}`,
      ).toBe(true);
      expect(
        walPreScan.matches.some((m) => m.needle === needle),
        `uncheckpointed WAL should contain canary ${needle}`,
      ).toBe(true);
      expect(
        backupPreScan.matches.some((m) => m.needle === needle),
        `old backup should contain canary ${needle}`,
      ).toBe(true);
    }

    const allCanaries = [...seeded.canaryNeedles, targetScreenshotCanary];
    const shotPreScan = scanFilesForSensitiveNeedles([screenshotsDir], [targetScreenshotCanary]);
    expect(shotPreScan.matches.some((m) => m.filePath === targetShotA)).toBe(true);
    expect(shotPreScan.matches.some((m) => m.filePath === targetShotB && m.encoding === "utf16le")).toBe(true);

    // Execute §8-G account purge
    const expectedDeletedShots = [realpathSync(targetShotA), realpathSync(targetShotB)].sort();
    const purgeRes = await purgeAccount(dbPath, seeded.targetAccountId, {
      backupDir,
      screenshotsDir,
      now: () => inst("2026-06-15T00:00:00.000Z"),
    });

    expect(purgeRes.purgedAccountId).toBe(seeded.targetAccountId);
    expect(purgeRes.deletedCounts.account).toBe(1);
    expect(purgeRes.deletedCounts.capture).toBe(3); // 2 seeded + 1 WAL touch capture
    expect(purgeRes.deletedCounts.positionLine).toBe(2);
    expect(purgeRes.deletedCounts.captureWaiver).toBe(2);
    expect(purgeRes.deletedCounts.accountFlag).toBe(1);
    expect(purgeRes.deletedCounts.accountLabelHistory).toBe(3); // 2 seeded + 1 WAL touch label
    expect(purgeRes.deletedCounts.aliasBinding).toBe(1);
    expect(purgeRes.deletedCounts.alias).toBe(2); // 1 seeded + 1 WAL touch alias
    expect(purgeRes.removedScreenshotFiles).toBe(2);
    expect(purgeRes.deletedScreenshotPaths.sort()).toEqual(expectedDeletedShots);

    // Historical backups (root, nested archive/archive.db, and non-.db manual.sqlite) all recursively erased
    expect(existsSync(prePurgeBackup.backupPath)).toBe(false);
    expect(existsSync(prePurgeBackup.metaPath)).toBe(false);
    expect(existsSync(nestedArchiveDb)).toBe(false);
    expect(existsSync(archiveDir)).toBe(false);
    expect(existsSync(manualSqliteCopy)).toBe(false);
    expect(existsSync(purgeRes.freshBackupPath)).toBe(true);
    expect(existsSync(`${purgeRes.freshBackupPath}.meta.json`)).toBe(true);
    expect(readdirSync(backupDir).sort()).toEqual(
      [purgeRes.freshBackupPath, `${purgeRes.freshBackupPath}.meta.json`].map((p) => basename(p)).sort(),
    );

    // Screenshots & accurate application-layer notice (Nit 2)
    expect(existsSync(targetShotA)).toBe(false);
    expect(existsSync(targetShotB)).toBe(false);
    expect(existsSync(keepShot)).toBe(true);
    expect(readFileSync(keepShot, "utf8")).toBe("KEEP_ACCOUNT_SCREENSHOT_INTACT");
    expect(purgeRes.timeMachineNotice).toContain("Time Machine");
    expect(purgeRes.timeMachineNotice).toContain("APFS");
    expect(purgeRes.timeMachineNotice).toContain("SSD");

    // Table-by-table 100% parity for retained account across every table
    const retainedAfter = snapshotRetainedAccountState(dbPath, seeded.keepAccountId, seeded.targetAccountId);
    expect(retainedAfter).toEqual(retainedBefore);
    expect(retainedAfter.note_revision?.length).toBe(2);

    // Verify fresh backup integrity and SQL state
    const freshBackupDb = openLedgerReader(purgeRes.freshBackupPath);
    try {
      expect(freshBackupDb.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    } finally {
      freshBackupDb.close();
    }

    const readerAfter = openLedgerReader(dbPath);
    try {
      expect(readerAfter.prepare("SELECT COUNT(*) AS c FROM account WHERE id = ?").get(seeded.targetAccountId)).toEqual({
        c: 0,
      });
      expect(readerAfter.prepare("SELECT COUNT(*) AS c FROM purge_grant").get()).toEqual({ c: 0 });
      const purgeLogs = readerAfter.prepare("SELECT id, purged_at, note FROM purge_log").all() as Array<{
        id: number;
        purged_at: string;
        note: string | null;
      }>;
      expect(purgeLogs).toHaveLength(1);
      expect(purgeLogs[0]?.id).toBe(purgeRes.purgeLogId);
      expect(purgeLogs[0]?.note).toBe("account purged");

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

    // Post-purge raw-byte scan: zero matches across DB, WAL/SHM, backups/, and screenshots/
    const postScan = scanFilesForSensitiveNeedles([dbPath, walPath, `${dbPath}-shm`, backupDir, screenshotsDir], allCanaries);
    const scannedRealPaths = postScan.scannedFiles.map((f) => realpathSync(f));
    expect(scannedRealPaths).toContain(realpathSync(dbPath));
    expect(scannedRealPaths).toContain(realpathSync(purgeRes.freshBackupPath));
    expect(postScan.matches).toEqual([]);
    expect(postScan.clean).toBe(true);
  });

  // Regression #1: Active reader holding read transaction blocks purgeAccount with LEDGER_BUSY without damaging data
  it("rejects purgeAccount with LEDGER_BUSY when an active reader holds a read transaction and leaves ledger intact", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "ledger.db");
    const backupDir = join(dir, "backups");
    const screenshotsDir = join(dir, "screenshots");
    mkdirSync(screenshotsDir, { recursive: true, mode: 0o700 });

    const seeded = await seedTwoAccountLedger(dbPath);
    const beforeSnapshot = snapshotDatabase(dbPath);

    const reader = openLedgerReader(dbPath);
    try {
      reader.exec("BEGIN;");
      reader.prepare("SELECT COUNT(*) FROM account").get();

      await expect(
        purgeAccount(dbPath, seeded.targetAccountId, {
          backupDir,
          screenshotsDir,
        }),
      ).rejects.toMatchObject({
        name: "LedgerMaintenanceError",
        code: "LEDGER_BUSY",
      });
    } finally {
      reader.exec("ROLLBACK;");
      reader.close();
    }

    // Database must be 100% untouched
    expect(snapshotDatabase(dbPath)).toEqual(beforeSnapshot);
  });

  // Regression #2: backupDir is a regular file or parent directory containing main DB -> pre-flight reject before touching DB
  it("rejects purgeAccount before modifying DB when backupDir is a file or contains the main ledger DB", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "ledger.db");
    const screenshotsDir = join(dir, "screenshots");
    mkdirSync(screenshotsDir, { recursive: true, mode: 0o700 });

    const seeded = await seedTwoAccountLedger(dbPath);
    const beforeSnapshot = snapshotDatabase(dbPath);

    const fileAsBackupDir = join(dir, "not-a-directory.txt");
    writeFileSync(fileAsBackupDir, "regular-file", { mode: 0o600 });

    await expect(
      purgeAccount(dbPath, seeded.targetAccountId, {
        backupDir: fileAsBackupDir,
        screenshotsDir,
      }),
    ).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_BACKUP_DIR",
    });

    // Parent directory containing dbPath itself
    await expect(
      purgeAccount(dbPath, seeded.targetAccountId, {
        backupDir: dir,
        screenshotsDir,
      }),
    ).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_BACKUP_DIR",
    });

    expect(existsSync(dbPath)).toBe(true);
    expect(snapshotDatabase(dbPath)).toEqual(beforeSnapshot);
  });

  // Regression #3: Screenshot strict ownership (draft vs draft-2), intermediate symlink escape, and missing screenshotsDir guard
  it("enforces strict screenshot ownership matching, blocks intermediate symlink escapes, and guards missing screenshotsDir", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "ledger.db");
    const backupDir = join(dir, "backups");
    const screenshotsDir = join(dir, "screenshots");
    const outsideDir = join(dir, "outside");
    mkdirSync(screenshotsDir, { recursive: true, mode: 0o700 });
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });

    const writer = await openLedgerWriter(dbPath, { now: () => inst("2026-06-01T00:00:00.000Z") });
    let targetAccountId: number;
    let noShotAccountId: number;
    try {
      const { repo } = writer;
      const instAapl = repo.insertInstrument({
        class: "equity",
        symbol: "AAPL",
        venue: "NASDAQ",
        market: "US",
        currency: ccy("USD"),
        name: "Apple",
      });
      const accShot = repo.insertAccount({
        source: { kind: "manual" },
        label: "Draft Account",
        createdAt: inst("2026-06-01T00:00:00.000Z"),
      });
      const accNoShot = repo.insertAccount({
        source: { kind: "connector", connectorId: 10, externalKey: "no-shot-ext" },
        label: "Connector Account Without Shots",
        createdAt: inst("2026-06-01T00:00:00.000Z"),
      });
      targetAccountId = accShot.id;
      noShotAccountId = accNoShot.id;

      const alias = repo.insertAlias({
        scope: { kind: "account", ref: String(accShot.id) },
        rawKey: "AAPL",
      });
      repo.insertAliasBinding({
        aliasId: alias.id,
        recordedAt: inst("2026-06-01T00:00:00.000Z"),
        instrumentId: instAapl.id,
        by: { kind: "user" },
      });
      repo.insertCapture({
        accountId: accShot.id,
        asOf: inst("2026-06-02T00:00:00.000Z"),
        recordedAt: inst("2026-06-02T00:01:00.000Z"),
        origin: { kind: "import", draftId: "draft" },
        outcome: { status: "ok", lines: [{ aliasId: alias.id, bucket: "main", qty: dec("1") }] },
      });
    } finally {
      writer.close();
    }

    // 3a. Account WITH screenshot captures fails pre-commit when screenshotsDir is omitted
    await expect(purgeAccount(dbPath, targetAccountId, { backupDir })).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "SCREENSHOTS_DIR_REQUIRED",
    });

    // 3b. Account WITHOUT screenshot captures succeeds when screenshotsDir is omitted and returns removedScreenshotFiles: 0
    const noShotRes = await purgeAccount(dbPath, noShotAccountId, { backupDir });
    expect(noShotRes.removedScreenshotFiles).toBe(0);

    // 3c. Intermediate directory symlink escaping screenshotsDir must be blocked before touching DB or outside file
    const outsideSecret = join(outsideDir, "secret.png");
    writeFileSync(outsideSecret, "OUTSIDE_SECRET", { mode: 0o600 });
    const escapingDirLink = join(screenshotsDir, `account-${targetAccountId}`);
    symlinkSync(outsideDir, escapingDirLink);

    await expect(purgeAccount(dbPath, targetAccountId, { backupDir, screenshotsDir })).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "PATH_TRAVERSAL",
    });
    expect(existsSync(outsideSecret)).toBe(true);
    expect(readFileSync(outsideSecret, "utf8")).toBe("OUTSIDE_SECRET");

    // Also test intermediate symlink via extraScreenshotRelativePaths
    rmSync(escapingDirLink, { force: true });
    const midLink = join(screenshotsDir, "sublink");
    symlinkSync(outsideDir, midLink);
    await expect(
      purgeAccount(dbPath, targetAccountId, {
        backupDir,
        screenshotsDir,
        extraScreenshotRelativePaths: ["sublink/secret.png"],
      }),
    ).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "PATH_TRAVERSAL",
    });
    expect(existsSync(outsideSecret)).toBe(true);
    rmSync(midLink, { force: true });

    // 3d. Strict ownership: draft must delete draft.png, draft_page1.png, draft-page-2.png, <id>_draft.png
    //     and MUST NEVER delete draft-2.png or draft-2/keep.png
    const exactShot = join(screenshotsDir, "draft.png");
    const pageShot1 = join(screenshotsDir, "draft_page1.png");
    const pageShot2 = join(screenshotsDir, "draft-page-2.jpg");
    const accountDraftShot = join(screenshotsDir, `${targetAccountId}_draft.png`);
    const innocentSibling = join(screenshotsDir, "draft-2.png");
    const innocentDir = join(screenshotsDir, "draft-2");
    mkdirSync(innocentDir, { recursive: true, mode: 0o700 });
    const innocentNested = join(innocentDir, "other.png");

    writeFileSync(exactShot, "target-exact", { mode: 0o600 });
    writeFileSync(pageShot1, "target-p1", { mode: 0o600 });
    writeFileSync(pageShot2, "target-p2", { mode: 0o600 });
    writeFileSync(accountDraftShot, "target-acc-draft", { mode: 0o600 });
    writeFileSync(innocentSibling, "DO_NOT_DELETE_DRAFT_2", { mode: 0o600 });
    writeFileSync(innocentNested, "DO_NOT_DELETE_NESTED", { mode: 0o600 });

    const purgeRes = await purgeAccount(dbPath, targetAccountId, { backupDir, screenshotsDir });
    expect(purgeRes.removedScreenshotFiles).toBe(4);
    expect(existsSync(exactShot)).toBe(false);
    expect(existsSync(pageShot1)).toBe(false);
    expect(existsSync(pageShot2)).toBe(false);
    expect(existsSync(accountDraftShot)).toBe(false);
    expect(existsSync(innocentSibling)).toBe(true);
    expect(readFileSync(innocentSibling, "utf8")).toBe("DO_NOT_DELETE_DRAFT_2");
    expect(existsSync(innocentNested)).toBe(true);
    expect(readFileSync(innocentNested, "utf8")).toBe("DO_NOT_DELETE_NESTED");
  });

  // Regression #4 & #7: Same-file aliases, unknown v99 / forged schema_migration, missing sha256 meta,
  // live-connection restore guard, directory .meta.json orphan prevention, and rejecting empty/non-ledger backupLedger
  it("enforces same-file alias rejection, strict schema/meta verification, live-handle restore guard, and atomic backupLedger", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "ledger.db");
    const backupDir = join(dir, "backups");

    await seedTwoAccountLedger(dbPath);

    // 4a. backupLedger same-file alias (direct & symlink) -> SAME_FILE_PATH
    await expect(backupLedger(dbPath, { backupPath: dbPath })).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "SAME_FILE_PATH",
    });
    const aliasLink = join(dir, "ledger-symlink.db");
    symlinkSync(dbPath, aliasLink);
    await expect(backupLedger(dbPath, { backupPath: aliasLink })).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "SAME_FILE_PATH",
    });

    // 4b. backupLedger rejects empty file and non-ledger SQLite by default
    const emptyFile = join(dir, "empty.db");
    writeFileSync(emptyFile, Buffer.alloc(0), { mode: 0o600 });
    await expect(backupLedger(emptyFile, { backupDir })).rejects.toBeInstanceOf(LedgerMaintenanceError);

    const nonLedgerDbPath = join(dir, "non-ledger.db");
    const bareDb = new DatabaseSync(nonLedgerDbPath);
    bareDb.exec("CREATE TABLE dummy (id INTEGER PRIMARY KEY);");
    bareDb.close();
    await expect(backupLedger(nonLedgerDbPath, { backupDir })).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "MISSING_SCHEMA_MIGRATION",
    });

    // 7a. backupLedger when .meta.json target is a directory must fail and leave NO orphaned .db
    const targetBackupWithDirMeta = join(dir, "orphan-check.db");
    mkdirSync(`${targetBackupWithDirMeta}.meta.json`, { recursive: true, mode: 0o700 });
    await expect(backupLedger(dbPath, { backupPath: targetBackupWithDirMeta })).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_BACKUP_PATH",
    });
    expect(existsSync(targetBackupWithDirMeta)).toBe(false);

    // 4c. restoreLedger rejects non-ledger SQLite with unknown v99 schema_migration row
    const forgedV99Path = join(dir, "forged-v99.db");
    const forgedV99 = new DatabaseSync(forgedV99Path);
    forgedV99.exec(`
      CREATE TABLE schema_migration (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL);
      INSERT INTO schema_migration VALUES (99, '9999_unknown', '${"a".repeat(64)}', '2026-06-01T00:00:00.000Z');
    `);
    forgedV99.close();
    await expect(restoreLedger(forgedV99Path, join(dir, "restored-v99.db"))).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "UNKNOWN_MIGRATION_VERSION",
    });

    // 4d. restoreLedger rejects SQLite that forges valid v1 migration row but lacks required core ledger tables
    const forgedV1Path = join(dir, "forged-v1-no-tables.db");
    const v1Migration = LEDGER_MIGRATIONS[0] as Migration;
    const forgedV1 = new DatabaseSync(forgedV1Path);
    forgedV1.exec(`
      CREATE TABLE schema_migration (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL);
      INSERT INTO schema_migration VALUES (1, '${v1Migration.name}', '${computeMigrationChecksum(v1Migration.sql)}', '2026-06-01T00:00:00.000Z');
    `);
    forgedV1.close();
    await expect(restoreLedger(forgedV1Path, join(dir, "restored-v1-forged.db"))).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "MISSING_CORE_TABLES",
    });

    // 4e. restoreLedger rejects existing .meta.json that lacks sha256 field (even if verifyMetaSha256 is false)
    const validBackup = await backupLedger(dbPath, {
      backupDir,
      reason: "meta-check",
      now: () => inst("2026-06-16T00:00:00.000Z"),
    });
    const noShaMeta = JSON.parse(readFileSync(validBackup.metaPath, "utf8")) as Record<string, unknown>;
    delete noShaMeta.sha256;
    writeFileSync(validBackup.metaPath, `${JSON.stringify(noShaMeta, null, 2)}\n`, { mode: 0o600 });
    await expect(
      restoreLedger(validBackup.backupPath, join(dir, "restored-nosha.db"), { verifyMetaSha256: false }),
    ).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_BACKUP_META",
    });

    // Restore valid meta for live-connection test
    const cleanBackup = await backupLedger(dbPath, {
      backupDir,
      reason: "live-conn-check",
      now: () => inst("2026-06-16T01:00:00.000Z"),
    });

    // 4f. restoreLedger refuses overwriting a target DB held open by a live connection and leaves WAL/SHM untouched
    const liveWriter = await openLedgerWriter(dbPath);
    try {
      liveWriter.repo.setSetting("live_guard", "still_open");
      const walExistsBefore = existsSync(`${dbPath}-wal`);
      await expect(restoreLedger(cleanBackup.backupPath, dbPath)).rejects.toMatchObject({
        name: "LedgerMaintenanceError",
        code: "LEDGER_BUSY",
      });
      if (walExistsBefore) {
        expect(existsSync(`${dbPath}-wal`)).toBe(true);
      }
      expect(liveWriter.repo.getSetting("live_guard")).toBe("still_open");
    } finally {
      liveWriter.close();
    }
  });

  // Regression #6: openLedgerWriter rollback after mid-flight COMMIT, corrupted rollback backup preserving cause,
  // and non-existent dbPath leaving zero empty files on migration failure
  it("automatically rolls back database file from pre-migration backup on migration failure with 100% table parity", async () => {
    const dir = createTempDir();

    // 6a. openLedgerWriter default migration rolls back even when broken migration executes COMMIT before failing
    const dbPath = join(dir, "writer-rollback.db");
    const backupDir = join(dir, "backups");
    await seedTwoAccountLedger(dbPath);
    const beforeSnapshot = snapshotDatabase(dbPath);

    const brokenAfterCommit: readonly Migration[] = [
      ...LEDGER_MIGRATIONS,
      {
        version: 4,
        name: "0004_broken_after_commit",
        sql: `
          CREATE TABLE rogue_v4_table (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
          INSERT INTO rogue_v4_table (id, payload) VALUES (1, 'leaked-before-failure');
          INSERT INTO note_revision (note_path, revision, recorded_at, source, content_sha256, content)
            VALUES ('theses/AAPL.md', 3, '2026-06-20T00:00:00.000Z', 'user', '${"f".repeat(64)}', 'leaked-before-failure');
          COMMIT;
          INSERT INTO setting (key, value) VALUES ('broken_flag', 'should_be_rolled_back');
          THIS_IS_INTENTIONALLY_INVALID_SQL_TO_TRIGGER_ROLLBACK;
        `,
      },
    ];

    let caughtWriterErr: unknown = null;
    try {
      await openLedgerWriter(dbPath, {
        backupDir,
        migrations: brokenAfterCommit,
        now: () => inst("2026-06-13T00:00:00.000Z"),
      });
    } catch (error) {
      caughtWriterErr = error;
    }

    expect(caughtWriterErr).toBeInstanceOf(LedgerMigrationRollbackError);
    const writerRollbackErr = caughtWriterErr as LedgerMigrationRollbackError;
    expect(writerRollbackErr.rolledBack).toBe(true);
    expect(writerRollbackErr.fromVersion).toBe(3);
    expect(writerRollbackErr.targetVersion).toBe(4);
    expect(writerRollbackErr.cause).toBeTruthy();
    expect(snapshotDatabase(dbPath)).toEqual(beforeSnapshot);
    expect(beforeSnapshot.tables.note_revision?.length).toBe(2);

    // 6b. When pre-migration backup is corrupted before rollback runs, preserve original migration error & report rolledBack: false
    const corruptBackupDir = join(dir, "corrupt-rollback-backups");
    const twoStepBroken: readonly Migration[] = [
      ...LEDGER_MIGRATIONS,
      {
        version: 4,
        name: "0004_step_one",
        sql: `CREATE TABLE temp_v4_ok (id INTEGER PRIMARY KEY);`,
      },
      {
        version: 5,
        name: "0005_step_two_fails",
        sql: `INVALID_SQL_STEP_FOUR_ORIGINAL_CAUSE;`,
      },
    ];
    let nowCallCount = 0;
    let caughtDoubleFail: unknown = null;
    try {
      await migrateLedgerWithRollback(dbPath, {
        backupDir: corruptBackupDir,
        migrations: twoStepBroken,
        now: () => {
          nowCallCount += 1;
          // 1st call: pre-migration backup timestamp; 2nd call: right after v4 succeeds, corrupt backup on disk before v5 fails
          if (nowCallCount === 2 && existsSync(corruptBackupDir)) {
            for (const f of readdirSync(corruptBackupDir)) {
              if (f.endsWith(".db")) {
                writeFileSync(join(corruptBackupDir, f), Buffer.from("CORRUPTED_PRE_MIGRATION_BACKUP"), { mode: 0o600 });
              }
            }
          }
          return inst(`2026-06-14T00:00:0${nowCallCount}.000Z`);
        },
      });
    } catch (error) {
      caughtDoubleFail = error;
    }

    expect(caughtDoubleFail).toBeInstanceOf(LedgerMigrationRollbackError);
    const doubleFailErr = caughtDoubleFail as LedgerMigrationRollbackError;
    expect(doubleFailErr.rolledBack).toBe(false);
    expect(doubleFailErr.rollbackError).toBeInstanceOf(LedgerMaintenanceError);
    expect(String(doubleFailErr.cause)).toMatch(/INVALID_SQL_STEP_FOUR_ORIGINAL_CAUSE|syntax error/i);

    // 6c. Non-existent dbPath: migration failure removes newly created DB and sidecars and reports rolledBack: true
    const brandNewDbPath = join(dir, "never-existed.db");
    expect(existsSync(brandNewDbPath)).toBe(false);
    let caughtNewErr: unknown = null;
    try {
      await migrateLedgerWithRollback(brandNewDbPath, {
        backupDir: join(dir, "new-backups"),
        migrations: [
          {
            version: 1,
            name: "0001_broken_initial",
            sql: "THIS_IS_BROKEN_INITIAL_MIGRATION;",
          },
        ],
        now: () => inst("2026-06-15T00:00:00.000Z"),
      });
    } catch (error) {
      caughtNewErr = error;
    }

    expect(caughtNewErr).toBeInstanceOf(LedgerMigrationRollbackError);
    const newRollbackErr = caughtNewErr as LedgerMigrationRollbackError;
    expect(newRollbackErr.rolledBack).toBe(true);
    expect(existsSync(brandNewDbPath)).toBe(false);
    expect(existsSync(`${brandNewDbPath}-wal`)).toBe(false);
    expect(existsSync(`${brandNewDbPath}-shm`)).toBe(false);
  });

  // Regression #8: holdings.ts hot-read cache lifecycle across SAVEPOINT/ROLLBACK and DatabaseSync close()/open()
  it("prevents holdingsAt snapshot cache pollution across SAVEPOINT/ROLLBACK and invalidates cache across DatabaseSync close()/open()", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "cache-lifecycle.db");
    const seeded = await seedTwoAccountLedger(dbPath);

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

    // 8a. SAVEPOINT -> insert new price -> holdingsAt sees new price -> ROLLBACK -> same writer immediately reads back old price
    const writer = await openLedgerWriter(dbPath);
    try {
      const beforeView = holdingsAt(writer.db, viewKey);
      // 55 AAPL * 200 + 20 MSFT * 450 = 11000 + 9000 = 20000 USD
      expect(beforeView.total.usd).toBe("20000");

      writer.db.exec("SAVEPOINT sp_quote_probe;");
      writer.repo.insertPricePoint({
        instrumentId: seeded.instAaplId,
        asOf: inst("2026-06-10T21:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-06-10T22:00:00.000Z"),
        price: { amount: dec("300"), currency: ccy("USD") },
      });

      const insideSavepointView = holdingsAt(writer.db, viewKey);
      // 55 * 300 + 20 * 450 = 16500 + 9000 = 25500 USD
      expect(insideSavepointView.total.usd).toBe("25500");

      writer.db.exec("ROLLBACK TO SAVEPOINT sp_quote_probe; RELEASE SAVEPOINT sp_quote_probe;");

      const afterRollbackView = holdingsAt(writer.db, viewKey);
      expect(afterRollbackView.total.usd).toBe("20000");
    } finally {
      writer.close();
    }

    // 8b. Same DatabaseSync object close() -> external writer commits new price -> open() -> immediately reads latest price
    const reusableConn = openLedgerReader(dbPath);
    try {
      const v1 = holdingsAt(reusableConn, viewKey);
      expect(v1.total.usd).toBe("20000");

      reusableConn.close();

      const externalWriter = await openLedgerWriter(dbPath);
      try {
        externalWriter.repo.insertPricePoint({
          instrumentId: seeded.instMsftId,
          asOf: inst("2026-06-10T21:00:00.000Z"),
          connectorId: 20,
          recordedAt: inst("2026-06-10T23:00:00.000Z"),
          price: { amount: dec("500"), currency: ccy("USD") },
        });
      } finally {
        externalWriter.close();
      }

      reusableConn.open();
      reusableConn.exec("PRAGMA query_only = ON;");

      const v2 = holdingsAt(reusableConn, viewKey);
      // 55 * 200 + 20 * 500 = 11000 + 10000 = 21000 USD
      expect(v2.total.usd).toBe("21000");
    } finally {
      if (reusableConn.isOpen) {
        reusableConn.close();
      }
    }
  });

  it("safely rejects invalid accountId, missing or corrupted backups, and screenshot path-traversal attempts", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "ledger.db");
    const backupDir = join(dir, "backups");
    const screenshotsDir = join(dir, "screenshots");
    mkdirSync(screenshotsDir, { recursive: true, mode: 0o700 });

    const seeded = await seedTwoAccountLedger(dbPath);

    await expect(purgeAccount(dbPath, 999_999, { backupDir, screenshotsDir })).rejects.toThrow(LedgerValidationError);
    await expect(purgeAccount(dbPath, 0, { backupDir, screenshotsDir })).rejects.toThrow(LedgerValidationError);
    await expect(purgeAccount(dbPath, -1, { backupDir, screenshotsDir })).rejects.toThrow(LedgerValidationError);
    await expect(purgeAccount(dbPath, 1.5, { backupDir, screenshotsDir })).rejects.toThrow(LedgerValidationError);

    await expect(restoreLedger(join(dir, "does-not-exist.db"), dbPath)).rejects.toThrow(LedgerMaintenanceError);

    const corruptBackup = join(dir, "corrupt.db");
    writeFileSync(corruptBackup, Buffer.from("NOT_A_VALID_SQLITE_FILE_0123456789"), { mode: 0o600 });
    await expect(restoreLedger(corruptBackup, dbPath)).rejects.toThrow(LedgerMaintenanceError);

    const validBackup = await backupLedger(dbPath, {
      backupDir,
      reason: "tamper-test",
      now: () => inst("2026-06-16T00:00:00.000Z"),
    });
    const tamperedMeta = JSON.parse(readFileSync(validBackup.metaPath, "utf8")) as Record<string, unknown>;
    tamperedMeta.sha256 = "0".repeat(64);
    writeFileSync(validBackup.metaPath, `${JSON.stringify(tamperedMeta, null, 2)}\n`, { mode: 0o600 });
    await expect(restoreLedger(validBackup.backupPath, join(dir, "restored-tamper.db"))).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "BACKUP_CHECKSUM_MISMATCH",
    });

    const outsideSecret = join(dir, "outside-secret.txt");
    writeFileSync(outsideSecret, "DO_NOT_DELETE", { mode: 0o600 });

    await expect(
      purgeAccount(dbPath, seeded.targetAccountId, {
        backupDir,
        screenshotsDir,
        extraScreenshotRelativePaths: ["../outside-secret.txt"],
      }),
    ).rejects.toThrow(LedgerMaintenanceError);

    await expect(
      purgeAccount(dbPath, seeded.targetAccountId, {
        backupDir,
        screenshotsDir,
        extraScreenshotRelativePaths: [outsideSecret],
      }),
    ).rejects.toThrow(LedgerMaintenanceError);

    expect(existsSync(outsideSecret)).toBe(true);
    expect(readFileSync(outsideSecret, "utf8")).toBe("DO_NOT_DELETE");
    const reader = openLedgerReader(dbPath);
    try {
      expect(reader.prepare("SELECT COUNT(*) AS c FROM account WHERE id = ?").get(seeded.targetAccountId)).toEqual({ c: 1 });
    } finally {
      reader.close();
    }
  });

  // Review Round 2 Regression #1 (Blocker 1):
  // screenshotsDir covering main DB dir, extraScreenshotRelativePaths pointing to ledger.db/hardlink/dir/backupDir,
  // and cross-account subdirectory screenshotsDir/<otherAccountId>/draft.png must NEVER be deleted.
  it("protects main DB/sidecars/backupDir from screenshotsDir and extraScreenshotRelativePaths and never enters other account subdirectories", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "ledger.db");
    const backupDir = join(dir, "backups");
    const screenshotsDir = join(dir, "screenshots");
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    mkdirSync(screenshotsDir, { recursive: true, mode: 0o700 });

    const seeded = await seedTwoAccountLedger(dbPath);
    const beforeSnapshot = snapshotDatabase(dbPath);

    // 1a. screenshotsDir covers main DB parent directory -> reject pre-commit with INVALID_SCREENSHOTS_DIR
    await expect(
      purgeAccount(dbPath, seeded.targetAccountId, {
        backupDir,
        screenshotsDir: dir,
      }),
    ).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_SCREENSHOTS_DIR",
    });
    expect(existsSync(dbPath)).toBe(true);
    expect(snapshotDatabase(dbPath)).toEqual(beforeSnapshot);

    // 1b. extraScreenshotRelativePaths pointing directly to ledger.db (when screenshotsDir is parent) or via hardlink inside screenshotsDir
    await expect(
      purgeAccount(dbPath, seeded.targetAccountId, {
        backupDir,
        screenshotsDir: dir,
        extraScreenshotRelativePaths: ["ledger.db"],
      }),
    ).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_SCREENSHOTS_DIR",
    });

    const dbHardlinkInShots = join(screenshotsDir, "disguised-db.png");
    linkSync(dbPath, dbHardlinkInShots);
    await expect(
      purgeAccount(dbPath, seeded.targetAccountId, {
        backupDir,
        screenshotsDir,
        extraScreenshotRelativePaths: ["disguised-db.png"],
      }),
    ).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_SCREENSHOTS_DIR",
    });
    rmSync(dbHardlinkInShots, { force: true });
    expect(existsSync(dbPath)).toBe(true);
    expect(snapshotDatabase(dbPath)).toEqual(beforeSnapshot);

    // 1c. extraScreenshotRelativePaths pointing to a directory or hardlink to backupDir file -> reject pre-commit
    const nestedDir = join(screenshotsDir, "nested-dir");
    mkdirSync(nestedDir, { recursive: true, mode: 0o700 });
    await expect(
      purgeAccount(dbPath, seeded.targetAccountId, {
        backupDir,
        screenshotsDir,
        extraScreenshotRelativePaths: ["nested-dir"],
      }),
    ).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_SCREENSHOTS_DIR",
    });

    const existingBackupFile = join(backupDir, "existing.db");
    writeFileSync(existingBackupFile, "EXISTING_BACKUP_CONTENT", { mode: 0o600 });
    const backupHardlinkInShots = join(screenshotsDir, "backup-link.png");
    linkSync(existingBackupFile, backupHardlinkInShots);
    await expect(
      purgeAccount(dbPath, seeded.targetAccountId, {
        backupDir,
        screenshotsDir,
        extraScreenshotRelativePaths: ["backup-link.png"],
      }),
    ).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_SCREENSHOTS_DIR",
    });
    rmSync(backupHardlinkInShots, { force: true });
    expect(snapshotDatabase(dbPath)).toEqual(beforeSnapshot);

    // 1d. Cross-account subdirectory screenshotsDir/<otherAccountId>/<targetDraftId>.png must NOT be deleted!
    const otherAccDir = join(screenshotsDir, String(seeded.keepAccountId));
    mkdirSync(otherAccDir, { recursive: true, mode: 0o700 });
    const otherAccSameNameShot = join(otherAccDir, `${seeded.targetDraftId}.png`);
    writeFileSync(otherAccSameNameShot, "OTHER_ACCOUNT_OWNED_PNG", { mode: 0o600 });

    // Target account's own direct file & own direct subdir SHOULD be deleted
    const targetRootShot = join(screenshotsDir, `${seeded.targetDraftId}_page1.png`);
    const targetOwnDir = join(screenshotsDir, String(seeded.targetAccountId));
    mkdirSync(targetOwnDir, { recursive: true, mode: 0o700 });
    const targetOwnDirShot = join(targetOwnDir, "nested.png");
    writeFileSync(targetRootShot, "TARGET_ROOT_PNG", { mode: 0o600 });
    writeFileSync(targetOwnDirShot, "TARGET_SUBDIR_PNG", { mode: 0o600 });

    const purgeRes = await purgeAccount(dbPath, seeded.targetAccountId, {
      backupDir,
      screenshotsDir,
      now: () => inst("2026-06-17T00:00:00.000Z"),
    });

    expect(purgeRes.removedScreenshotFiles).toBe(2);
    expect(existsSync(targetRootShot)).toBe(false);
    expect(existsSync(targetOwnDirShot)).toBe(false);
    expect(existsSync(targetOwnDir)).toBe(false);
    expect(existsSync(otherAccSameNameShot)).toBe(true);
    expect(readFileSync(otherAccSameNameShot, "utf8")).toBe("OTHER_ACCOUNT_OWNED_PNG");
  });

  // Review Round 2 Regression #2 (Blocker 2):
  // Filenames starting with `..` (e.g. `..ledger.db`, `..historic.copy`) must be recognized as inside their parent dir.
  it("correctly treats dot-dot prefixed filenames like ..ledger.db and ..historic.copy as inside their directory", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "..ledger.db");
    const backupDir = join(dir, "backups");
    const screenshotsDir = join(dir, "screenshots");
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    mkdirSync(screenshotsDir, { recursive: true, mode: 0o700 });

    const seeded = await seedTwoAccountLedger(dbPath);
    const beforeSnapshot = snapshotDatabase(dbPath);

    // 2a. Parent dir of `..ledger.db` MUST be rejected as backupDir
    await expect(
      purgeAccount(dbPath, seeded.targetAccountId, {
        backupDir: dir,
        screenshotsDir,
      }),
    ).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_BACKUP_DIR",
    });
    expect(existsSync(dbPath)).toBe(true);
    expect(snapshotDatabase(dbPath)).toEqual(beforeSnapshot);

    // 2b. Historical backup named `..historic.copy` inside backupDir MUST be wiped during purgeAccount
    const dotDotBackup = join(backupDir, "..historic.copy");
    writeFileSync(dotDotBackup, `HISTORIC_${seeded.canaryNeedles[0]}`, { mode: 0o600 });
    expect(existsSync(dotDotBackup)).toBe(true);

    const purgeRes = await purgeAccount(dbPath, seeded.targetAccountId, {
      backupDir,
      screenshotsDir,
      now: () => inst("2026-06-17T01:00:00.000Z"),
    });

    expect(existsSync(dotDotBackup)).toBe(false);
    expect(purgeRes.deletedBackupPaths.some((p) => basename(p) === "..historic.copy")).toBe(true);
    expect(existsSync(purgeRes.freshBackupPath)).toBe(true);
  });

  // Review Round 2 Regression #3 (Blocker 3):
  // Source backup placed at `${targetDbPath}-wal` is rejected with SAME_FILE_PATH leaving source backup intact,
  // and restoring onto an existing empty target with an open DatabaseSync handle preserves inode coherency.
  it("rejects restoreLedger when backupPath collides with target -wal sidecar and preserves source backup intact", async () => {
    const dir = createTempDir();
    const sourceDbPath = join(dir, "source.db");
    const targetDbPath = join(dir, "target.db");
    const walAsBackupPath = `${targetDbPath}-wal`;

    await seedTwoAccountLedger(sourceDbPath);
    const created = await backupLedger(sourceDbPath, {
      backupPath: walAsBackupPath,
      reason: "wal-collision-test",
      now: () => inst("2026-06-17T02:00:00.000Z"),
    });
    const backupBytesBefore = readFileSync(created.backupPath);

    await expect(restoreLedger(walAsBackupPath, targetDbPath)).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "SAME_FILE_PATH",
    });

    expect(existsSync(walAsBackupPath)).toBe(true);
    expect(readFileSync(walAsBackupPath).equals(backupBytesBefore)).toBe(true);
    expect(existsSync(created.metaPath)).toBe(true);

    // Also verify restoring onto an existing empty target DB while a raw DatabaseSync handle is open on it
    const emptyTargetPath = join(dir, "empty-target.db");
    const openEmptyHandle = new DatabaseSync(emptyTargetPath);
    try {
      expect(existsSync(emptyTargetPath)).toBe(true);
      expect(statSync(emptyTargetPath).size).toBe(0);

      const safeBackup = await backupLedger(sourceDbPath, {
        backupPath: join(dir, "safe.db"),
        reason: "empty-target-restore",
        now: () => inst("2026-06-17T02:01:00.000Z"),
      });

      await restoreLedger(safeBackup.backupPath, emptyTargetPath);
      expect(existsSync(`${emptyTargetPath}-wal`)).toBe(false);
      expect(existsSync(`${emptyTargetPath}-shm`)).toBe(false);
      const countRow = openEmptyHandle.prepare("SELECT COUNT(*) AS c FROM account").get() as { c: number };
      expect(countRow.c).toBe(2);
    } finally {
      openEmptyHandle.close();
    }
  });

  // Review Round 2 Regression #4 (Important 1):
  // Forged SQLite with same table names (`setting` with wrong columns) is rejected by restoreLedger.
  it("rejects restoreLedger when a required table exists by name but has wrong or missing columns", async () => {
    const dir = createTempDir();
    const realDbPath = join(dir, "real.db");
    await seedTwoAccountLedger(realDbPath);

    const forgedBackupPath = join(dir, "forged-setting-cols.db");
    const validBackup = await backupLedger(realDbPath, {
      backupPath: forgedBackupPath,
      reason: "forge-base",
      now: () => inst("2026-06-17T03:00:00.000Z"),
    });
    // Remove sidecar meta so we test SQLite schema column validation directly
    rmSync(validBackup.metaPath, { force: true });

    const tamperDb = new DatabaseSync(forgedBackupPath);
    try {
      tamperDb.exec("DROP TABLE setting;");
      tamperDb.exec("CREATE TABLE setting (wrong_col_a TEXT PRIMARY KEY, wrong_col_b TEXT NOT NULL);");
    } finally {
      tamperDb.close();
    }

    await expect(restoreLedger(forgedBackupPath, join(dir, "restored-bad-cols.db"))).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_TABLE_SCHEMA",
    });
  });

  // Review Round 2 Regression #5 (Important 2):
  // Overwriting an existing backup must preserve the previous usable backup+meta when .meta.json or .db publication fails.
  it("preserves previous usable backup and metadata when overwriting backup publication fails", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "ledger.db");
    const backupPath = join(dir, "latest.db");
    await seedTwoAccountLedger(dbPath);

    const firstBackup = await backupLedger(dbPath, {
      backupPath,
      reason: "first-good",
      now: () => inst("2026-06-17T04:00:00.000Z"),
    });
    const firstDbBytes = readFileSync(firstBackup.backupPath);
    const firstMetaBytes = readFileSync(firstBackup.metaPath);

    // Mutate live DB so a second backup would differ
    const writer = await openLedgerWriter(dbPath);
    try {
      writer.repo.setSetting("overwrite_probe", "second_version");
    } finally {
      writer.close();
    }

    // 5a. macOS immutable flag on .meta.json forces real renameSync EPERM on meta publication
    if (process.platform === "darwin") {
      execFileSync("chflags", ["uchg", firstBackup.metaPath]);
      try {
        await expect(
          backupLedger(dbPath, {
            backupPath,
            reason: "second-meta-fail",
            now: () => inst("2026-06-17T04:01:00.000Z"),
          }),
        ).rejects.toThrow();
      } finally {
        execFileSync("chflags", ["nouchg", firstBackup.metaPath]);
      }

      expect(readFileSync(firstBackup.backupPath).equals(firstDbBytes)).toBe(true);
      expect(readFileSync(firstBackup.metaPath).equals(firstMetaBytes)).toBe(true);

      // 5b. macOS immutable flag on .db forces real renameSync EPERM on DB publication AFTER meta was renamed -> meta rolls back!
      execFileSync("chflags", ["uchg", firstBackup.backupPath]);
      try {
        await expect(
          backupLedger(dbPath, {
            backupPath,
            reason: "second-db-fail",
            now: () => inst("2026-06-17T04:02:00.000Z"),
          }),
        ).rejects.toThrow();
      } finally {
        execFileSync("chflags", ["nouchg", firstBackup.backupPath]);
      }

      expect(readFileSync(firstBackup.backupPath).equals(firstDbBytes)).toBe(true);
      expect(readFileSync(firstBackup.metaPath).equals(firstMetaBytes)).toBe(true);
    }

    // Verify the preserved first backup is still 100% restorable and contains first-version state
    const restoredPath = join(dir, "restored-from-preserved.db");
    await restoreLedger(firstBackup.backupPath, restoredPath);
    const reader = openLedgerReader(restoredPath);
    try {
      expect(reader.prepare("SELECT value FROM setting WHERE key = 'overwrite_probe'").get()).toBeUndefined();
      expect(reader.prepare("SELECT COUNT(*) AS c FROM account").get()).toEqual({ c: 2 });
    } finally {
      reader.close();
    }
  });

  // Review Round 2 Regression #6 (Important 3):
  // migrateLedgerWithRollback on non-existent DB with backupDir pointing to a regular file must leave NO empty DB file behind.
  it("leaves no empty database or sidecar files when migrateLedgerWithRollback fails during pre-migration backup on a new DB", async () => {
    const dir = createTempDir();
    const newDbPath = join(dir, "brand-new.db");
    const regularFileAsBackupDir = join(dir, "backup-dir-is-file");
    writeFileSync(regularFileAsBackupDir, "NOT_A_DIR", { mode: 0o600 });

    expect(existsSync(newDbPath)).toBe(false);

    await expect(
      migrateLedgerWithRollback(newDbPath, {
        backupDir: regularFileAsBackupDir,
        now: () => inst("2026-06-17T05:00:00.000Z"),
      }),
    ).rejects.toThrow();

    expect(existsSync(newDbPath)).toBe(false);
    expect(existsSync(`${newDbPath}-wal`)).toBe(false);
    expect(existsSync(`${newDbPath}-shm`)).toBe(false);
    expect(existsSync(`${newDbPath}-journal`)).toBe(false);
  });

  // Review Round 2 Regression #7 (Important 4):
  // purgeAccount on a DELETE journal_mode ledger with non-existent account fails with ACCOUNT_NOT_FOUND
  // and leaves PRAGMA journal_mode strictly unchanged as `delete` (zero byte mutations).
  it("keeps DELETE journal_mode and file bytes untouched when purgeAccount fails pre-flight with ACCOUNT_NOT_FOUND", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "delete-mode.db");
    const backupDir = join(dir, "backups");
    const screenshotsDir = join(dir, "screenshots");
    mkdirSync(screenshotsDir, { recursive: true, mode: 0o700 });

    await seedTwoAccountLedger(dbPath);

    // Switch ledger to DELETE journal_mode
    const modeConn = new DatabaseSync(dbPath);
    try {
      const modeRow = modeConn.prepare("PRAGMA journal_mode = DELETE").get() as { journal_mode: string };
      expect(modeRow.journal_mode.toLowerCase()).toBe("delete");
    } finally {
      modeConn.close();
    }

    const bytesBefore = readFileSync(dbPath);

    await expect(
      purgeAccount(dbPath, 888_888, {
        backupDir,
        screenshotsDir,
      }),
    ).rejects.toMatchObject({
      name: "LedgerValidationError",
      code: "ACCOUNT_NOT_FOUND",
    });

    expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);

    const checkConn = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const modeAfter = checkConn.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      expect(modeAfter.journal_mode.toLowerCase()).toBe("delete");
    } finally {
      checkConn.close();
    }
  });

  // Review Round 2 Regression #8 (Nit 1):
  // purgeAccount with allowSkipScreenshots: true returns an accurate timeMachineNotice that does not claim screenshots were erased.
  it("returns an accurate timeMachineNotice stating screenshots were not cleaned when allowSkipScreenshots is true", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "skip-shots.db");
    const backupDir = join(dir, "backups");

    const seeded = await seedTwoAccountLedger(dbPath);
    const res = await purgeAccount(dbPath, seeded.targetAccountId, {
      backupDir,
      allowSkipScreenshots: true,
      now: () => inst("2026-06-17T06:00:00.000Z"),
    });

    expect(res.removedScreenshotFiles).toBe(0);
    expect(res.timeMachineNotice).toBe(TIME_MACHINE_PURGE_NOTICE_SKIPPED_SCREENSHOTS);
    expect(res.timeMachineNotice).toContain("未清理本地截图文件");
    expect(res.timeMachineNotice).not.toContain("匹配截图与历史本机备份目录中的旧副本已覆写删除");
  });

  // Review Round 3 Regression #1 (Blocker 1):
  // restoreLedger to a symlink `alias.db -> real.db` must reject a source backup located at `real.db-wal` and preserve the source backup.
  it("rejects restoring to a symlink target when source backup is at the canonical target's -wal path", async () => {
    const dir = createTempDir();
    const realDbPath = join(dir, "real.db");
    const aliasDbPath = join(dir, "alias.db");
    const backupDir = join(dir, "backups");

    await seedTwoAccountLedger(realDbPath);
    symlinkSync(realDbPath, aliasDbPath);

    const validBackup = await backupLedger(realDbPath, {
      backupDir,
      reason: "symlink-wal-collision",
      now: () => inst("2026-06-18T01:00:00.000Z"),
    });

    const realWalPath = `${realDbPath}-wal`;
    copyFileSync(validBackup.backupPath, realWalPath);
    copyFileSync(validBackup.metaPath, `${realWalPath}.meta.json`);
    const sourceBytesBefore = readFileSync(realWalPath);

    await expect(restoreLedger(realWalPath, aliasDbPath)).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "SAME_FILE_PATH",
    });

    expect(existsSync(realWalPath)).toBe(true);
    expect(readFileSync(realWalPath).equals(sourceBytesBefore)).toBe(true);
  });

  // Review Round 3 Regression #2 (Blocker 2):
  // (a) draft_id colliding with another surviving account's directory name (`account-2`) must never delete account 2's directory;
  // (b) backupDir overlapping screenshotsDir (e.g. backupDir inside screenshots/account-2) must be rejected pre-flight.
  it("never deletes another account's screenshot directory on draft_id collision and rejects overlapping backupDir/screenshotsDir", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "draft-collide.db");
    const backupDir = join(dir, "backups");
    const screenshotsDir = join(dir, "screenshots");

    const seeded = await seedTwoAccountLedger(dbPath);
    const otherAccDir = join(screenshotsDir, `account-${seeded.keepAccountId}`);
    const otherShot = join(otherAccDir, "draft.png");
    const targetAccDir = join(screenshotsDir, `account-${seeded.targetAccountId}`);
    const targetShot = join(targetAccDir, "owned.png");
    mkdirSync(otherAccDir, { recursive: true, mode: 0o700 });
    mkdirSync(targetAccDir, { recursive: true, mode: 0o700 });
    writeFileSync(otherShot, "KEEP_ACCOUNT_2_SCREENSHOT", { mode: 0o600 });
    writeFileSync(targetShot, "TARGET_ACCOUNT_1_SCREENSHOT", { mode: 0o600 });

    // Insert a capture for target account whose draft_id equals `account-<keepAccountId>`
    const writer = await openLedgerWriter(dbPath);
    try {
      const { repo } = writer;
      repo.insertCapture({
        accountId: seeded.targetAccountId,
        asOf: inst("2026-06-18T00:00:00.000Z"),
        recordedAt: inst("2026-06-18T00:05:00.000Z"),
        origin: { kind: "import", draftId: `account-${seeded.keepAccountId}` },
        outcome: { status: "ok", lines: [] },
      });
    } finally {
      writer.close();
    }

    // (b) backupDir set inside screenshots/account-2 must fail pre-flight without touching DB or screenshots
    await expect(
      purgeAccount(dbPath, seeded.targetAccountId, {
        backupDir: otherAccDir,
        screenshotsDir,
        now: () => inst("2026-06-18T02:00:00.000Z"),
      }),
    ).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_BACKUP_DIR",
    });
    expect(existsSync(otherShot)).toBe(true);
    expect(existsSync(targetShot)).toBe(true);

    // (a) Valid purge must delete target account's screenshot but NEVER touch account 2's `account-<keepAccountId>/draft.png`
    await purgeAccount(dbPath, seeded.targetAccountId, {
      backupDir,
      screenshotsDir,
      now: () => inst("2026-06-18T02:01:00.000Z"),
    });

    expect(existsSync(targetShot)).toBe(false);
    expect(existsSync(otherShot)).toBe(true);
    expect(readFileSync(otherShot, "utf8")).toBe("KEEP_ACCOUNT_2_SCREENSHOT");
  });

  // Review Round 3 Regression #3 (Important 1):
  // restoreLedger must reject a table that has all required columns PLUS an unexpected extra column (e.g. `setting.extra TEXT NOT NULL`).
  it("rejects restoring a SQLite snapshot whose ledger table contains unexpected extra columns", async () => {
    const dir = createTempDir();
    const sourceDb = join(dir, "source.db");
    const extraColBackup = join(dir, "extra-col-backup.db");
    const targetDb = join(dir, "target.db");

    await seedTwoAccountLedger(sourceDb);
    const snap = await backupLedger(sourceDb, {
      backupPath: extraColBackup,
      reason: "extra-col-base",
      now: () => inst("2026-06-18T03:00:00.000Z"),
    });
    rmSync(snap.metaPath, { force: true });

    const mutDb = new DatabaseSync(extraColBackup);
    try {
      mutDb.exec("ALTER TABLE setting ADD COLUMN extra TEXT NOT NULL DEFAULT '';");
    } finally {
      mutDb.close();
    }

    await expect(restoreLedger(extraColBackup, targetDb)).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_TABLE_SCHEMA",
    });
    expect(existsSync(targetDb)).toBe(false);
  });

  // P6-a review blocker #2: a backup whose columns are intact but whose append-only guards were removed (or whose
  // constraints/objects were tampered with) must never be restored, otherwise history could be rewritten afterwards.
  it("rejects restoring a backup with a dropped append-only trigger, a loosened constraint, or an unexpected schema object", async () => {
    const dir = createTempDir();
    const sourceDb = join(dir, "guards-source.db");
    await seedTwoAccountLedger(sourceDb);

    const tamper = async (label: string, sql: string) => {
      const backupPath = join(dir, `${label}-backup.db`);
      const snap = await backupLedger(sourceDb, {
        backupPath,
        reason: `tamper-${label}`,
        now: () => inst("2026-06-18T04:00:00.000Z"),
      });
      rmSync(snap.metaPath, { force: true });
      const mut = new DatabaseSync(backupPath);
      try {
        mut.exec(sql);
      } finally {
        mut.close();
      }
      const target = join(dir, `${label}-target.db`);
      await expect(restoreLedger(backupPath, target), label).rejects.toMatchObject({
        name: "LedgerMaintenanceError",
        code: "INVALID_TABLE_SCHEMA",
      });
      expect(existsSync(target), label).toBe(false);
    };

    // An untouched backup still restores (the check compares against the trusted schema, not a hard-coded list).
    const okBackup = join(dir, "ok-backup.db");
    const okSnap = await backupLedger(sourceDb, {
      backupPath: okBackup,
      reason: "tamper-baseline",
      now: () => inst("2026-06-18T04:00:00.000Z"),
    });
    rmSync(okSnap.metaPath, { force: true });
    await expect(restoreLedger(okBackup, join(dir, "ok-target.db"))).resolves.toBeDefined();

    await tamper("drop-note-no-update", "DROP TRIGGER note_revision_no_update;");
    await tamper("drop-note-no-delete", "DROP TRIGGER note_revision_no_delete;");
    await tamper("drop-v1-guard", "DROP TRIGGER capture_no_update;");
    await tamper(
      "neutered-trigger",
      "DROP TRIGGER note_revision_no_delete; CREATE TRIGGER note_revision_no_delete BEFORE DELETE ON note_revision WHEN 0 BEGIN SELECT 1; END;",
    );
    await tamper("drop-index", "DROP INDEX idx_note_revision_path_rev;");
    await tamper("extra-trigger", "CREATE TRIGGER sneaky AFTER INSERT ON setting BEGIN SELECT 1; END;");
    await tamper("extra-view", "CREATE VIEW v_sneaky AS SELECT 1;");
    await tamper("extra-table", "CREATE TABLE sneaky (x TEXT);");
  });

  // Review Round 3 Regression #4 (Important 2):
  // Overwriting a backup whose prior `.meta.json` is a symlink restores that exact symlink if DB rename fails with EPERM.
  it("restores a symlink-form prior .meta.json when backupLedger overwrite fails on DB rename", async () => {
    if (process.platform !== "darwin") {
      return;
    }
    const dir = createTempDir();
    const dbPath = join(dir, "sym-meta-source.db");
    const backupDir = join(dir, "backups");
    const backupPath = join(backupDir, "stable.db");
    const externalMeta = join(dir, "external-valid.meta.json");

    await seedTwoAccountLedger(dbPath);
    const first = await backupLedger(dbPath, {
      backupPath,
      reason: "first-sym-meta",
      now: () => inst("2026-06-18T04:00:00.000Z"),
    });

    const firstDbBytes = readFileSync(first.backupPath);
    const firstMetaBytes = readFileSync(first.metaPath);
    writeFileSync(externalMeta, firstMetaBytes, { mode: 0o600 });
    rmSync(first.metaPath, { force: true });
    symlinkSync(externalMeta, first.metaPath);

    execFileSync("chflags", ["uchg", first.backupPath]);
    try {
      await expect(
        backupLedger(dbPath, {
          backupPath,
          reason: "second-sym-meta-fail",
          now: () => inst("2026-06-18T04:01:00.000Z"),
        }),
      ).rejects.toThrow();
    } finally {
      execFileSync("chflags", ["nouchg", first.backupPath]);
    }

    expect(lstatSync(first.metaPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(first.metaPath)).toBe(externalMeta);
    expect(readFileSync(first.backupPath).equals(firstDbBytes)).toBe(true);
    expect(readFileSync(first.metaPath).equals(firstMetaBytes)).toBe(true);
  });

  // Review Round 3 Regression #5 (Important 3):
  // migrateLedgerWithRollback given a dangling symlink `dbPath -> missing-real.db` with invalid backupDir
  // must preserve the original symlink AND leave no newly created empty target DB file behind.
  it("preserves a dangling symlink dbPath and leaves no empty target DB when pre-migration fails", async () => {
    const dir = createTempDir();
    const realTarget = join(dir, "missing-real.db");
    const symlinkDbPath = join(dir, "dangling-link.db");
    const badBackupDir = join(dir, "not-a-dir");
    writeFileSync(badBackupDir, "FILE", { mode: 0o600 });
    symlinkSync(realTarget, symlinkDbPath);

    await expect(
      migrateLedgerWithRollback(symlinkDbPath, {
        backupDir: badBackupDir,
        now: () => inst("2026-06-18T05:00:00.000Z"),
      }),
    ).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_BACKUP_DIR",
    });

    expect(lstatSync(symlinkDbPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(symlinkDbPath)).toBe(realTarget);
    expect(existsSync(realTarget)).toBe(false);
    expect(existsSync(`${realTarget}-wal`)).toBe(false);
    expect(existsSync(`${realTarget}-shm`)).toBe(false);
  });

  // Review Round 4 Regression #1 (Blocker 1):
  // Relative symlink inside a symlinked directory (`linked-dir -> tree/nested`, `linked-dir/alias.db -> ../real.db`)
  // resolves relative to the REAL parent (`tree/nested`), so `tree/real.db-wal` MUST be rejected as SAME_FILE_PATH.
  it("rejects restoring when a relative symlink inside a symlinked parent resolves to the source backup's -wal sibling", async () => {
    const dir = createTempDir();
    const treeDir = join(dir, "tree");
    const nestedDir = join(treeDir, "nested");
    mkdirSync(nestedDir, { recursive: true, mode: 0o700 });

    const realDbPath = join(treeDir, "real.db");
    await seedTwoAccountLedger(realDbPath);

    const linkedDir = join(dir, "linked-dir");
    symlinkSync(nestedDir, linkedDir);
    const aliasDbPath = join(linkedDir, "alias.db");
    symlinkSync("../real.db", aliasDbPath);

    const validBackup = await backupLedger(realDbPath, {
      backupDir: join(dir, "backups"),
      reason: "relative-symlink-parent-wal",
      now: () => inst("2026-06-19T01:00:00.000Z"),
    });

    const realWalPath = `${realDbPath}-wal`;
    copyFileSync(validBackup.backupPath, realWalPath);
    copyFileSync(validBackup.metaPath, `${realWalPath}.meta.json`);
    const sourceBytesBefore = readFileSync(realWalPath);

    await expect(restoreLedger(realWalPath, aliasDbPath)).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "SAME_FILE_PATH",
    });

    expect(existsSync(realWalPath)).toBe(true);
    expect(readFileSync(realWalPath).equals(sourceBytesBefore)).toBe(true);
  });

  // Review Round 4 Regression #2 (Blocker 2):
  // On case-insensitive macOS/Windows volumes, `screenshotsDir=screenshots` and `backupDir=Screenshots/account-2`
  // must be rejected pre-flight as overlapping directories so account 2's screenshots are never deleted.
  it("rejects overlapping backupDir and screenshotsDir regardless of path casing on case-insensitive volumes", async () => {
    if (process.platform !== "darwin" && process.platform !== "win32") {
      return;
    }
    const dir = createTempDir();
    const dbPath = join(dir, "case-overlap.db");
    const screenshotsDir = join(dir, "screenshots");
    const seeded = await seedTwoAccountLedger(dbPath);
    const otherAccDir = join(screenshotsDir, `account-${seeded.keepAccountId}`);
    const otherShot = join(otherAccDir, "draft.png");
    mkdirSync(otherAccDir, { recursive: true, mode: 0o700 });
    writeFileSync(otherShot, "KEEP_CASE_INSENSITIVE", { mode: 0o600 });

    const casedBackupDir = join(dir, "Screenshots", `account-${seeded.keepAccountId}`);
    await expect(
      purgeAccount(dbPath, seeded.targetAccountId, {
        backupDir: casedBackupDir,
        screenshotsDir,
        now: () => inst("2026-06-19T02:00:00.000Z"),
      }),
    ).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_BACKUP_DIR",
    });

    expect(existsSync(otherShot)).toBe(true);
    expect(readFileSync(otherShot, "utf8")).toBe("KEEP_CASE_INSENSITIVE");
    const reader = openLedgerReader(dbPath);
    try {
      expect(reader.prepare("SELECT COUNT(*) AS c FROM account").get()).toEqual({ c: 2 });
    } finally {
      reader.close();
    }
  });

  // Review Round 4 Regression #3 (Important 1):
  // PRAGMA table_xinfo rejects extra VIRTUAL generated columns on business tables AND extra columns on schema_migration with INVALID_TABLE_SCHEMA.
  it("rejects restoring snapshots with extra VIRTUAL generated columns or extra schema_migration columns", async () => {
    const dir = createTempDir();
    const sourceDb = join(dir, "xinfo-source.db");
    await seedTwoAccountLedger(sourceDb);

    // 3a. Extra VIRTUAL generated column on `setting`
    const genColBackup = join(dir, "gen-col-backup.db");
    const snap1 = await backupLedger(sourceDb, {
      backupPath: genColBackup,
      reason: "xinfo-gen-col",
      now: () => inst("2026-06-19T03:00:00.000Z"),
    });
    rmSync(snap1.metaPath, { force: true });
    const mut1 = new DatabaseSync(genColBackup);
    try {
      mut1.exec("ALTER TABLE setting ADD COLUMN extra TEXT GENERATED ALWAYS AS ('generated') VIRTUAL NOT NULL;");
    } finally {
      mut1.close();
    }
    await expect(restoreLedger(genColBackup, join(dir, "target-gen.db"))).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_TABLE_SCHEMA",
    });

    // 3b. Extra column on `schema_migration`
    const migColBackup = join(dir, "mig-col-backup.db");
    const snap2 = await backupLedger(sourceDb, {
      backupPath: migColBackup,
      reason: "xinfo-mig-col",
      now: () => inst("2026-06-19T03:01:00.000Z"),
    });
    rmSync(snap2.metaPath, { force: true });
    const mut2 = new DatabaseSync(migColBackup);
    try {
      mut2.exec("ALTER TABLE schema_migration ADD COLUMN extra TEXT NOT NULL DEFAULT '';");
    } finally {
      mut2.close();
    }
    await expect(restoreLedger(migColBackup, join(dir, "target-mig.db"))).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_TABLE_SCHEMA",
    });
  });

  // Review Round 5 Regression #1 (Blocker):
  // Symlink target containing `jump/../real.db` where `jump` itself is a symlink to `other/child`:
  // POSIX namei() expands `jump` BEFORE applying `..`, resolving to `other/real.db` -> `other/real.db-wal` MUST be rejected as SAME_FILE_PATH.
  it("resolves nested symlink segments before folding '..' when detecting target -wal collisions", async () => {
    const dir = createTempDir();
    const otherDir = join(dir, "other");
    const otherChildDir = join(otherDir, "child");
    const nestedDir = join(dir, "tree", "nested");
    mkdirSync(otherChildDir, { recursive: true, mode: 0o700 });
    mkdirSync(nestedDir, { recursive: true, mode: 0o700 });

    const realDbPath = join(otherDir, "real.db");
    await seedTwoAccountLedger(realDbPath);

    const linkedDir = join(dir, "linked-dir");
    symlinkSync(nestedDir, linkedDir);
    symlinkSync(otherChildDir, join(nestedDir, "jump"));
    const aliasDbPath = join(nestedDir, "alias.db");
    symlinkSync("jump/../real.db", aliasDbPath);

    const validBackup = await backupLedger(realDbPath, {
      backupDir: join(dir, "backups"),
      reason: "jump-dotdot-wal",
      now: () => inst("2026-06-19T04:00:00.000Z"),
    });

    const realWalPath = `${realDbPath}-wal`;
    copyFileSync(validBackup.backupPath, realWalPath);
    copyFileSync(validBackup.metaPath, `${realWalPath}.meta.json`);
    const sourceBytesBefore = readFileSync(realWalPath);

    await expect(restoreLedger(realWalPath, join(linkedDir, "alias.db"))).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "SAME_FILE_PATH",
    });

    expect(existsSync(realWalPath)).toBe(true);
    expect(readFileSync(realWalPath).equals(sourceBytesBefore)).toBe(true);
  });

  // Review Round 5 Regression #2 (Important):
  // Replacing a required column with a same-named GENERATED ALWAYS AS (...) VIRTUAL column must be rejected via table_xinfo hidden !== 0.
  it("rejects restoring snapshots where a required column was replaced by a same-named generated column", async () => {
    const dir = createTempDir();
    const sourceDb = join(dir, "same-name-gen-source.db");
    await seedTwoAccountLedger(sourceDb);

    const mutatedBackup = join(dir, "same-name-gen-backup.db");
    const snap = await backupLedger(sourceDb, {
      backupPath: mutatedBackup,
      reason: "same-name-generated-col",
      now: () => inst("2026-06-19T04:05:00.000Z"),
    });
    rmSync(snap.metaPath, { force: true });

    const mut = new DatabaseSync(mutatedBackup);
    try {
      mut.exec(`
        DROP TABLE setting;
        CREATE TABLE setting (
          key TEXT PRIMARY KEY,
          value TEXT GENERATED ALWAYS AS ('generated') VIRTUAL NOT NULL
        );
      `);
    } finally {
      mut.close();
    }

    await expect(restoreLedger(mutatedBackup, join(dir, "target-same-name-gen.db"))).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "INVALID_TABLE_SCHEMA",
    });
  });

  // Review Round 6 Regression #1 (Blocker):
  // When targetDbPath contains `linked-dir/../alias.db` where lexical resolution maps to `D/alias.db -> D/actual.db`,
  // restoring from `D/actual.db-wal` MUST still reject with SAME_FILE_PATH before touching the source backup.
  it("detects -wal collisions on the resolved target symlink when targetDbPath traverses '..'", async () => {
    const dir = createTempDir();
    const nestedDir = join(dir, "tree", "nested");
    mkdirSync(nestedDir, { recursive: true, mode: 0o700 });

    const actualDb = join(dir, "actual.db");
    await seedTwoAccountLedger(actualDb);
    symlinkSync(nestedDir, join(dir, "linked-dir"));
    symlinkSync(actualDb, join(dir, "alias.db"));

    const actualWal = `${actualDb}-wal`;
    writeFileSync(actualWal, "NOT_A_SQLITE_FILE_SENTINEL", { mode: 0o600 });

    await expect(restoreLedger(actualWal, `${dir}/linked-dir/../alias.db`)).rejects.toMatchObject({
      name: "LedgerMaintenanceError",
      code: "SAME_FILE_PATH",
    });
    expect(readFileSync(actualWal, "utf8")).toBe("NOT_A_SQLITE_FILE_SENTINEL");
  });

  // Review Round 6 Regression #2 (Important):
  // On POSIX, a literal backslash in a dangling symlink target (`sub\\real.db`) is a filename character, NOT a path separator,
  // so it must not falsely collide with `sub/real.db-wal`.
  it("does not treat literal backslashes as path separators on POSIX when checking dangling symlink targets", async () => {
    if (process.platform === "win32") {
      return;
    }
    const dir = createTempDir();
    const sourceDb = join(dir, "bs-source.db");
    await seedTwoAccountLedger(sourceDb);

    const subDir = join(dir, "sub");
    mkdirSync(subDir, { recursive: true, mode: 0o700 });
    const walNamedBackup = join(subDir, "real.db-wal");
    await backupLedger(sourceDb, {
      backupPath: walNamedBackup,
      reason: "posix-backslash-distinct",
      now: () => inst("2026-06-19T05:00:00.000Z"),
    });

    const aliasWithBackslashTarget = join(dir, "alias-bs.db");
    symlinkSync("sub\\real.db", aliasWithBackslashTarget);

    const restored = await restoreLedger(walNamedBackup, aliasWithBackslashTarget);
    expect(restored.schemaVersion).toBe(3);
    expect(existsSync(walNamedBackup)).toBe(true);
    expect(existsSync(aliasWithBackslashTarget)).toBe(true);
    const reader = openLedgerReader(aliasWithBackslashTarget);
    try {
      expect(reader.prepare("SELECT COUNT(*) AS c FROM account").get()).toEqual({ c: 2 });
    } finally {
      reader.close();
    }
  });
});
