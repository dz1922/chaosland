import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openWriter } from "@chaosland/host/db";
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
  computeMigrationChecksum,
  isCanonicalNotePath,
  isNoteTombstone,
  LEDGER_MIGRATIONS,
  LedgerMigrationError,
  LedgerValidationError,
  type Migration,
  migrateLedger,
  type NoteRevisionRecord,
  openLedgerReader,
  openLedgerWriter,
  type PositionLineInput,
} from "../src/index.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-ledger-test-"));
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("ledger migrations", () => {
  it("applies migrations idempotently, creates online pre-migration backups with metadata, and rolls back cleanly on failure", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "chaosland.db");
    const backupDir = join(dir, "backups");

    // 1. Initial migration to v3 (applies v1, v2 and v3)
    const db = openWriter(dbPath);
    try {
      const first = await migrateLedger(db, {
        dbPath,
        backupDir,
        now: () => inst("2026-12-17T07:00:00.000Z"),
      });
      expect(first.appliedVersions).toEqual([1, 2, 3]);
      expect(first.currentVersion).toBe(3);
      expect(first.backupPath).not.toBeNull();
      if (first.backupPath) {
        expect(existsSync(first.backupPath)).toBe(true);
        expect(existsSync(`${first.backupPath}.meta.json`)).toBe(true);
        const meta = JSON.parse(readFileSync(`${first.backupPath}.meta.json`, "utf8")) as {
          fromVersion: number;
          toVersion: number;
          pagesCopied: number;
        };
        expect(meta.fromVersion).toBe(0);
        expect(meta.toVersion).toBe(3);
        expect(meta.pagesCopied).toBeGreaterThan(0);
      }

      // Write a setting row to verify backup/rollback preservation
      db.prepare("INSERT INTO setting (key, value) VALUES ('display_ccy', 'USD')").run();

      // 2. Idempotent second run produces no pending migrations and no extra backup
      const second = await migrateLedger(db, { dbPath, backupDir });
      expect(second.appliedVersions).toEqual([]);
      expect(second.currentVersion).toBe(3);
      expect(second.backupPath).toBeNull();

      // 3. Failing v4 migration creates pre-migration backup and rolls back cleanly
      const failingMigrations: readonly Migration[] = [
        ...LEDGER_MIGRATIONS,
        {
          version: 4,
          name: "0004_broken_migration",
          sql: `
            CREATE TABLE should_not_exist (id INTEGER PRIMARY KEY);
            INSERT INTO should_not_exist (id) VALUES (1);
            INVALID SQL SYNTAX THAT FAILS;
          `,
        },
      ];

      await expect(
        migrateLedger(db, {
          dbPath,
          backupDir,
          migrations: failingMigrations,
          now: () => inst("2026-12-17T08:00:00.000Z"),
        }),
      ).rejects.toThrow(/syntax error/i);

      // Verify state rolled back cleanly to v3 and stored checksums match v1, v2 & v3 SQL
      const v1 = LEDGER_MIGRATIONS[0];
      const v2 = LEDGER_MIGRATIONS[1];
      const v3 = LEDGER_MIGRATIONS[2];
      if (!v1 || !v2 || !v3) throw new Error("expected v1, v2 and v3 migrations");
      const versions = db.prepare("SELECT version, name, checksum FROM schema_migration ORDER BY version").all() as Array<{
        version: number;
        name: string;
        checksum: string;
      }>;
      expect(versions).toEqual([
        {
          version: 1,
          name: v1.name,
          checksum: computeMigrationChecksum(v1.sql),
        },
        {
          version: 2,
          name: v2.name,
          checksum: computeMigrationChecksum(v2.sql),
        },
        {
          version: 3,
          name: v3.name,
          checksum: computeMigrationChecksum(v3.sql),
        },
      ]);
      const rogueTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'should_not_exist'").get();
      expect(rogueTable).toBeUndefined();
      const setting = db.prepare("SELECT value FROM setting WHERE key = 'display_ccy'").get() as { value: string };
      expect(setting.value).toBe("USD");

      // Verify pre-v4 backup contains the v3 setting row
      const preV4Backup = join(backupDir, "pre-migrate-v3-to-v4-2026-12-17T08-00-00-000Z.db");
      expect(existsSync(preV4Backup)).toBe(true);
      const backupDb = new DatabaseSync(preV4Backup, { readOnly: true });
      try {
        expect(backupDb.prepare("SELECT value FROM setting WHERE key = 'display_ccy'").get()).toEqual({ value: "USD" });
      } finally {
        backupDb.close();
      }
    } finally {
      db.close();
    }
  });

  it("upgrades an existing v1 ledger to v2 cleanly while preserving v1 checksum and backfilling bitemporal history", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "upgrade-v1-to-v2.db");
    const db = openWriter(dbPath);
    try {
      const v1 = LEDGER_MIGRATIONS[0];
      if (!v1) throw new Error("expected v1 migration");

      // Step 1: Initialize strictly at v1
      const initV1 = await migrateLedger(db, {
        dbPath,
        migrations: [v1],
        now: () => inst("2026-12-01T00:00:00.000Z"),
      });
      expect(initV1.appliedVersions).toEqual([1]);
      expect(initV1.currentVersion).toBe(1);
      const v1ChecksumBefore = (
        db.prepare("SELECT checksum FROM schema_migration WHERE version = 1").get() as { checksum: string }
      ).checksum;

      // Seed v1 rows before v2 exists (including valid v1 whitespace-only label/name that pass v1 CHECK length(...) > 0)
      const instId = Number(
        db
          .prepare(
            "INSERT INTO instrument (class, symbol, venue, market, currency, name) VALUES ('equity', 'AAPL', 'XNAS', 'US', 'USD', 'Apple Inc.')",
          )
          .run().lastInsertRowid,
      );
      const whitespaceInstId = Number(
        db
          .prepare(
            "INSERT INTO instrument (class, symbol, venue, market, currency, name) VALUES ('equity', 'SPACE', 'XNAS', 'US', 'USD', ' ')",
          )
          .run().lastInsertRowid,
      );
      const acctId = Number(
        db
          .prepare(
            "INSERT INTO account (source_kind, label, created_at) VALUES ('manual', 'Core Manual', '2026-12-01T01:00:00.000Z')",
          )
          .run().lastInsertRowid,
      );
      const whitespaceAcctId = Number(
        db
          .prepare("INSERT INTO account (source_kind, label, created_at) VALUES ('manual', ' ', '2026-12-01T01:00:00.000Z')")
          .run().lastInsertRowid,
      );
      db.prepare(
        "INSERT INTO price_fetch (connector_id, at, status, got) VALUES (20, '2026-12-02T21:00:00.000Z', 'ok', 1)",
      ).run();

      // Step 2: Upgrade v1 -> v3 using full LEDGER_MIGRATIONS
      const upgraded = await migrateLedger(db, {
        dbPath,
        now: () => inst("2026-12-03T00:00:00.000Z"),
      });
      expect(upgraded.appliedVersions).toEqual([2, 3]);
      expect(upgraded.currentVersion).toBe(3);
      expect(
        db.prepare("SELECT label FROM account_label_history WHERE account_id = ?").get(whitespaceAcctId) as { label: string },
      ).toEqual({ label: " " });
      expect(
        db.prepare("SELECT name FROM instrument_name_history WHERE instrument_id = ?").get(whitespaceInstId) as { name: string },
      ).toEqual({ name: " " });

      // v1 checksum is strictly untouched
      const v1ChecksumAfter = (
        db.prepare("SELECT checksum FROM schema_migration WHERE version = 1").get() as { checksum: string }
      ).checksum;
      expect(v1ChecksumAfter).toBe(v1ChecksumBefore);
      expect(v1ChecksumAfter).toBe(computeMigrationChecksum(v1.sql));

      // Backfilled price_fetch.recorded_at === at
      const pfRow = db.prepare("SELECT at, recorded_at, got_instruments_json FROM price_fetch").get() as {
        at: string;
        recorded_at: string;
        got_instruments_json: string | null;
      };
      expect(pfRow).toEqual({
        at: "2026-12-02T21:00:00.000Z",
        recorded_at: "2026-12-02T21:00:00.000Z",
        got_instruments_json: null,
      });

      // Backfilled account_label_history and instrument_name_history
      expect(db.prepare("SELECT account_id, recorded_at, label FROM account_label_history ORDER BY account_id").all()).toEqual([
        { account_id: acctId, recorded_at: "2026-12-01T01:00:00.000Z", label: "Core Manual" },
        { account_id: whitespaceAcctId, recorded_at: "2026-12-01T01:00:00.000Z", label: " " },
      ]);
      expect(
        db.prepare("SELECT instrument_id, recorded_at, name FROM instrument_name_history ORDER BY instrument_id").all(),
      ).toEqual([
        { instrument_id: instId, recorded_at: "0000-01-01T00:00:00.000Z", name: "Apple Inc." },
        { instrument_id: whitespaceInstId, recorded_at: "0000-01-01T00:00:00.000Z", name: " " },
      ]);
    } finally {
      db.close();
    }
  });

  it("rejects checksum drift, name drift, and unknown higher versions recorded in schema_migration", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "drift.db");
    const db = openWriter(dbPath);
    try {
      await migrateLedger(db);
      const v1 = LEDGER_MIGRATIONS[0];
      if (!v1) throw new Error("expected v1 migration");

      // 1. Checksum drift (code SQL changed for already-applied v1)
      const modifiedMigrations: readonly Migration[] = [
        {
          ...v1,
          sql: `${v1.sql}\n-- drifted`,
        },
      ];
      await expect(migrateLedger(db, { migrations: modifiedMigrations })).rejects.toMatchObject({
        name: "LedgerMigrationError",
        code: "migration-checksum-mismatch",
      });

      // 2. Name drift
      const renamedMigrations: readonly Migration[] = [
        {
          ...v1,
          name: "0001_renamed",
        },
      ];
      await expect(migrateLedger(db, { migrations: renamedMigrations })).rejects.toMatchObject({
        name: "LedgerMigrationError",
        code: "migration-checksum-mismatch",
      });

      // 3. Unknown higher version already present in database
      db.prepare("INSERT INTO schema_migration (version, name, checksum, applied_at) VALUES (99, '0099_future', ?, ?)").run(
        "deadbeef".repeat(8),
        "2026-12-18T00:00:00.000Z",
      );
      await expect(migrateLedger(db)).rejects.toBeInstanceOf(LedgerMigrationError);
      await expect(migrateLedger(db)).rejects.toMatchObject({
        code: "unknown-migration-version",
      });
    } finally {
      db.close();
    }
  });

  it("auto-discovers disk db path via PRAGMA database_list when dbPath is omitted and enforces 0700/0600 permissions", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "auto-backup.db");
    const backupDir = join(dir, "backups");
    // Pre-create backupDir with overly permissive mode 0755 to verify migrateLedger tightens it to 0700
    mkdirSync(backupDir, { mode: 0o755 });
    chmodSync(backupDir, 0o755);

    const db = openWriter(dbPath);
    try {
      // Deliberately omit dbPath!
      const result = await migrateLedger(db, {
        now: () => inst("2026-12-17T09:00:00.000Z"),
      });
      expect(result.appliedVersions).toEqual([1, 2, 3]);
      expect(result.backupPath).not.toBeNull();
      expect(result.backupPath).toBe(join(realpathSync(backupDir), "pre-migrate-v0-to-v3-2026-12-17T09-00-00-000Z.db"));

      const backupPath = result.backupPath;
      if (!backupPath) throw new Error("expected backupPath");
      const metaPath = `${backupPath}.meta.json`;
      expect(existsSync(backupPath)).toBe(true);
      expect(existsSync(metaPath)).toBe(true);

      // Verify strict POSIX permissions: 0700 dir, 0600 backup .db and .meta.json
      expect(statSync(backupDir).mode & 0o777).toBe(0o700);
      expect(statSync(backupPath).mode & 0o777).toBe(0o600);
      expect(statSync(metaPath).mode & 0o777).toBe(0o600);
    } finally {
      db.close();
    }
  });

  it("leaves no schema_migration table behind when the very first migration fails", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "initial-fail.db");
    const db = openWriter(dbPath);
    try {
      const brokenInitial: readonly Migration[] = [
        {
          version: 1,
          name: "0001_broken_initial",
          sql: "CREATE TABLE partial_init (id INTEGER PRIMARY KEY); INVALID SQL;",
        },
      ];
      await expect(migrateLedger(db, { migrations: brokenInitial })).rejects.toThrow(/syntax error/i);

      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>;
      expect(tables).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("typed append-only ledger repository", () => {
  it("writes captures, lines, waivers, prices, runs, corporate actions, and fundamentals atomically with validation and redaction", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "chaosland.db");
    const ledger = await openLedgerWriter(dbPath);
    try {
      const { repo, db } = ledger;

      // Repository exposes NO update/delete methods for append-only tables
      const repoMethods = Object.keys(repo);
      expect(repoMethods.filter((name) => name.startsWith("delete"))).toEqual([]);
      expect(repoMethods.filter((name) => name.startsWith("update")).sort()).toEqual([
        "updateAccountMetadata",
        "updateInstrumentName",
      ]);

      const eq = repo.insertInstrument({
        class: "equity",
        symbol: "0700",
        venue: "XHKG",
        market: "HK",
        currency: ccy("HKD"),
        name: "Tencent",
      });
      const hkdCash = repo.insertInstrument({
        class: "cash",
        symbol: "HKD",
        market: "HK",
        currency: ccy("HKD"),
        name: "Hong Kong Dollar",
      });
      repo.updateInstrumentName(eq.id, "Tencent Holdings");

      const acct = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "acct-hk-1" },
        label: "HK Brokerage",
        institution: "Futu",
        maskedNumber: "****4321",
        createdAt: inst("2026-12-01T00:00:00.000Z"),
      });
      repo.updateAccountMetadata(acct.id, { label: "HK Primary" });
      repo.insertAccountFlag({ accountId: acct.id, recordedAt: inst("2026-12-01T00:00:01.000Z"), hidden: false });

      const alias = repo.insertAlias({
        scope: { kind: "connector", ref: "futu" },
        rawKey: "HK.00700",
        rawName: asUntrusted("腾讯控股"),
      });
      repo.insertAliasBinding({
        aliasId: alias.id,
        recordedAt: inst("2026-12-01T00:00:02.000Z"),
        instrumentId: eq.id,
        by: { kind: "user" },
      });

      const run = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-12-17",
        triggerKind: "scheduled",
        state: "running",
        startedAt: inst("2026-12-17T07:00:00.000Z"),
        bootId: "boot-abc",
      });

      // Partial capture with secret-bearing error gets sanitized before persistence
      const cap = repo.insertCapture({
        accountId: acct.id,
        asOf: inst("2026-12-17T07:00:05.000Z"),
        recordedAt: inst("2026-12-17T07:00:05.000Z"),
        slot: "2026-12-17",
        sourceAsOf: inst("2026-12-16T08:00:00.000Z"),
        origin: { kind: "run", runId: run.id },
        outcome: {
          status: "partial",
          reportedTotal: { amount: dec("40000"), currency: ccy("HKD") },
          lines: [
            {
              aliasId: alias.id,
              bucket: "spot",
              qty: dec("100"),
              availableQty: dec("100"),
              costBasis: { amount: dec("350"), currency: ccy("HKD") },
              reportedPrice: { amount: dec("400"), currency: ccy("HKD") },
              reportedValue: { amount: dec("40000"), currency: ccy("HKD") },
              acceptedWarnings: ["warn-cost-check"],
            },
          ],
          missing: [
            {
              bucket: "earn",
              error: {
                code: "http-401",
                message:
                  "GET https://api.broker/earn?api_key=TOPSECRET123 Authorization: Bearer tok_super_secret account 6222021234567890",
              },
            },
          ],
        },
      });
      expect(cap.lineCount).toBe(1);
      expect(cap.waiverCount).toBe(1);

      const storedCap = db.prepare("SELECT waiver_count, missing_json FROM capture WHERE id = ?").get(cap.id) as {
        waiver_count: number;
        missing_json: string;
      };
      expect(storedCap.waiver_count).toBe(1);
      expect(storedCap.missing_json).not.toContain("TOPSECRET123");
      expect(storedCap.missing_json).not.toContain("tok_super_secret");
      expect(storedCap.missing_json).not.toContain("6222021234567890");
      expect(storedCap.missing_json).toContain("account [redacted]");

      // Atomic rollback on capture with duplicate (aliasId, bucket) leaves zero orphaned capture rows
      const beforeCount = (db.prepare("SELECT COUNT(*) AS n FROM capture").get() as { n: number }).n;
      expect(() =>
        repo.insertCapture({
          accountId: acct.id,
          asOf: inst("2026-12-17T08:00:00.000Z"),
          recordedAt: inst("2026-12-17T08:00:00.000Z"),
          origin: { kind: "import", draftId: "draft-dup-lines" },
          outcome: {
            status: "ok",
            lines: [
              { aliasId: alias.id, bucket: "spot", qty: dec("10") },
              { aliasId: alias.id, bucket: "spot", qty: dec("20") },
            ],
          },
        }),
      ).toThrow(/position_line: duplicate \(capture_id, alias_id, bucket\)/);
      const afterCount = (db.prepare("SELECT COUNT(*) AS n FROM capture").get() as { n: number }).n;
      expect(afterCount).toBe(beforeCount);

      // Price point currency validation in TS
      expect(() =>
        repo.insertPricePoint({
          instrumentId: hkdCash.id,
          asOf: inst("2026-12-16T21:00:00.000Z"),
          connectorId: 2,
          recordedAt: inst("2026-12-17T07:00:06.000Z"),
          price: { amount: dec("1"), currency: ccy("HKD") },
        }),
      ).toThrow(LedgerValidationError);

      expect(() =>
        repo.insertPricePoint({
          instrumentId: eq.id,
          asOf: inst("2026-12-16T21:00:00.000Z"),
          connectorId: 2,
          recordedAt: inst("2026-12-17T07:00:06.000Z"),
          price: { amount: dec("50"), currency: ccy("USD") },
        }),
      ).toThrow(LedgerValidationError);

      repo.insertPricePoint({
        instrumentId: hkdCash.id,
        asOf: inst("2026-12-16T21:00:00.000Z"),
        connectorId: 2,
        recordedAt: inst("2026-12-17T07:00:06.000Z"),
        price: { amount: dec("0.1285"), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: eq.id,
        asOf: inst("2026-12-16T21:00:00.000Z"),
        connectorId: 2,
        recordedAt: inst("2026-12-17T07:00:06.000Z"),
        price: { amount: dec("400"), currency: ccy("HKD") },
      });

      repo.insertPriceFetch({
        runId: run.id,
        connectorId: 2,
        at: inst("2026-12-17T07:00:07.000Z"),
        outcome: { status: "ok", got: 2 },
      });

      repo.insertCorporateAction({
        instrumentId: eq.id,
        effectiveDate: "2026-06-15",
        recordedAt: inst("2026-06-15T09:00:00.000Z"),
        kind: "split",
        ratioNum: dec("5"),
        ratioDen: dec("1"),
        connectorId: 2,
        note: "5-for-1 split",
      });

      expect(() =>
        repo.insertCorporateAction({
          instrumentId: eq.id,
          effectiveDate: "2026-02-30",
          recordedAt: inst("2026-06-15T09:00:00.000Z"),
          kind: "split",
          ratioNum: dec("2"),
          ratioDen: dec("1"),
          connectorId: 2,
        }),
      ).toThrow(LedgerValidationError);

      repo.insertFundamentalPoint({
        instrumentId: eq.id,
        metric: "eps",
        period: "2026Q3",
        periodEnd: inst("2026-09-30T00:00:00.000Z"),
        asOf: inst("2026-11-15T00:00:00.000Z"),
        connectorId: 2,
        recordedAt: inst("2026-11-16T00:00:00.000Z"),
        value: dec("18.5"),
        unit: "HKD/share",
      });

      repo.setSetting("display_currency", "HKD");
      expect(repo.getSetting("display_currency")).toBe("HKD");
      repo.setSetting("display_currency", "USD");
      expect(repo.getSetting("display_currency")).toBe("USD");

      repo.finishRun({ id: run.id, state: "succeeded", endedAt: inst("2026-12-17T07:00:10.000Z") });
      repo.insertPurgeLog({ purgedAt: inst("2026-12-17T07:00:11.000Z"), note: "audit" });

      // Verify concurrent read-only reader sees committed data and cannot write
      const reader = openLedgerReader(dbPath);
      try {
        const lines = reader.prepare("SELECT capture_id, line_no, qty FROM position_line").all();
        expect(lines).toEqual([{ capture_id: cap.id, line_no: 1, qty: "100" }]);
        expect(() => reader.exec("DELETE FROM setting")).toThrow(/readonly|query_only/i);
      } finally {
        reader.close();
      }
    } finally {
      ledger.close();
    }
  });

  it("rejects sparse arrays in insertCapture, raw account numbers in maskedNumber, cash venues, and slot mismatches", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "validation.db");
    const ledger = await openLedgerWriter(dbPath);
    try {
      const { repo } = ledger;

      // Cash with non-empty venue rejected
      expect(() =>
        repo.insertInstrument({
          class: "cash",
          symbol: "USD",
          venue: "XNAS",
          market: "US",
          currency: ccy("USD"),
          name: "US Dollar",
        }),
      ).toThrow(LedgerValidationError);

      // Raw unmasked account numbers rejected in insertAccount
      for (const unsafeNumber of ["6222021234567890", "12345678", "1234-5678-9012", "****12345", "123", ""]) {
        expect(() =>
          repo.insertAccount({
            source: { kind: "manual" },
            label: "Unsafe Account",
            maskedNumber: unsafeNumber,
            createdAt: inst("2026-12-01T00:00:00.000Z"),
          }),
        ).toThrow(LedgerValidationError);
      }

      // Valid masked formats accepted
      const acct = repo.insertAccount({
        source: { kind: "manual" },
        label: "Safe Account",
        maskedNumber: "•••• 4321",
        createdAt: inst("2026-12-01T00:00:00.000Z"),
      });
      repo.updateAccountMetadata(acct.id, { maskedNumber: "4321" });
      repo.updateAccountMetadata(acct.id, { maskedNumber: "ACCT****4321" });
      expect(() => repo.updateAccountMetadata(acct.id, { maskedNumber: "6222021234567890" })).toThrow(LedgerValidationError);

      // Account-scoped alias referencing non-existent account rejected
      expect(() =>
        repo.insertAlias({
          scope: { kind: "account", ref: "999999" },
          rawKey: "GHOST",
        }),
      ).toThrow(LedgerValidationError);

      const alias = repo.insertAlias({
        scope: { kind: "account", ref: String(acct.id) },
        rawKey: "AAPL",
      });

      // Sparse lines array rejected
      const sparseLines: PositionLineInput[] = [];
      sparseLines[0] = { aliasId: alias.id, bucket: "spot", qty: dec("10") };
      sparseLines[2] = { aliasId: alias.id, bucket: "margin", qty: dec("5") };
      expect(() =>
        repo.insertCapture({
          accountId: acct.id,
          asOf: inst("2026-12-17T08:00:00.000Z"),
          recordedAt: inst("2026-12-17T08:00:00.000Z"),
          origin: { kind: "import", draftId: "draft-sparse-lines" },
          outcome: { status: "ok", lines: sparseLines },
        }),
      ).toThrow(/sparse hole/);

      // Sparse acceptedWarnings array rejected
      const sparseWarnings: string[] = [];
      sparseWarnings[1] = "warn-1";
      expect(() =>
        repo.insertCapture({
          accountId: acct.id,
          asOf: inst("2026-12-17T08:01:00.000Z"),
          recordedAt: inst("2026-12-17T08:01:00.000Z"),
          origin: { kind: "import", draftId: "draft-sparse-waivers" },
          outcome: {
            status: "ok",
            lines: [{ aliasId: alias.id, bucket: "spot", qty: dec("10"), acceptedWarnings: sparseWarnings }],
          },
        }),
      ).toThrow(/sparse hole/);

      // Slot validation in insertRun & insertCapture
      expect(() =>
        repo.insertRun({
          triggerKind: "scheduled",
          state: "running",
          startedAt: inst("2026-12-17T08:00:00.000Z"),
        }),
      ).toThrow(LedgerValidationError);
      expect(() =>
        repo.insertRun({
          triggerKind: "manual",
          slot: "2026-12-17",
          state: "running",
          startedAt: inst("2026-12-17T08:00:00.000Z"),
        }),
      ).toThrow(LedgerValidationError);

      const manualRun = repo.insertRun({
        triggerKind: "manual",
        state: "running",
        startedAt: inst("2026-12-17T08:00:00.000Z"),
      });
      expect(() =>
        repo.insertCapture({
          accountId: acct.id,
          asOf: inst("2026-12-17T08:02:00.000Z"),
          recordedAt: inst("2026-12-17T08:02:00.000Z"),
          slot: "2026-12-17",
          origin: { kind: "run", runId: manualRun.id },
          outcome: { status: "ok", lines: [] },
        }),
      ).toThrow(LedgerValidationError);
    } finally {
      ledger.close();
    }
  });
});

describe("note_revision (v3, 04 §8-Q) migration and append-only repository", () => {
  it("upgrades an existing v2 ledger to v3 without touching earlier data, and exposes only append/read note revision methods", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "upgrade-v2-to-v3.db");
    const db = openWriter(dbPath);
    try {
      const [v1, v2] = LEDGER_MIGRATIONS;
      if (!v1 || !v2) throw new Error("expected v1 and v2 migrations");
      await migrateLedger(db, { dbPath, migrations: [v1, v2], now: () => inst("2026-12-01T00:00:00.000Z") });
      db.prepare("INSERT INTO setting (key, value) VALUES ('display_ccy', 'USD')").run();
      const upgraded = await migrateLedger(db, { dbPath, now: () => inst("2026-12-02T00:00:00.000Z") });
      expect(upgraded.appliedVersions).toEqual([3]);
      expect(upgraded.currentVersion).toBe(3);
      expect(db.prepare("SELECT value FROM setting WHERE key = 'display_ccy'").get()).toEqual({ value: "USD" });
      const indexes = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'note_revision'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name);
      expect(indexes).toEqual(expect.arrayContaining(["idx_note_revision_path_rev", "idx_note_revision_path_rec"]));
    } finally {
      db.close();
    }

    const ledger = await openLedgerWriter(dbPath);
    try {
      const { repo } = ledger;
      const noteMethods = Object.keys(repo).filter((name) => /note/i.test(name));
      expect(noteMethods.sort()).toEqual([
        "getLatestNoteRevision",
        "getNoteRevision",
        "getNoteRevisionAt",
        "insertNoteRevision",
        "listNoteRevisionPaths",
        "listNoteRevisions",
      ]);

      const r1 = repo.insertNoteRevision({
        notePath: "theses/NVDA.md",
        content: "---\ninstrument: NVDA\n---\n第一版\n",
        source: "user",
        recordedAt: inst("2026-12-10T00:00:00.000Z"),
      });
      const r2 = repo.insertNoteRevision({
        notePath: "theses/NVDA.md",
        content: "---\ninstrument: NVDA\n---\n第二版\n",
        source: "proposal_accepted",
        summary: "修改为什么买",
        recordedAt: inst("2026-12-11T00:00:00.000Z"),
      });
      const other = repo.insertNoteRevision({ notePath: "theses/2318.HK.md", content: "x\n", source: "external_edit" });
      expect([r1.revision, r2.revision, other.revision]).toEqual([1, 2, 1]);
      expect(r1.contentSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(repo.getLatestNoteRevision("theses/NVDA.md")?.revision).toBe(2);
      expect(repo.getNoteRevision("theses/NVDA.md", 1)?.content).toContain("第一版");
      // Bitemporal: strictly recorded_at <= knownAt
      expect(repo.getNoteRevisionAt("theses/NVDA.md", inst("2026-12-09T23:59:59.999Z"))).toBeNull();
      expect(repo.getNoteRevisionAt("theses/NVDA.md", inst("2026-12-10T00:00:00.000Z"))?.revision).toBe(1);
      expect(repo.getNoteRevisionAt("theses/NVDA.md", inst("2026-12-10T23:59:59.999Z"))?.revision).toBe(1);
      expect(repo.getNoteRevisionAt("theses/NVDA.md", inst("2026-12-11T00:00:00.000Z"))?.revision).toBe(2);
      expect(repo.listNoteRevisions("theses/NVDA.md").map((r) => [r.revision, r.source, r.summary])).toEqual([
        [1, "user", null],
        [2, "proposal_accepted", "修改为什么买"],
      ]);
      expect(repo.listNoteRevisionPaths()).toEqual(["theses/2318.HK.md", "theses/NVDA.md"]);

      // Default recordedAt never goes backwards relative to the path's latest revision
      const r3 = repo.insertNoteRevision({ notePath: "theses/NVDA.md", content: "第三版\n", source: "user" });
      expect(r3.revision).toBe(3);
      expect(r3.recordedAt >= r2.recordedAt).toBe(true);
      expect(() =>
        repo.insertNoteRevision({
          notePath: "theses/NVDA.md",
          content: "倒退\n",
          source: "user",
          recordedAt: inst("2026-01-01T00:00:00.000Z"),
        }),
      ).toThrow(/recorded_at must not go backwards/);

      for (const badPath of [
        "/theses/NVDA.md",
        "theses/../x.md",
        "theses\\NVDA.md",
        "theses/.hidden.md",
        "theses/NVDA.txt",
        "",
      ]) {
        expect(() => repo.insertNoteRevision({ notePath: badPath, content: "x", source: "user" })).toThrow(LedgerValidationError);
      }
      expect(() => repo.insertNoteRevision({ notePath: "theses/X.md", content: "x", source: "ai" as unknown as "user" })).toThrow(
        LedgerValidationError,
      );
      expect(repo.listNoteRevisions("theses/NVDA.md")).toHaveLength(3);
    } finally {
      ledger.close();
    }
  });

  it("separates tombstones (event_kind deleted/archived) from empty files, and accepts same-millisecond revisions without moving recorded_at into the future", async () => {
    const dir = createTempDir();
    const ledger = await openLedgerWriter(join(dir, "events.db"));
    try {
      const { repo, db } = ledger;
      const at = inst("2026-12-10T00:00:00.000Z");
      const r1 = repo.insertNoteRevision({ notePath: "theses/NVDA.md", content: "第一版\n", source: "user", recordedAt: at });
      // An emptied file is an upsert with empty content, not a removal.
      const empty = repo.insertNoteRevision({ notePath: "theses/NVDA.md", content: "", source: "external_edit", recordedAt: at });
      const gone = repo.insertNoteRevision({
        notePath: "theses/NVDA.md",
        content: "",
        source: "external_edit",
        eventKind: "deleted",
        recordedAt: at,
      });
      expect([r1.eventKind, empty.eventKind, gone.eventKind]).toEqual(["upsert", "upsert", "deleted"]);
      expect([r1.recordedAt, empty.recordedAt, gone.recordedAt]).toEqual([at, at, at]);
      // Same millisecond: the newest revision wins immediately at knownAt = that instant.
      expect(repo.getNoteRevisionAt("theses/NVDA.md", at)).toMatchObject({ revision: 3, eventKind: "deleted" });
      expect(isNoteTombstone(repo.getNoteRevision("theses/NVDA.md", 2) as NoteRevisionRecord)).toBe(false);
      expect(isNoteTombstone(gone)).toBe(true);
      expect(repo.listNoteRevisions("theses/NVDA.md").map((r) => r.eventKind)).toEqual(["upsert", "upsert", "deleted"]);

      // Default recordedAt is the real "now" even when the previous revision has the same millisecond.
      const before = new Date().toISOString();
      const a = repo.insertNoteRevision({ notePath: "theses/AAPL.md", content: "a\n", source: "user" });
      const b = repo.insertNoteRevision({ notePath: "theses/AAPL.md", content: "b\n", source: "user" });
      const after = new Date().toISOString();
      for (const r of [a, b]) {
        expect(r.recordedAt >= before && r.recordedAt <= after).toBe(true);
      }
      expect(repo.getNoteRevisionAt("theses/AAPL.md", b.recordedAt)?.revision).toBe(2);

      // Tombstones must have empty content; unknown kinds are refused (typed error and SQL CHECK).
      expect(() =>
        repo.insertNoteRevision({ notePath: "theses/AAPL.md", content: "x", source: "user", eventKind: "archived" }),
      ).toThrow(LedgerValidationError);
      expect(() =>
        repo.insertNoteRevision({
          notePath: "theses/AAPL.md",
          content: "",
          source: "user",
          eventKind: "moved" as unknown as "deleted",
        }),
      ).toThrow(LedgerValidationError);
      const sha = "d".repeat(64);
      expect(() =>
        db.exec(
          `INSERT INTO note_revision (note_path, revision, recorded_at, source, content_sha256, content, event_kind) VALUES ('theses/AAPL.md', 3, '2027-01-01T00:00:00.000Z', 'user', '${sha}', 'not empty', 'archived')`,
        ),
      ).toThrow(/CHECK constraint failed/);
      expect(() =>
        db.exec(
          `INSERT INTO note_revision (note_path, revision, recorded_at, source, content_sha256, content, event_kind) VALUES ('theses/AAPL.md', 3, '2027-01-01T00:00:00.000Z', 'user', '${sha}', '', 'moved')`,
        ),
      ).toThrow(/CHECK constraint failed/);
      // Going backwards is still refused.
      expect(() =>
        repo.insertNoteRevision({
          notePath: "theses/NVDA.md",
          content: "x\n",
          source: "user",
          recordedAt: inst("2026-12-09T23:59:59.999Z"),
        }),
      ).toThrow(/recorded_at must not go backwards/);
    } finally {
      ledger.close();
    }
  });

  it("uses one note path rule in SQL and in code: safe characters only, no space before .md, upper-case thesis names", async () => {
    const dir = createTempDir();
    const ledger = await openLedgerWriter(join(dir, "paths.db"));
    try {
      const { db } = ledger;
      const cases: Array<[string, boolean]> = [
        ["theses/NVDA.md", true],
        ["theses/2318.HK.md", true],
        ["theses/BRK-B.md", true],
        ["archive/theses/XOM.md", true],
        ["principles.md", true],
        ["profile.md", true],
        ["journal/2026-12-01.md", true],
        ["reviews/2026-q4.md", true],
        ["Theses/AAA.md", false],
        ["other/test.md", false],
        ["standalone.md", false],
        [`theses/${"A".repeat(32)}.md`, true],
        [`theses/${"A".repeat(33)}.md`, false],
        [`archive/theses/${"A".repeat(32)}.md`, true],
        [`archive/theses/${"A".repeat(33)}.md`, false],
        ["journal/\u212a.md", false],
        ["theses/nvda.md", false],
        ["theses/NVDa.md", false],
        ["archive/theses/xom.md", false],
        ["theses/NVDA .md", false],
        ["theses/NVDA-.md", false],
        ["theses/NVDA\t.md", false],
        ["theses/A B.md", false],
        ["theses/\u4e2d\u6587.md", false],
        ["theses/NVDA\u200b.md", false],
        ["theses/sub/NVDA.md", false],
        ["theses/-A.md", false],
        ["/theses/NVDA.md", false],
        ["theses/../x.md", false],
        ["theses//x.md", false],
        ["theses\\x.md", false],
        ["theses/.h.md", false],
        ["theses/NVDA.MD", false],
        ["theses/NV\u0000DA.md", false],
        ["theses/A.md/", false],
        [".md", false],
      ];
      const insert = db.prepare(
        "INSERT INTO note_revision (note_path, revision, recorded_at, source, content_sha256, content) VALUES (?, 1, '2026-12-10T00:00:00.000Z', 'user', ?, 'x')",
      );
      for (const [path, ok] of cases) {
        expect(isCanonicalNotePath(path), path).toBe(ok);
        let sqlOk = true;
        try {
          insert.run(path, "e".repeat(64));
        } catch {
          sqlOk = false;
        }
        expect(sqlOk, `SQL CHECK for ${JSON.stringify(path)}`).toBe(ok);
      }
    } finally {
      ledger.close();
    }
  });
});
