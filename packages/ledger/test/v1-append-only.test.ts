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
  readonly unsealedCapId: number;
  readonly priceFetchId: number;
  readonly corpActionId: number;
  readonly purgeLogId: number;
  readonly noteRevId: number;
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
  db.prepare("INSERT INTO instrument_name_history (instrument_id, recorded_at, name) VALUES (?, ?, ?)").run(
    eqId,
    "0000-01-01T00:00:00.000Z",
    "Apple Inc.",
  );
  db.prepare("INSERT INTO instrument_name_history (instrument_id, recorded_at, name) VALUES (?, ?, ?)").run(
    cashId,
    "0000-01-01T00:00:00.000Z",
    "Chinese Yuan",
  );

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
  db.prepare("INSERT INTO account_label_history (account_id, recorded_at, label) VALUES (?, ?, ?)").run(
    acct1Id,
    "2026-12-01T00:00:00.000Z",
    "Broker 1",
  );
  db.prepare("INSERT INTO account_label_history (account_id, recorded_at, label) VALUES (?, ?, ?)").run(
    acct2Id,
    "2026-12-01T00:00:00.000Z",
    "Manual 2",
  );

  const alias1Id = Number(
    db
      .prepare("INSERT INTO alias (scope_kind, scope_ref, raw_key, raw_name) VALUES (?, ?, ?, ?)")
      .run("connector", "snaptrade", "AAPL-US", "Apple").lastInsertRowid,
  );
  const alias2Id = Number(
    db
      .prepare("INSERT INTO alias (scope_kind, scope_ref, raw_key, raw_name) VALUES (?, ?, ?, ?)")
      .run("account", String(acct2Id), "CASH-CNY", "人民币").lastInsertRowid,
  );

  db.prepare(
    "INSERT INTO alias_binding (alias_id, recorded_at, instrument_id, by_kind, by_connector_id) VALUES (?, ?, ?, ?, ?)",
  ).run(alias1Id, "2026-12-16T07:00:00.000Z", eqId, "user", null);
  db.prepare(
    "INSERT INTO alias_binding (alias_id, recorded_at, instrument_id, by_kind, by_connector_id) VALUES (?, ?, ?, ?, ?)",
  ).run(alias2Id, "2026-12-16T07:00:01.000Z", cashId, "user", null);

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
          status, line_count, waiver_count, reported_total_amount, reported_total_ccy, missing_json, error_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          status, line_count, waiver_count, reported_total_amount, reported_total_ccy, missing_json, error_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          status, line_count, waiver_count, reported_total_amount, reported_total_ccy, missing_json, error_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          status, line_count, waiver_count, reported_total_amount, reported_total_ccy, missing_json, error_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        acct1Id,
        "2026-12-16T07:00:05.000Z",
        "2026-12-16T09:00:00.000Z",
        null,
        null,
        "correction",
        null,
        null,
        cap1Id,
        "ok",
        1,
        0,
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

  // Unsealed capture (line_count = 2, waiver_count = 2, only 1 line + 1 waiver written)
  // Used specifically so PK/UNIQUE replacement tests hit anti-replace triggers rather than seal triggers.
  const unsealedCapId = Number(
    db
      .prepare(
        `INSERT INTO capture (
          account_id, as_of, recorded_at, slot, source_as_of,
          origin_kind, run_id, draft_id, supersedes,
          status, line_count, waiver_count, reported_total_amount, reported_total_ccy, missing_json, error_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        acct2Id,
        "2026-12-16T10:00:00.000Z",
        "2026-12-16T10:00:00.000Z",
        null,
        null,
        "import",
        null,
        "draft-unsealed-001",
        null,
        "ok",
        2,
        2,
        null,
        null,
        null,
        null,
      ).lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO position_line (
      capture_id, line_no, alias_id, bucket, qty
    ) VALUES (?, ?, ?, ?, ?)`,
  ).run(unsealedCapId, 1, alias2Id, "spot", "5");
  db.prepare("INSERT INTO capture_waiver (capture_id, line_no, check_id) VALUES (?, ?, ?)").run(
    unsealedCapId,
    1,
    "warn-unsealed-1",
  );

  db.prepare(
    "INSERT INTO price_point (instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(eqId, "2026-12-16T21:00:00.000Z", 20, "2026-12-16T21:05:00.000Z", "200.5", "USD");

  const priceFetchId = Number(
    db
      .prepare(
        "INSERT INTO price_fetch (run_id, connector_id, at, recorded_at, status, got, error_json, wanted_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(run1Id, 20, "2026-12-16T07:00:08.000Z", "2026-12-16T07:00:09.000Z", "ok", 1, null, null).lastInsertRowid,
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

  // v3 note_revision: two revisions of one thesis (04 §8-Q)
  const insertNoteRevision = db.prepare(
    "INSERT INTO note_revision (note_path, revision, recorded_at, source, content_sha256, content, summary) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const noteRevId = Number(
    insertNoteRevision.run(
      "theses/NVDA.md",
      1,
      "2026-12-01T02:00:00.000Z",
      "user",
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "第一版",
      null,
    ).lastInsertRowid,
  );
  insertNoteRevision.run(
    "theses/NVDA.md",
    2,
    "2026-12-02T02:00:00.000Z",
    "proposal_accepted",
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "第二版",
    "确认修改建议",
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
      unsealedCapId,
      priceFetchId,
      corpActionId,
      purgeLogId,
      noteRevId,
    },
  };
}

describe("[V1] append-only ledger invariants", () => {
  it("blocks UPDATE, DELETE (without purge_grant), PK INSERT OR REPLACE, and PK ON CONFLICT DO UPDATE with exact trigger messages on every append-only table and restricted-mutable table", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      const checks: ReadonlyArray<{
        readonly table: string;
        readonly updateSql: string;
        readonly updateErr: RegExp;
        readonly deleteSql: string;
        readonly deleteErr: RegExp;
        readonly replacePkSql: string;
        readonly replacePkErr: RegExp;
        readonly upsertPkSql: string;
        readonly upsertPkErr: RegExp;
      }> = [
        // 11 append-only tables
        {
          table: "alias",
          updateSql: `UPDATE alias SET raw_name = 'hacked' WHERE id = ${ids.alias1Id}`,
          updateErr: /alias: append-only, update forbidden/,
          deleteSql: `DELETE FROM alias WHERE id = ${ids.alias1Id}`,
          deleteErr: /alias: append-only, delete forbidden/,
          replacePkSql: `INSERT OR REPLACE INTO alias (id, scope_kind, scope_ref, raw_key, raw_name) VALUES (${ids.alias1Id}, 'connector', 'other', 'OTHER', 'Other')`,
          replacePkErr: /alias: primary key already exists/,
          upsertPkSql: `INSERT INTO alias (id, scope_kind, scope_ref, raw_key, raw_name) VALUES (${ids.alias1Id}, 'connector', 'other', 'OTHER', 'Other') ON CONFLICT(id) DO UPDATE SET raw_name = 'upserted'`,
          upsertPkErr: /alias: primary key already exists/,
        },
        {
          table: "alias_binding",
          updateSql: `UPDATE alias_binding SET instrument_id = NULL WHERE alias_id = ${ids.alias1Id}`,
          updateErr: /alias_binding: append-only, update forbidden/,
          deleteSql: `DELETE FROM alias_binding WHERE alias_id = ${ids.alias1Id}`,
          deleteErr: /alias_binding: append-only, delete forbidden/,
          replacePkSql: `INSERT OR REPLACE INTO alias_binding (alias_id, recorded_at, instrument_id, by_kind, by_connector_id) VALUES (${ids.alias1Id}, '2026-12-16T07:00:00.000Z', NULL, 'user', NULL)`,
          replacePkErr: /alias_binding: primary key already exists/,
          upsertPkSql: `INSERT INTO alias_binding (alias_id, recorded_at, instrument_id, by_kind, by_connector_id) VALUES (${ids.alias1Id}, '2026-12-16T07:00:00.000Z', NULL, 'user', NULL) ON CONFLICT(alias_id, recorded_at) DO UPDATE SET instrument_id = NULL`,
          upsertPkErr: /alias_binding: primary key already exists/,
        },
        {
          table: "account_flag",
          updateSql: `UPDATE account_flag SET hidden = 1 WHERE account_id = ${ids.acct1Id}`,
          updateErr: /account_flag: append-only, update forbidden/,
          deleteSql: `DELETE FROM account_flag WHERE account_id = ${ids.acct1Id}`,
          deleteErr: /account_flag: append-only, delete forbidden without purge_grant/,
          replacePkSql: `INSERT OR REPLACE INTO account_flag (account_id, recorded_at, hidden) VALUES (${ids.acct1Id}, '2026-12-01T00:00:00.000Z', 1)`,
          replacePkErr: /account_flag: primary key already exists/,
          upsertPkSql: `INSERT INTO account_flag (account_id, recorded_at, hidden) VALUES (${ids.acct1Id}, '2026-12-01T00:00:00.000Z', 1) ON CONFLICT(account_id, recorded_at) DO UPDATE SET hidden = 1`,
          upsertPkErr: /account_flag: primary key already exists/,
        },
        {
          table: "capture",
          updateSql: `UPDATE capture SET status = 'ok' WHERE id = ${ids.capFailedId}`,
          updateErr: /capture: append-only, update forbidden/,
          deleteSql: `DELETE FROM capture WHERE id = ${ids.cap1Id}`,
          deleteErr: /capture: append-only, delete forbidden without purge_grant/,
          replacePkSql: `INSERT OR REPLACE INTO capture (id, account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count, waiver_count) VALUES (${ids.cap1Id}, ${ids.acct1Id}, '2026-12-16T07:00:05.000Z', '2026-12-16T07:00:05.000Z', 'import', 'draft-replace-pk', 'ok', 0, 0)`,
          replacePkErr: /capture: primary key already exists/,
          upsertPkSql: `INSERT INTO capture (id, account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count, waiver_count) VALUES (${ids.cap1Id}, ${ids.acct1Id}, '2026-12-16T07:00:05.000Z', '2026-12-16T07:00:05.000Z', 'import', 'draft-upsert-pk', 'ok', 0, 0) ON CONFLICT(id) DO UPDATE SET status = 'ok'`,
          upsertPkErr: /capture: primary key already exists/,
        },
        {
          // Tested on UNSEALED capture (line_count = 2, only line 1 inserted) so PK anti-replace trigger fires directly
          table: "position_line",
          updateSql: `UPDATE position_line SET qty = '999' WHERE capture_id = ${ids.unsealedCapId} AND line_no = 1`,
          updateErr: /position_line: append-only, update forbidden/,
          deleteSql: `DELETE FROM position_line WHERE capture_id = ${ids.unsealedCapId} AND line_no = 1`,
          deleteErr: /position_line: append-only, delete forbidden without purge_grant/,
          replacePkSql: `INSERT OR REPLACE INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (${ids.unsealedCapId}, 1, ${ids.alias2Id}, 'margin', '999')`,
          replacePkErr: /position_line: primary key already exists/,
          upsertPkSql: `INSERT INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (${ids.unsealedCapId}, 1, ${ids.alias2Id}, 'margin', '999') ON CONFLICT(capture_id, line_no) DO UPDATE SET qty = '999'`,
          upsertPkErr: /position_line: primary key already exists/,
        },
        {
          // Tested on UNSEALED capture (waiver_count = 2, only 1 waiver inserted) so PK anti-replace trigger fires directly
          table: "capture_waiver",
          updateSql: `UPDATE capture_waiver SET check_id = 'other' WHERE capture_id = ${ids.unsealedCapId} AND line_no = 1`,
          updateErr: /capture_waiver: append-only, update forbidden/,
          deleteSql: `DELETE FROM capture_waiver WHERE capture_id = ${ids.unsealedCapId} AND line_no = 1`,
          deleteErr: /capture_waiver: append-only, delete forbidden without purge_grant/,
          replacePkSql: `INSERT OR REPLACE INTO capture_waiver (capture_id, line_no, check_id) VALUES (${ids.unsealedCapId}, 1, 'warn-unsealed-1')`,
          replacePkErr: /capture_waiver: primary key already exists/,
          upsertPkSql: `INSERT INTO capture_waiver (capture_id, line_no, check_id) VALUES (${ids.unsealedCapId}, 1, 'warn-unsealed-1') ON CONFLICT(capture_id, line_no, check_id) DO UPDATE SET check_id = 'warn-unsealed-2'`,
          upsertPkErr: /capture_waiver: primary key already exists/,
        },
        {
          table: "price_point",
          updateSql: `UPDATE price_point SET price_amount = '1' WHERE instrument_id = ${ids.eqId}`,
          updateErr: /price_point: append-only, update forbidden/,
          deleteSql: `DELETE FROM price_point WHERE instrument_id = ${ids.eqId}`,
          deleteErr: /price_point: append-only, delete forbidden/,
          replacePkSql: `INSERT OR REPLACE INTO price_point (instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy) VALUES (${ids.eqId}, '2026-12-16T21:00:00.000Z', 20, '2026-12-16T21:05:00.000Z', '1', 'USD')`,
          replacePkErr: /price_point: primary key already exists/,
          upsertPkSql: `INSERT INTO price_point (instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy) VALUES (${ids.eqId}, '2026-12-16T21:00:00.000Z', 20, '2026-12-16T21:05:00.000Z', '1', 'USD') ON CONFLICT(instrument_id, as_of, connector_id, recorded_at) DO UPDATE SET price_amount = '1'`,
          upsertPkErr: /price_point: primary key already exists/,
        },
        {
          table: "price_fetch",
          updateSql: `UPDATE price_fetch SET got = 99 WHERE id = ${ids.priceFetchId}`,
          updateErr: /price_fetch: append-only, update forbidden/,
          deleteSql: `DELETE FROM price_fetch WHERE id = ${ids.priceFetchId}`,
          deleteErr: /price_fetch: append-only, delete forbidden/,
          replacePkSql: `INSERT OR REPLACE INTO price_fetch (id, run_id, connector_id, at, recorded_at, status, got) VALUES (${ids.priceFetchId}, ${ids.run1Id}, 20, '2026-12-16T07:00:08.000Z', '2026-12-16T07:00:09.000Z', 'ok', 99)`,
          replacePkErr: /price_fetch: primary key already exists/,
          upsertPkSql: `INSERT INTO price_fetch (id, run_id, connector_id, at, recorded_at, status, got) VALUES (${ids.priceFetchId}, ${ids.run1Id}, 20, '2026-12-16T07:00:08.000Z', '2026-12-16T07:00:09.000Z', 'ok', 99) ON CONFLICT(id) DO UPDATE SET got = 99`,
          upsertPkErr: /price_fetch: primary key already exists/,
        },
        {
          table: "corporate_action",
          updateSql: `UPDATE corporate_action SET ratio_num = '10' WHERE id = ${ids.corpActionId}`,
          updateErr: /corporate_action: append-only, update forbidden/,
          deleteSql: `DELETE FROM corporate_action WHERE id = ${ids.corpActionId}`,
          deleteErr: /corporate_action: append-only, delete forbidden/,
          replacePkSql: `INSERT OR REPLACE INTO corporate_action (id, instrument_id, effective_date, recorded_at, kind, ratio_num, ratio_den, connector_id) VALUES (${ids.corpActionId}, ${ids.eqId}, '2026-12-11', '2026-12-11T12:00:00.000Z', 'split', '10', '1', 20)`,
          replacePkErr: /corporate_action: primary key already exists/,
          upsertPkSql: `INSERT INTO corporate_action (id, instrument_id, effective_date, recorded_at, kind, ratio_num, ratio_den, connector_id) VALUES (${ids.corpActionId}, ${ids.eqId}, '2026-12-11', '2026-12-11T12:00:00.000Z', 'split', '10', '1', 20) ON CONFLICT(id) DO UPDATE SET ratio_num = '10'`,
          upsertPkErr: /corporate_action: primary key already exists/,
        },
        {
          table: "fundamental_point",
          updateSql: `UPDATE fundamental_point SET value = '0' WHERE instrument_id = ${ids.eqId}`,
          updateErr: /fundamental_point: append-only, update forbidden/,
          deleteSql: `DELETE FROM fundamental_point WHERE instrument_id = ${ids.eqId}`,
          deleteErr: /fundamental_point: append-only, delete forbidden/,
          replacePkSql: `INSERT OR REPLACE INTO fundamental_point (instrument_id, metric, period, period_end, as_of, connector_id, recorded_at, value, unit) VALUES (${ids.eqId}, 'eps', 'FY2026', '2026-09-30T00:00:00.000Z', '2026-11-01T00:00:00.000Z', 20, '2026-11-02T00:00:00.000Z', '99', 'USD/share')`,
          replacePkErr: /fundamental_point: primary key already exists/,
          upsertPkSql: `INSERT INTO fundamental_point (instrument_id, metric, period, period_end, as_of, connector_id, recorded_at, value, unit) VALUES (${ids.eqId}, 'eps', 'FY2026', '2026-09-30T00:00:00.000Z', '2026-11-01T00:00:00.000Z', 20, '2026-11-02T00:00:00.000Z', '99', 'USD/share') ON CONFLICT(instrument_id, metric, period, as_of, connector_id, recorded_at) DO UPDATE SET value = '99'`,
          upsertPkErr: /fundamental_point: primary key already exists/,
        },
        {
          table: "purge_log",
          updateSql: `UPDATE purge_log SET note = 'tampered' WHERE id = ${ids.purgeLogId}`,
          updateErr: /purge_log: append-only, update forbidden/,
          deleteSql: `DELETE FROM purge_log WHERE id = ${ids.purgeLogId}`,
          deleteErr: /purge_log: append-only, delete forbidden/,
          replacePkSql: `INSERT OR REPLACE INTO purge_log (id, purged_at, note) VALUES (${ids.purgeLogId}, '2026-12-01T01:00:00.000Z', 'tampered')`,
          replacePkErr: /purge_log: primary key already exists/,
          upsertPkSql: `INSERT INTO purge_log (id, purged_at, note) VALUES (${ids.purgeLogId}, '2026-12-01T01:00:00.000Z', 'tampered') ON CONFLICT(id) DO UPDATE SET note = 'tampered'`,
          upsertPkErr: /purge_log: primary key already exists/,
        },
        // v2 append-only metadata history tables
        {
          table: "account_label_history",
          updateSql: `UPDATE account_label_history SET label = 'hacked' WHERE account_id = ${ids.acct1Id}`,
          updateErr: /account_label_history: append-only, update forbidden/,
          deleteSql: `DELETE FROM account_label_history WHERE account_id = ${ids.acct1Id}`,
          deleteErr: /account_label_history: append-only, delete forbidden without purge_grant/,
          replacePkSql: `INSERT OR REPLACE INTO account_label_history (account_id, recorded_at, label) VALUES (${ids.acct1Id}, '2026-12-01T00:00:00.000Z', 'hacked')`,
          replacePkErr: /account_label_history: primary key already exists/,
          upsertPkSql: `INSERT INTO account_label_history (account_id, recorded_at, label) VALUES (${ids.acct1Id}, '2026-12-01T00:00:00.000Z', 'hacked') ON CONFLICT(account_id, recorded_at) DO UPDATE SET label = 'hacked'`,
          upsertPkErr: /account_label_history: primary key already exists/,
        },
        {
          table: "instrument_name_history",
          updateSql: `UPDATE instrument_name_history SET name = 'hacked' WHERE instrument_id = ${ids.eqId}`,
          updateErr: /instrument_name_history: append-only, update forbidden/,
          deleteSql: `DELETE FROM instrument_name_history WHERE instrument_id = ${ids.eqId}`,
          deleteErr: /instrument_name_history: append-only, delete forbidden/,
          replacePkSql: `INSERT OR REPLACE INTO instrument_name_history (instrument_id, recorded_at, name) VALUES (${ids.eqId}, '0000-01-01T00:00:00.000Z', 'hacked')`,
          replacePkErr: /instrument_name_history: primary key already exists/,
          upsertPkSql: `INSERT INTO instrument_name_history (instrument_id, recorded_at, name) VALUES (${ids.eqId}, '0000-01-01T00:00:00.000Z', 'hacked') ON CONFLICT(instrument_id, recorded_at) DO UPDATE SET name = 'hacked'`,
          upsertPkErr: /instrument_name_history: primary key already exists/,
        },
        // v3 note_revision (04 §8-Q)
        {
          table: "note_revision",
          updateSql: `UPDATE note_revision SET content = 'tampered' WHERE id = ${ids.noteRevId}`,
          updateErr: /note_revision: append-only, update forbidden/,
          deleteSql: `DELETE FROM note_revision WHERE id = ${ids.noteRevId}`,
          deleteErr: /note_revision: append-only, delete forbidden/,
          replacePkSql: `INSERT OR REPLACE INTO note_revision (id, note_path, revision, recorded_at, source, content_sha256, content) VALUES (${ids.noteRevId}, 'theses/MSFT.md', 1, '2026-12-03T00:00:00.000Z', 'user', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 'replaced')`,
          replacePkErr: /note_revision: primary key already exists/,
          upsertPkSql: `INSERT INTO note_revision (id, note_path, revision, recorded_at, source, content_sha256, content) VALUES (${ids.noteRevId}, 'theses/MSFT.md', 1, '2026-12-03T00:00:00.000Z', 'user', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 'replaced') ON CONFLICT(id) DO UPDATE SET content = 'upserted'`,
          upsertPkErr: /note_revision: primary key already exists/,
        },
        // 3 restricted-mutable tables
        {
          table: "instrument",
          updateSql: `UPDATE instrument SET symbol = 'MSFT' WHERE id = ${ids.eqId}`,
          updateErr: /instrument: only name is mutable/,
          deleteSql: `DELETE FROM instrument WHERE id = ${ids.eqId}`,
          deleteErr: /instrument: delete forbidden/,
          replacePkSql: `INSERT OR REPLACE INTO instrument (id, class, symbol, venue, market, currency, name) VALUES (${ids.eqId}, 'equity', 'MSFT', 'XNAS', 'US', 'USD', 'Microsoft')`,
          replacePkErr: /instrument: primary key already exists/,
          upsertPkSql: `INSERT INTO instrument (id, class, symbol, venue, market, currency, name) VALUES (${ids.eqId}, 'equity', 'MSFT', 'XNAS', 'US', 'USD', 'Microsoft') ON CONFLICT(id) DO UPDATE SET symbol = 'MSFT'`,
          upsertPkErr: /instrument: primary key already exists/,
        },
        {
          table: "account",
          updateSql: `UPDATE account SET external_key = 'hacked' WHERE id = ${ids.acct1Id}`,
          updateErr: /account: identity columns are immutable/,
          deleteSql: `DELETE FROM account WHERE id = ${ids.acct1Id}`,
          deleteErr: /account: delete forbidden without purge_grant/,
          replacePkSql: `INSERT OR REPLACE INTO account (id, source_kind, connector_id, external_key, label, institution, masked_number, created_at) VALUES (${ids.acct1Id}, 'connector', 10, 'ext-acct-99', 'Replaced', 'Broker', '****9999', '2026-12-02T00:00:00.000Z')`,
          replacePkErr: /account: primary key already exists/,
          upsertPkSql: `INSERT INTO account (id, source_kind, connector_id, external_key, label, institution, masked_number, created_at) VALUES (${ids.acct1Id}, 'connector', 10, 'ext-acct-99', 'Replaced', 'Broker', '****9999', '2026-12-02T00:00:00.000Z') ON CONFLICT(id) DO UPDATE SET external_key = 'hacked'`,
          upsertPkErr: /account: primary key already exists/,
        },
        {
          table: "run",
          updateSql: `UPDATE run SET state = 'running', ended_at = NULL WHERE id = ${ids.run1Id}`,
          updateErr: /run: only running -> succeeded\|failed\|abandoned allowed and identity is immutable/,
          deleteSql: `DELETE FROM run WHERE id = ${ids.run1Id}`,
          deleteErr: /run: delete forbidden/,
          replacePkSql: `INSERT OR REPLACE INTO run (id, schedule_id, slot, attempt, trigger_kind, state, started_at) VALUES (${ids.run1Id}, 'daily', '2026-12-19', 1, 'scheduled', 'running', '2026-12-19T07:00:00.000Z')`,
          replacePkErr: /run: primary key already exists/,
          upsertPkSql: `INSERT INTO run (id, schedule_id, slot, attempt, trigger_kind, state, started_at) VALUES (${ids.run1Id}, 'daily', '2026-12-19', 1, 'scheduled', 'running', '2026-12-19T07:00:00.000Z') ON CONFLICT(id) DO UPDATE SET state = 'running'`,
          upsertPkErr: /run: primary key already exists/,
        },
      ];

      for (const check of checks) {
        expect(() => db.exec(check.updateSql), `${check.table} UPDATE must fail`).toThrow(check.updateErr);
        expect(() => db.exec(check.deleteSql), `${check.table} DELETE must fail`).toThrow(check.deleteErr);
        expect(() => db.exec(check.replacePkSql), `${check.table} PK INSERT OR REPLACE must fail`).toThrow(check.replacePkErr);
        expect(() => db.exec(check.upsertPkSql), `${check.table} PK ON CONFLICT DO UPDATE must fail`).toThrow(check.upsertPkErr);
      }
    } finally {
      db.close();
    }
  });

  it("blocks INSERT OR REPLACE and ON CONFLICT DO UPDATE on every non-PK UNIQUE key (including failed->ok capture replacement) with recursive_triggers ON and OFF", async () => {
    const { db, dbPath, ids } = await createSeededLedger();
    db.close();

    // Open with BOTH recursive_triggers = ON and recursive_triggers = OFF to verify all trigger layers.
    for (const recursiveTriggers of ["ON", "OFF"] as const) {
      const conn = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
      conn.exec(`PRAGMA recursive_triggers = ${recursiveTriggers};`);
      try {
        // 1. instrument(class, symbol, venue)
        expect(() =>
          conn.exec(
            "INSERT OR REPLACE INTO instrument (class, symbol, venue, market, currency, name) VALUES ('equity', 'AAPL', 'XNAS', 'US', 'USD', 'Fake Apple')",
          ),
        ).toThrow(/instrument: duplicate \(class, symbol, venue\)/);
        expect(() =>
          conn.exec(
            "INSERT INTO instrument (class, symbol, venue, market, currency, name) VALUES ('equity', 'AAPL', 'XNAS', 'US', 'USD', 'Fake Apple') ON CONFLICT(class, symbol, venue) DO UPDATE SET name = 'Upserted'",
          ),
        ).toThrow(/instrument: duplicate \(class, symbol, venue\)/);

        // 2. account(connector_id, external_key)
        expect(() =>
          conn.exec(
            "INSERT OR REPLACE INTO account (source_kind, connector_id, external_key, label, created_at) VALUES ('connector', 10, 'ext-acct-1', 'Replaced', '2026-12-02T00:00:00.000Z')",
          ),
        ).toThrow(/account: duplicate \(connector_id, external_key\)/);
        expect(() =>
          conn.exec(
            "INSERT INTO account (source_kind, connector_id, external_key, label, created_at) VALUES ('connector', 10, 'ext-acct-1', 'Replaced', '2026-12-02T00:00:00.000Z') ON CONFLICT(connector_id, external_key) DO UPDATE SET label = 'Upserted'",
          ),
        ).toThrow(/account: duplicate \(connector_id, external_key\)/);

        // 3. alias(scope_kind, scope_ref, raw_key)
        expect(() =>
          conn.exec(
            "INSERT OR REPLACE INTO alias (scope_kind, scope_ref, raw_key, raw_name) VALUES ('connector', 'snaptrade', 'AAPL-US', 'Replaced Apple')",
          ),
        ).toThrow(/alias: duplicate \(scope_kind, scope_ref, raw_key\)/);
        expect(() =>
          conn.exec(
            "INSERT INTO alias (scope_kind, scope_ref, raw_key, raw_name) VALUES ('connector', 'snaptrade', 'AAPL-US', 'Replaced Apple') ON CONFLICT(scope_kind, scope_ref, raw_key) DO UPDATE SET raw_name = 'Upserted'",
          ),
        ).toThrow(/alias: duplicate \(scope_kind, scope_ref, raw_key\)/);

        // 4. run(schedule_id, slot, attempt)
        expect(() =>
          conn.exec(
            "INSERT OR REPLACE INTO run (schedule_id, slot, attempt, trigger_kind, state, started_at) VALUES ('daily', '2026-12-16', 1, 'scheduled', 'running', '2026-12-16T08:00:00.000Z')",
          ),
        ).toThrow(/run: duplicate \(schedule_id, slot, attempt\)/);
        expect(() =>
          conn.exec(
            "INSERT INTO run (schedule_id, slot, attempt, trigger_kind, state, started_at) VALUES ('daily', '2026-12-16', 1, 'scheduled', 'running', '2026-12-16T08:00:00.000Z') ON CONFLICT(schedule_id, slot, attempt) DO UPDATE SET state = 'failed'",
          ),
        ).toThrow(/run: duplicate \(schedule_id, slot, attempt\)/);

        // 5. capture(run_id, account_id): failed capture CANNOT be silently replaced by ok capture (04 §8-A)
        expect(() =>
          conn.exec(
            `INSERT OR REPLACE INTO capture (
              account_id, as_of, recorded_at, slot, origin_kind, run_id, status, line_count, waiver_count
            ) VALUES (${ids.acct1Id}, '2026-12-17T07:05:00.000Z', '2026-12-17T07:05:00.000Z', '2026-12-17', 'run', ${ids.run2Id}, 'ok', 0, 0)`,
          ),
        ).toThrow(/capture: duplicate \(run_id, account_id\)/);
        expect(() =>
          conn.exec(
            `INSERT INTO capture (
              account_id, as_of, recorded_at, slot, origin_kind, run_id, status, line_count, waiver_count
            ) VALUES (${ids.acct1Id}, '2026-12-17T07:05:00.000Z', '2026-12-17T07:05:00.000Z', '2026-12-17', 'run', ${ids.run2Id}, 'ok', 0, 0)
            ON CONFLICT(run_id, account_id) DO UPDATE SET status = 'ok'`,
          ),
        ).toThrow(/capture: duplicate \(run_id, account_id\)/);
        const failedRow = conn.prepare("SELECT status, error_json FROM capture WHERE id = ?").get(ids.capFailedId) as {
          status: string;
          error_json: string;
        };
        expect(failedRow.status).toBe("failed");
        expect(failedRow.error_json).toContain("auth-expired");

        // 6. capture(supersedes)
        expect(() =>
          conn.exec(
            `INSERT OR REPLACE INTO capture (
              account_id, as_of, recorded_at, origin_kind, supersedes, status, line_count, waiver_count
            ) VALUES (${ids.acct1Id}, '2026-12-16T07:00:05.000Z', '2026-12-16T10:00:00.000Z', 'correction', ${ids.cap1Id}, 'ok', 0, 0)`,
          ),
        ).toThrow(/capture: target capture already superseded/);
        expect(() =>
          conn.exec(
            `INSERT INTO capture (
              account_id, as_of, recorded_at, origin_kind, supersedes, status, line_count, waiver_count
            ) VALUES (${ids.acct1Id}, '2026-12-16T07:00:05.000Z', '2026-12-16T10:00:00.000Z', 'correction', ${ids.cap1Id}, 'ok', 0, 0)
            ON CONFLICT(supersedes) DO UPDATE SET status = 'partial'`,
          ),
        ).toThrow(/capture: target capture already superseded/);

        // 7. capture(draft_id)
        expect(() =>
          conn.exec(
            `INSERT OR REPLACE INTO capture (
              account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count, waiver_count
            ) VALUES (${ids.acct2Id}, '2026-12-16T08:30:00.000Z', '2026-12-16T08:30:00.000Z', 'import', 'draft-001', 'ok', 0, 0)`,
          ),
        ).toThrow(/capture: duplicate draft_id/);
        expect(() =>
          conn.exec(
            `INSERT INTO capture (
              account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count, waiver_count
            ) VALUES (${ids.acct2Id}, '2026-12-16T08:30:00.000Z', '2026-12-16T08:30:00.000Z', 'import', 'draft-001', 'ok', 0, 0)
            ON CONFLICT(draft_id) DO UPDATE SET status = 'partial'`,
          ),
        ).toThrow(/capture: duplicate draft_id/);

        // 8. position_line(capture_id, alias_id, bucket) on UNSEALED capture (line_count = 2, only line 1 inserted)
        expect(() =>
          conn.exec(
            `INSERT OR REPLACE INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (${ids.unsealedCapId}, 2, ${ids.alias2Id}, 'spot', '99')`,
          ),
        ).toThrow(/position_line: duplicate \(capture_id, alias_id, bucket\)/);
        expect(() =>
          conn.exec(
            `INSERT INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (${ids.unsealedCapId}, 2, ${ids.alias2Id}, 'spot', '99') ON CONFLICT(capture_id, alias_id, bucket) DO UPDATE SET qty = '99'`,
          ),
        ).toThrow(/position_line: duplicate \(capture_id, alias_id, bucket\)/);
        const preservedLine = conn
          .prepare("SELECT qty FROM position_line WHERE capture_id = ? AND line_no = 1")
          .get(ids.unsealedCapId) as { qty: string };
        expect(preservedLine.qty).toBe("5");

        // 9. corporate_action(instrument_id, effective_date, kind, connector_id, recorded_at)
        expect(() =>
          conn.exec(
            `INSERT OR REPLACE INTO corporate_action (
              instrument_id, effective_date, recorded_at, kind, ratio_num, ratio_den, connector_id, note
            ) VALUES (${ids.eqId}, '2026-12-10', '2026-12-10T12:00:00.000Z', 'split', '10', '1', 20, 'replaced')`,
          ),
        ).toThrow(/corporate_action: duplicate \(instrument_id, effective_date, kind, connector_id, recorded_at\)/);
        expect(() =>
          conn.exec(
            `INSERT INTO corporate_action (
              instrument_id, effective_date, recorded_at, kind, ratio_num, ratio_den, connector_id, note
            ) VALUES (${ids.eqId}, '2026-12-10', '2026-12-10T12:00:00.000Z', 'split', '10', '1', 20, 'replaced')
            ON CONFLICT(instrument_id, effective_date, kind, connector_id, recorded_at) DO UPDATE SET ratio_num = '10'`,
          ),
        ).toThrow(/corporate_action: duplicate \(instrument_id, effective_date, kind, connector_id, recorded_at\)/);

        // 10. note_revision(note_path, revision): an old revision can never be silently replaced (04 §8-Q)
        expect(() =>
          conn.exec(
            `INSERT OR REPLACE INTO note_revision (note_path, revision, recorded_at, source, content_sha256, content) VALUES ('theses/NVDA.md', 1, '2026-12-05T00:00:00.000Z', 'user', 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd', 'rewritten history')`,
          ),
        ).toThrow(/note_revision: duplicate \(note_path, revision\)/);
        expect(() =>
          conn.exec(
            `INSERT INTO note_revision (note_path, revision, recorded_at, source, content_sha256, content) VALUES ('theses/NVDA.md', 2, '2026-12-05T00:00:00.000Z', 'user', 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd', 'rewritten history') ON CONFLICT(note_path, revision) DO UPDATE SET content = 'upserted'`,
          ),
        ).toThrow(/note_revision: duplicate \(note_path, revision\)/);
        expect(
          conn.prepare("SELECT revision, content FROM note_revision WHERE note_path = 'theses/NVDA.md' ORDER BY revision").all(),
        ).toEqual([
          { revision: 1, content: "第一版" },
          { revision: 2, content: "第二版" },
        ]);
      } finally {
        conn.close();
      }
    }
  });

  it("enforces note_revision monotonic revision numbers (no gaps, no reuse), non-decreasing recorded_at, and strict path/source/hash CHECKs", async () => {
    const { db, dbPath } = await createSeededLedger();
    db.close();
    for (const recursiveTriggers of ["ON", "OFF"] as const) {
      const conn = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
      conn.exec(`PRAGMA recursive_triggers = ${recursiveTriggers};`);
      try {
        const ins = conn.prepare(
          "INSERT INTO note_revision (note_path, revision, recorded_at, source, content_sha256, content, summary) VALUES (?, ?, ?, ?, ?, ?, ?)",
        );
        const sha = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
        const maxRev = (path: string) =>
          Number(
            (
              conn.prepare("SELECT COALESCE(MAX(revision), 0) AS m FROM note_revision WHERE note_path = ?").get(path) as {
                m: number;
              }
            ).m,
          );
        const next = maxRev("theses/NVDA.md") + 1;
        // Skipping a number (next + 1 is a gap), reusing an old number, and starting a new path at 2 are all rejected
        expect(() => ins.run("theses/NVDA.md", next + 1, "2026-12-09T00:00:00.000Z", "user", sha, "跳号", null)).toThrow(
          /note_revision: revision must be exactly previous max \+ 1 for this note_path/,
        );
        expect(() => ins.run("theses/AAPL.md", 2, "2026-12-09T00:00:00.000Z", "user", sha, "跳号", null)).toThrow(
          /note_revision: revision must be exactly previous max \+ 1 for this note_path/,
        );
        expect(() => ins.run("theses/NVDA.md", 1, "2026-12-09T00:00:00.000Z", "user", sha, "重用", null)).toThrow(
          /note_revision: duplicate \(note_path, revision\)/,
        );
        expect(() => ins.run("theses/NVDA.md", 0, "2026-12-09T00:00:00.000Z", "user", sha, "零", null)).toThrow();
        expect(() => ins.run("theses/ZERO.md", 0, "2026-12-09T00:00:00.000Z", "user", sha, "零", null)).toThrow();
        expect(() => ins.run("theses/NVDA.md", 3.5, "2026-12-09T00:00:00.000Z", "user", sha, "小数", null)).toThrow();
        // recorded_at may not go backwards for the same path
        expect(() => ins.run("theses/NVDA.md", next, "2026-12-01T00:00:00.000Z", "user", sha, "倒退", null)).toThrow(
          /note_revision: recorded_at must not go backwards for this note_path/,
        );
        // Path canonicalisation CHECK (relative to notes/): leading '/', '..', '.', NUL, backslash, control chars, non-.md
        for (const badPath of [
          "/theses/NVDA.md",
          "theses/../NVDA.md",
          "../NVDA.md",
          "theses/./NVDA.md",
          "theses//NVDA.md",
          "theses/NVDA.md/",
          "theses\\NVDA.md",
          "theses/NV\u0000DA.md",
          "theses/NV\nDA.md",
          ".index/x.md",
          "theses/NVDA.txt",
          ".md",
        ]) {
          expect(() => ins.run(badPath, 1, "2026-12-09T00:00:00.000Z", "user", sha, "x", null), badPath).toThrow(/CHECK/);
        }
        // source enum, sha256 format, Instant format
        expect(() => ins.run("theses/MSFT.md", 1, "2026-12-09T00:00:00.000Z", "ai", sha, "x", null)).toThrow(/CHECK/);
        expect(() => ins.run("theses/MSFT.md", 1, "2026-12-09T00:00:00.000Z", "user", "ABC", "x", null)).toThrow(/CHECK/);
        expect(() => ins.run("theses/MSFT.md", 1, "2026-12-09T00:00:00.000Z", "user", sha.toUpperCase(), "x", null)).toThrow(
          /CHECK/,
        );
        expect(() => ins.run("theses/MSFT.md", 1, "2026-12-09 00:00:00", "user", sha, "x", null)).toThrow(/CHECK/);
        // Valid next revisions succeed for every allowed source
        let rev = next;
        for (const source of ["user", "proposal_accepted", "external_edit", "migration"]) {
          ins.run("theses/NVDA.md", rev, "2026-12-09T00:00:00.000Z", source, sha, `v${rev}`, null);
          rev += 1;
        }
        expect(maxRev("theses/NVDA.md")).toBe(next + 3);
        ins.run(
          "archive/theses/AAPL.md",
          maxRev("archive/theses/AAPL.md") + 1,
          "2026-12-09T00:00:00.000Z",
          "user",
          sha,
          "归档",
          null,
        );
      } finally {
        conn.close();
      }
    }
  });

  it("seals position_line at capture.line_count and capture_waiver at capture.waiver_count, and forbids attaching either to a failed capture", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      // cap1 has line_count = 1 and already has line 1
      expect(() =>
        db
          .prepare("INSERT INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (?, 2, ?, 'other', '1')")
          .run(ids.cap1Id, ids.alias1Id),
      ).toThrow(/position_line: capture is sealed or failed/);

      // cap1 has waiver_count = 1 and already has 1 waiver -> sealing trigger blocks appending a second waiver
      expect(() =>
        db
          .prepare("INSERT INTO capture_waiver (capture_id, line_no, check_id) VALUES (?, 1, 'warn-late-backfill')")
          .run(ids.cap1Id),
      ).toThrow(/capture_waiver is sealed by capture\.waiver_count/);

      // capCorrId has waiver_count = 0 -> cannot attach any waiver at all
      expect(() =>
        db.prepare("INSERT INTO capture_waiver (capture_id, line_no, check_id) VALUES (?, 1, 'warn-zero')").run(ids.capCorrId),
      ).toThrow(/capture_waiver is sealed by capture\.waiver_count/);

      // failed capture cannot be created with waiver_count > 0 or line_count > 0
      expect(() =>
        db
          .prepare(
            `INSERT INTO capture (
              account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count, waiver_count, error_json
            ) VALUES (?, '2026-12-17T08:00:00.000Z', '2026-12-17T08:00:00.000Z', 'import', 'draft-bad-failed', 'failed', 0, 1, '{"code":"timeout","message":"x"}')`,
          )
          .run(ids.acct1Id),
      ).toThrow(/CHECK/);

      // failed capture has line_count = 0 -> position_line blocked
      expect(() =>
        db
          .prepare("INSERT INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (?, 1, ?, 'spot', '1')")
          .run(ids.capFailedId, ids.alias1Id),
      ).toThrow(/position_line: capture is sealed or failed/);

      // out-of-range line_no > line_count fails even before line_count rows are inserted
      const openCapId = Number(
        db
          .prepare(
            "INSERT INTO capture (account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count, waiver_count) VALUES (?, ?, ?, 'import', 'draft-range', 'ok', 1, 0)",
          )
          .run(ids.acct2Id, "2026-12-17T08:00:00.000Z", "2026-12-17T08:00:00.000Z").lastInsertRowid,
      );
      expect(() =>
        db
          .prepare("INSERT INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (?, 2, ?, 'spot', '1')")
          .run(openCapId, ids.alias2Id),
      ).toThrow(/position_line: capture is sealed or failed/);
    } finally {
      db.close();
    }
  });

  it("enforces same-account acyclic linear correction chains (blocking multi-row forward cross-account and mutual cycles)", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      // Cross-account correction fails (capImportId belongs to acct2, attempting correction under acct1)
      expect(() =>
        db
          .prepare(
            "INSERT INTO capture (account_id, as_of, recorded_at, origin_kind, supersedes, status, line_count, waiver_count) VALUES (?, ?, ?, 'correction', ?, 'ok', 0, 0)",
          )
          .run(ids.acct1Id, "2026-12-16T08:00:00.000Z", "2026-12-16T12:00:00.000Z", ids.capImportId),
      ).toThrow(/capture\.supersedes must reference an existing capture in the same account/);

      // Single-statement multi-row INSERT with forward cross-account reference MUST be rejected
      expect(() =>
        db.exec(`
          INSERT INTO capture (id, account_id, as_of, recorded_at, origin_kind, draft_id, supersedes, status, line_count, waiver_count)
          VALUES
            (9001, ${ids.acct1Id}, '2026-12-16T15:00:00.000Z', '2026-12-16T15:00:00.000Z', 'correction', NULL, 9002, 'ok', 0, 0),
            (9002, ${ids.acct2Id}, '2026-12-16T15:00:00.000Z', '2026-12-16T15:00:00.000Z', 'import', 'draft-fwd-cross', NULL, 'ok', 0, 0);
        `),
      ).toThrow(/capture\.supersedes must reference an existing capture in the same account/);

      // Single-statement multi-row INSERT forming a 2-node mutual cycle (9101 <-> 9102) MUST be rejected
      expect(() =>
        db.exec(`
          INSERT INTO capture (id, account_id, as_of, recorded_at, origin_kind, supersedes, status, line_count, waiver_count)
          VALUES
            (9101, ${ids.acct1Id}, '2026-12-16T16:00:00.000Z', '2026-12-16T16:00:00.000Z', 'correction', 9102, 'ok', 0, 0),
            (9102, ${ids.acct1Id}, '2026-12-16T16:00:00.000Z', '2026-12-16T16:00:00.000Z', 'correction', 9101, 'ok', 0, 0);
        `),
      ).toThrow(/capture\.supersedes must reference an existing capture in the same account/);

      // Self-supersedes cycle MUST be rejected
      expect(() =>
        db.exec(`
          INSERT INTO capture (id, account_id, as_of, recorded_at, origin_kind, supersedes, status, line_count, waiver_count)
          VALUES (9201, ${ids.acct1Id}, '2026-12-16T16:30:00.000Z', '2026-12-16T16:30:00.000Z', 'correction', 9201, 'ok', 0, 0);
        `),
      ).toThrow(/capture\.supersedes must reference an existing capture in the same account/);

      // Second correction of already-superseded cap1 fails (capCorrId already supersedes cap1Id)
      expect(() =>
        db
          .prepare(
            "INSERT INTO capture (account_id, as_of, recorded_at, origin_kind, supersedes, status, line_count, waiver_count) VALUES (?, ?, ?, 'correction', ?, 'ok', 0, 0)",
          )
          .run(ids.acct1Id, "2026-12-16T07:00:05.000Z", "2026-12-16T13:00:00.000Z", ids.cap1Id),
      ).toThrow(/capture: target capture already superseded/);

      // Chaining a linear correction off capCorrId for the same account succeeds
      const capCorr2Id = Number(
        db
          .prepare(
            "INSERT INTO capture (account_id, as_of, recorded_at, origin_kind, supersedes, status, line_count, waiver_count) VALUES (?, ?, ?, 'correction', ?, 'ok', 0, 0)",
          )
          .run(ids.acct1Id, "2026-12-16T07:00:05.000Z", "2026-12-16T14:00:00.000Z", ids.capCorrId).lastInsertRowid,
      );
      expect(capCorr2Id).toBeGreaterThan(ids.capCorrId);
    } finally {
      db.close();
    }
  });

  it("enforces strict typeof(col) = 'integer' on integer columns (rejecting floats and strings)", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      // capture.line_count float and text
      expect(() =>
        db.exec(
          `INSERT INTO capture (account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count, waiver_count) VALUES (${ids.acct1Id}, '2026-12-18T00:00:00.000Z', '2026-12-18T00:00:00.000Z', 'import', 'draft-float-lc', 'ok', 1.5, 0)`,
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        db.exec(
          `INSERT INTO capture (account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count, waiver_count) VALUES (${ids.acct1Id}, '2026-12-18T00:00:00.000Z', '2026-12-18T00:00:00.000Z', 'import', 'draft-text-lc', 'ok', 'abc', 0)`,
        ),
      ).toThrow(/CHECK/);

      // capture.waiver_count float and text
      expect(() =>
        db.exec(
          `INSERT INTO capture (account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count, waiver_count) VALUES (${ids.acct1Id}, '2026-12-18T00:00:00.000Z', '2026-12-18T00:00:00.000Z', 'import', 'draft-float-wc', 'ok', 0, 1.5)`,
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        db.exec(
          `INSERT INTO capture (account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count, waiver_count) VALUES (${ids.acct1Id}, '2026-12-18T00:00:00.000Z', '2026-12-18T00:00:00.000Z', 'import', 'draft-text-wc', 'ok', 0, 'abc')`,
        ),
      ).toThrow(/CHECK/);

      // position_line.line_no float and text
      expect(() =>
        db.exec(
          `INSERT INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (${ids.unsealedCapId}, 1.5, ${ids.alias2Id}, 'margin', '1')`,
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        db.exec(
          `INSERT INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (${ids.unsealedCapId}, 'two', ${ids.alias2Id}, 'margin', '1')`,
        ),
      ).toThrow(/CHECK/);

      // run.attempt float and text
      expect(() =>
        db.exec(
          "INSERT INTO run (schedule_id, slot, attempt, trigger_kind, state, started_at) VALUES ('daily', '2026-12-20', 1.5, 'scheduled', 'running', '2026-12-20T07:00:00.000Z')",
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        db.exec(
          "INSERT INTO run (schedule_id, slot, attempt, trigger_kind, state, started_at) VALUES ('daily', '2026-12-20', 'abc', 'scheduled', 'running', '2026-12-20T07:00:00.000Z')",
        ),
      ).toThrow(/CHECK/);

      // account_flag.hidden float and text
      expect(() =>
        db.exec(
          `INSERT INTO account_flag (account_id, recorded_at, hidden) VALUES (${ids.acct1Id}, '2026-12-18T00:00:00.000Z', 0.5)`,
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        db.exec(
          `INSERT INTO account_flag (account_id, recorded_at, hidden) VALUES (${ids.acct1Id}, '2026-12-18T00:00:01.000Z', 'true')`,
        ),
      ).toThrow(/CHECK/);
    } finally {
      db.close();
    }
  });

  it("blocks UPDATE OR REPLACE NULL-default bypass via IS NOT guards on instrument, run, and account", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      // instrument.venue has DEFAULT '': UPDATE OR REPLACE SET venue = NULL must be caught by IS NOT
      expect(() => db.exec(`UPDATE OR REPLACE instrument SET venue = NULL WHERE id = ${ids.eqId}`)).toThrow(
        /instrument: only name is mutable/,
      );
      const eqAfter = db.prepare("SELECT venue FROM instrument WHERE id = ?").get(ids.eqId) as { venue: string };
      expect(eqAfter.venue).toBe("XNAS");

      // run.attempt has DEFAULT 1: insert attempt = 2 and try UPDATE OR REPLACE SET attempt = NULL
      const runAttempt2Id = Number(
        db
          .prepare(
            "INSERT INTO run (schedule_id, slot, attempt, trigger_kind, state, started_at) VALUES ('daily', '2026-12-17', 2, 'scheduled', 'running', '2026-12-17T07:05:00.000Z')",
          )
          .run().lastInsertRowid,
      );
      expect(() =>
        db.exec(
          `UPDATE OR REPLACE run SET state = 'succeeded', ended_at = '2026-12-17T07:06:00.000Z', attempt = NULL WHERE id = ${runAttempt2Id}`,
        ),
      ).toThrow(/run: only running -> succeeded\|failed\|abandoned allowed and identity is immutable/);
      const runAfter = db.prepare("SELECT attempt, state FROM run WHERE id = ?").get(runAttempt2Id) as {
        attempt: number;
        state: string;
      };
      expect(runAfter).toEqual({ attempt: 2, state: "running" });

      // account identity columns NULL bypass
      expect(() =>
        db.exec(`UPDATE OR REPLACE account SET connector_id = NULL, external_key = NULL WHERE id = ${ids.acct1Id}`),
      ).toThrow(/account: identity columns are immutable/);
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
      expect(() => db.prepare("UPDATE instrument SET symbol = 'MSFT' WHERE id = ?").run(ids.eqId)).toThrow(
        /instrument: only name is mutable/,
      );
      expect(() => db.prepare("UPDATE instrument SET currency = 'HKD' WHERE id = ?").run(ids.eqId)).toThrow(
        /instrument: only name is mutable/,
      );
      expect(() => db.prepare("UPDATE instrument SET venue = 'XNYS' WHERE id = ?").run(ids.eqId)).toThrow(
        /instrument: only name is mutable/,
      );
      expect(() => db.prepare("UPDATE instrument SET market = 'HK' WHERE id = ?").run(ids.eqId)).toThrow(
        /instrument: only name is mutable/,
      );
      expect(() => db.prepare("UPDATE instrument SET class = 'etf' WHERE id = ?").run(ids.eqId)).toThrow(
        /instrument: only name is mutable/,
      );

      // Deleting instrument fails
      expect(() => db.prepare("DELETE FROM instrument WHERE id = ?").run(ids.cashId)).toThrow(/instrument: delete forbidden/);

      // Cash instrument with explicit non-empty venue MUST fail CHECK
      expect(() =>
        db
          .prepare(
            "INSERT INTO instrument (class, symbol, venue, market, currency, name) VALUES ('cash', 'CNY', 'XSHG', 'CN', 'CNY', 'RMB Venue')",
          )
          .run(),
      ).toThrow(/CHECK/);

      // Duplicate cash CNY with default empty venue fails anti-replace trigger
      expect(() =>
        db
          .prepare("INSERT INTO instrument (class, symbol, market, currency, name) VALUES ('cash', 'CNY', 'CN', 'CNY', 'RMB')")
          .run(),
      ).toThrow(/instrument: duplicate \(class, symbol, venue\)/);
    } finally {
      db.close();
    }
  });

  it("enforces run and capture slot invariants (04 §8 C/N)", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      // Scheduled run missing schedule_id or slot fails CHECK
      expect(() =>
        db.exec(
          "INSERT INTO run (schedule_id, slot, attempt, trigger_kind, state, started_at) VALUES (NULL, '2026-12-21', 1, 'scheduled', 'running', '2026-12-21T07:00:00.000Z')",
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        db.exec(
          "INSERT INTO run (schedule_id, slot, attempt, trigger_kind, state, started_at) VALUES ('daily', NULL, 1, 'scheduled', 'running', '2026-12-21T07:00:00.000Z')",
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        db.exec(
          "INSERT INTO run (schedule_id, slot, attempt, trigger_kind, state, started_at) VALUES ('daily', NULL, 1, 'catch-up', 'running', '2026-12-21T07:00:00.000Z')",
        ),
      ).toThrow(/CHECK/);

      // Manual run with non-null schedule_id or slot fails CHECK
      expect(() =>
        db.exec(
          "INSERT INTO run (schedule_id, slot, attempt, trigger_kind, state, started_at) VALUES ('daily', NULL, 1, 'manual', 'running', '2026-12-21T07:00:00.000Z')",
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        db.exec(
          "INSERT INTO run (schedule_id, slot, attempt, trigger_kind, state, started_at) VALUES (NULL, '2026-12-21', 1, 'manual', 'running', '2026-12-21T07:00:00.000Z')",
        ),
      ).toThrow(/CHECK/);

      // Valid manual run (schedule_id = NULL, slot = NULL)
      const manualRunId = Number(
        db
          .prepare(
            "INSERT INTO run (schedule_id, slot, attempt, trigger_kind, state, started_at) VALUES (NULL, NULL, 1, 'manual', 'running', '2026-12-21T07:00:00.000Z')",
          )
          .run().lastInsertRowid,
      );

      // Capture linked to manual run with non-null slot fails trigger
      expect(() =>
        db.exec(
          `INSERT INTO capture (account_id, as_of, recorded_at, slot, origin_kind, run_id, status, line_count, waiver_count) VALUES (${ids.acct1Id}, '2026-12-21T07:01:00.000Z', '2026-12-21T07:01:00.000Z', '2026-12-21', 'run', ${manualRunId}, 'ok', 0, 0)`,
        ),
      ).toThrow(/capture\.slot must match run\.slot when run_id is set and be NULL otherwise/);

      // Capture linked to scheduled run with mismatched slot fails trigger
      expect(() =>
        db.exec(
          `INSERT INTO capture (account_id, as_of, recorded_at, slot, origin_kind, run_id, status, line_count, waiver_count) VALUES (${ids.acct2Id}, '2026-12-17T07:01:00.000Z', '2026-12-17T07:01:00.000Z', '2026-12-99', 'run', ${ids.run2Id}, 'ok', 0, 0)`,
        ),
      ).toThrow(/capture\.slot must match run\.slot when run_id is set and be NULL otherwise/);

      // Import capture with non-null slot fails trigger
      expect(() =>
        db.exec(
          `INSERT INTO capture (account_id, as_of, recorded_at, slot, origin_kind, draft_id, status, line_count, waiver_count) VALUES (${ids.acct2Id}, '2026-12-21T08:00:00.000Z', '2026-12-21T08:00:00.000Z', '2026-12-21', 'import', 'draft-slot-bad', 'ok', 0, 0)`,
        ),
      ).toThrow(/capture\.slot must match run\.slot when run_id is set and be NULL otherwise/);

      // Correction capture with non-null slot fails trigger
      expect(() =>
        db.exec(
          `INSERT INTO capture (account_id, as_of, recorded_at, slot, origin_kind, supersedes, status, line_count, waiver_count) VALUES (${ids.acct1Id}, '2026-12-16T07:00:05.000Z', '2026-12-21T08:00:00.000Z', '2026-12-16', 'correction', ${ids.capCorrId}, 'ok', 0, 0)`,
        ),
      ).toThrow(/capture\.slot must match run\.slot when run_id is set and be NULL otherwise/);

      // Valid manual run capture with slot = NULL succeeds
      const manualCapId = Number(
        db
          .prepare(
            "INSERT INTO capture (account_id, as_of, recorded_at, slot, origin_kind, run_id, status, line_count, waiver_count) VALUES (?, '2026-12-21T07:01:00.000Z', '2026-12-21T07:01:00.000Z', NULL, 'run', ?, 'ok', 0, 0)",
          )
          .run(ids.acct1Id, manualRunId).lastInsertRowid,
      );
      expect(manualCapId).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it("enforces account-scoped alias boundaries and prevents cross-account alias usage (04 §8-G)", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      // Account-scoped alias referencing non-existent account fails
      expect(() =>
        db
          .prepare("INSERT INTO alias (scope_kind, scope_ref, raw_key, raw_name) VALUES ('account', '999999', 'GHOST', 'Ghost')")
          .run(),
      ).toThrow(/alias: account scope_ref must reference an existing account/);

      // Non-canonical scope_ref (like 'manual-1' or leading zero) fails
      expect(() =>
        db
          .prepare("INSERT INTO alias (scope_kind, scope_ref, raw_key, raw_name) VALUES ('account', 'manual-1', 'BAD', 'Bad')")
          .run(),
      ).toThrow(/alias: account scope_ref must reference an existing account/);
      expect(() =>
        db
          .prepare("INSERT INTO alias (scope_kind, scope_ref, raw_key, raw_name) VALUES ('account', ?, 'ZERO', 'Zero')")
          .run(`0${ids.acct2Id}`),
      ).toThrow(/alias: account scope_ref must reference an existing account/);

      // Cross-account position_line: acct1 capture attempting to reference alias2Id (scoped to acct2) fails
      const acct1OpenCapId = Number(
        db
          .prepare(
            "INSERT INTO capture (account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count, waiver_count) VALUES (?, '2026-12-18T00:00:00.000Z', '2026-12-18T00:00:00.000Z', 'import', 'draft-cross-alias', 'ok', 1, 0)",
          )
          .run(ids.acct1Id).lastInsertRowid,
      );
      expect(() =>
        db
          .prepare("INSERT INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (?, 1, ?, 'spot', '1')")
          .run(acct1OpenCapId, ids.alias2Id),
      ).toThrow(/position_line: account-scoped alias cannot be used by another account/);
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
      ).toThrow(/price_point: currency mismatch with instrument/);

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
      ).toThrow(/price_point: currency mismatch with instrument/);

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
      ).toThrow(/run: only running -> succeeded\|failed\|abandoned allowed and identity is immutable/);

      // Terminal -> terminal transition succeeded -> failed fails
      expect(() =>
        db.prepare('UPDATE run SET state = \'failed\', error_json = \'{"code":"x","message":"y"}\' WHERE id = ?').run(ids.run1Id),
      ).toThrow(/run: only running -> succeeded\|failed\|abandoned allowed and identity is immutable/);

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
      ).toThrow(/run: only running -> succeeded\|failed\|abandoned allowed and identity is immutable/);

      // Deleting run fails
      expect(() => db.prepare("DELETE FROM run WHERE id = ?").run(ids.run1Id)).toThrow(/run: delete forbidden/);
    } finally {
      db.close();
    }
  });

  it("rejects invalid Instant formats/ranges and non-canonical Decimal text at SQL CHECK level", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      for (const badInstant of [
        "2026-12-17T07:00:00Z",
        "2026-12-17T07:00:00.000+08:00",
        "2026-12-17 07:00:00.000Z",
        "2026-13-01T00:00:00.000Z",
        "2026-00-01T00:00:00.000Z",
        "2026-01-32T00:00:00.000Z",
        "2026-01-00T00:00:00.000Z",
        "2026-01-01T24:00:00.000Z",
        "2026-01-01T00:60:00.000Z",
        "2026-01-01T00:00:60.000Z",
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

      // Non-canonical Decimal text rejected on position_line, price_point, corporate_action, fundamental_point
      for (const badDec of ["", " 10", "10 ", "abc", "1e5", "10.50", "-0", "00", ".", "-", "1.2.3"]) {
        expect(() =>
          db
            .prepare("INSERT INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (?, 2, ?, 'margin', ?)")
            .run(ids.unsealedCapId, ids.alias2Id, badDec),
        ).toThrow(/CHECK/);
        expect(() =>
          db
            .prepare(
              "INSERT INTO price_point (instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy) VALUES (?, '2026-12-18T21:00:00.000Z', 20, '2026-12-18T21:05:00.000Z', ?, 'USD')",
            )
            .run(ids.eqId, badDec),
        ).toThrow(/CHECK/);
        expect(() =>
          db
            .prepare(
              "INSERT INTO corporate_action (instrument_id, effective_date, recorded_at, kind, ratio_num, ratio_den, connector_id) VALUES (?, '2026-12-18', '2026-12-18T12:00:00.000Z', 'split', ?, '1', 20)",
            )
            .run(ids.eqId, badDec),
        ).toThrow(/CHECK/);
        expect(() =>
          db
            .prepare(
              "INSERT INTO fundamental_point (instrument_id, metric, period, period_end, as_of, connector_id, recorded_at, value, unit) VALUES (?, 'eps', 'FY2027', '2027-09-30T00:00:00.000Z', '2027-11-01T00:00:00.000Z', 20, '2027-11-02T00:00:00.000Z', ?, 'USD/share')",
            )
            .run(ids.eqId, badDec),
        ).toThrow(/CHECK/);
      }
    } finally {
      db.close();
    }
  });

  it("scopes purge_grant strictly to the granted account (including account-scoped alias & alias_binding) and rolls back atomically on abort", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      // Seed an account-scoped alias and binding on acct1 as well so we test BOTH acct1 & acct2 alias isolation
      const acct1AliasId = Number(
        db
          .prepare("INSERT INTO alias (scope_kind, scope_ref, raw_key, raw_name) VALUES ('account', ?, 'LOCAL-1', 'Local 1')")
          .run(String(ids.acct1Id)).lastInsertRowid,
      );
      db.prepare(
        "INSERT INTO alias_binding (alias_id, recorded_at, instrument_id, by_kind, by_connector_id) VALUES (?, '2026-12-16T07:05:00.000Z', ?, 'user', NULL)",
      ).run(acct1AliasId, ids.eqId);

      // Updating display metadata on account succeeds; mutating identity fails
      db.prepare("UPDATE account SET label = 'Broker 1 Renamed', masked_number = '****9999' WHERE id = ?").run(ids.acct1Id);
      expect(() => db.prepare("UPDATE account SET external_key = 'hacked' WHERE id = ?").run(ids.acct1Id)).toThrow(
        /account: identity columns are immutable/,
      );
      expect(() => db.prepare("DELETE FROM account WHERE id = ?").run(ids.acct1Id)).toThrow(
        /account: delete forbidden without purge_grant/,
      );

      // Transaction rollback test: purge_grant inserted inside a rolled-back transaction MUST vanish
      db.exec("BEGIN IMMEDIATE;");
      db.prepare("INSERT INTO purge_grant (account_id, granted_at) VALUES (?, ?)").run(ids.acct1Id, "2026-12-17T11:59:00.000Z");
      db.exec("ROLLBACK;");
      expect(db.prepare("SELECT COUNT(*) AS n FROM purge_grant WHERE account_id = ?").get(ids.acct1Id)).toEqual({ n: 0 });
      expect(() => db.prepare("DELETE FROM account WHERE id = ?").run(ids.acct1Id)).toThrow(
        /account: delete forbidden without purge_grant/,
      );
      expect(() => db.prepare("DELETE FROM alias WHERE id = ?").run(acct1AliasId)).toThrow(
        /alias: append-only, delete forbidden/,
      );
      expect(() => db.prepare("DELETE FROM alias_binding WHERE alias_id = ?").run(acct1AliasId)).toThrow(
        /alias_binding: append-only, delete forbidden/,
      );

      // Begin real purge transaction for acct1Id ONLY
      db.exec("BEGIN IMMEDIATE;");
      db.prepare("INSERT INTO purge_grant (account_id, granted_at) VALUES (?, ?)").run(ids.acct1Id, "2026-12-17T12:00:00.000Z");

      // Deleting ANY row belonging to acct2Id or shared aliases MUST STILL FAIL!
      expect(() => db.prepare("DELETE FROM capture_waiver WHERE capture_id = ?").run(ids.capImportId)).toThrow(
        /capture_waiver: append-only, delete forbidden without purge_grant/,
      );
      expect(() => db.prepare("DELETE FROM position_line WHERE capture_id = ?").run(ids.capImportId)).toThrow(
        /position_line: append-only, delete forbidden without purge_grant/,
      );
      expect(() => db.prepare("DELETE FROM capture WHERE id = ?").run(ids.capImportId)).toThrow(
        /capture: append-only, delete forbidden without purge_grant/,
      );
      expect(() => db.prepare("DELETE FROM account_flag WHERE account_id = ?").run(ids.acct2Id)).toThrow(
        /account_flag: append-only, delete forbidden without purge_grant/,
      );
      expect(() => db.prepare("DELETE FROM account_label_history WHERE account_id = ?").run(ids.acct2Id)).toThrow(
        /account_label_history: append-only, delete forbidden without purge_grant/,
      );
      expect(() => db.prepare("DELETE FROM account WHERE id = ?").run(ids.acct2Id)).toThrow(
        /account: delete forbidden without purge_grant/,
      );
      expect(() => db.prepare("DELETE FROM alias_binding WHERE alias_id = ?").run(ids.alias2Id)).toThrow(
        /alias_binding: append-only, delete forbidden/,
      );
      expect(() => db.prepare("DELETE FROM alias WHERE id = ?").run(ids.alias2Id)).toThrow(
        /alias: append-only, delete forbidden/,
      );
      // Shared (connector-scoped) alias & binding MUST NEVER be deletable even when purge_grant exists!
      expect(() => db.prepare("DELETE FROM alias_binding WHERE alias_id = ?").run(ids.alias1Id)).toThrow(
        /alias_binding: append-only, delete forbidden/,
      );
      expect(() => db.prepare("DELETE FROM alias WHERE id = ?").run(ids.alias1Id)).toThrow(
        /alias: append-only, delete forbidden/,
      );

      // Even with an active purge_grant on acct1, INSERT OR REPLACE on acct1 rows MUST remain forbidden!
      expect(() =>
        db.exec(
          `INSERT OR REPLACE INTO capture (id, account_id, as_of, recorded_at, origin_kind, draft_id, status, line_count, waiver_count) VALUES (${ids.cap1Id}, ${ids.acct1Id}, '2026-12-16T07:05:00.000Z', '2026-12-16T07:05:00.000Z', 'import', 'draft-purge-replace', 'ok', 0, 0)`,
        ),
      ).toThrow(/capture: primary key already exists/);
      expect(() =>
        db.exec(
          `INSERT OR REPLACE INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (${ids.cap1Id}, 1, ${ids.alias1Id}, 'default', '999')`,
        ),
      ).toThrow(/position_line: primary key already exists/);

      // Deleting ALL non-alias rows for acct1 succeeds, but deleting account BEFORE deleting its account-scoped aliases MUST FAIL!
      db.prepare("DELETE FROM capture_waiver WHERE capture_id IN (SELECT id FROM capture WHERE account_id = ?)").run(ids.acct1Id);
      db.prepare("DELETE FROM position_line WHERE capture_id IN (SELECT id FROM capture WHERE account_id = ?)").run(ids.acct1Id);
      db.prepare("DELETE FROM capture WHERE account_id = ?").run(ids.acct1Id);
      db.prepare("DELETE FROM account_flag WHERE account_id = ?").run(ids.acct1Id);
      db.prepare("DELETE FROM account_label_history WHERE account_id = ?").run(ids.acct1Id);
      expect(() => db.prepare("DELETE FROM account WHERE id = ?").run(ids.acct1Id)).toThrow(
        /account cannot be deleted while account-scoped aliases exist/,
      );

      // Only after clearing account-scoped alias_binding & alias does deleting account succeed
      db.prepare(
        "DELETE FROM alias_binding WHERE alias_id IN (SELECT id FROM alias WHERE scope_kind = 'account' AND scope_ref = ?)",
      ).run(String(ids.acct1Id));
      db.prepare("DELETE FROM alias WHERE scope_kind = 'account' AND scope_ref = ?").run(String(ids.acct1Id));
      db.prepare("DELETE FROM account WHERE id = ?").run(ids.acct1Id);
      db.prepare("INSERT INTO purge_log (purged_at, note) VALUES (?, ?)").run("2026-12-17T12:00:01.000Z", "account purged");
      db.exec("COMMIT;");

      // Verify acct1, its purge_grant, and its account-scoped alias/binding are gone; shared alias & acct2 intact
      expect(db.prepare("SELECT COUNT(*) AS n FROM account WHERE id = ?").get(ids.acct1Id)).toEqual({ n: 0 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM account_label_history WHERE account_id = ?").get(ids.acct1Id)).toEqual({
        n: 0,
      });
      expect(db.prepare("SELECT COUNT(*) AS n FROM account_label_history WHERE account_id = ?").get(ids.acct2Id)).toEqual({
        n: 1,
      });
      expect(db.prepare("SELECT COUNT(*) AS n FROM purge_grant WHERE account_id = ?").get(ids.acct1Id)).toEqual({ n: 0 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM capture WHERE account_id = ?").get(ids.acct1Id)).toEqual({ n: 0 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM alias WHERE id = ?").get(acct1AliasId)).toEqual({ n: 0 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM alias_binding WHERE alias_id = ?").get(acct1AliasId)).toEqual({ n: 0 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM alias WHERE id = ?").get(ids.alias1Id)).toEqual({ n: 1 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM alias WHERE id = ?").get(ids.alias2Id)).toEqual({ n: 1 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM account WHERE id = ?").get(ids.acct2Id)).toEqual({ n: 1 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM capture WHERE account_id = ?").get(ids.acct2Id)).toEqual({ n: 2 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM position_line WHERE capture_id = ?").get(ids.capImportId)).toEqual({ n: 1 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM capture_waiver WHERE capture_id = ?").get(ids.capImportId)).toEqual({ n: 1 });

      // Reusing the purged account ID must not inherit any old account-scoped aliases
      db.prepare(
        "INSERT INTO account (id, source_kind, label, created_at) VALUES (?, 'manual', 'Reused ID Account', '2026-12-17T12:05:00.000Z')",
      ).run(ids.acct1Id);
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM alias WHERE scope_kind = 'account' AND scope_ref = ?").get(String(ids.acct1Id)),
      ).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it("blocks defer_foreign_keys forward alias insert and enforces native SQLite calendar, NUL-byte, and masked_number CHECKs", async () => {
    const { db, ids } = await createSeededLedger();
    try {
      // Even under PRAGMA defer_foreign_keys = ON, inserting a position_line referencing a not-yet-inserted alias MUST fail immediately
      db.exec("BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON;");
      expect(() =>
        db.exec(
          `INSERT INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (${ids.unsealedCapId}, 2, 99999, 'margin', '5')`,
        ),
      ).toThrow(/position_line: account-scoped alias cannot be used by another account/);
      db.exec("ROLLBACK;");

      // Even with BOTH purge_grant AND PRAGMA defer_foreign_keys = ON, deleting an alias still referenced by position_line MUST fail immediately
      db.exec("BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON;");
      db.prepare("INSERT INTO purge_grant (account_id, granted_at) VALUES (?, ?)").run(ids.acct2Id, "2026-12-18T00:00:00.000Z");
      expect(() => db.prepare("DELETE FROM alias WHERE id = ?").run(ids.alias2Id)).toThrow(
        /alias cannot be deleted while referenced by position_line or alias_binding/,
      );
      db.exec("ROLLBACK;");

      // Invalid non-leap-year calendar date 2026-02-29 is rejected natively by SQLite; valid leap day 2024-02-29 is accepted
      expect(() =>
        db.exec("INSERT INTO account (source_kind, label, created_at) VALUES ('manual', 'Bad Leap', '2026-02-29T00:00:00.000Z')"),
      ).toThrow(/CHECK/);
      db.exec("INSERT INTO account (source_kind, label, created_at) VALUES ('manual', 'Good Leap', '2024-02-29T00:00:00.000Z')");

      // Embedded NUL bytes in Instant, Decimal, and masked_number are rejected natively by SQLite
      expect(() =>
        db
          .prepare("INSERT INTO account (source_kind, label, created_at) VALUES ('manual', 'NUL Instant', ?)")
          .run("2026-12-18T00:00:00.000Z\u0000extra"),
      ).toThrow(/CHECK/);
      expect(() =>
        db
          .prepare("INSERT INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (?, 2, ?, 'nul', ?)")
          .run(ids.unsealedCapId, ids.alias2Id, "10\u0000extra"),
      ).toThrow(/CHECK/);
      expect(() =>
        db
          .prepare(
            "INSERT INTO account (source_kind, label, masked_number, created_at) VALUES ('manual', 'NUL Mask', ?, '2026-12-18T00:00:00.000Z')",
          )
          .run("****1234\u00009999"),
      ).toThrow(/CHECK/);

      // Full separated account number is rejected natively by SQLite masked_number CHECK
      expect(() =>
        db.exec(
          "INSERT INTO account (source_kind, label, masked_number, created_at) VALUES ('manual', 'Full Acct', '1234-5678-9012', '2026-12-18T00:00:00.000Z')",
        ),
      ).toThrow(/CHECK/);

      // v2 triggers on price_fetch: NULL recorded_at, invalid recorded_at, and malformed got_instruments_json are rejected
      expect(() =>
        db
          .prepare("INSERT INTO price_fetch (connector_id, at, status, got) VALUES (20, '2026-12-18T07:00:00.000Z', 'ok', 1)")
          .run(),
      ).toThrow(/price_fetch\.recorded_at must be a non-null valid Instant/);
      expect(() =>
        db
          .prepare(
            "INSERT INTO price_fetch (connector_id, at, recorded_at, status, got) VALUES (20, '2026-12-18T07:00:00.000Z', 'bad-instant', 'ok', 1)",
          )
          .run(),
      ).toThrow(/price_fetch\.recorded_at must be a non-null valid Instant/);
      expect(() =>
        db
          .prepare(
            "INSERT INTO price_fetch (connector_id, at, recorded_at, status, got, got_instruments_json) VALUES (20, '2026-12-18T07:01:00.000Z', '2026-12-18T07:01:00.000Z', 'ok', 1, 'not-json')",
          )
          .run(),
      ).toThrow(/price_fetch\.got_instruments_json/);
      expect(() =>
        db
          .prepare(
            "INSERT INTO price_fetch (connector_id, at, recorded_at, status, error_json, got_instruments_json) VALUES (20, '2026-12-18T07:02:00.000Z', '2026-12-18T07:02:00.000Z', 'failed', '{\"code\":\"err\",\"message\":\"x\"}', '[1]')",
          )
          .run(),
      ).toThrow(/price_fetch\.got_instruments_json/);
    } finally {
      db.close();
    }
  });
});
