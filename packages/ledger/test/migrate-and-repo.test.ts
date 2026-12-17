import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  LEDGER_MIGRATIONS,
  LedgerValidationError,
  type Migration,
  migrateLedger,
  openLedgerReader,
  openLedgerWriter,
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

    // 1. Initial migration to v1
    const db = openWriter(dbPath);
    try {
      const first = await migrateLedger(db, {
        dbPath,
        backupDir,
        now: () => inst("2026-12-17T07:00:00.000Z"),
      });
      expect(first.appliedVersions).toEqual([1]);
      expect(first.currentVersion).toBe(1);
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
        expect(meta.toVersion).toBe(1);
        expect(meta.pagesCopied).toBeGreaterThan(0);
      }

      // Write a setting row to verify backup/rollback preservation
      db.prepare("INSERT INTO setting (key, value) VALUES ('display_ccy', 'USD')").run();

      // 2. Idempotent second run produces no pending migrations and no extra backup
      const second = await migrateLedger(db, { dbPath, backupDir });
      expect(second.appliedVersions).toEqual([]);
      expect(second.currentVersion).toBe(1);
      expect(second.backupPath).toBeNull();

      // 3. Failing v2 migration creates pre-migration backup and rolls back cleanly
      const failingMigrations: readonly Migration[] = [
        ...LEDGER_MIGRATIONS,
        {
          version: 2,
          name: "0002_broken_migration",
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
      ).rejects.toThrow();

      // Verify state rolled back cleanly to v1
      const versions = db.prepare("SELECT version FROM schema_migration ORDER BY version").all() as { version: number }[];
      expect(versions).toEqual([{ version: 1 }]);
      const rogueTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'should_not_exist'").get();
      expect(rogueTable).toBeUndefined();
      const setting = db.prepare("SELECT value FROM setting WHERE key = 'display_ccy'").get() as { value: string };
      expect(setting.value).toBe("USD");

      // Verify pre-v2 backup contains the v1 setting row
      const preV2Backup = join(backupDir, "pre-migrate-v1-to-v2-2026-12-17T08-00-00-000Z.db");
      expect(existsSync(preV2Backup)).toBe(true);
      const backupDb = new DatabaseSync(preV2Backup, { readOnly: true });
      try {
        expect(backupDb.prepare("SELECT value FROM setting WHERE key = 'display_ccy'").get()).toEqual({ value: "USD" });
      } finally {
        backupDb.close();
      }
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

      const storedCap = db.prepare("SELECT missing_json FROM capture WHERE id = ?").get(cap.id) as { missing_json: string };
      expect(storedCap.missing_json).not.toContain("TOPSECRET123");
      expect(storedCap.missing_json).not.toContain("tok_super_secret");
      expect(storedCap.missing_json).not.toContain("6222021234567890");
      expect(storedCap.missing_json).toContain("****7890");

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
      ).toThrow();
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
});
