import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostCommandError, MAX_RESPONSE_FRAME_BYTES } from "@chaosland/host/protocol";
import { startHostServer } from "@chaosland/host/server";
import {
  addDecimal,
  asUntrusted,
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
import { createLedgerRepository, openLedgerReader, openLedgerWriter, warmupLedgerReader } from "@chaosland/ledger";
import { afterEach, describe, expect, it } from "vitest";
import { requestDesktopWriter, toFriendlyErrorMessage } from "../src/desktop-protocol.js";
import {
  collectAvailableDates,
  collectCaptureDates,
  createPortfolioReaderService,
  createPortfolioWriterService,
  ensureDemoLedgerSeeded,
  findForbiddenTechnicalTerms,
  recommendSnapshotSchedule,
} from "../src/portfolio-view.js";

function dec(v: string): Decimal {
  const r = parseDecimal(v);
  if (!r.ok) throw new Error(v);
  return r.value;
}

function ccy(v: string): Currency {
  const r = parseCurrency(v);
  if (!r.ok) throw new Error(v);
  return r.value;
}

function inst(v: string): Instant {
  const r = parseInstant(v);
  if (!r.ok) throw new Error(v);
  return r.value;
}

const tempDirs: string[] = [];

function makeTempDbPath(name = "ledger.db"): string {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-p3-test-"));
  tempDirs.push(dir);
  return join(dir, name);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("P3-a desktop portfolio reader/writer services", () => {
  it("Blocker 1: real ledger starts empty with zero auto-seeded data, and live sync never fabricates snapshots", async () => {
    const dbPath = makeTempDbPath("chaosland.db");
    const { db } = await openLedgerWriter(dbPath);

    const accCount = Number((db.prepare("SELECT COUNT(*) AS c FROM account").get() as { c: number }).c);
    const setCount = Number((db.prepare("SELECT COUNT(*) AS c FROM setting").get() as { c: number }).c);
    expect(accCount).toBe(0);
    expect(setCount).toBe(0);

    const reader = createPortfolioReaderService(db, { ledgerMode: "live", defaultTimeZone: "Asia/Shanghai" });
    const overview = reader.getPortfolioOverview();
    expect(overview.ledgerMode).toBe("live");
    expect(overview.isEmpty).toBe(true);
    expect(overview.groups).toHaveLength(0);
    expect(overview.dailyChanges.comparisonStatus).toBe("not_applicable");
    expect(overview.dailyChanges.sumMatchesTotal).toBe(false);
    expect(overview.dailyChanges.verificationBadge).toContain("不适用");

    const writer = createPortfolioWriterService(db, { ledgerMode: "live", defaultTimeZone: "Asia/Shanghai" });
    const syncRes = await writer.triggerSync();
    expect(syncRes.status).toBe("unconfigured");
    expect(syncRes.runId).toBeNull();
    expect(syncRes.isDemo).toBe(false);

    const runCount = Number((db.prepare("SELECT COUNT(*) AS c FROM run").get() as { c: number }).c);
    const capCount = Number((db.prepare("SELECT COUNT(*) AS c FROM capture").get() as { c: number }).c);
    expect(runCount).toBe(0);
    expect(capCount).toBe(0);
    db.close();
  });

  it("Blocker 2: partial unpriced holdings preserve valued amounts and never zero out valued assets", async () => {
    const dbPath = makeTempDbPath("partial-unpriced.db");
    const { db } = await openLedgerWriter(dbPath);
    const repo = createLedgerRepository(db);
    const t1 = inst("2026-06-18T12:00:00.000Z");

    const accA = repo.insertAccount({
      source: { kind: "connector", connectorId: 10, externalKey: "a" },
      label: "券商账户甲",
      createdAt: t1,
    });
    const accB = repo.insertAccount({
      source: { kind: "connector", connectorId: 10, externalKey: "b" },
      label: "券商账户乙",
      createdAt: t1,
    });

    const nvda = repo.insertInstrument(
      { class: "equity", symbol: "NVDA", venue: "NASDAQ", market: "US", currency: ccy("USD"), name: "英伟达" },
      t1,
    );
    const privateStock = repo.insertInstrument(
      { class: "equity", symbol: "PRIV", venue: "OTC", market: "US", currency: ccy("USD"), name: "未报价股票" },
      t1,
    );

    const aliasNvda = repo.insertAlias({
      scope: { kind: "connector", ref: "10" },
      rawKey: "NVDA",
      rawName: asUntrusted("NVIDIA"),
    });
    repo.insertAliasBinding({
      aliasId: aliasNvda.id,
      recordedAt: t1,
      instrumentId: nvda.id,
      by: { kind: "connector", connectorId: 10 },
    });

    const aliasPriv = repo.insertAlias({
      scope: { kind: "connector", ref: "10" },
      rawKey: "PRIV",
      rawName: asUntrusted("Private"),
    });
    repo.insertAliasBinding({
      aliasId: aliasPriv.id,
      recordedAt: t1,
      instrumentId: privateStock.id,
      by: { kind: "connector", connectorId: 10 },
    });

    // No price_point for NVDA or PRIV. Account A provides reportedValue=$10,000 for NVDA; Account B has NVDA with NO reportedValue (unpriced!) + PRIV unpriced.
    const run = repo.insertRun({
      scheduleId: "daily",
      slot: "2026-06-18",
      triggerKind: "scheduled",
      state: "running",
      startedAt: t1,
    });
    repo.insertCapture({
      accountId: accA.id,
      asOf: t1,
      sourceAsOf: t1,
      recordedAt: t1,
      slot: "2026-06-18",
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: [
          {
            aliasId: aliasNvda.id,
            bucket: "main",
            qty: dec("100"),
            reportedValue: { amount: dec("10000"), currency: ccy("USD") },
          },
        ],
      },
    });
    repo.insertCapture({
      accountId: accB.id,
      asOf: t1,
      recordedAt: t1,
      slot: "2026-06-18",
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: [
          { aliasId: aliasNvda.id, bucket: "main", qty: dec("50") },
          { aliasId: aliasPriv.id, bucket: "main", qty: dec("20") },
        ],
      },
    });
    repo.finishRun({ id: run.id, state: "succeeded", endedAt: t1 });

    const reader = createPortfolioReaderService(db, { ledgerMode: "live", defaultTimeZone: "UTC" });

    for (const groupBy of ["instrument", "market", "assetClass"] as const) {
      const ov = reader.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD", groupBy });
      expect(compareDecimal(dec(ov.summary.totalUsdDecimal), dec("10000"))).toBe(0);
      expect(ov.summary.totalDisplay).toBe("$10,000.00");
      expect(ov.summary.unpricedPositionCount).toBe(2);

      const allRows = ov.groups.flatMap((g) => g.rows);
      const nvdaRow = allRows.find((r) => r.symbol === "NVDA");
      const privRow = allRows.find((r) => r.symbol === "PRIV");

      // NVDA retains Account A's $10,000 valuation and flags Account B as unpriced!
      expect(nvdaRow).toBeDefined();
      expect(nvdaRow?.valueDisplay).toBe("$10,000.00");
      expect(nvdaRow?.valueDisplayDecimal).not.toBeNull();
      if (!nvdaRow || nvdaRow.valueDisplayDecimal === null) throw new Error("expected nvdaRow");
      expect(compareDecimal(dec(nvdaRow.valueDisplayDecimal), dec("10000"))).toBe(0);
      expect(nvdaRow.unpriced).toBe(false);
      expect(nvdaRow.hasUnpricedPositions).toBe(true);
      expect(nvdaRow.unpricedCount).toBe(1);

      // PRIV is completely unpriced, clearly distinguished from $0.00
      expect(privRow?.unpriced).toBe(true);
      expect(privRow?.valueDisplayDecimal).toBeNull();
      expect(privRow?.valueDisplay).toBe("暂无估值（未计入总额）");

      // Group subtotal retains $10,000.00 and flags unpriced items
      const usGroup = ov.groups[0];
      if (!usGroup) throw new Error("expected group");
      expect(usGroup.totalDisplay).toBe("$10,000.00");
      expect(usGroup.hasUnpricedPositions).toBe(true);
      expect(usGroup.unpricedCount).toBe(2);

      // Lineage explicitly marks Account B as unpriced (never ¥0.00 / $0.00)
      const lineage = reader.getPortfolioLineage({
        lineageKey: nvdaRow.valueLineageKey,
        date: "2026-06-18",
        displayCurrency: "USD",
        groupBy,
      });
      expect(lineage.accounts).toHaveLength(2);
      const entryB = lineage.accounts.find((a) => a.accountName === "券商账户乙");
      expect(entryB?.unpriced).toBe(true);
      expect(entryB?.valuedDisplay).toBe("暂无估值（未计入总额）");
    }

    db.close();
  });

  it("Blocker 3: missing previous-day FX never mislabels USD delta as CNY/HKD", async () => {
    const dbPath = makeTempDbPath("missing-fx.db");
    const { db } = await openLedgerWriter(dbPath);
    const repo = createLedgerRepository(db);
    const d1 = inst("2026-06-15T12:00:00.000Z");
    const d2 = inst("2026-06-16T12:00:00.000Z");

    const acc = repo.insertAccount({
      source: { kind: "connector", connectorId: 10, externalKey: "us" },
      label: "美股账户",
      createdAt: d1,
    });
    const aapl = repo.insertInstrument(
      { class: "equity", symbol: "AAPL", venue: "NASDAQ", market: "US", currency: ccy("USD"), name: "苹果公司" },
      d1,
    );
    const cnyCash = repo.insertInstrument(
      { class: "cash", symbol: "CNY", market: "CN", currency: ccy("CNY"), name: "人民币" },
      d1,
    );
    const alias = repo.insertAlias({ scope: { kind: "connector", ref: "10" }, rawKey: "AAPL", rawName: asUntrusted("AAPL") });
    repo.insertAliasBinding({
      aliasId: alias.id,
      recordedAt: d1,
      instrumentId: aapl.id,
      by: { kind: "connector", connectorId: 10 },
    });

    repo.insertPricePoint({
      instrumentId: aapl.id,
      asOf: d1,
      recordedAt: d1,
      connectorId: 11,
      price: { amount: dec("200"), currency: ccy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: aapl.id,
      asOf: d2,
      recordedAt: d2,
      connectorId: 11,
      price: { amount: dec("210"), currency: ccy("USD") },
    });
    // FX ONLY exists on d2, missing on d1!
    repo.insertPricePoint({
      instrumentId: cnyCash.id,
      asOf: d2,
      recordedAt: d2,
      connectorId: 11,
      price: { amount: dec("0.138"), currency: ccy("USD") },
    });

    for (const [slot, at] of [
      ["2026-06-15", d1],
      ["2026-06-16", d2],
    ] as const) {
      const run = repo.insertRun({ scheduleId: "daily", slot, triggerKind: "scheduled", state: "running", startedAt: at });
      repo.insertCapture({
        accountId: acc.id,
        asOf: at,
        recordedAt: at,
        slot,
        origin: { kind: "run", runId: run.id },
        outcome: { status: "ok", lines: [{ aliasId: alias.id, bucket: "main", qty: dec("10") }] },
      });
      repo.finishRun({ id: run.id, state: "succeeded", endedAt: at });
    }

    const reader = createPortfolioReaderService(db, { ledgerMode: "live", defaultTimeZone: "UTC" });
    const ov = reader.getPortfolioOverview({ date: "2026-06-16", displayCurrency: "CNY" });

    expect(ov.dailyChanges.comparisonStatus).toBe("fx_unavailable");
    expect(ov.dailyChanges.comparisonCurrency).toBe("USD");
    expect(ov.dailyChanges.sumMatchesTotal).toBe(false);
    expect(ov.dailyChanges.comparisonWarning).toContain("缺少对比日");
    expect(ov.dailyChanges.totalDeltaDisplay).toBe("+$100.00");
    expect(ov.dailyChanges.totalDeltaDisplay).not.toContain("¥");
    expect(ov.summary.dailyChangeDisplay).toBe("+$100.00");
    expect(ov.summary.dailyChangeCurrency).toBe("USD");
    for (const row of ov.dailyChanges.rows) {
      expect(row.deltaDisplay).not.toContain("¥");
    }

    db.close();
  });

  it("Important 1: V2 4-figure closure (prev, curr, delta, independent sum) across currencies & earliest date N/A", async () => {
    const dbPath = makeTempDbPath("demo-v2.db");
    const { db } = await openLedgerWriter(dbPath);
    ensureDemoLedgerSeeded(db);

    const reader = createPortfolioReaderService(db, { ledgerMode: "demo", defaultTimeZone: "Asia/Shanghai" });

    for (const currency of ["USD", "CNY", "HKD", "EUR", "JPY"] as const) {
      for (const date of ["2026-06-16", "2026-06-17", "2026-06-18"]) {
        const ov = reader.getPortfolioOverview({ date, displayCurrency: currency });
        const dc = ov.dailyChanges;
        expect(dc.comparisonStatus).toBe("ok");
        expect(dc.sumMatchesTotal).toBe(true);
        expect(dc.prevTotalDecimal).not.toBeNull();
        expect(dc.totalDeltaDisplayDecimal).not.toBeNull();
        expect(dc.sumDisplayDecimal).not.toBeNull();

        if (dc.prevTotalDecimal === null || dc.totalDeltaDisplayDecimal === null || dc.sumDisplayDecimal === null) {
          throw new Error("expected V2 totals");
        }
        const prev = dec(dc.prevTotalDecimal);
        const curr = dec(dc.currTotalDecimal);
        const delta = dec(dc.totalDeltaDisplayDecimal);
        const rowSum = sumDecimals(dc.rows.map((r) => dec(r.deltaDisplayDecimal)));

        expect(compareDecimal(subDecimal(curr, prev), delta)).toBe(0);
        expect(compareDecimal(rowSum, dec(dc.sumDisplayDecimal))).toBe(0);
        expect(compareDecimal(rowSum, delta)).toBe(0);
        expect(compareDecimal(addDecimal(prev, rowSum), curr)).toBe(0);
      }
    }

    // Earliest date has no previous day -> must show N/A, never "核对通过"
    const earliest = reader.getPortfolioOverview({ date: "2026-06-15", displayCurrency: "USD" });
    expect(earliest.dailyChanges.comparisonStatus).toBe("not_applicable");
    expect(earliest.dailyChanges.sumMatchesTotal).toBe(false);
    expect(earliest.dailyChanges.verificationBadge).toContain("不适用");
    expect(earliest.dailyChanges.verificationBadge).not.toContain("核对通过");

    db.close();
  });

  it("Important 2: on-demand lineage keeps V15-scale (10 accounts x 64 instruments) overview well under frame limit", async () => {
    const dbPath = makeTempDbPath("v15-scale.db");
    const { db } = await openLedgerWriter(dbPath);
    const repo = createLedgerRepository(db);
    const d1 = inst("2026-06-17T12:00:00.000Z");
    const d2 = inst("2026-06-18T12:00:00.000Z");

    const accountIds: number[] = [];
    for (let a = 1; a <= 10; a += 1) {
      const acc = repo.insertAccount({
        source: { kind: "connector", connectorId: 100, externalKey: `acc-${a}` },
        label: `大账本测试账户 ${a}`,
        createdAt: d1,
      });
      accountIds.push(acc.id);
    }

    const aliasIds: number[] = [];
    const markets = ["US", "HK", "CN", "CRYPTO"] as const;
    for (let i = 1; i <= 64; i += 1) {
      const mkt = markets[i % markets.length] ?? "US";
      const cls = mkt === "CRYPTO" ? "crypto" : "equity";
      const sym = `SYM${String(i).padStart(3, "0")}`;
      const instrument = repo.insertInstrument(
        { class: cls, symbol: sym, venue: "EX", market: mkt, currency: ccy("USD"), name: `测试标的 ${i}` },
        d1,
      );
      const alias = repo.insertAlias({ scope: { kind: "connector", ref: "100" }, rawKey: sym, rawName: asUntrusted(sym) });
      repo.insertAliasBinding({
        aliasId: alias.id,
        recordedAt: d1,
        instrumentId: instrument.id,
        by: { kind: "connector", connectorId: 100 },
      });
      aliasIds.push(alias.id);
      repo.insertPricePoint({
        instrumentId: instrument.id,
        asOf: d1,
        recordedAt: d1,
        connectorId: 101,
        price: { amount: dec(String(50 + i)), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: instrument.id,
        asOf: d2,
        recordedAt: d2,
        connectorId: 101,
        price: { amount: dec(String(51 + i)), currency: ccy("USD") },
      });
    }

    for (const [slot, at] of [
      ["2026-06-17", d1],
      ["2026-06-18", d2],
    ] as const) {
      const run = repo.insertRun({ scheduleId: "daily", slot, triggerKind: "scheduled", state: "running", startedAt: at });
      for (const accId of accountIds) {
        repo.insertCapture({
          accountId: accId,
          asOf: at,
          recordedAt: at,
          slot,
          origin: { kind: "run", runId: run.id },
          outcome: {
            status: "ok",
            lines: aliasIds.map((aliasId) => ({ aliasId, bucket: "main", qty: dec("10") })),
          },
        });
      }
      repo.finishRun({ id: run.id, state: "succeeded", endedAt: at });
    }

    const reader = createPortfolioReaderService(db, { ledgerMode: "live", defaultTimeZone: "UTC" });
    for (const groupBy of ["instrument", "account", "market", "assetClass"] as const) {
      const ov = reader.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD", groupBy });
      const payloadBytes = Buffer.byteLength(JSON.stringify({ id: 1, ok: true, result: ov }), "utf8");
      expect(payloadBytes).toBeLessThan(MAX_RESPONSE_FRAME_BYTES);
      // Verify no bulky inline lineage object exists on rows
      const firstRow = ov.groups[0]?.rows[0];
      expect(firstRow).toBeDefined();
      if (!firstRow) throw new Error("expected firstRow");
      expect("lineage" in (firstRow as Record<string, unknown>)).toBe(false);
      // Lazy targeted lineage fetch works
      const detail = reader.getPortfolioLineage({ lineageKey: firstRow.valueLineageKey, date: "2026-06-18", groupBy });
      expect(detail.accounts.length).toBeGreaterThan(0);
    }

    // Important I2 (V15): 12 consecutive hot switches across dates/currencies/groupings on 10 accounts × 64 instruments must stay < 100ms!
    // Warm up once, then run 12 consecutive hot switches.
    reader.getPortfolioOverview({ date: "2026-06-17", displayCurrency: "USD", groupBy: "instrument" });
    reader.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD", groupBy: "instrument" });
    const hotSwitchPlan: Array<{
      date: string;
      displayCurrency: "USD";
      groupBy: "instrument" | "account" | "market" | "assetClass";
    }> = [
      { date: "2026-06-18", displayCurrency: "USD", groupBy: "account" },
      { date: "2026-06-17", displayCurrency: "USD", groupBy: "instrument" },
      { date: "2026-06-18", displayCurrency: "USD", groupBy: "market" },
      { date: "2026-06-17", displayCurrency: "USD", groupBy: "assetClass" },
      { date: "2026-06-18", displayCurrency: "USD", groupBy: "instrument" },
      { date: "2026-06-17", displayCurrency: "USD", groupBy: "account" },
      { date: "2026-06-18", displayCurrency: "USD", groupBy: "assetClass" },
      { date: "2026-06-17", displayCurrency: "USD", groupBy: "market" },
      { date: "2026-06-18", displayCurrency: "USD", groupBy: "account" },
      { date: "2026-06-17", displayCurrency: "USD", groupBy: "instrument" },
      { date: "2026-06-18", displayCurrency: "USD", groupBy: "instrument" },
      { date: "2026-06-17", displayCurrency: "USD", groupBy: "account" },
    ];
    const switchTimings: number[] = [];
    for (const step of hotSwitchPlan) {
      const t0 = performance.now();
      const res = reader.getPortfolioOverview(step);
      const elapsed = performance.now() - t0;
      switchTimings.push(elapsed);
      expect(res.groups.length).toBeGreaterThan(0);
      expect(elapsed).toBeLessThan(100);
    }
    expect(switchTimings).toHaveLength(12);

    db.close();
  });

  it("Important 3: strict allowlist validation & atomic settings.update rollback on invalid fields", async () => {
    const dbPath = makeTempDbPath("validation.db");
    const { db } = await openLedgerWriter(dbPath);

    const reader = createPortfolioReaderService(db, { ledgerMode: "live", defaultTimeZone: "UTC" });
    const writer = createPortfolioWriterService(db, { ledgerMode: "live", defaultTimeZone: "UTC" });

    // Unknown field rejected
    expect(() => reader.getPortfolioOverview({ unexpectedKey: true })).toThrowError(HostCommandError);
    // Impossible calendar date rejected
    expect(() => reader.getPortfolioOverview({ date: "2026-02-30" })).toThrowError(HostCommandError);
    expect(() => reader.getPortfolioOverview({ date: 20260618 })).toThrowError(HostCommandError);
    // Unsupported currency & groupBy rejected
    expect(() => reader.getPortfolioOverview({ displayCurrency: "GBP" })).toThrowError(HostCommandError);
    expect(() => reader.getPortfolioOverview({ groupBy: "sector" })).toThrowError(HostCommandError);

    // Atomic settings.update: valid EUR + invalid 25:00 must NOT persist EUR!
    writer.updateSettings({ displayCurrency: "USD", dailySnapshotTime: "21:00" });
    expect(() => writer.updateSettings({ displayCurrency: "EUR", dailySnapshotTime: "25:00" })).toThrowError(HostCommandError);
    expect(() => writer.updateSettings({ displayCurrency: "EUR", extra: 1 })).toThrowError(HostCommandError);

    const afterFailed = reader.getSettings("UTC");
    expect(afterFailed.displayCurrency).toBe("USD");
    expect(afterFailed.dailySnapshotTime).toBe("21:00");

    // Valid update persists both atomically
    const updated = writer.updateSettings({ displayCurrency: "HKD", dailySnapshotTime: "06:30" }, "UTC");
    expect(updated.displayCurrency).toBe("HKD");
    expect(updated.dailySnapshotTime).toBe("06:30");

    db.close();
  });

  it("Important 4: manual/unslotted capture dates in local timezone & calendar-based snapshot recommendation (LA vs Shanghai)", async () => {
    const dbPath = makeTempDbPath("calendar.db");
    const { db } = await openLedgerWriter(dbPath);
    const repo = createLedgerRepository(db);

    // 2026-06-19T02:30:00.000Z is 2026-06-18 19:30 in America/Los_Angeles and 2026-06-19 10:30 in Asia/Shanghai!
    const manualAt = inst("2026-06-19T02:30:00.000Z");
    const acc = repo.insertAccount({ source: { kind: "manual" }, label: "手动美股记账", createdAt: manualAt });
    const aapl = repo.insertInstrument(
      { class: "equity", symbol: "AAPL", venue: "NASDAQ", market: "US", currency: ccy("USD"), name: "苹果公司" },
      manualAt,
    );
    const alias = repo.insertAlias({
      scope: { kind: "account", ref: String(acc.id) },
      rawKey: "AAPL",
      rawName: asUntrusted("Apple"),
    });
    repo.insertAliasBinding({ aliasId: alias.id, recordedAt: manualAt, instrumentId: aapl.id, by: { kind: "user" } });

    // Manual capture with NO slot and NO price_point (uses reportedValue with fresh sourceAsOf)
    repo.insertCapture({
      accountId: acc.id,
      asOf: manualAt,
      sourceAsOf: manualAt,
      recordedAt: manualAt,
      origin: { kind: "import", draftId: "draft-1" },
      outcome: {
        status: "ok",
        lines: [
          { aliasId: alias.id, bucket: "main", qty: dec("10"), reportedValue: { amount: dec("2100"), currency: ccy("USD") } },
        ],
      },
    });

    expect(collectAvailableDates(db, "America/Los_Angeles")).toEqual(["2026-06-18"]);
    expect(collectAvailableDates(db, "Asia/Shanghai")).toEqual(["2026-06-19"]);

    const laReader = createPortfolioReaderService(db, { ledgerMode: "live", defaultTimeZone: "America/Los_Angeles" });
    const ov = laReader.getPortfolioOverview({ date: "2026-06-18", timeZone: "America/Los_Angeles" });
    expect(ov.isEmpty).toBe(false);
    expect(ov.summary.totalDisplay).toBe("$2,100.00");

    // Calendar-based recommendation for US-only holdings on summer date 2026-06-18:
    // US closes 16:00 EDT = 13:00 PDT -> +30 min = 13:30 in Los Angeles (daytime close stays +30 min!)
    const laRec = recommendSnapshotSchedule(db, "America/Los_Angeles", "2026-06-18", manualAt);
    expect(laRec.recommendedTime).toBe("13:30");
    expect(laRec.markets).toEqual(["US"]);

    // Important I4: In Asia/Shanghai, US closes overnight (04:00 DST / 05:00 winter) and next open > 07:00 -> recommend 07:00!
    const shRecSummer = recommendSnapshotSchedule(db, "Asia/Shanghai", "2026-06-18", manualAt);
    expect(shRecSummer.recommendedTime).toBe("07:00");
    const shRecWinter = recommendSnapshotSchedule(db, "Asia/Shanghai", "2026-01-15", manualAt);
    expect(shRecWinter.recommendedTime).toBe("07:00");

    // Unsaved snapshot_time reports honest unsaved notice (never claims "已保存").
    const unsavedSettings = laReader.getSettings("Asia/Shanghai");
    expect(unsavedSettings.snapshotTimeSaved).toBe(false);
    expect(unsavedSettings.dailySnapshotTime).toBe("07:00");
    expect(unsavedSettings.scheduleNotice).toContain("当前使用默认推荐（尚未单独保存）");
    expect(unsavedSettings.scheduleNotice).not.toContain("已保存");

    const writer = createPortfolioWriterService(db, { ledgerMode: "live", defaultTimeZone: "Asia/Shanghai" });
    const savedSettings = writer.updateSettings({ dailySnapshotTime: "07:00" }, "Asia/Shanghai");
    expect(savedSettings.snapshotTimeSaved).toBe(true);
    expect(savedSettings.scheduleNotice).toContain("已保存");

    db.close();
  });

  it("Important 5: per-account lineage lists every account and distinguishes raw broker price from split-adjusted price", async () => {
    const dbPath = makeTempDbPath("split-lineage.db");
    const { db } = await openLedgerWriter(dbPath);
    const repo = createLedgerRepository(db);
    const d1 = inst("2026-06-15T20:00:00.000Z");
    const d2 = inst("2026-06-17T20:00:00.000Z");

    const acc1 = repo.insertAccount({ source: { kind: "manual" }, label: "美股手动主账户", createdAt: d1 });
    const acc2 = repo.insertAccount({
      source: { kind: "connector", connectorId: 10, externalKey: "a2" },
      label: "美股连接副账户",
      createdAt: d1,
    });
    const aapl = repo.insertInstrument(
      { class: "equity", symbol: "AAPL", venue: "NASDAQ", market: "US", currency: ccy("USD"), name: "苹果公司" },
      d1,
    );
    const alias1 = repo.insertAlias({
      scope: { kind: "account", ref: String(acc1.id) },
      rawKey: "AAPL",
      rawName: asUntrusted("AAPL"),
    });
    repo.insertAliasBinding({ aliasId: alias1.id, recordedAt: d1, instrumentId: aapl.id, by: { kind: "user" } });
    const alias2 = repo.insertAlias({ scope: { kind: "connector", ref: "10" }, rawKey: "AAPL", rawName: asUntrusted("AAPL") });
    repo.insertAliasBinding({
      aliasId: alias2.id,
      recordedAt: d1,
      instrumentId: aapl.id,
      by: { kind: "connector", connectorId: 10 },
    });

    // Pre-split market price $200 on 2026-06-15, then 2:1 split effective 2026-06-17 (no post-split quote yet -> price rebased!).
    repo.insertPricePoint({
      instrumentId: aapl.id,
      asOf: d1,
      recordedAt: d1,
      connectorId: 11,
      price: { amount: dec("200"), currency: ccy("USD") },
    });
    repo.insertCorporateAction({
      instrumentId: aapl.id,
      effectiveDate: "2026-06-17",
      recordedAt: d2,
      kind: "split",
      ratioNum: dec("2"),
      ratioDen: dec("1"),
      connectorId: 11,
    });
    // Manual account captured pre-split on 2026-06-15 (rawQty=10 -> carried forward across 2:1 split to adjustedQty=20)
    repo.insertCapture({
      accountId: acc1.id,
      asOf: d1,
      sourceAsOf: d1,
      recordedAt: d1,
      origin: { kind: "import", draftId: "split-1" },
      outcome: { status: "ok", lines: [{ aliasId: alias1.id, bucket: "main", qty: dec("10") }] },
    });
    // Connector account captured post-split on 2026-06-17 with broker-reported value ($1000 for 10 post-split shares)
    const run2 = repo.insertRun({
      scheduleId: "daily",
      slot: "2026-06-17",
      triggerKind: "scheduled",
      state: "running",
      startedAt: d2,
    });
    repo.insertCapture({
      accountId: acc2.id,
      asOf: d2,
      sourceAsOf: d2,
      recordedAt: d2,
      slot: "2026-06-17",
      origin: { kind: "run", runId: run2.id },
      outcome: {
        status: "ok",
        lines: [
          { aliasId: alias2.id, bucket: "main", qty: dec("10"), reportedValue: { amount: dec("1000"), currency: ccy("USD") } },
        ],
      },
    });
    repo.finishRun({ id: run2.id, state: "succeeded", endedAt: d2 });

    const reader = createPortfolioReaderService(db, { ledgerMode: "live", defaultTimeZone: "UTC" });
    const ov = reader.getPortfolioOverview({ date: "2026-06-17", displayCurrency: "USD", groupBy: "instrument" });
    const row = ov.groups[0]?.rows[0];
    if (!row) throw new Error("expected row");
    const detail = reader.getPortfolioLineage({ lineageKey: row.valueLineageKey, date: "2026-06-17", groupBy: "instrument" });

    expect(detail.accounts).toHaveLength(2);
    const entry1 = detail.accounts.find((a) => a.accountName === "美股手动主账户");
    if (!entry1) throw new Error("expected entry1");
    expect(entry1.rawQty).toBe("10");
    expect(entry1.adjustedQty).toBe("20");
    expect(entry1.splitNote).toContain("2:1");
    expect(entry1.rawUnitPriceLabel).toContain("拆股前行情原价");
    expect(entry1.rawUnitPrice).toBe("$200.00");
    expect(entry1.adjustedUnitPriceLabel).toContain("拆股比例折算后单价");
    expect(entry1.adjustedUnitPrice).toBe("$100.00");

    const entry2 = detail.accounts.find((a) => a.accountName === "美股连接副账户");
    if (!entry2) throw new Error("expected entry2");
    expect(entry2.rawUnitPriceLabel).toContain("券商原始单价");
    expect(entry2.rawUnitPrice).toBe("$100.00");

    db.close();
  });

  it("Important 6 & 7: reconciles stale running runs on startup, deduplicates concurrent demo sync, and serves via pure read-only handle", async () => {
    const dbPath = makeTempDbPath("reader-writer.db");
    const { db: writerDb } = await openLedgerWriter(dbPath);
    ensureDemoLedgerSeeded(writerDb);

    // Inject a leftover zombie state='running' run
    const repo = createLedgerRepository(writerDb);
    const staleRun = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: inst("2026-06-18T13:00:00.000Z") });

    // Writer startup reconciles stale running run to failed
    const writer = createPortfolioWriterService(writerDb, { ledgerMode: "demo", defaultTimeZone: "Asia/Shanghai" });
    const settledRow = writerDb.prepare("SELECT state, error_json FROM run WHERE id = ?").get(staleRun.id) as {
      state: string;
      error_json: string;
    };
    expect(settledRow.state).toBe("failed");
    expect(settledRow.error_json).toContain("上次同步因应用退出而中断");

    // Independent pure read-only handle (mode=ro + PRAGMA query_only=ON) serves all views
    const readerDb = openLedgerReader(dbPath);
    warmupLedgerReader(readerDb);
    const reader = createPortfolioReaderService(readerDb, { ledgerMode: "demo", defaultTimeZone: "Asia/Shanghai" });

    // Confirm readerDb truly rejects writes
    expect(() => readerDb.exec("INSERT INTO setting (key, value) VALUES ('x', 'y')")).toThrow();

    const ov = reader.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "CNY" });
    expect(ov.isEmpty).toBe(false);
    expect(ov.groups.length).toBeGreaterThan(0);
    const firstKey = ov.groups[0]?.rows[0]?.valueLineageKey;
    if (!firstKey) throw new Error("expected lineage key");
    const lineage = reader.getPortfolioLineage({
      lineageKey: firstKey,
      date: "2026-06-18",
      displayCurrency: "CNY",
    });
    expect(lineage.accounts.length).toBeGreaterThan(0);
    expect(reader.getSyncHistory().isSyncing).toBe(false);
    expect(reader.getSettings().ledgerMode).toBe("demo");

    // Concurrent demo sync calls deduplicate cleanly
    const [r1, r2] = await Promise.all([writer.triggerSync(), writer.triggerSync()]);
    expect(r1.isDemo).toBe(true);
    expect(r1.runId).toBe(r2.runId);
    expect(r1.reused || r2.reused).toBe(true);
    expect(r1.summary).toContain("演示同步");

    readerDb.close();
    writerDb.close();
  });

  it("Nit 1: friendly Chinese error mapping and zero forbidden developer jargon across views & index.html", async () => {
    expect(toFriendlyErrorMessage(new HostCommandError("invalid-date", "bad"))).toContain("有效日历日期");
    expect(toFriendlyErrorMessage(new HostCommandError("host-unavailable", "ECONNREFUSED"))).toContain("仍可查看历史");
    expect(toFriendlyErrorMessage(new Error("SQLITE_BUSY: database is locked"))).not.toContain("SQLITE");

    const dbPath = makeTempDbPath("jargon.db");
    const { db } = await openLedgerWriter(dbPath);
    ensureDemoLedgerSeeded(db);
    const reader = createPortfolioReaderService(db, { ledgerMode: "demo", defaultTimeZone: "Asia/Shanghai" });

    const ov = reader.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "CNY" });
    const firstKey = ov.groups[0]?.rows[0]?.valueLineageKey;
    if (!firstKey) throw new Error("expected lineage key");
    const lineage = reader.getPortfolioLineage({
      lineageKey: firstKey,
      date: "2026-06-18",
      displayCurrency: "CNY",
    });
    const syncHistory = reader.getSyncHistory();
    const settings = reader.getSettings("Asia/Shanghai");

    const htmlRaw = readFileSync(join(import.meta.dirname, "..", "static", "index.html"), "utf8");
    const visibleHtmlText = htmlRaw
      .replace(/<head[\s\S]*?<\/head>/i, "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<[^>]+>/g, " ");

    const userFacingTexts = [
      visibleHtmlText,
      ov.summary.completenessLabel,
      ov.summary.displayFxNote ?? "",
      ...ov.gaps.flatMap((g) => [g.tag, g.title, g.reason, g.suggestion]),
      ov.dailyChanges.verificationBadge,
      ov.dailyChanges.roundingNote,
      lineage.title,
      lineage.summary,
      lineage.pricingLabel,
      lineage.note ?? "",
      syncHistory.lastCompletedSummary,
      ...syncHistory.runs.map((r) => `${r.triggerLabel} ${r.statusLabel} ${r.summary}`),
      settings.recommendationReason,
      settings.scheduleNotice,
      settings.backupTitle,
      settings.backupNotice,
      settings.purgeNotice,
    ].join("\n");

    expect(findForbiddenTechnicalTerms(userFacingTexts)).toEqual([]);
    db.close();
  });

  it("Important I1: returns not_applicable when prior date only has an unrelated price_point and no position capture", async () => {
    const dbPath = makeTempDbPath("i1-price-only-prior-day.db");
    const { db } = await openLedgerWriter(dbPath);
    const repo = createLedgerRepository(db);

    const d16 = inst("2026-06-16T12:00:00.000Z");
    const d17 = inst("2026-06-17T12:00:00.000Z");
    const acc = repo.insertAccount({ source: { kind: "manual" }, label: "首日建账账户", createdAt: d16 });
    const aapl = repo.insertInstrument(
      { class: "equity", symbol: "AAPL", venue: "NASDAQ", market: "US", currency: ccy("USD"), name: "苹果公司" },
      d16,
    );
    const msft = repo.insertInstrument(
      { class: "equity", symbol: "MSFT", venue: "NASDAQ", market: "US", currency: ccy("USD"), name: "微软" },
      d16,
    );
    const aliasAapl = repo.insertAlias({
      scope: { kind: "account", ref: String(acc.id) },
      rawKey: "AAPL",
      rawName: asUntrusted("Apple"),
    });
    repo.insertAliasBinding({ aliasId: aliasAapl.id, recordedAt: d16, instrumentId: aapl.id, by: { kind: "user" } });

    // 16th ONLY has an unrelated price_point for MSFT, ZERO position captures!
    repo.insertPricePoint({
      instrumentId: msft.id,
      asOf: d16,
      recordedAt: d16,
      connectorId: 9003,
      price: { amount: dec("430"), currency: ccy("USD") },
    });

    // 17th has the very first position capture + price for AAPL
    repo.insertPricePoint({
      instrumentId: aapl.id,
      asOf: d17,
      recordedAt: d17,
      connectorId: 9003,
      price: { amount: dec("200"), currency: ccy("USD") },
    });
    repo.insertCapture({
      accountId: acc.id,
      asOf: d17,
      sourceAsOf: d17,
      recordedAt: d17,
      origin: { kind: "import", draftId: "first-cap" },
      outcome: { status: "ok", lines: [{ aliasId: aliasAapl.id, bucket: "main", qty: dec("10") }] },
    });

    expect(collectAvailableDates(db, "UTC")).toEqual(["2026-06-16", "2026-06-17"]);
    expect(collectCaptureDates(db, "UTC")).toEqual(["2026-06-17"]);

    const reader = createPortfolioReaderService(db, { ledgerMode: "live", defaultTimeZone: "UTC" });
    const ovDefault = reader.getPortfolioOverview({ date: "2026-06-17", displayCurrency: "USD" });
    expect(ovDefault.prevDate).toBeNull();
    expect(ovDefault.dailyChanges.comparisonStatus).toBe("not_applicable");
    expect(ovDefault.dailyChanges.sumMatchesTotal).toBe(false);
    expect(ovDefault.dailyChanges.verificationBadge).toContain("不适用");
    expect(ovDefault.dailyChanges.verificationBadge).not.toContain("核对通过");

    // Even when caller explicitly requests prevDate="2026-06-16", it has no position snapshot -> still not_applicable!
    const ovExplicit = reader.getPortfolioOverview({ date: "2026-06-17", prevDate: "2026-06-16", displayCurrency: "USD" });
    expect(ovExplicit.prevDate).toBeNull();
    expect(ovExplicit.dailyChanges.comparisonStatus).toBe("not_applicable");
    expect(ovExplicit.dailyChanges.sumMatchesTotal).toBe(false);
    expect(ovExplicit.dailyChanges.verificationBadge).not.toContain("核对通过");

    db.close();
  });

  it("Important I4: Asia/Shanghai holding US+HK+CN recommends 07:00 in both summer and winter", async () => {
    const dbPath = makeTempDbPath("i4-shanghai-us-hk-cn.db");
    const { db } = await openLedgerWriter(dbPath);
    ensureDemoLedgerSeeded(db);

    const refNow = inst("2026-06-18T12:00:00.000Z");
    const summerRec = recommendSnapshotSchedule(db, "Asia/Shanghai", "2026-06-18", refNow);
    expect(summerRec.recommendedTime).toBe("07:00");
    expect(summerRec.markets).toContain("US");
    expect(summerRec.markets).toContain("HK");
    expect(summerRec.markets).toContain("CN");

    const winterRec = recommendSnapshotSchedule(db, "Asia/Shanghai", "2026-01-15", refNow);
    expect(winterRec.recommendedTime).toBe("07:00");

    const reader = createPortfolioReaderService(db, { ledgerMode: "demo", defaultTimeZone: "Asia/Shanghai", now: () => refNow });
    const settings = reader.getSettings("Asia/Shanghai");
    expect(settings.snapshotTimeSaved).toBe(false);
    expect(settings.recommendedSnapshotTime).toBe("07:00");
    expect(settings.dailySnapshotTime).toBe("07:00");
    expect(settings.scheduleNotice).toContain("当前使用默认推荐（尚未单独保存）");
    expect(settings.scheduleNotice).not.toContain("已保存");

    db.close();
  });

  it("Important I5: lineage deduplicates accounts by accountId and merges multiple buckets (spot + funding) under one account", async () => {
    const dbPath = makeTempDbPath("i5-multi-bucket.db");
    const { db } = await openLedgerWriter(dbPath);
    const repo = createLedgerRepository(db);

    const at = inst("2026-06-18T12:00:00.000Z");
    const okx = repo.insertAccount({
      source: { kind: "connector", connectorId: 9002, externalKey: "okx-1" },
      label: "OKX 账户",
      createdAt: at,
    });
    const binance = repo.insertAccount({
      source: { kind: "connector", connectorId: 9002, externalKey: "binance-1" },
      label: "Binance 账户",
      createdAt: at,
    });
    const btc = repo.insertInstrument(
      { class: "crypto", symbol: "BTC", venue: "SPOT", market: "CRYPTO", currency: ccy("USD"), name: "比特币" },
      at,
    );
    const aliasBtc = repo.insertAlias({
      scope: { kind: "connector", ref: "9002" },
      rawKey: "BTC",
      rawName: asUntrusted("Bitcoin"),
    });
    repo.insertAliasBinding({
      aliasId: aliasBtc.id,
      recordedAt: at,
      instrumentId: btc.id,
      by: { kind: "connector", connectorId: 9002 },
    });
    repo.insertPricePoint({
      instrumentId: btc.id,
      asOf: at,
      recordedAt: at,
      connectorId: 9003,
      price: { amount: dec("70000"), currency: ccy("USD") },
    });

    const run = repo.insertRun({
      scheduleId: "daily",
      slot: "2026-06-18",
      triggerKind: "scheduled",
      state: "running",
      startedAt: at,
    });
    // OKX has TWO buckets (spot + funding) for BTC; Binance has ONE bucket (spot) -> 2 real accounts total, NOT 3!
    repo.insertCapture({
      accountId: okx.id,
      asOf: at,
      sourceAsOf: at,
      recordedAt: at,
      slot: "2026-06-18",
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: [
          { aliasId: aliasBtc.id, bucket: "spot", qty: dec("0.3") },
          { aliasId: aliasBtc.id, bucket: "funding", qty: dec("0.2") },
        ],
      },
    });
    repo.insertCapture({
      accountId: binance.id,
      asOf: at,
      sourceAsOf: at,
      recordedAt: at,
      slot: "2026-06-18",
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: [{ aliasId: aliasBtc.id, bucket: "spot", qty: dec("0.5") }],
      },
    });
    repo.finishRun({ id: run.id, state: "succeeded", endedAt: at });

    const reader = createPortfolioReaderService(db, { ledgerMode: "live", defaultTimeZone: "UTC" });
    const ov = reader.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD", groupBy: "instrument" });
    const btcRow = ov.groups[0]?.rows[0];
    if (!btcRow) throw new Error("expected btcRow");
    const detail = reader.getPortfolioLineage({ lineageKey: btcRow.valueLineageKey, date: "2026-06-18", groupBy: "instrument" });

    expect(detail.accounts).toHaveLength(2);
    expect(detail.summary).toContain("涉及 2 个账户");
    expect(detail.summary).not.toContain("3 个账户");
    expect(detail.breakdown.find((b) => b.label === "涉及账户数")?.value).toBe("2 个账户");

    const okxEntry = detail.accounts.find((a) => a.accountId === okx.id);
    if (!okxEntry) throw new Error("expected okxEntry");
    expect(okxEntry.adjustedQty).toBe("0.5");
    expect(okxEntry.valuedDisplay).toBe("$35,000.00");
    expect(okxEntry.buckets).toHaveLength(2);
    expect(okxEntry.buckets?.map((b) => b.bucket)).toEqual(["spot", "funding"]);

    db.close();
  });

  it("Important I6: 8 concurrent sync.trigger calls over a real Unix socket coalesce onto 1 runId (1 fresh + 7 reused)", async () => {
    const dbPath = makeTempDbPath("i6-unix-socket-sync.db");
    const dir = join(dbPath, "..");
    const socketPath = join(dir, "run", "host-sync-test.sock");
    const { db } = await openLedgerWriter(dbPath);
    ensureDemoLedgerSeeded(db);

    const authToken = "f".repeat(64);
    const writer = createPortfolioWriterService(db, { ledgerMode: "demo", defaultTimeZone: "Asia/Shanghai" });
    const runsBefore = (db.prepare("SELECT COUNT(*) AS c FROM run").get() as { c: number }).c;

    const server = await startHostServer(
      socketPath,
      {
        health: () => ({
          status: "ok",
          pid: process.pid,
          db: { journalMode: "wal", sqliteVersion: "test" },
          mcp: "detached",
        }),
        "sync.trigger": async () => await writer.triggerSync(),
      },
      { authToken },
    );

    try {
      const results = await Promise.all(
        Array.from({ length: 8 }, () => requestDesktopWriter(socketPath, "sync.trigger", { mode: "demo" }, 10_000, authToken)),
      );
      const uniqueRunIds = new Set(results.map((r) => r.runId));
      expect(uniqueRunIds.size).toBe(1);
      expect(results[0]?.runId).not.toBeNull();
      const freshCount = results.filter((r) => !r.reused).length;
      const reusedCount = results.filter((r) => r.reused).length;
      expect(freshCount).toBe(1);
      expect(reusedCount).toBe(7);

      const runsAfter = (db.prepare("SELECT COUNT(*) AS c FROM run").get() as { c: number }).c;
      expect(runsAfter).toBe(runsBefore + 1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });

  it("Nit N1: sync.history translates raw upstream run & account failure messages (including 持久化/SQLite jargon) into friendly Chinese", async () => {
    const dbPath = makeTempDbPath("n1-sync-error-translation.db");
    const { db } = await openLedgerWriter(dbPath);
    const repo = createLedgerRepository(db);
    const at = inst("2026-06-18T12:00:00.000Z");

    const acc1 = repo.insertAccount({
      source: { kind: "connector", connectorId: 9001, externalKey: "a1" },
      label: "测试券商甲",
      createdAt: at,
    });
    const acc2 = repo.insertAccount({
      source: { kind: "connector", connectorId: 9002, externalKey: "a2" },
      label: "测试平台乙",
      createdAt: at,
    });

    const run = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: at });
    repo.insertCapture({
      accountId: acc1.id,
      asOf: at,
      recordedAt: at,
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "failed",
        error: { code: "internal-error", message: "上游 SQLite 持久化句柄写入失败：ECONNRESET at /tmp/foo" },
      },
    });
    repo.insertCapture({
      accountId: acc2.id,
      asOf: at,
      recordedAt: at,
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "failed",
        error: { code: "auth-expired", message: "OAuth2 token expired during 持久化 sync IPC" },
      },
    });
    repo.finishRun({
      id: run.id,
      state: "failed",
      endedAt: at,
      error: { code: "timeout", message: "Upstream JSON-RPC 持久化 pipeline timed out on Unix socket" },
    });

    const reader = createPortfolioReaderService(db, { ledgerMode: "live", defaultTimeZone: "Asia/Shanghai" });
    const history = reader.getSyncHistory();
    const latestRun = history.runs[0];
    if (!latestRun) throw new Error("expected latestRun");

    expect(latestRun.summary).not.toContain("持久化");
    expect(latestRun.summary).not.toContain("JSON-RPC");
    expect(latestRun.summary).not.toContain("Unix socket");
    expect(latestRun.summary).toContain("超时");

    const src1 = latestRun.sources.find((s) => s.sourceName === "测试券商甲");
    const src2 = latestRun.sources.find((s) => s.sourceName === "测试平台乙");
    expect(src1?.reason).toBeTruthy();
    expect(src1?.reason).not.toContain("持久化");
    expect(src1?.reason).not.toContain("SQLite");
    expect(src1?.reason).not.toContain("ECONNRESET");
    expect(src2?.reason).toContain("授权已过期");
    expect(src2?.reason).not.toContain("持久化");
    expect(src2?.reason).not.toContain("IPC");

    const allHistoryText = [
      history.lastCompletedSummary,
      ...history.runs.flatMap((r) => [r.summary, ...r.sources.map((s) => `${s.reason ?? ""} ${s.suggestion ?? ""}`)]),
    ].join("\n");
    expect(findForbiddenTechnicalTerms(allHistoryText)).toEqual([]);

    db.close();
  });
});
