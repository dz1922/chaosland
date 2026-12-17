import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  asUsd,
  type Currency,
  compareDecimal,
  type Decimal,
  type Instant,
  parseCurrency,
  parseDecimal,
  parseInstant,
  subDecimal,
  sumDecimals,
} from "@chaosland/kernel";
import { afterEach, describe, expect, it } from "vitest";
import {
  benchmarkHotRead,
  type HotReadQuery,
  openLedgerReader,
  openLedgerWriter,
  type ViewKey,
  warmupLedgerReader,
} from "../src/index.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-v15-perf-"));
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

function formatIsoDate(baseMs: number, dayOffset: number): string {
  const d = new Date(baseMs + dayOffset * 86_400_000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Seeds a realistic full-year multi-market portfolio:
 * - 10 accounts (8 connector + 2 manual)
 * - 64 instruments (30 US, 15 HK, 10 CN, 6 CRYPTO + 3 cash currencies: USD, HKD, CNY)
 * - 365 calendar days => 3,650 captures, ~29,200 position_lines, ~23,360 price_points, plus corporate actions & price_fetches.
 * Uses direct batched prepared inserts inside one SQLite transaction so fixture build completes in < 1s.
 */
async function seedRealisticYearLedger(dbPath: string): Promise<{
  readonly dates: readonly string[];
  readonly accountCount: number;
  readonly instrumentCount: number;
}> {
  const writer = await openLedgerWriter(dbPath, {
    now: () => inst("2025-01-01T00:00:00.000Z"),
  });

  try {
    const { db } = writer;
    const baseMs = Date.UTC(2025, 0, 1);
    const totalDays = 365;
    const dates = Array.from({ length: totalDays }, (_, i) => formatIsoDate(baseMs, i));
    const createdAt = "2024-12-31T00:00:00.000Z";

    db.exec("BEGIN IMMEDIATE;");
    try {
      const stmtInst = db.prepare(
        "INSERT INTO instrument (class, symbol, venue, market, currency, name) VALUES (?, ?, ?, ?, ?, ?)",
      );
      const stmtInstHist = db.prepare("INSERT INTO instrument_name_history (instrument_id, recorded_at, name) VALUES (?, ?, ?)");
      const stmtAcc = db.prepare(
        "INSERT INTO account (source_kind, connector_id, external_key, label, institution, masked_number, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      const stmtAccHist = db.prepare("INSERT INTO account_label_history (account_id, recorded_at, label) VALUES (?, ?, ?)");
      const stmtAlias = db.prepare("INSERT INTO alias (scope_kind, scope_ref, raw_key, raw_name) VALUES (?, ?, ?, ?)");
      const stmtBind = db.prepare(
        "INSERT INTO alias_binding (alias_id, recorded_at, instrument_id, by_kind, by_connector_id) VALUES (?, ?, ?, ?, ?)",
      );
      const stmtRun = db.prepare(
        "INSERT INTO run (schedule_id, slot, attempt, trigger_kind, state, started_at, ended_at, boot_id, error_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const stmtCap = db.prepare(
        `INSERT INTO capture (
          account_id, as_of, recorded_at, slot, source_as_of,
          origin_kind, run_id, draft_id, supersedes,
          status, line_count, waiver_count, reported_total_amount, reported_total_ccy, missing_json, error_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const stmtLine = db.prepare(
        `INSERT INTO position_line (
          capture_id, line_no, alias_id, bucket, qty, available_qty,
          cost_amount, cost_ccy, rep_price_amount, rep_price_ccy, rep_value_amount, rep_value_ccy
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const stmtPrice = db.prepare(
        "INSERT INTO price_point (instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy) VALUES (?, ?, ?, ?, ?, ?)",
      );
      const stmtPriceFetch = db.prepare(
        "INSERT INTO price_fetch (run_id, connector_id, at, recorded_at, status, got, got_instruments_json, error_json, wanted_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const stmtCa = db.prepare(
        "INSERT INTO corporate_action (instrument_id, effective_date, recorded_at, kind, ratio_num, ratio_den, connector_id, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );

      // 1. Instruments: 3 cash + 61 investable = 64 instruments
      type InstInfo = { readonly id: number; readonly currency: string; readonly isCash: boolean; readonly basePrice: number };
      const instruments: InstInfo[] = [];

      const addInst = (cls: string, symbol: string, venue: string, market: string, currency: string, basePrice: number) => {
        const res = stmtInst.run(cls, symbol, venue, market, currency, `${symbol} Demo`);
        const id = Number(res.lastInsertRowid);
        stmtInstHist.run(id, "0000-01-01T00:00:00.000Z", `${symbol} Demo`);
        instruments.push({ id, currency, isCash: cls === "cash", basePrice });
        return id;
      };

      const usdCashId = addInst("cash", "USD", "", "OTHER", "USD", 1);
      const hkdCashId = addInst("cash", "HKD", "", "OTHER", "HKD", 0.1282);
      const cnyCashId = addInst("cash", "CNY", "", "OTHER", "CNY", 0.1385);

      const investableIds: number[] = [];
      for (let i = 1; i <= 30; i += 1) {
        investableIds.push(addInst("equity", `US${String(i).padStart(2, "0")}`, "NASDAQ", "US", "USD", 50 + i * 7));
      }
      for (let i = 1; i <= 15; i += 1) {
        investableIds.push(addInst("equity", `HK${String(i).padStart(2, "0")}.HK`, "HKEX", "HK", "HKD", 30 + i * 11));
      }
      for (let i = 1; i <= 10; i += 1) {
        investableIds.push(addInst("equity", `CN${String(i).padStart(2, "0")}.SS`, "SSE", "CN", "CNY", 20 + i * 13));
      }
      for (let i = 1; i <= 6; i += 1) {
        investableIds.push(addInst("crypto", `CR${String(i).padStart(2, "0")}`, "SPOT", "CRYPTO", "USD", 100 + i * 500));
      }

      // 2. 10 Accounts (8 connector + 2 manual)
      const accountIds: number[] = [];
      const accountIsManual: boolean[] = [];
      for (let a = 1; a <= 10; a += 1) {
        const isManual = a > 8;
        const label = `Perf Account ${String(a).padStart(2, "0")}`;
        const res = stmtAcc.run(
          isManual ? "manual" : "connector",
          isManual ? null : 100 + a,
          isManual ? null : `ext-acct-${a}`,
          label,
          `Demo Institution ${a}`,
          `****${String(1000 + a)}`,
          createdAt,
        );
        const accId = Number(res.lastInsertRowid);
        stmtAccHist.run(accId, createdAt, label);
        accountIds.push(accId);
        accountIsManual.push(isManual);
      }

      // 3. Aliases & bindings: each account holds 8 distinct positions (7 investable + 1 cash => 80 lines/day across 10 accounts, covering all 64 instruments)
      const accountAliases: number[][] = [];
      for (let aIdx = 0; aIdx < accountIds.length; aIdx += 1) {
        const accId = accountIds[aIdx] as number;
        const isManual = accountIsManual[aIdx] as boolean;
        const scopeKind = isManual ? "account" : "connector";
        const scopeRef = isManual ? String(accId) : String(101 + aIdx);
        const aliases: number[] = [];

        for (let slot = 0; slot < 7; slot += 1) {
          const instId = investableIds[(aIdx * 6 + slot) % investableIds.length] as number;
          const res = stmtAlias.run(scopeKind, scopeRef, `KEY_${aIdx}_${slot}`, `Asset ${instId}`);
          const aliasId = Number(res.lastInsertRowid);
          stmtBind.run(aliasId, createdAt, instId, "user", null);
          aliases.push(aliasId);
        }
        const cashInstId = aIdx % 3 === 0 ? usdCashId : aIdx % 3 === 1 ? hkdCashId : cnyCashId;
        const cashAliasRes = stmtAlias.run(scopeKind, scopeRef, `CASH_${aIdx}`, "Cash");
        const cashAliasId = Number(cashAliasRes.lastInsertRowid);
        stmtBind.run(cashAliasId, createdAt, cashInstId, "user", null);
        aliases.push(cashAliasId);

        accountAliases.push(aliases);
      }

      // 4. Add two corporate actions mid-year (2:1 split on US01 & 3:1 split on US02)
      const splitInst1 = investableIds[0] as number;
      const splitInst2 = investableIds[1] as number;
      stmtCa.run(splitInst1, "2025-07-01", "2025-07-01T06:00:00.000Z", "split", "2", "1", 201, "midyear 2:1 split");
      stmtCa.run(splitInst2, "2025-09-15", "2025-09-15T06:00:00.000Z", "split", "3", "1", 201, "midyear 3:1 split");

      // 5. Seed 365 days of runs, captures, position_lines, price_points, and price_fetches
      for (let d = 0; d < totalDays; d += 1) {
        const dayStr = dates[d] as string;
        const asOf = `${dayStr}T21:00:00.000Z`;

        const runRes = stmtRun.run("daily-close", dayStr, 1, "scheduled", "succeeded", asOf, asOf, "boot-perf", null);
        const runId = Number(runRes.lastInsertRowid);

        // Price points for every non-USD-cash instrument (63 instruments * 365 days = 22,995 rows)
        for (const info of instruments) {
          if (info.isCash && info.currency === "USD") continue;
          const drift = 1 + Math.sin((d + info.id) * 0.08) * 0.04 + d * 0.0002;
          let priceVal = info.basePrice * drift;
          if (info.id === splitInst1 && dayStr >= "2025-07-01") {
            priceVal /= 2;
          } else if (info.id === splitInst2 && dayStr >= "2025-09-15") {
            priceVal /= 3;
          }
          const amountStr = info.isCash ? priceVal.toFixed(6).replace(/\.?0+$/, "") : priceVal.toFixed(2).replace(/\.?0+$/, "");
          const priceCcy = info.isCash ? "USD" : info.currency;
          stmtPrice.run(info.id, asOf, 201, asOf, amountStr, priceCcy);
        }

        stmtPriceFetch.run(runId, 201, asOf, asOf, "ok", instruments.length - 1, null, null, null);

        // Captures & position lines for all 10 accounts => 3,650 captures, 29,200 position_lines
        for (let aIdx = 0; aIdx < accountIds.length; aIdx += 1) {
          const accId = accountIds[aIdx] as number;
          const isManual = accountIsManual[aIdx] as boolean;
          const aliases = accountAliases[aIdx] as number[];
          const capRes = stmtCap.run(
            accId,
            asOf,
            asOf,
            isManual ? null : dayStr,
            isManual ? null : asOf,
            isManual ? "import" : "run",
            isManual ? null : runId,
            isManual ? `draft-${accId}-${dayStr}` : null,
            null,
            "ok",
            aliases.length,
            0,
            null,
            null,
            null,
            null,
          );
          const captureId = Number(capRes.lastInsertRowid);
          for (let lineIdx = 0; lineIdx < aliases.length; lineIdx += 1) {
            const qty = lineIdx === aliases.length - 1 ? String(5000 + (d % 30) * 100) : String(10 + ((aIdx + lineIdx + d) % 25));
            stmtLine.run(
              captureId,
              lineIdx + 1,
              aliases[lineIdx] as number,
              "main",
              qty,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
            );
          }
        }
      }

      db.exec("COMMIT;");
    } catch (error) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw error;
    }

    return {
      dates,
      accountCount: 10,
      instrumentCount: 64,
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

describe("[V15] hot-read performance & reader warmup", () => {
  it("meets hot-read p95 < 100ms across 60+ date switches on a 10-account x 64-instrument x 365-day read-only ledger", {
    timeout: 30_000,
  }, async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "perf-year.db");
    const seeded = await seedRealisticYearLedger(dbPath);

    const reader = openLedgerReader(dbPath);
    try {
      // Verify scale meets V15 specification
      const captureCount = (reader.prepare("SELECT COUNT(*) AS c FROM capture").get() as { c: number }).c;
      const lineCount = (reader.prepare("SELECT COUNT(*) AS c FROM position_line").get() as { c: number }).c;
      const priceCount = (reader.prepare("SELECT COUNT(*) AS c FROM price_point").get() as { c: number }).c;
      expect(seeded.accountCount).toBeGreaterThanOrEqual(10);
      expect(seeded.instrumentCount).toBeGreaterThanOrEqual(60);
      expect(captureCount).toBe(3650);
      expect(lineCount).toBe(29_200);
      expect(priceCount).toBeGreaterThan(20_000);

      const warmup = warmupLedgerReader(reader);
      expect(warmup.tablesWarmed.length).toBeGreaterThanOrEqual(10);
      expect(warmup.warmupMs).toBeGreaterThanOrEqual(0);

      const policy = {
        staleRule: "market-calendar" as const,
        manualMaxAgeDays: 14,
        captureMaxAgeHours: 36,
        hidden: [] as number[],
        display: ccy("HKD"),
        dayTz: "UTC",
      };

      // Build 64 historical date switches spread across the year (each switch also runs adjacent-day diffHoldings)
      const queries: HotReadQuery[] = [];
      for (let i = 0; i < 64; i += 1) {
        const dayIndex = 5 + i * 5; // spans Jan through Nov across 365 days
        const date = seeded.dates[dayIndex] as string;
        const prevDate = seeded.dates[dayIndex - 1] as string;
        const viewKey: ViewKey = {
          cutoff: inst(`${date}T23:59:59.000Z`),
          knownAt: null,
          mode: "day",
          slot: date,
          policy,
        };
        const previousViewKey: ViewKey = {
          cutoff: inst(`${prevDate}T23:59:59.000Z`),
          knownAt: null,
          mode: "day",
          slot: prevDate,
          policy,
        };
        queries.push({ viewKey, previousViewKey });
      }

      // First measure pure single-day holdingsAt date switching (reusePreviousViewCache=true, no prev)
      const singleDayQueries: HotReadQuery[] = queries.map((q) => ({ viewKey: q.viewKey }));
      const singleBench = benchmarkHotRead(reader, singleDayQueries);

      // Also measure paired date switch + adjacent-day diffHoldings
      const pairedBench = benchmarkHotRead(reader, queries, { reusePreviousViewCache: false });

      console.log(
        `[V15 benchmark] single-day holdingsAt (n=${singleBench.sampleCount}): p50=${singleBench.p50Ms.toFixed(2)}ms p95=${singleBench.p95Ms.toFixed(2)}ms p99=${singleBench.p99Ms.toFixed(2)}ms max=${singleBench.maxMs.toFixed(2)}ms`,
      );
      console.log(
        `[V15 benchmark] paired holdingsAt+diff (n=${pairedBench.sampleCount}): p50=${pairedBench.p50Ms.toFixed(2)}ms p95=${pairedBench.p95Ms.toFixed(2)}ms p99=${pairedBench.p99Ms.toFixed(2)}ms max=${pairedBench.maxMs.toFixed(2)}ms`,
      );

      // Assert every sample returned real non-empty holdings, non-null display totals, non-empty diffs, and exact USD conservation
      for (const sample of pairedBench.results) {
        expect(sample.view.accounts).toHaveLength(10);
        expect(sample.view.positions.length).toBeGreaterThanOrEqual(70);
        expect(compareDecimal(sample.view.total.usd, asUsd(dec("0")))).toBeGreaterThan(0);
        expect(sample.view.total.display).not.toBeNull();

        const sumAccountUsd = sumDecimals(sample.view.accounts.map((a) => a.usd));
        expect(compareDecimal(sumAccountUsd, sample.view.total.usd)).toBe(0);

        expect(sample.diff).not.toBeNull();
        if (sample.diff) {
          expect(sample.diff.changes.length).toBeGreaterThan(0);
          expect(sample.diff.total.usdDelta).not.toBe("0");
          const sumChangeUsd = sumDecimals(sample.diff.changes.map((c) => c.usdEffect));
          const directDelta = subDecimal(sample.diff.total.afterUsd, sample.diff.total.beforeUsd);
          expect(compareDecimal(sumChangeUsd, sample.diff.total.usdDelta)).toBe(0);
          expect(compareDecimal(directDelta, sample.diff.total.usdDelta)).toBe(0);
        }
      }

      // Hard V15 performance SLA: hot-read p95 must be strictly under 100ms
      expect(singleBench.p95Ms).toBeLessThan(100);
      expect(pairedBench.p95Ms).toBeLessThan(100);
    } finally {
      reader.close();
    }
  });
});
