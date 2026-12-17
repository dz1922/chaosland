import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openWriter } from "@chaosland/host/db";
import { afterEach, describe, expect, it } from "vitest";
import { migrateLedger } from "../src/migrate.js";

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-v1-test-"));
  tempDirs.push(dir);
  return join(dir, "ledger.db");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

type SeedIds = {
  readonly eqId: number;
  readonly cashId: number;
  readonly alias1Id: number;
  readonly alias2Id: number;
  readonly acct1Id: number;
  readonly acct2Id: number;
  readonly run1Id: number;
  readonly run2Id: number;
  readonly cap1Id: number;
  readonly cap2Id: number;
  readonly capFailedId: number;
  readonly capImportId: number;
  readonly capCorrId: number;
  readonly priceFetchId: number;
  readonly corpActionId: number;
  readonly purgeLogId: number;
};

async function createSeededLedger(): Promise<{ db: DatabaseSync; dbPath: string; ids: SeedIds }> {
  const dbPath = createTempDbPath();
  const db = openWriter(dbPath);
  await migrateLedger(db, { dbPath });

  const eqId = Number(
    db
      .prepare("INSERT INTO instrument (class, symbol, venue, market, currency, name) VALUES (?, ?, ?, ?, ?, ?)")
      .run("equity", "AAPL", "XNAS", "US", "USD", "Apple Inc.").lastInsertRowid,
  );
  const cashId = Number(
    db
      .prepare("INSERT INTO instrument (class, symbol, venue, market, currency, name) VALUES (?, ?, ?, ?, ?, ?)")
      .run("cash", "CNY", "", "CN", "CNY", "Chinese Yuan").lastInsertRowid,
  );

  const alias1Id = Number(
    db
      .prepare("INSERT INTO alias (scope_kind, scope_ref, raw_key, raw_name) VALUES (?, ?, ?, ?)")
      .run("connector", "snaptrade", "AAPL-US", "Apple").lastInsertRowid,
  );
  const alias2Id = Number(
    db
      .prepare("INSERT INTO alias (scope_kind, scope_ref, raw_key, raw_name) VALUES (?, ?, ?, ?)")
      .run("account", "manual-1", "CASH-CNY", "人民币").lastInsertRowid,
  );

  db.prepare(
    "INSERT INTO alias_binding (alias_id, recorded_at, instrument_id, by_kind, by_connector_id) VALUES (?, ?, ?, ?, ?)",
  ).run(alias1Id, "2026-12-16T07:00:00.000Z", eqId, "user", null);

  const acct1Id = Number(
    db
      .prepare(
        "INSERT INTO account (source_kind, connector_id, external_key, label, institution, masked_number, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("connector", 10, "ext-acct-1", "Broker 1", "SampleBroker", "****1234", "2026-12-01T00:00:00.000Z").lastInsertRowid,
  );
  const acct2Id = Number(
    db
      .prepare(
        "INSERT INTO account (source_kind, connector_id, external_key, label, institution, masked_number, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("manual", null, null, "Manual 2", "LocalBroker", "****5678", "2026-12-01T00:00:00.000Z").lastInsertRowid,
  );

  db.prepare("INSERT INTO account_flag (account_id, recorded_at, hidden) VALUES (?, ?, ?)").run(
    acct1Id,
    "2026-12-01T00:00:00.000Z",
    0,
  );
  db.prepare("INSERT INTO account_flag (account_id, recorded_at, hidden) VALUES (?, ?, ?)").run(
    acct2Id,
    "2026-12-01T00:00:00.000Z",
    0,
  );

  const run1Id = Number(
    db
      .prepare(
        "INSERT INTO run (schedule_id, slot, attempt, trigger_kind, state, started_at, ended_at, boot_id, error_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "daily",
        "2026-12-16",
        1,
        "scheduled",
        "succeeded",
        "2026-12-16T07:00:00.000Z",
        "2026-12-16T07:00:10.000Z",
        "boot-1",
        null,
      ).lastInsertRowid,
  );
  const run2Id = Number(
    db
      .prepare(
        "INSERT INTO run (schedule_id, slot, attempt, trigger_kind, state, started_at, ended_at, boot_id, error_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("daily", "2026-12-17", 1, "scheduled", "running", "2026-12-17T07:00:00.000Z", null, "boot-2", null).lastInsertRowid,
  );

  const cap1Id = Number(
    db
      .prepare(
        `INSERT INTO capture (
          account_id, as_of, recorded_at, slot, source_as_of,
          origin_kind, run_id, draft_id, supersedes,
          status, line_count, reported_total_amount, reported_total_ccy, missing_json, error_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        acct1Id,
        "2026-12-16T07:00:05.000Z",
        "2026-12-16T07:00:05.000Z",
        "2026-12-16",
        "2026-12-15T21:00:00.000Z",
        "run",
        run1Id,
        null,
        null,
        "ok",
        1,
        "2000",
        "USD",
        null,
        null,
      ).lastInsertRowid,
  );

  db.prepare(
    `INSERT INTO position_line (
      capture_id, line_no, alias_id, bucket, qty, available_qty,
      cost_amount, cost_ccy, rep_price_amount, rep_price_ccy, rep_value_amount, rep_value_ccy
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(cap1Id, 1, alias1Id, "spot", "10", "10", "150", "USD", "200", "USD", "2000", "USD");

  db.prepare("INSERT INTO capture_waiver (capture_id, line_no, check_id) VALUES (?, ?, ?)").run(cap1Id, 1, "warn-price-diff");

  const capFailedId = Number(
    db
      .prepare(
        `INSERT INTO capture (
          account_id, as_of, recorded_at, slot, source_as_of,
          origin_kind, run_id, draft_id, supersedes,
          status, line_count, reported_total_amount, reported_total_ccy, missing_json, error_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        acct1Id,
        "2026-12-17T07:00:05.000Z",
        "2026-12-17T07:00:05.000Z",
        "2026-12-17",
        null,
        "run",
        run2Id,
        null,
        null,
        "failed",
        0,
        null,
        null,
        null,
        '{"code":"auth-expired","message":"token expired"}',
      ).lastInsertRowid,
  );

  const capImportId = Number(
    db
      .prepare(
        `INSERT INTO capture (
          account_id, as_of, recorded_at, slot, source_as_of,
          origin_kind, run_id, draft_id, supersedes,
          status, line_count, reported_total_amount, reported_total_ccy, missing_json, error_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        acct2Id,
        "2026-12-16T08:00:00.000Z",
        "2026-12-16T08:00:00.000Z",
        null,
        null,
        "import",
        null,
        "draft-001",
        null,
        "ok",
        1,
        null,
        null,
        null,
        null,
      ).lastInsertRowid,
  );

  db.prepare(
    `INSERT INTO position_line (
      capture_id, line_no, alias_id, bucket, qty, available_qty,
      cost_amount, cost_ccy, rep_price_amount, rep_price_ccy, rep_value_amount, rep_value_ccy
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(capImportId, 1, alias2Id, "cash", "5000", null, null, null, null, null, null, null);
  db.prepare("INSERT INTO capture_waiver (capture_id, line_no, check_id) VALUES (?, ?, ?)").run(capImportId, 1, "warn-manual");

  const capCorrId = Number(
    db
      .prepare(
        `INSERT INTO capture (
          account_id, as_of, recorded_at, slot, source_as_of,
          origin_kind, run_id, draft_id, supersedes,
          status, line_count, reported_total_amount, reported_total_ccy, missing_json, error_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        acct1Id,
        "2026-12-16T07:00:05.000Z",
        "2026-12-16T09:00:00.000Z",
        "2026-12-16",
        null,
        "correction",
        null,
        null,
        cap1Id,
        "ok",
        1,
        "2000",
        "USD",
        null,
        null,
      ).lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO position_line (
      capture_id, line_no, alias_id, bucket, qty, available_qty,
      cost_amount, cost_ccy, rep_price_amount, rep_price_ccy, rep_value_amount, rep_value_ccy
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(capCorrId, 1, alias1Id, "spot", "10", "10", "150", "USD", "200", "USD", "2000", "USD");

  db.prepare(
    "INSERT INTO price_point (instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(eqId, "2026-12-16T21:00:00.000Z", 20, "2026-12-16T21:05:00.000Z", "200.5", "USD");

  const priceFetchId = Number(
    db
      .prepare(
        "INSERT INTO price_fetch (run_id, connector_id, at, status, got, error_json, wanted_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(run1Id, 20, "2026-12-16T07:00:08.000Z", "ok", 1, null, null).lastInsertRowid,
  );

  const corpActionId = Number(
    db
      .prepare(
        "INSERT INTO corporate_action (instrument_id, effective_date, recorded_at, kind, ratio_num, ratio_den, connector_id, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(eqId, "2026-12-10", "2026-12-10T12:00:00.000Z", "split", "4", "1", 20, "4-for-1 split").lastInsertRowid,
  );

  db.prepare(
    "INSERT INTO fundamental_point (instrument_id, metric, period, period_end, as_of, connector_id, recorded_at, value, unit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    eqId,
    "eps",
    "FY2026",
    "2026-09-30T00:00:00.000Z",
    "2026-11-01T00:00:00.000Z",
    20,
    "2026-11-02T00:00:00.000Z",
    "6.45",
    "USD/share",
  );

  const purgeLogId = Number(
    db.prepare("INSERT INTO purge_log (purged_at, note) VALUES (?, ?)").run("2026-12-01T01:00:00.000Z", "initial audit")
      .lastInsertRowid,
  );

  return {
    db,
    dbPath,
    ids: {
      eqId,
      cashId,
      alias1Id,
      alias2Id,
      acct1Id,
      acct2Id,
      run1Id,
      run2Id,
      cap1Id,
      cap2Id: capImportId,
      capFailedId,
      capImportId,
      capCorrId,
      priceFetchId,
      corpActionId,
      purgeLogId,
    },
  };
}

describe("[V1] append-only ledger invariants", () => {
  it("blocks UPDATE, DELETE (without purge_grant), and PK INSERT OR REPLACE on every append-only table", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      const checks: ReadonlyArray<{
        readonly table: string;
        readonly updateSql: string;
        readonly deleteSql: string;
        readonly replacePkSql: string;
      }> = [
        {
          table: "alias",
          updateSql: `UPDATE alias SET raw_name = 'hacked' WHERE id = ${ids.alias1Id}`,
          deleteSql: `DELETE FROM alias WHERE id = ${ids.alias1Id}`,
          replacePkSql: `INSERT OR REPLACE INTO alias (id, scope_kind, scope_ref, raw_key, raw_name) VALUES (${ids.alias1Id}, 'connector', 'other', 'OTHER', 'Other')`,
        },
        {
          table: "alias_binding",
          updateSql: `UPDATE alias_binding SET instrument_id = NULL WHERE alias_id = ${ids.alias1Id}`,
          deleteSql: `DELETE FROM alias_binding WHERE alias_id = ${ids.alias1Id}`,
          replacePkSql: `INSERT OR REPLACE INTO alias_binding (alias_id, recorded_at, instrument_id, by_kind, by_connector_id) VALUES (${ids.alias1Id}, '2026-12-16T07:00:00.000Z', NULL, 'user', NULL)`,
        },
        {
          table: "account_flag",
          updateSql: `UPDATE account_flag SET hidden = 1 WHERE account_id = ${ids.acct1Id}`,
          deleteSql: `DELETE FROM account_flag WHERE account_id = ${ids.acct1Id}`,
          replacePkSql: `INSERT OR REPLACE INTO account_flag (account_id, recorded_at, hidden) VALUES (${ids.acct1Id}, '2026-12-01T00:00:00.000Z', 1)`,
        },
        {
          table: "capture",
          updateSql: `UPDATE capture SET status = 'ok' WHERE id = ${ids.capFailedId}`,
          deleteSql: `DELETE FROM capture WHERE id = ${ids.cap1Id}`,
          replacePkSql: `INSERT OR REPLACE INTO capture (id, account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count) VALUES (${ids.cap1Id}, ${ids.acct1Id}, '2026-12-16T07:00:05.000Z', '2026-12-16T07:00:05.000Z', 'import', 'draft-replace-pk', 'ok', 0)`,
        },
        {
          table: "position_line",
          updateSql: `UPDATE position_line SET qty = '999' WHERE capture_id = ${ids.cap1Id} AND line_no = 1`,
          deleteSql: `DELETE FROM position_line WHERE capture_id = ${ids.cap1Id} AND line_no = 1`,
          replacePkSql: `INSERT OR REPLACE INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (${ids.cap1Id}, 1, ${ids.alias2Id}, 'margin', '999')`,
        },
        {
          table: "capture_waiver",
          updateSql: `UPDATE capture_waiver SET check_id = 'other' WHERE capture_id = ${ids.cap1Id} AND line_no = 1`,
          deleteSql: `DELETE FROM capture_waiver WHERE capture_id = ${ids.cap1Id} AND line_no = 1`,
          replacePkSql: `INSERT OR REPLACE INTO capture_waiver (capture_id, line_no, check_id) VALUES (${ids.cap1Id}, 1, 'warn-price-diff')`,
        },
        {
          table: "price_point",
          updateSql: `UPDATE price_point SET price_amount = '1' WHERE instrument_id = ${ids.eqId}`,
          deleteSql: `DELETE FROM price_point WHERE instrument_id = ${ids.eqId}`,
          replacePkSql: `INSERT OR REPLACE INTO price_point (instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy) VALUES (${ids.eqId}, '2026-12-16T21:00:00.000Z', 20, '2026-12-16T21:05:00.000Z', '1', 'USD')`,
        },
        {
          table: "price_fetch",
          updateSql: `UPDATE price_fetch SET got = 99 WHERE id = ${ids.priceFetchId}`,
          deleteSql: `DELETE FROM price_fetch WHERE id = ${ids.priceFetchId}`,
          replacePkSql: `INSERT OR REPLACE INTO price_fetch (id, run_id, connector_id, at, status, got) VALUES (${ids.priceFetchId}, ${ids.run1Id}, 20, '2026-12-16T07:00:08.000Z', 'ok', 99)`,
        },
        {
          table: "corporate_action",
          updateSql: `UPDATE corporate_action SET ratio_num = '10' WHERE id = ${ids.corpActionId}`,
          deleteSql: `DELETE FROM corporate_action WHERE id = ${ids.corpActionId}`,
          replacePkSql: `INSERT OR REPLACE INTO corporate_action (id, instrument_id, effective_date, recorded_at, kind, ratio_num, ratio_den, connector_id) VALUES (${ids.corpActionId}, ${ids.eqId}, '2026-12-11', '2026-12-11T12:00:00.000Z', 'split', '10', '1', 20)`,
        },
        {
          table: "fundamental_point",
          updateSql: `UPDATE fundamental_point SET value = '0' WHERE instrument_id = ${ids.eqId}`,
          deleteSql: `DELETE FROM fundamental_point WHERE instrument_id = ${ids.eqId}`,
          replacePkSql: `INSERT OR REPLACE INTO fundamental_point (instrument_id, metric, period, period_end, as_of, connector_id, recorded_at, value, unit) VALUES (${ids.eqId}, 'eps', 'FY2026', '2026-09-30T00:00:00.000Z', '2026-11-01T00:00:00.000Z', 20, '2026-11-02T00:00:00.000Z', '99', 'USD/share')`,
        },
        {
          table: "purge_log",
          updateSql: `UPDATE purge_log SET note = 'tampered' WHERE id = ${ids.purgeLogId}`,
          deleteSql: `DELETE FROM purge_log WHERE id = ${ids.purgeLogId}`,
          replacePkSql: `INSERT OR REPLACE INTO purge_log (id, purged_at, note) VALUES (${ids.purgeLogId}, '2026-12-01T01:00:00.000Z', 'tampered')`,
        },
      ];

      for (const check of checks) {
        expect(() => db.exec(check.updateSql), `${check.table} UPDATE must fail`).toThrow();
        expect(() => db.exec(check.deleteSql), `${check.table} DELETE must fail`).toThrow();
        expect(() => db.exec(check.replacePkSql), `${check.table} PK INSERT OR REPLACE must fail`).toThrow();
      }
    } finally {
      db.close();
    }
  });

  it("blocks INSERT OR REPLACE on every non-PK UNIQUE key (including failed->ok capture replacement) even with recursive_triggers=OFF", async () => {
    const { db, dbPath, ids } = await createSeededLedger();
    db.close();

    // Open with BOTH recursive_triggers = ON and recursive_triggers = OFF to verify both trigger layers.
    for (const recursiveTriggers of ["ON", "OFF"] as const) {
      const conn = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
      conn.exec(`PRAGMA recursive_triggers = ${recursiveTriggers};`);
      try {
        // 1. capture(run_id, account_id): failed capture CANNOT be silently replaced by ok capture (04 §8-A)
        expect(() =>
          conn.exec(
            `INSERT OR REPLACE INTO capture (
              account_id, as_of, recorded_at, slot, origin_kind, run_id, status, line_count
            ) VALUES (${ids.acct1Id}, '2026-12-17T07:05:00.000Z', '2026-12-17T07:05:00.000Z', '2026-12-17', 'run', ${ids.run2Id}, 'ok', 0)`,
          ),
        ).toThrow();
        const failedRow = conn.prepare("SELECT status, error_json FROM capture WHERE id = ?").get(ids.capFailedId) as {
          status: string;
          error_json: string;
        };
        expect(failedRow.status).toBe("failed");
        expect(failedRow.error_json).toContain("auth-expired");

        // 2. capture(supersedes)
        expect(() =>
          conn.exec(
            `INSERT OR REPLACE INTO capture (
              account_id, as_of, recorded_at, origin_kind, supersedes, status, line_count
            ) VALUES (${ids.acct1Id}, '2026-12-16T07:00:05.000Z', '2026-12-16T10:00:00.000Z', 'correction', ${ids.cap1Id}, 'ok', 0)`,
          ),
        ).toThrow();

        // 3. capture(draft_id)
        expect(() =>
          conn.exec(
            `INSERT OR REPLACE INTO capture (
              account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count
            ) VALUES (${ids.acct2Id}, '2026-12-16T08:30:00.000Z', '2026-12-16T08:30:00.000Z', 'import', 'draft-001', 'ok', 0)`,
          ),
        ).toThrow();

        // 4. position_line(capture_id, alias_id, bucket) — even on a capture with room for another line
        const multiCapId = Number(
          conn
            .prepare(
              `INSERT INTO capture (
                account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count
              ) VALUES (?, ?, ?, 'import', ?, 'ok', 2)`,
            )
            .run(ids.acct2Id, "2026-12-16T11:00:00.000Z", "2026-12-16T11:00:00.000Z", `draft-multi-${recursiveTriggers}`)
            .lastInsertRowid,
        );
        conn
          .prepare("INSERT INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (?, 1, ?, 'spot', '5')")
          .run(multiCapId, ids.alias2Id);
        expect(() =>
          conn.exec(
            `INSERT OR REPLACE INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (${multiCapId}, 2, ${ids.alias2Id}, 'spot', '99')`,
          ),
        ).toThrow();
        const preservedLine = conn
          .prepare("SELECT qty FROM position_line WHERE capture_id = ? AND line_no = 1")
          .get(multiCapId) as { qty: string };
        expect(preservedLine.qty).toBe("5");

        // 5. alias(scope_kind, scope_ref, raw_key)
        expect(() =>
          conn.exec(
            "INSERT OR REPLACE INTO alias (scope_kind, scope_ref, raw_key, raw_name) VALUES ('connector', 'snaptrade', 'AAPL-US', 'Replaced Apple')",
          ),
        ).toThrow();

        // 6. corporate_action(instrument_id, effective_date, kind, connector_id, recorded_at)
        expect(() =>
          conn.exec(
            `INSERT OR REPLACE INTO corporate_action (
              instrument_id, effective_date, recorded_at, kind, ratio_num, ratio_den, connector_id, note
            ) VALUES (${ids.eqId}, '2026-12-10', '2026-12-10T12:00:00.000Z', 'split', '10', '1', 20, 'replaced')`,
          ),
        ).toThrow();
      } finally {
        conn.close();
      }
    }
  });

  it("seals position_line at capture.line_count and forbids attaching any line to a failed capture", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      // cap1 has line_count = 1 and already has line 1
      expect(() =>
        db
          .prepare("INSERT INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (?, 2, ?, 'other', '1')")
          .run(ids.cap1Id, ids.alias2Id),
      ).toThrow(/sealed or failed/);

      // failed capture has line_count = 0
      expect(() =>
        db
          .prepare("INSERT INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (?, 1, ?, 'spot', '1')")
          .run(ids.capFailedId, ids.alias1Id),
      ).toThrow(/sealed or failed/);

      // out-of-range line_no > line_count fails even before line_count rows are inserted
      const openCapId = Number(
        db
          .prepare(
            "INSERT INTO capture (account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count) VALUES (?, ?, ?, 'import', 'draft-range', 'ok', 1)",
          )
          .run(ids.acct2Id, "2026-12-17T08:00:00.000Z", "2026-12-17T08:00:00.000Z").lastInsertRowid,
      );
      expect(() =>
        db
          .prepare("INSERT INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (?, 2, ?, 'spot', '1')")
          .run(openCapId, ids.alias2Id),
      ).toThrow(/sealed or failed/);
    } finally {
      db.close();
    }
  });

  it("enforces same-account linear correction chains via supersedes", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      // Cross-account correction fails (capImportId belongs to acct2, attempting correction under acct1)
      expect(() =>
        db
          .prepare(
            "INSERT INTO capture (account_id, as_of, recorded_at, origin_kind, supersedes, status, line_count) VALUES (?, ?, ?, 'correction', ?, 'ok', 0)",
          )
          .run(ids.acct1Id, "2026-12-16T08:00:00.000Z", "2026-12-16T12:00:00.000Z", ids.capImportId),
      ).toThrow(/same account/);

      // Second correction of already-superseded cap1 fails (capCorrId already supersedes cap1Id)
      expect(() =>
        db
          .prepare(
            "INSERT INTO capture (account_id, as_of, recorded_at, origin_kind, supersedes, status, line_count) VALUES (?, ?, ?, 'correction', ?, 'ok', 0)",
          )
          .run(ids.acct1Id, "2026-12-16T07:00:05.000Z", "2026-12-16T13:00:00.000Z", ids.cap1Id),
      ).toThrow(/already superseded|UNIQUE/);

      // Chaining a linear correction off capCorrId for the same account succeeds
      const capCorr2Id = Number(
        db
          .prepare(
            "INSERT INTO capture (account_id, as_of, recorded_at, origin_kind, supersedes, status, line_count) VALUES (?, ?, ?, 'correction', ?, 'ok', 0)",
          )
          .run(ids.acct1Id, "2026-12-16T07:00:05.000Z", "2026-12-16T14:00:00.000Z", ids.capCorrId).lastInsertRowid,
      );
      expect(capCorr2Id).toBeGreaterThan(ids.capCorrId);
    } finally {
      db.close();
    }
  });

  it("enforces instrument immutability (name only), no delete, and empty-venue uniqueness for cash", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      // Updating name succeeds
      db.prepare("UPDATE instrument SET name = ? WHERE id = ?").run("Apple Inc. (Common)", ids.eqId);
      const updated = db.prepare("SELECT name FROM instrument WHERE id = ?").get(ids.eqId) as { name: string };
      expect(updated.name).toBe("Apple Inc. (Common)");

      // Mutating any other field fails
      expect(() => db.prepare("UPDATE instrument SET symbol = 'MSFT' WHERE id = ?").run(ids.eqId)).toThrow(/only name/);
      expect(() => db.prepare("UPDATE instrument SET currency = 'HKD' WHERE id = ?").run(ids.eqId)).toThrow(/only name/);
      expect(() => db.prepare("UPDATE instrument SET venue = 'XNYS' WHERE id = ?").run(ids.eqId)).toThrow(/only name/);
      expect(() => db.prepare("UPDATE instrument SET market = 'HK' WHERE id = ?").run(ids.eqId)).toThrow(/only name/);
      expect(() => db.prepare("UPDATE instrument SET class = 'etf' WHERE id = ?").run(ids.eqId)).toThrow(/only name/);

      // Deleting instrument fails
      expect(() => db.prepare("DELETE FROM instrument WHERE id = ?").run(ids.cashId)).toThrow(/delete forbidden/);

      // Duplicate cash CNY with default empty venue fails
      expect(() =>
        db
          .prepare("INSERT INTO instrument (class, symbol, market, currency, name) VALUES ('cash', 'CNY', 'CN', 'CNY', 'RMB')")
          .run(),
      ).toThrow(/duplicate|UNIQUE/);
    } finally {
      db.close();
    }
  });

  it("enforces alias_binding actor constraints (no AI actor) and price_point currency + append-only correction rules", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      // alias_binding: no 'ai' actor
      expect(() =>
        db
          .prepare(
            "INSERT INTO alias_binding (alias_id, recorded_at, instrument_id, by_kind, by_connector_id) VALUES (?, ?, ?, 'ai', NULL)",
          )
          .run(ids.alias2Id, "2026-12-16T08:00:00.000Z", ids.cashId),
      ).toThrow(/CHECK/);

      // connector requires by_connector_id; user forbids by_connector_id
      expect(() =>
        db
          .prepare(
            "INSERT INTO alias_binding (alias_id, recorded_at, instrument_id, by_kind, by_connector_id) VALUES (?, ?, ?, 'connector', NULL)",
          )
          .run(ids.alias2Id, "2026-12-16T08:00:01.000Z", ids.cashId),
      ).toThrow(/CHECK/);
      expect(() =>
        db
          .prepare(
            "INSERT INTO alias_binding (alias_id, recorded_at, instrument_id, by_kind, by_connector_id) VALUES (?, ?, ?, 'user', 10)",
          )
          .run(ids.alias2Id, "2026-12-16T08:00:02.000Z", ids.cashId),
      ).toThrow(/CHECK/);

      // price_point: cash with non-USD price fails
      expect(() =>
        db
          .prepare(
            "INSERT INTO price_point (instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy) VALUES (?, ?, 20, ?, '1', 'CNY')",
          )
          .run(ids.cashId, "2026-12-16T21:00:00.000Z", "2026-12-16T21:05:00.000Z"),
      ).toThrow(/currency mismatch/);

      // price_point: cash with USD price succeeds
      db.prepare(
        "INSERT INTO price_point (instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy) VALUES (?, ?, 20, ?, '0.138', 'USD')",
      ).run(ids.cashId, "2026-12-16T21:00:00.000Z", "2026-12-16T21:05:00.000Z");

      // price_point: equity with mismatched currency fails
      expect(() =>
        db
          .prepare(
            "INSERT INTO price_point (instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy) VALUES (?, ?, 20, ?, '1500', 'HKD')",
          )
          .run(ids.eqId, "2026-12-16T21:00:00.000Z", "2026-12-16T21:10:00.000Z"),
      ).toThrow(/currency mismatch/);

      // price_point: correcting an existing price with newer recorded_at succeeds
      db.prepare(
        "INSERT INTO price_point (instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy) VALUES (?, ?, 20, ?, '201.25', 'USD')",
      ).run(ids.eqId, "2026-12-16T21:00:00.000Z", "2026-12-16T22:00:00.000Z");
      const count = db.prepare("SELECT COUNT(*) AS n FROM price_point WHERE instrument_id = ?").get(ids.eqId) as { n: number };
      expect(count.n).toBe(2);
    } finally {
      db.close();
    }
  });

  it("enforces run forward-only transitions, immutable identity, no delete, and attempt retries", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      // Forward transition running -> failed succeeds
      db.prepare("UPDATE run SET state = 'failed', ended_at = ?, error_json = ? WHERE id = ?").run(
        "2026-12-17T07:01:00.000Z",
        '{"code":"timeout","message":"timed out"}',
        ids.run2Id,
      );

      // Backward transition failed -> running fails
      expect(() =>
        db.prepare("UPDATE run SET state = 'running', ended_at = NULL, error_json = NULL WHERE id = ?").run(ids.run2Id),
      ).toThrow(/running -> succeeded\|failed\|abandoned/);

      // Terminal -> terminal transition succeeded -> failed fails
      expect(() =>
        db.prepare('UPDATE run SET state = \'failed\', error_json = \'{"code":"x","message":"y"}\' WHERE id = ?').run(ids.run1Id),
      ).toThrow(/running -> succeeded\|failed\|abandoned/);

      // Identity mutation during running -> succeeded fails
      const run3Id = Number(
        db
          .prepare(
            "INSERT INTO run (schedule_id, slot, attempt, trigger_kind, state, started_at) VALUES ('daily', '2026-12-17', 2, 'scheduled', 'running', '2026-12-17T07:05:00.000Z')",
          )
          .run().lastInsertRowid,
      );
      expect(run3Id).toBeGreaterThan(ids.run2Id);

      expect(() =>
        db
          .prepare("UPDATE run SET state = 'succeeded', ended_at = '2026-12-17T07:06:00.000Z', slot = '2026-12-18' WHERE id = ?")
          .run(run3Id),
      ).toThrow(/identity is immutable/);

      // Deleting run fails
      expect(() => db.prepare("DELETE FROM run WHERE id = ?").run(ids.run1Id)).toThrow(/delete forbidden/);
    } finally {
      db.close();
    }
  });

  it("rejects invalid Instant formats (missing ms or non-Z offset) at SQL CHECK level", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      for (const badInstant of [
        "2026-12-17T07:00:00Z",
        "2026-12-17T07:00:00.000+08:00",
        "2026-12-17 07:00:00.000Z",
        "not-a-date",
      ]) {
        expect(() =>
          db.prepare("INSERT INTO account_flag (account_id, recorded_at, hidden) VALUES (?, ?, 1)").run(ids.acct1Id, badInstant),
        ).toThrow(/CHECK/);
        expect(() =>
          db
            .prepare(
              "INSERT INTO price_point (instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy) VALUES (?, ?, 20, '2026-12-17T07:00:00.000Z', '100', 'USD')",
            )
            .run(ids.eqId, badInstant),
        ).toThrow(/CHECK/);
        expect(() => db.prepare("INSERT INTO purge_log (purged_at, note) VALUES (?, 'bad')").run(badInstant)).toThrow(/CHECK/);
      }
    } finally {
      db.close();
    }
  });

  it("scopes purge_grant strictly to the granted account_id while blocking deletes on all other accounts", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      // Updating display metadata on account succeeds; mutating identity fails
      db.prepare("UPDATE account SET label = 'Broker 1 Renamed', masked_number = '****9999' WHERE id = ?").run(ids.acct1Id);
      expect(() => db.prepare("UPDATE account SET external_key = 'hacked' WHERE id = ?").run(ids.acct1Id)).toThrow(
        /identity columns are immutable/,
      );
      expect(() => db.prepare("DELETE FROM account WHERE id = ?").run(ids.acct1Id)).toThrow(/purge_grant/);

      // Grant purge ONLY for acct1Id
      db.prepare("INSERT INTO purge_grant (account_id, granted_at) VALUES (?, ?)").run(ids.acct1Id, "2026-12-17T12:00:00.000Z");

      // Deleting ANY row belonging to acct2Id MUST STILL FAIL across all account-scoped tables!
      expect(() => db.prepare("DELETE FROM capture_waiver WHERE capture_id = ?").run(ids.capImportId)).toThrow(/purge_grant/);
      expect(() => db.prepare("DELETE FROM position_line WHERE capture_id = ?").run(ids.capImportId)).toThrow(/purge_grant/);
      expect(() => db.prepare("DELETE FROM capture WHERE id = ?").run(ids.capImportId)).toThrow(/purge_grant/);
      expect(() => db.prepare("DELETE FROM account_flag WHERE account_id = ?").run(ids.acct2Id)).toThrow(/purge_grant/);
      expect(() => db.prepare("DELETE FROM account WHERE id = ?").run(ids.acct2Id)).toThrow(/purge_grant/);

      // Deleting ALL rows belonging to the granted acct1Id (including correction chain capCorrId -> cap1Id) SUCCEEDS
      db.exec("BEGIN IMMEDIATE;");
      db.prepare("DELETE FROM capture_waiver WHERE capture_id IN (SELECT id FROM capture WHERE account_id = ?)").run(ids.acct1Id);
      db.prepare("DELETE FROM position_line WHERE capture_id IN (SELECT id FROM capture WHERE account_id = ?)").run(ids.acct1Id);
      db.prepare("DELETE FROM capture WHERE account_id = ?").run(ids.acct1Id);
      db.prepare("DELETE FROM account_flag WHERE account_id = ?").run(ids.acct1Id);
      db.prepare("DELETE FROM account WHERE id = ?").run(ids.acct1Id);
      db.prepare("INSERT INTO purge_log (purged_at, note) VALUES (?, ?)").run("2026-12-17T12:00:01.000Z", "account purged");
      db.exec("COMMIT;");

      // Verify acct1 and its purge_grant are gone while acct2 is completely intact
      expect(db.prepare("SELECT COUNT(*) AS n FROM account WHERE id = ?").get(ids.acct1Id)).toEqual({ n: 0 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM purge_grant WHERE account_id = ?").get(ids.acct1Id)).toEqual({ n: 0 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM capture WHERE account_id = ?").get(ids.acct1Id)).toEqual({ n: 0 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM account WHERE id = ?").get(ids.acct2Id)).toEqual({ n: 1 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM capture WHERE account_id = ?").get(ids.acct2Id)).toEqual({ n: 1 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM position_line WHERE capture_id = ?").get(ids.capImportId)).toEqual({ n: 1 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM capture_waiver WHERE capture_id = ?").get(ids.capImportId)).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });
});
