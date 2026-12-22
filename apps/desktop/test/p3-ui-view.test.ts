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
import { syncOutcomeFromRun } from "../src/connector-service.js";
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
    expect(ov.dailyChanges.comparisonWarning).toContain("每日变化按美元显示");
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
    expect(unsavedSettings.scheduleNotice).toContain("使用推荐时间");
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
    expect(toFriendlyErrorMessage(new HostCommandError("invalid-date", "bad"))).toContain("日期无效");
    expect(toFriendlyErrorMessage(new HostCommandError("host-unavailable", "ECONNREFUSED"))).toContain("仍可查看记录");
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
    expect(settings.scheduleNotice).toContain("使用推荐时间");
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
    expect(src1?.reason).toContain("无历史记录");
    expect(src1?.reason).not.toContain("已保留上次记录");
    expect(src1?.reason).not.toContain("持久化");
    expect(src1?.reason).not.toContain("SQLite");
    expect(src1?.reason).not.toContain("ECONNRESET");
    expect(src2?.reason).toContain("授权失效");
    expect(src2?.reason).not.toContain("持久化");
    expect(src2?.reason).not.toContain("IPC");

    const allHistoryText = [
      history.lastCompletedSummary,
      ...history.runs.flatMap((r) => [r.summary, ...r.sources.map((s) => `${s.reason ?? ""} ${s.suggestion ?? ""}`)]),
    ].join("\n");
    expect(findForbiddenTechnicalTerms(allHistoryText)).toEqual([]);

    db.close();
  });

  it("Important I2: 365-day x 10-account x 64-instrument cache hits across ticking nowIso, reuses holdingsAt for lineage, and invalidates on DB writes", async () => {
    const dbPath = makeTempDbPath("i2-365d-10x64-perf.db");
    const { db: writerDb } = await openLedgerWriter(dbPath);
    const repo = createLedgerRepository(writerDb);

    const baseDateMs = Date.parse("2025-06-19T12:00:00.000Z");
    const dayMs = 86_400_000;
    const daySlots: string[] = [];
    const dayInstants: Instant[] = [];
    for (let d = 0; d < 365; d += 1) {
      const iso = new Date(baseDateMs + d * dayMs).toISOString();
      dayInstants.push(inst(iso));
      daySlots.push(iso.slice(0, 10));
    }
    const firstInstant = dayInstants[0];
    if (!firstInstant) throw new Error("expected firstInstant");

    const accountIds: number[] = [];
    for (let a = 1; a <= 10; a += 1) {
      const acc = repo.insertAccount({
        source: { kind: "connector", connectorId: 200, externalKey: `perf-acc-${a}` },
        label: `性能测试账户 ${a}`,
        createdAt: firstInstant,
      });
      accountIds.push(acc.id);
    }

    const instIds: number[] = [];
    const aliasIds: number[] = [];
    const markets = ["US", "HK", "CN", "CRYPTO"] as const;
    for (let i = 1; i <= 64; i += 1) {
      const mkt = markets[i % markets.length] ?? "US";
      const cls = mkt === "CRYPTO" ? "crypto" : "equity";
      const sym = `P365_${String(i).padStart(2, "0")}`;
      const instrument = repo.insertInstrument(
        { class: cls, symbol: sym, venue: "EX", market: mkt, currency: ccy("USD"), name: `压测标的 ${i}` },
        firstInstant,
      );
      const alias = repo.insertAlias({ scope: { kind: "connector", ref: "200" }, rawKey: sym, rawName: asUntrusted(sym) });
      repo.insertAliasBinding({
        aliasId: alias.id,
        recordedAt: firstInstant,
        instrumentId: instrument.id,
        by: { kind: "connector", connectorId: 200 },
      });
      instIds.push(instrument.id);
      aliasIds.push(alias.id);
    }
    const cnyCash = repo.insertInstrument(
      { class: "cash", symbol: "CNY", market: "CN", currency: ccy("CNY"), name: "人民币" },
      firstInstant,
    );

    // Bulk-seed 365 days x 10 accounts x 64 positions + daily prices + daily FX inside one transaction.
    writerDb.exec("BEGIN IMMEDIATE");
    try {
      const stmtRun = writerDb.prepare(
        "INSERT INTO run (schedule_id, slot, trigger_kind, state, started_at, ended_at) VALUES ('daily', ?, 'scheduled', 'succeeded', ?, ?)",
      );
      const stmtCap = writerDb.prepare(
        "INSERT INTO capture (account_id, as_of, recorded_at, slot, source_as_of, origin_kind, run_id, status, line_count) VALUES (?, ?, ?, ?, ?, 'run', ?, 'ok', 64)",
      );
      const stmtLine = writerDb.prepare(
        "INSERT INTO position_line (capture_id, line_no, alias_id, bucket, qty) VALUES (?, ?, ?, 'main', '10')",
      );
      const stmtPrice = writerDb.prepare(
        "INSERT INTO price_point (instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy) VALUES (?, ?, 201, ?, ?, 'USD')",
      );

      for (let d = 0; d < 365; d += 1) {
        const slot = daySlots[d] ?? "";
        const at = dayInstants[d] ?? firstInstant;
        const runRes = stmtRun.run(slot, at, at);
        const runId = Number(runRes.lastInsertRowid);
        for (const accId of accountIds) {
          const capRes = stmtCap.run(accId, at, at, slot, at, runId);
          const capId = Number(capRes.lastInsertRowid);
          for (let lineNo = 0; lineNo < aliasIds.length; lineNo += 1) {
            stmtLine.run(capId, lineNo + 1, aliasIds[lineNo] ?? 1);
          }
        }
        for (let idx = 0; idx < instIds.length; idx += 1) {
          const price = String(dec((100 + idx + (d % 15) * 0.25).toFixed(2)));
          stmtPrice.run(instIds[idx] ?? 1, at, at, price);
        }
        const cnyRate = String(dec((0.1375 + (d % 7) * 0.0001).toFixed(6)));
        stmtPrice.run(cnyCash.id, at, at, cnyRate);
      }
      writerDb.exec("COMMIT");
    } catch (err) {
      writerDb.exec("ROLLBACK");
      throw err;
    }

    const readerDb = openLedgerReader(dbPath);
    warmupLedgerReader(readerDb);

    // Ticking wall clock that advances on every single call — simulates real millisecond-varying `nowInstant()`.
    let clockMs = Date.parse("2026-12-18T12:00:00.000Z");
    const tickingNow = (): Instant => {
      clockMs += 17;
      return inst(new Date(clockMs).toISOString());
    };
    const reader = createPortfolioReaderService(readerDb, {
      ledgerMode: "live",
      defaultTimeZone: "UTC",
      now: tickingNow,
    });

    const dLatest = daySlots[364] ?? "";
    const dPrev = daySlots[363] ?? "";
    const dMid = daySlots[180] ?? "";

    // Warm cache for 3 dates across USD and CNY.
    const warmLatestUsd = reader.getPortfolioOverview({ date: dLatest, displayCurrency: "USD", groupBy: "instrument" });
    reader.getPortfolioOverview({ date: dPrev, displayCurrency: "USD", groupBy: "instrument" });
    reader.getPortfolioOverview({ date: dMid, displayCurrency: "USD", groupBy: "instrument" });
    reader.getPortfolioOverview({ date: dLatest, displayCurrency: "CNY", groupBy: "instrument" });
    reader.getPortfolioOverview({ date: dPrev, displayCurrency: "CNY", groupBy: "instrument" });

    const hotPlan: Array<{
      date: string;
      displayCurrency: "USD" | "CNY";
      groupBy: "instrument" | "account" | "market" | "assetClass";
    }> = [
      { date: dLatest, displayCurrency: "USD", groupBy: "account" },
      { date: dPrev, displayCurrency: "USD", groupBy: "instrument" },
      { date: dLatest, displayCurrency: "CNY", groupBy: "market" },
      { date: dMid, displayCurrency: "USD", groupBy: "assetClass" },
      { date: dPrev, displayCurrency: "CNY", groupBy: "account" },
      { date: dLatest, displayCurrency: "USD", groupBy: "instrument" },
      { date: dPrev, displayCurrency: "USD", groupBy: "market" },
      { date: dLatest, displayCurrency: "CNY", groupBy: "account" },
      { date: dMid, displayCurrency: "USD", groupBy: "instrument" },
      { date: dPrev, displayCurrency: "CNY", groupBy: "assetClass" },
      { date: dLatest, displayCurrency: "USD", groupBy: "market" },
      { date: dPrev, displayCurrency: "USD", groupBy: "account" },
      { date: dLatest, displayCurrency: "CNY", groupBy: "instrument" },
      { date: dMid, displayCurrency: "USD", groupBy: "account" },
      { date: dPrev, displayCurrency: "CNY", groupBy: "market" },
      { date: dLatest, displayCurrency: "USD", groupBy: "assetClass" },
      { date: dPrev, displayCurrency: "USD", groupBy: "assetClass" },
      { date: dLatest, displayCurrency: "CNY", groupBy: "assetClass" },
      { date: dMid, displayCurrency: "USD", groupBy: "market" },
      { date: dLatest, displayCurrency: "USD", groupBy: "instrument" },
    ];

    const hotTimings: number[] = [];
    for (const step of hotPlan) {
      const t0 = performance.now();
      const res = reader.getPortfolioOverview(step);
      const elapsed = performance.now() - t0;
      hotTimings.push(elapsed);
      expect(res.groups.length).toBeGreaterThan(0);
    }

    const sortedHot = [...hotTimings].sort((a, b) => a - b);
    const p50Hot = sortedHot[Math.min(sortedHot.length - 1, Math.floor(sortedHot.length * 0.5))] ?? 0;
    const p95Hot = sortedHot[Math.min(sortedHot.length - 1, Math.ceil(sortedHot.length * 0.95) - 1)] ?? 0;
    const maxHot = sortedHot[sortedHot.length - 1] ?? 0;
    expect(p95Hot).toBeLessThan(100);
    expect(maxHot).toBeLessThan(100);

    // Targeted lineage reuses cached holdingsAt across ticking nowIso with zero full-table re-query.
    const sampleRow = warmLatestUsd.groups[0]?.rows[0];
    const sampleChange = warmLatestUsd.dailyChanges.rows[0];
    if (!sampleRow || !sampleChange) throw new Error("expected sample row and change");
    const lineageTimings: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const t0 = performance.now();
      const valDetail = reader.getPortfolioLineage({
        lineageKey: sampleRow.valueLineageKey,
        date: dLatest,
        displayCurrency: "USD",
        groupBy: "instrument",
      });
      const chgDetail = reader.getPortfolioLineage({
        lineageKey: sampleChange.lineageKey,
        date: dLatest,
        displayCurrency: "USD",
        groupBy: "instrument",
      });
      const elapsed = performance.now() - t0;
      lineageTimings.push(elapsed);
      expect(valDetail.accounts).toHaveLength(10);
      expect(chgDetail.breakdown.length).toBeGreaterThan(0);
      expect(elapsed).toBeLessThan(100);
    }
    const sortedLin = [...lineageTimings].sort((a, b) => a - b);
    const p95Lin = sortedLin[Math.min(sortedLin.length - 1, Math.ceil(sortedLin.length * 0.95) - 1)] ?? 0;
    const maxLin = sortedLin[sortedLin.length - 1] ?? 0;
    console.log(
      `[P3-UI benchmark] 365d x 10x64 hot-switch (n=${hotTimings.length}): p50=${p50Hot.toFixed(2)}ms p95=${p95Hot.toFixed(2)}ms max=${maxHot.toFixed(2)}ms | paired lineage (n=${lineageTimings.length}): p95=${p95Lin.toFixed(2)}ms max=${maxLin.toFixed(2)}ms`,
    );

    // Cross-connection write immediately invalidates reader cache via PRAGMA data_version!
    const totalBeforeWrite = warmLatestUsd.summary.totalUsdDecimal;
    const latestInstant = dayInstants[364] ?? firstInstant;
    const bumpedRecordedAt = inst("2026-06-19T00:00:00.000Z");
    repo.insertPricePoint({
      instrumentId: instIds[0] ?? 1,
      asOf: latestInstant,
      recordedAt: bumpedRecordedAt,
      connectorId: 201,
      price: { amount: dec("999.00"), currency: ccy("USD") },
    });
    const afterWrite = reader.getPortfolioOverview({ date: dLatest, displayCurrency: "USD", groupBy: "instrument" });
    expect(compareDecimal(dec(afterWrite.summary.totalUsdDecimal), dec(totalBeforeWrite))).toBeGreaterThan(0);

    readerDb.close();
    writerDb.close();
  }, 30_000);

  it("Important I5: explicit inst:/alias: lineageKey namespaces prevent collisions when instrument.id === alias.id === 1", async () => {
    const dbPath = makeTempDbPath("i5-inst-alias-namespace.db");
    const { db } = await openLedgerWriter(dbPath);
    const repo = createLedgerRepository(db);
    const at = inst("2026-06-18T12:00:00.000Z");

    const acc = repo.insertAccount({
      source: { kind: "connector", connectorId: 9001, externalKey: "ns-acc-1" },
      label: "命名空间隔离账户",
      createdAt: at,
    });

    // Insert unbound alias FIRST so unboundAlias.id === 1!
    const unboundAlias = repo.insertAlias({
      scope: { kind: "connector", ref: "9001" },
      rawKey: "UNKNOWN_TICKER_1",
      rawName: asUntrusted("Unknown Asset"),
    });
    expect(unboundAlias.id).toBe(1);

    // Insert bound instrument FIRST so boundInstrument.id === 1!
    const boundInstrument = repo.insertInstrument(
      { class: "equity", symbol: "AAPL", venue: "NASDAQ", market: "US", currency: ccy("USD"), name: "苹果公司" },
      at,
    );
    expect(boundInstrument.id).toBe(1);

    const boundAlias = repo.insertAlias({
      scope: { kind: "connector", ref: "9001" },
      rawKey: "AAPL",
      rawName: asUntrusted("Apple Inc."),
    });
    repo.insertAliasBinding({
      aliasId: boundAlias.id,
      recordedAt: at,
      instrumentId: boundInstrument.id,
      by: { kind: "connector", connectorId: 9001 },
    });

    const run = repo.insertRun({
      scheduleId: "daily",
      slot: "2026-06-18",
      triggerKind: "scheduled",
      state: "running",
      startedAt: at,
    });
    repo.insertCapture({
      accountId: acc.id,
      asOf: at,
      sourceAsOf: at,
      recordedAt: at,
      slot: "2026-06-18",
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: [
          {
            aliasId: boundAlias.id,
            bucket: "main",
            qty: dec("2"),
            reportedValue: { amount: dec("300"), currency: ccy("USD") },
          },
          {
            aliasId: unboundAlias.id,
            bucket: "main",
            qty: dec("5"),
          },
        ],
      },
    });
    repo.finishRun({ id: run.id, state: "succeeded", endedAt: at });

    const reader = createPortfolioReaderService(db, { ledgerMode: "live", defaultTimeZone: "UTC" });

    for (const groupBy of ["instrument", "account", "market", "assetClass"] as const) {
      const ov = reader.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD", groupBy });
      expect(ov.summary.totalDisplay).toBe("$300.00");

      const allRows = ov.groups.flatMap((g) => g.rows);
      expect(allRows).toHaveLength(2);

      const boundRow = allRows.find((r) => r.symbol === "AAPL");
      const unboundRow = allRows.find((r) => r.unpriced);
      if (!boundRow || !unboundRow) throw new Error(`expected bound and unbound rows for ${groupBy}`);

      const expectedBoundSuffix = groupBy === "account" ? `acc:${acc.id}:inst:1` : "inst:1";
      const expectedUnboundSuffix = groupBy === "account" ? `acc:${acc.id}:alias:1` : "alias:1";

      expect(boundRow.rowId).toBe(expectedBoundSuffix);
      expect(unboundRow.rowId).toBe(expectedUnboundSuffix);
      expect(boundRow.qtyLineageKey).toBe(`qty:${groupBy}:${expectedBoundSuffix}`);
      expect(boundRow.valueLineageKey).toBe(`val:${groupBy}:${expectedBoundSuffix}`);
      expect(unboundRow.qtyLineageKey).toBe(`qty:${groupBy}:${expectedUnboundSuffix}`);
      expect(unboundRow.valueLineageKey).toBe(`val:${groupBy}:${expectedUnboundSuffix}`);

      // Zero collision across all 4 lineage keys
      const keySet = new Set([
        boundRow.qtyLineageKey,
        boundRow.valueLineageKey,
        unboundRow.qtyLineageKey,
        unboundRow.valueLineageKey,
      ]);
      expect(keySet.size).toBe(4);

      // Clicking bound row lineage returns $300.00 for 苹果公司
      const boundLineage = reader.getPortfolioLineage({
        lineageKey: boundRow.valueLineageKey,
        date: "2026-06-18",
        displayCurrency: "USD",
        groupBy,
      });
      expect(boundLineage.title).toContain("苹果公司");
      expect(boundLineage.summary).toContain("$300.00");
      expect(boundLineage.accounts[0]?.unpriced).toBe(false);

      // Clicking unbound row lineage accurately returns unbound/unpriced info — NEVER $300.00!
      const unboundLineage = reader.getPortfolioLineage({
        lineageKey: unboundRow.valueLineageKey,
        date: "2026-06-18",
        displayCurrency: "USD",
        groupBy,
      });
      expect(unboundLineage.title).toContain("未归类标的");
      expect(unboundLineage.summary).toContain("暂无估值");
      expect(unboundLineage.summary).not.toContain("$300.00");
      expect(unboundLineage.accounts).toHaveLength(1);
      expect(unboundLineage.accounts[0]?.unpriced).toBe(true);
      expect(unboundLineage.accounts[0]?.valuedDisplay).toBe("暂无估值（未计入总额）");
      expect(unboundLineage.accounts[0]?.pricingLabel).toContain("标的尚未归类");
    }

    db.close();
  });

  it("Nit N1: brand-new account first-sync failure reports 无历史记录 while accounts with prior ok/partial snapshots report 已保留上次记录", async () => {
    const dbPath = makeTempDbPath("n1-prior-capture-check.db");
    const { db } = await openLedgerWriter(dbPath);
    const repo = createLedgerRepository(db);

    const t1 = inst("2026-06-16T12:00:00.000Z");
    const t2 = inst("2026-06-17T12:00:00.000Z");
    const t3 = inst("2026-06-18T12:00:00.000Z");

    const brandNewAcc = repo.insertAccount({
      source: { kind: "connector", connectorId: 9001, externalKey: "new-acc" },
      label: "全新首败账户",
      createdAt: t1,
    });
    const establishedAcc = repo.insertAccount({
      source: { kind: "connector", connectorId: 9001, externalKey: "est-acc" },
      label: "已有快照账户",
      createdAt: t1,
    });
    const partialAcc = repo.insertAccount({
      source: { kind: "connector", connectorId: 9001, externalKey: "partial-acc" },
      label: "部分快照账户",
      createdAt: t1,
    });

    const aapl = repo.insertInstrument(
      { class: "equity", symbol: "AAPL", venue: "NASDAQ", market: "US", currency: ccy("USD"), name: "苹果公司" },
      t1,
    );
    const alias = repo.insertAlias({ scope: { kind: "connector", ref: "9001" }, rawKey: "AAPL", rawName: asUntrusted("AAPL") });
    repo.insertAliasBinding({
      aliasId: alias.id,
      recordedAt: t1,
      instrumentId: aapl.id,
      by: { kind: "connector", connectorId: 9001 },
    });

    // Run 1 (t1): brandNewAcc fails on its very first sync; establishedAcc succeeds (`ok`); partialAcc is `partial`.
    const run1 = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: t1 });
    repo.insertCapture({
      accountId: brandNewAcc.id,
      asOf: t1,
      recordedAt: t1,
      origin: { kind: "run", runId: run1.id },
      outcome: { status: "failed", error: { code: "timeout", message: "raw timeout" } },
    });
    repo.insertCapture({
      accountId: establishedAcc.id,
      asOf: t1,
      recordedAt: t1,
      origin: { kind: "run", runId: run1.id },
      outcome: { status: "ok", lines: [{ aliasId: alias.id, bucket: "main", qty: dec("10") }] },
    });
    repo.insertCapture({
      accountId: partialAcc.id,
      asOf: t1,
      recordedAt: t1,
      origin: { kind: "run", runId: run1.id },
      outcome: {
        status: "partial",
        missing: [{ bucket: "margin", error: { code: "timeout", message: "margin timeout" } }],
        lines: [{ aliasId: alias.id, bucket: "main", qty: dec("5") }],
      },
    });
    repo.finishRun({ id: run1.id, state: "succeeded", endedAt: t1 });

    // Run 2 (t2): brandNewAcc succeeds (`ok`) for the first time; establishedAcc and partialAcc both fail.
    const run2 = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: t2 });
    repo.insertCapture({
      accountId: brandNewAcc.id,
      asOf: t2,
      recordedAt: t2,
      origin: { kind: "run", runId: run2.id },
      outcome: { status: "ok", lines: [{ aliasId: alias.id, bucket: "main", qty: dec("2") }] },
    });
    repo.insertCapture({
      accountId: establishedAcc.id,
      asOf: t2,
      recordedAt: t2,
      origin: { kind: "run", runId: run2.id },
      outcome: { status: "failed", error: { code: "timeout", message: "raw timeout" } },
    });
    repo.insertCapture({
      accountId: partialAcc.id,
      asOf: t2,
      recordedAt: t2,
      origin: { kind: "run", runId: run2.id },
      outcome: { status: "failed", error: { code: "invalid-response", message: "bad json" } },
    });
    repo.finishRun({ id: run2.id, state: "succeeded", endedAt: t2 });

    // Run 3 (t3): brandNewAcc fails AFTER having succeeded in Run 2 -> now it HAS a prior valid capture!
    const run3 = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: t3 });
    repo.insertCapture({
      accountId: brandNewAcc.id,
      asOf: t3,
      recordedAt: t3,
      origin: { kind: "run", runId: run3.id },
      outcome: { status: "failed", error: { code: "internal-error", message: "unexpected boom" } },
    });
    repo.finishRun({ id: run3.id, state: "succeeded", endedAt: t3 });

    const reader = createPortfolioReaderService(db, { ledgerMode: "live", defaultTimeZone: "Asia/Shanghai" });
    const history = reader.getSyncHistory();

    const r1View = history.runs.find((r) => r.runId === run1.id);
    const r2View = history.runs.find((r) => r.runId === run2.id);
    const r3View = history.runs.find((r) => r.runId === run3.id);
    if (!r1View || !r2View || !r3View) throw new Error("expected all 3 runs");

    // Run 1: brandNewAcc had NO prior valid capture -> must say 无历史记录 (NOT 已保留上次记录)!
    const r1New = r1View.sources.find((s) => s.sourceName === "全新首败账户");
    expect(r1New?.reason).toContain("无历史记录");
    expect(r1New?.reason).not.toContain("已保留上次记录");
    // Run 1: partialAcc also had NO prior valid capture -> suggestion must NOT claim 沿用上次有效记录!
    const r1Partial = r1View.sources.find((s) => s.sourceName === "部分快照账户");
    expect(r1Partial?.suggestion).toContain("无历史记录");
    expect(r1Partial?.suggestion).not.toContain("已自动沿用上次");

    // Run 2: establishedAcc (prior ok) & partialAcc (prior partial) BOTH had prior valid captures -> 已保留上次记录!
    const r2Est = r2View.sources.find((s) => s.sourceName === "已有快照账户");
    const r2Partial = r2View.sources.find((s) => s.sourceName === "部分快照账户");
    expect(r2Est?.reason).toContain("已保留上次记录");
    expect(r2Est?.reason).not.toContain("无历史记录");
    expect(r2Partial?.reason).toContain("已保留上次记录");
    expect(r2Partial?.reason).not.toContain("无历史记录");

    // Run 3: brandNewAcc now has Run 2's ok capture before it -> 已保留上次记录!
    const r3New = r3View.sources.find((s) => s.sourceName === "全新首败账户");
    expect(r3New?.reason).toContain("已保留上次记录");
    expect(r3New?.reason).not.toContain("无历史记录");

    // Verify auth-expired, rate-limited, and network-error branches ALSO distinguish prior valid capture vs none.
    const authOnlyAcc = repo.insertAccount({
      source: { kind: "connector", connectorId: 9001, externalKey: "auth-only-acc" },
      label: "授权首败账户",
      createdAt: t1,
    });
    const rateOnlyAcc = repo.insertAccount({
      source: { kind: "connector", connectorId: 9001, externalKey: "rate-only-acc" },
      label: "频繁首败账户",
      createdAt: t1,
    });
    const netOnlyAcc = repo.insertAccount({
      source: { kind: "connector", connectorId: 9001, externalKey: "net-only-acc" },
      label: "网络首败账户",
      createdAt: t1,
    });
    const run4 = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: inst("2026-06-19T12:00:00.000Z") });
    repo.insertCapture({
      accountId: authOnlyAcc.id,
      asOf: inst("2026-06-19T12:00:00.000Z"),
      recordedAt: inst("2026-06-19T12:00:00.000Z"),
      origin: { kind: "run", runId: run4.id },
      outcome: { status: "failed", error: { code: "auth-expired", message: "401" } },
    });
    repo.insertCapture({
      accountId: establishedAcc.id,
      asOf: inst("2026-06-19T12:00:00.000Z"),
      recordedAt: inst("2026-06-19T12:00:00.000Z"),
      origin: { kind: "run", runId: run4.id },
      outcome: { status: "failed", error: { code: "auth-expired", message: "401" } },
    });
    repo.insertCapture({
      accountId: rateOnlyAcc.id,
      asOf: inst("2026-06-19T12:00:00.000Z"),
      recordedAt: inst("2026-06-19T12:00:00.000Z"),
      origin: { kind: "run", runId: run4.id },
      outcome: { status: "failed", error: { code: "rate-limited", message: "429" } },
    });
    repo.insertCapture({
      accountId: partialAcc.id,
      asOf: inst("2026-06-19T12:00:00.000Z"),
      recordedAt: inst("2026-06-19T12:00:00.000Z"),
      origin: { kind: "run", runId: run4.id },
      outcome: { status: "failed", error: { code: "rate-limited", message: "429" } },
    });
    repo.insertCapture({
      accountId: netOnlyAcc.id,
      asOf: inst("2026-06-19T12:00:00.000Z"),
      recordedAt: inst("2026-06-19T12:00:00.000Z"),
      origin: { kind: "run", runId: run4.id },
      outcome: { status: "failed", error: { code: "network-error", message: "ECONNRESET" } },
    });
    repo.insertCapture({
      accountId: brandNewAcc.id,
      asOf: inst("2026-06-19T12:00:00.000Z"),
      recordedAt: inst("2026-06-19T12:00:00.000Z"),
      origin: { kind: "run", runId: run4.id },
      outcome: { status: "failed", error: { code: "network-error", message: "ECONNRESET" } },
    });
    repo.finishRun({ id: run4.id, state: "failed", endedAt: inst("2026-06-19T12:00:00.000Z") });

    const historyAfterRun4 = reader.getSyncHistory();
    const r4View = historyAfterRun4.runs.find((r) => r.runId === run4.id);
    if (!r4View) throw new Error("expected run4");

    const r4AuthNew = r4View.sources.find((s) => s.sourceName === "授权首败账户");
    expect(r4AuthNew?.reason).toContain("授权失效");
    expect(r4AuthNew?.reason).toContain("无历史记录");
    expect(r4AuthNew?.reason).not.toContain("已保留上次记录");

    const r4AuthEst = r4View.sources.find((s) => s.sourceName === "已有快照账户");
    expect(r4AuthEst?.reason).toContain("授权失效");
    expect(r4AuthEst?.reason).toContain("已保留上次记录");
    expect(r4AuthEst?.reason).not.toContain("无历史记录");

    const r4RateNew = r4View.sources.find((s) => s.sourceName === "频繁首败账户");
    expect(r4RateNew?.reason).toContain("请求太频繁");
    expect(r4RateNew?.reason).toContain("无历史记录");
    expect(r4RateNew?.reason).not.toContain("已保留上次记录");
    expect(r4RateNew?.reason).not.toContain("限流");

    const r4RateEst = r4View.sources.find((s) => s.sourceName === "部分快照账户");
    expect(r4RateEst?.reason).toContain("请求太频繁");
    expect(r4RateEst?.reason).toContain("已保留上次记录");
    expect(r4RateEst?.reason).not.toContain("无历史记录");
    expect(r4RateEst?.reason).not.toContain("限流");

    const r4NetNew = r4View.sources.find((s) => s.sourceName === "网络首败账户");
    expect(r4NetNew?.reason).toContain("网络不稳定");
    expect(r4NetNew?.reason).toContain("无历史记录");
    expect(r4NetNew?.reason).not.toContain("已保留上次记录");

    const r4NetEst = r4View.sources.find((s) => s.sourceName === "全新首败账户");
    expect(r4NetEst?.reason).toContain("网络不稳定");
    expect(r4NetEst?.reason).toContain("已保留上次记录");
    expect(r4NetEst?.reason).not.toContain("无历史记录");

    const allText = historyAfterRun4.runs
      .flatMap((r) => [r.summary, ...r.sources.map((s) => `${s.reason ?? ""} ${s.suggestion ?? ""}`)])
      .join("\n");
    expect(allText).not.toContain("限流");
    expect(findForbiddenTechnicalTerms(allText)).toEqual([]);

    // Verify persistable SafeError codes (`http-429`, `connector-rate-limited`, `connector-http-429`,
    // `connector-timeout`, `connector-auth-failed`, `http-401`, `auth-error`) map accurately for both
    // run summary and source failure reasons.
    const http429Acc = repo.insertAccount({
      source: { kind: "connector", connectorId: 9001, externalKey: "n1-http-429" },
      label: "HTTP429账户",
      createdAt: t1,
    });
    const connRateAcc = repo.insertAccount({
      source: { kind: "connector", connectorId: 9001, externalKey: "n1-conn-rate" },
      label: "连接器频繁账户",
      createdAt: t1,
    });
    const connTimeoutAcc = repo.insertAccount({
      source: { kind: "connector", connectorId: 9001, externalKey: "n1-conn-timeout" },
      label: "连接器超时账户",
      createdAt: t1,
    });
    const connAuthAcc = repo.insertAccount({
      source: { kind: "connector", connectorId: 9001, externalKey: "n1-conn-auth" },
      label: "连接器授权账户",
      createdAt: t1,
    });

    const run5 = repo.insertRun({
      triggerKind: "manual",
      state: "running",
      startedAt: inst("2026-06-20T12:00:00.000Z"),
    });
    repo.insertCapture({
      accountId: http429Acc.id,
      asOf: inst("2026-06-20T12:00:00.000Z"),
      recordedAt: inst("2026-06-20T12:00:00.000Z"),
      origin: { kind: "run", runId: run5.id },
      outcome: { status: "failed", error: { code: "http-429", message: "HTTP 429 Too Many Requests" } },
    });
    repo.insertCapture({
      accountId: connRateAcc.id,
      asOf: inst("2026-06-20T12:00:00.000Z"),
      recordedAt: inst("2026-06-20T12:00:00.000Z"),
      origin: { kind: "run", runId: run5.id },
      outcome: { status: "failed", error: { code: "connector-rate-limited", message: "connector throttled" } },
    });
    repo.insertCapture({
      accountId: connTimeoutAcc.id,
      asOf: inst("2026-06-20T12:00:00.000Z"),
      recordedAt: inst("2026-06-20T12:00:00.000Z"),
      origin: { kind: "run", runId: run5.id },
      outcome: { status: "failed", error: { code: "connector-timeout", message: "upstream timed out" } },
    });
    repo.insertCapture({
      accountId: connAuthAcc.id,
      asOf: inst("2026-06-20T12:00:00.000Z"),
      recordedAt: inst("2026-06-20T12:00:00.000Z"),
      origin: { kind: "run", runId: run5.id },
      outcome: { status: "failed", error: { code: "connector-auth-failed", message: "invalid api key" } },
    });
    repo.finishRun({
      id: run5.id,
      state: "failed",
      endedAt: inst("2026-06-20T12:00:00.000Z"),
      error: { code: "http-429", message: "HTTP 429 Too Many Requests" },
    });

    const run6 = repo.insertRun({
      triggerKind: "manual",
      state: "running",
      startedAt: inst("2026-06-20T12:05:00.000Z"),
    });
    repo.insertCapture({
      accountId: establishedAcc.id,
      asOf: inst("2026-06-20T12:05:00.000Z"),
      recordedAt: inst("2026-06-20T12:05:00.000Z"),
      origin: { kind: "run", runId: run6.id },
      outcome: { status: "failed", error: { code: "connector-http-429", message: "429 from broker" } },
    });
    repo.finishRun({
      id: run6.id,
      state: "failed",
      endedAt: inst("2026-06-20T12:05:00.000Z"),
      error: { code: "connector-rate-limited", message: "connector rate limited" },
    });

    const historyAfterRun6 = reader.getSyncHistory();
    const r5View = historyAfterRun6.runs.find((r) => r.runId === run5.id);
    const r6View = historyAfterRun6.runs.find((r) => r.runId === run6.id);
    if (!r5View || !r6View) throw new Error("expected run5 and run6");

    expect(r5View.summary).toBe("请求太频繁，稍后再试。");
    expect(r6View.summary).toBe("请求太频繁，稍后再试。");
    expect(r5View.sources.find((s) => s.sourceName === "HTTP429账户")?.reason).toBe("请求太频繁，无历史记录，稍后再试。");
    expect(r5View.sources.find((s) => s.sourceName === "连接器频繁账户")?.reason).toBe("请求太频繁，无历史记录，稍后再试。");
    expect(r5View.sources.find((s) => s.sourceName === "连接器超时账户")?.reason).toBe("连接超时，无历史记录，稍后重试。");
    expect(r5View.sources.find((s) => s.sourceName === "连接器授权账户")?.reason).toBe("授权失效，无历史记录，请重新授权。");
    expect(r6View.sources.find((s) => s.sourceName === "已有快照账户")?.reason).toBe("请求太频繁，已保留上次记录，稍后再试。");

    const allText2 = historyAfterRun6.runs
      .flatMap((r) => [r.summary, ...r.sources.map((s) => `${s.reason ?? ""} ${s.suggestion ?? ""}`)])
      .join("\n");
    expect(allText2).not.toContain("限流");
    expect(findForbiddenTechnicalTerms(allText2)).toEqual([]);

    db.close();
  });

  it("demo ledger has no false stale-price gaps on healthy days across UTC, Americas, and Asia-Pacific timezones", async () => {
    const { db } = await openLedgerWriter(makeTempDbPath("demo-tz.db"));
    ensureDemoLedgerSeeded(db);

    for (const tz of [
      "America/Los_Angeles",
      "America/New_York",
      "UTC",
      "Europe/London",
      "Asia/Shanghai",
      "Asia/Tokyo",
      "Australia/Sydney",
    ]) {
      expect(collectAvailableDates(db, tz)).toEqual(["2026-06-15", "2026-06-16", "2026-06-17", "2026-06-18"]);
      const reader = createPortfolioReaderService(db, { ledgerMode: "demo", defaultTimeZone: tz });
      for (const date of ["2026-06-15", "2026-06-16", "2026-06-17"]) {
        expect(reader.getPortfolioOverview({ date }).gaps).toEqual([]);
      }
      const d4Gaps = reader.getPortfolioOverview({ date: "2026-06-18" }).gaps;
      expect(d4Gaps.some((g) => g.tag === "同步失败")).toBe(true);
      expect(d4Gaps.some((g) => g.tag === "行情偏旧")).toBe(false);
    }

    db.close();
  });

  it("[R3 F1 + F5] backdated screenshot import and connector sync after daily snapshot time stay visible and hide raw connector IDs", async () => {
    const dbPath = makeTempDbPath("r3-f1-f5.db");
    const { db } = await openLedgerWriter(dbPath);
    const repo = createLedgerRepository(db);

    // Scenario A: backdated screenshot import where capture.as_of (11:50 +08:00) < account.created_at (12:00 +08:00),
    // both after the 07:00 Asia/Shanghai daily snapshot time.
    const asOfShot = inst("2026-06-18T03:50:00.000Z");
    const createdShot = inst("2026-06-18T04:00:00.000Z");
    const shotAcc = repo.insertAccount({
      source: { kind: "manual" },
      label: "招商证券截图账户",
      institution: "招商证券",
      createdAt: createdShot,
    });
    const aapl = repo.insertInstrument(
      { class: "equity", symbol: "AAPL", venue: "NASDAQ", market: "US", currency: ccy("USD"), name: "苹果公司" },
      asOfShot,
    );
    const shotAlias = repo.insertAlias({
      scope: { kind: "account", ref: String(shotAcc.id) },
      rawKey: "AAPL",
      rawName: asUntrusted("Apple"),
    });
    repo.insertAliasBinding({ aliasId: shotAlias.id, recordedAt: createdShot, instrumentId: aapl.id, by: { kind: "user" } });
    repo.insertCapture({
      accountId: shotAcc.id,
      asOf: asOfShot,
      sourceAsOf: asOfShot,
      recordedAt: createdShot,
      origin: { kind: "import", draftId: "shot-r3-f1" },
      outcome: {
        status: "ok",
        lines: [
          {
            aliasId: shotAlias.id,
            bucket: "main",
            qty: dec("10"),
            reportedValue: { amount: dec("2500"), currency: ccy("USD") },
          },
        ],
      },
    });

    // Scenario B: first live sync with custom connectorId=100 where account.created_at is 3ms after capture.as_of.
    const asOfSync = inst("2026-06-18T04:05:00.000Z");
    const createdSync = inst("2026-06-18T04:05:00.003Z");
    const syncAcc = repo.insertAccount({
      source: { kind: "connector", connectorId: 100, externalKey: "futu-cash-1" },
      label: "富途证券账户",
      institution: "富途 / moomoo",
      createdAt: createdSync,
    });
    const msft = repo.insertInstrument(
      { class: "equity", symbol: "MSFT", venue: "NASDAQ", market: "US", currency: ccy("USD"), name: "微软" },
      asOfSync,
    );
    const syncAlias = repo.insertAlias({
      scope: { kind: "connector", ref: "100" },
      rawKey: "MSFT",
      rawName: asUntrusted("Microsoft"),
    });
    repo.insertAliasBinding({
      aliasId: syncAlias.id,
      recordedAt: createdSync,
      instrumentId: msft.id,
      by: { kind: "connector", connectorId: 100 },
    });
    const run = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: asOfSync });
    repo.insertCapture({
      accountId: syncAcc.id,
      asOf: asOfSync,
      sourceAsOf: asOfSync,
      recordedAt: createdSync,
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: [
          {
            aliasId: syncAlias.id,
            bucket: "main",
            qty: dec("5"),
            reportedValue: { amount: dec("2000"), currency: ccy("USD") },
          },
        ],
      },
    });
    repo.finishRun({ id: run.id, state: "succeeded", endedAt: createdSync });

    const reader = createPortfolioReaderService(db, {
      ledgerMode: "live",
      defaultTimeZone: "Asia/Shanghai",
      now: () => inst("2026-06-18T05:00:00.000Z"),
    });
    const overview = reader.getPortfolioOverview({ displayCurrency: "USD" });
    expect(overview.isEmpty).toBe(false);
    expect(overview.summary.accountCount).toBe(2);
    expect(overview.summary.totalUsd).toBe("$4,500.00");
    expect(
      overview.groups
        .flatMap((g) => g.rows)
        .map((r) => r.symbol)
        .sort(),
    ).toEqual(["AAPL", "MSFT"]);

    // F5: sync history displays human institution label instead of raw "数据源 #100".
    const history = reader.getSyncHistory();
    const futuItem = history.runs[0]?.sources.find((s) => s.sourceName === "富途证券账户");
    expect(futuItem?.kindLabel).toBe("富途 / moomoo");
    expect(JSON.stringify(history)).not.toContain("数据源 #100");

    // R4 F3: same-day manual sync & screenshot import are complete (NOT permanently flagged 不完整 / 当日漏跑).
    expect(overview.summary.completenessLabel).toBe("完整");
    expect(overview.gaps.some((g) => g.tag === "当日漏跑")).toBe(false);

    // Querying the NEXT day (2026-06-19) when no capture exists on 2026-06-19 still reports 当日漏跑 for connector account.
    const nextDayReader = createPortfolioReaderService(db, {
      ledgerMode: "live",
      defaultTimeZone: "Asia/Shanghai",
      now: () => inst("2026-06-19T05:00:00.000Z"),
    });
    const nextDayOverview = nextDayReader.getPortfolioOverview({ date: "2026-06-19", displayCurrency: "USD" });
    expect(nextDayOverview.summary.completenessLabel).toBe("不完整");
    expect(nextDayOverview.gaps.some((g) => g.tag === "当日漏跑")).toBe(true);

    // R5 F2 S4: Earlier scheduled run failed at 07:00 (+08:00), then manual sync succeeded at 12:05 (+08:00) -> recovered ("完整")!
    const earlierFailedRun = repo.insertRun({
      scheduleId: "daily",
      slot: "2026-06-18",
      triggerKind: "scheduled",
      state: "running",
      startedAt: inst("2026-06-17T23:00:00.000Z"),
    });
    repo.finishRun({
      id: earlierFailedRun.id,
      state: "failed",
      endedAt: inst("2026-06-17T23:01:00.000Z"),
      error: { code: "timeout", message: "morning scheduled run failed" },
    });
    const afterManualRecoveryS4 = reader.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD" });
    expect(afterManualRecoveryS4.summary.completenessLabel).toBe("完整");
    expect(afterManualRecoveryS4.gaps.some((g) => g.tag === "当日漏跑")).toBe(false);

    // R5 F2 S5: Earlier scheduled run wrote a failed capture for slot=2026-06-18 at 07:00 (+08:00),
    // and the newer 12:05 (+08:00) manual ok capture still recovers both 同步失败 and 当日漏跑!
    repo.insertCapture({
      accountId: syncAcc.id,
      asOf: inst("2026-06-17T23:01:00.000Z"),
      recordedAt: inst("2026-06-17T23:01:05.000Z"),
      slot: "2026-06-18",
      origin: { kind: "run", runId: earlierFailedRun.id },
      outcome: {
        status: "failed",
        error: { code: "opend-closed", message: "OpenD not running" },
      },
    });
    const afterManualRecoveryS5 = reader.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD" });
    expect(afterManualRecoveryS5.summary.completenessLabel).toBe("完整");
    expect(afterManualRecoveryS5.gaps.some((g) => g.tag === "同步失败" || g.tag === "当日漏跑")).toBe(false);

    // R5 F2 S2: Second connector account added AFTER an earlier scheduled run succeeded for Account 1,
    // then synced via manual sync -> Account 2 is also recovered ("完整") with zero 当日漏跑!
    const acct2 = repo.insertAccount({
      source: { kind: "connector", connectorId: 201, externalKey: "futu-us-2" },
      label: "富途美股二号",
      institution: "富途 / moomoo",
      createdAt: inst("2026-06-18T04:20:00.000Z"),
    });
    const alias2 = repo.insertAlias({
      scope: { kind: "connector", ref: "201" },
      rawKey: "NVDA",
      rawName: asUntrusted("NVIDIA"),
    });
    const nvda = repo.insertInstrument(
      { class: "equity", symbol: "NVDA", venue: "NASDAQ", market: "US", currency: ccy("USD"), name: "英伟达" },
      inst("2026-06-18T04:20:00.000Z"),
    );
    repo.insertAliasBinding({
      aliasId: alias2.id,
      recordedAt: inst("2026-06-18T04:20:00.000Z"),
      instrumentId: nvda.id,
      by: { kind: "connector", connectorId: 201 },
    });
    const manualRun2 = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: inst("2026-06-18T04:25:00.000Z") });
    repo.insertCapture({
      accountId: acct2.id,
      asOf: inst("2026-06-18T04:25:00.000Z"),
      sourceAsOf: inst("2026-06-18T04:25:00.000Z"),
      recordedAt: inst("2026-06-18T04:25:05.000Z"),
      origin: { kind: "run", runId: manualRun2.id },
      outcome: {
        status: "ok",
        lines: [
          {
            aliasId: alias2.id,
            bucket: "main",
            qty: dec("5"),
            reportedPrice: { amount: dec("120"), currency: ccy("USD") },
            reportedValue: { amount: dec("600"), currency: ccy("USD") },
          },
        ],
      },
    });
    repo.finishRun({ id: manualRun2.id, state: "succeeded", endedAt: inst("2026-06-18T04:25:05.000Z") });
    const afterNewAccountS2 = reader.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD" });
    expect(afterNewAccountS2.summary.completenessLabel).toBe("完整");
    expect(afterNewAccountS2.gaps.some((g) => g.tag === "当日漏跑")).toBe(false);

    // R5 F2 S6: If the LATEST manual sync itself fails after an earlier success, 同步失败 MUST still be shown!
    const failedManualRun = repo.insertRun({
      triggerKind: "manual",
      state: "running",
      startedAt: inst("2026-06-18T04:40:00.000Z"),
    });
    repo.insertCapture({
      accountId: acct2.id,
      asOf: inst("2026-06-18T04:40:00.000Z"),
      recordedAt: inst("2026-06-18T04:40:05.000Z"),
      origin: { kind: "run", runId: failedManualRun.id },
      outcome: {
        status: "failed",
        error: { code: "network-error", message: "manual sync failed" },
      },
    });
    repo.finishRun({ id: failedManualRun.id, state: "failed", endedAt: inst("2026-06-18T04:40:05.000Z") });
    const afterFailedManualS6 = reader.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD" });
    expect(afterFailedManualS6.summary.completenessLabel).toBe("不完整");
    expect(afterFailedManualS6.gaps.some((g) => g.tag === "同步失败")).toBe(true);

    // R5 F2 S4b: If a LATER scheduled run fails AFTER the manual sync on 2026-06-18, 当日漏跑 MUST still be shown!
    const laterFailedRun = repo.insertRun({
      scheduleId: "daily",
      slot: "2026-06-18",
      attempt: 2,
      triggerKind: "scheduled",
      state: "running",
      startedAt: inst("2026-06-18T04:50:00.000Z"),
    });
    repo.finishRun({
      id: laterFailedRun.id,
      state: "failed",
      endedAt: inst("2026-06-18T04:51:00.000Z"),
      error: { code: "timeout", message: "later scheduled run failed" },
    });
    const afterLaterFailedSched = reader.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD" });
    expect(afterLaterFailedSched.summary.completenessLabel).toBe("不完整");
    expect(afterLaterFailedSched.gaps.some((g) => g.tag === "当日漏跑")).toBe(true);

    db.close();
  });

  it("[R5 F3] preserves native unit price instead of 无报价 when valuation is blocked only by missing-fx, and anchors toast below page header", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chaosland-r5-f3-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "ledger.sqlite");
    const { db } = await openLedgerWriter(dbPath);
    const repo = createLedgerRepository(db);
    const asOf = inst("2026-06-18T04:00:00.000Z");
    const acct = repo.insertAccount({
      source: { kind: "connector", connectorId: 300, externalKey: "futu-hk-fx" },
      label: "富途港股",
      institution: "富途 / moomoo",
      createdAt: asOf,
    });
    const tencent = repo.insertInstrument(
      { class: "equity", symbol: "0700.HK", venue: "HKEX", market: "HK", currency: ccy("HKD"), name: "腾讯控股" },
      asOf,
    );
    const hkdCash = repo.insertInstrument(
      { class: "cash", symbol: "HKD", market: "HK", currency: ccy("HKD"), name: "港元现金" },
      asOf,
    );
    const aTencent = repo.insertAlias({
      scope: { kind: "connector", ref: "300" },
      rawKey: "0700.HK",
      rawName: asUntrusted("腾讯控股"),
    });
    const aCash = repo.insertAlias({ scope: { kind: "connector", ref: "300" }, rawKey: "HKD", rawName: asUntrusted("港元现金") });
    repo.insertAliasBinding({
      aliasId: aTencent.id,
      recordedAt: asOf,
      instrumentId: tencent.id,
      by: { kind: "connector", connectorId: 300 },
    });
    repo.insertAliasBinding({
      aliasId: aCash.id,
      recordedAt: asOf,
      instrumentId: hkdCash.id,
      by: { kind: "connector", connectorId: 300 },
    });

    const run = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: asOf });
    repo.insertCapture({
      accountId: acct.id,
      asOf,
      sourceAsOf: asOf,
      recordedAt: asOf,
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: [
          {
            aliasId: aTencent.id,
            bucket: "main",
            qty: dec("100"),
            reportedPrice: { amount: dec("420"), currency: ccy("HKD") },
            reportedValue: { amount: dec("42000"), currency: ccy("HKD") },
          },
          {
            aliasId: aCash.id,
            bucket: "main",
            qty: dec("5000"),
            reportedValue: { amount: dec("5000"), currency: ccy("HKD") },
          },
        ],
      },
    });
    repo.finishRun({ id: run.id, state: "succeeded", endedAt: asOf });

    const reader = createPortfolioReaderService(db, {
      ledgerMode: "live",
      defaultTimeZone: "Asia/Shanghai",
      now: () => inst("2026-06-18T05:00:00.000Z"),
    });
    const overview = reader.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD" });
    const allRows = overview.groups.flatMap((g) => g.rows);
    const tencentRow = allRows.find((h) => h.symbol === "0700.HK");
    const cashRow = allRows.find((h) => h.symbol === "HKD");

    expect(tencentRow?.unitPrice).toBe("HK$420.00");
    expect(tencentRow?.priceSourceLabel).toBe("缺汇率（未折算）");
    expect(cashRow?.unitPrice).toBe("HK$1.00");
    expect(cashRow?.priceSourceLabel).toBe("缺汇率（未折算）");

    // Verify .global-toast sits at bottom-right so it never occludes topbar, demo exit button, or KPI headings (R6 F3)
    const css = readFileSync(new URL("../static/index.css", import.meta.url), "utf8");
    const toastBlock = /\.global-toast\s*\{[^}]*\}/.exec(css)?.[0] ?? "";
    expect(toastBlock).toMatch(/top:\s*auto/);
    expect(toastBlock).toMatch(/bottom:\s*18px/);

    // Verify sync-partial-failure where all accounts succeeded renders clear missing-FX copy instead of red 未完成 (R6 F5)
    const partialFxRun = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: inst("2026-06-18T04:10:00.000Z") });
    repo.insertCapture({
      accountId: acct.id,
      asOf: inst("2026-06-18T04:10:00.000Z"),
      sourceAsOf: inst("2026-06-18T04:10:00.000Z"),
      recordedAt: inst("2026-06-18T04:10:02.000Z"),
      origin: { kind: "run", runId: partialFxRun.id },
      outcome: {
        status: "ok",
        lines: [
          {
            aliasId: aTencent.id,
            bucket: "main",
            qty: dec("100"),
            reportedPrice: { amount: dec("420"), currency: ccy("HKD") },
            reportedValue: { amount: dec("42000"), currency: ccy("HKD") },
          },
        ],
      },
    });
    repo.finishRun({
      id: partialFxRun.id,
      state: "failed",
      endedAt: inst("2026-06-18T04:10:05.000Z"),
      error: { code: "sync-partial-failure", message: "本次同步部分数据源失败或部分成功" },
    });
    const history = reader.getSyncHistory();
    const latestRun = history.runs[0];
    expect(latestRun?.status).toBe("partial");
    expect(latestRun?.statusLabel).toBe("部分完成");
    expect(latestRun?.summary).toContain("账户已同步");
    expect(latestRun?.summary).toContain("缺少 HKD 汇率");
    expect(latestRun?.summary).not.toContain("同步未完成");

    db.close();
  });

  it("[R6 F2] S10: later failed scheduled backfill after earlier missed+manual still reports incomplete; S11: newer recordedAt manual capture recovers failed slotD with later asOf", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chaosland-r6-f2-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "ledger.sqlite");
    const { db } = await openLedgerWriter(dbPath);
    const repo = createLedgerRepository(db);

    const acc = repo.insertAccount({
      source: { kind: "connector", connectorId: 400, externalKey: "futu-s10" },
      label: "富途综合账户",
      institution: "富途 / moomoo",
      createdAt: inst("2026-06-17T00:00:00.000Z"),
    });
    const aapl = repo.insertInstrument(
      { class: "equity", symbol: "AAPL", venue: "NASDAQ", market: "US", currency: ccy("USD"), name: "苹果公司" },
      inst("2026-06-17T00:00:00.000Z"),
    );
    const alias = repo.insertAlias({ scope: { kind: "connector", ref: "400" }, rawKey: "AAPL", rawName: asUntrusted("Apple") });
    repo.insertAliasBinding({
      aliasId: alias.id,
      recordedAt: inst("2026-06-17T00:00:00.000Z"),
      instrumentId: aapl.id,
      by: { kind: "connector", connectorId: 400 },
    });

    // S10: 01:00 missed run, 06:00 manual ok sync, then 07:01 failed scheduled backfill -> MUST remain incomplete!
    repo.insertRun({
      scheduleId: "daily",
      slot: "2026-06-18",
      attempt: 1,
      triggerKind: "scheduled",
      state: "missed",
      startedAt: inst("2026-06-18T01:00:00.000Z"),
      endedAt: inst("2026-06-18T01:00:01.000Z"),
    });

    const manualRun = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: inst("2026-06-18T06:00:00.000Z") });
    repo.insertCapture({
      accountId: acc.id,
      asOf: inst("2026-06-18T05:30:00.000Z"),
      sourceAsOf: inst("2026-06-18T05:30:00.000Z"),
      recordedAt: inst("2026-06-18T06:00:05.000Z"),
      origin: { kind: "run", runId: manualRun.id },
      outcome: {
        status: "ok",
        lines: [
          { aliasId: alias.id, bucket: "main", qty: dec("10"), reportedValue: { amount: dec("2000"), currency: ccy("USD") } },
        ],
      },
    });
    repo.finishRun({ id: manualRun.id, state: "succeeded", endedAt: inst("2026-06-18T06:00:05.000Z") });

    const reader = createPortfolioReaderService(db, {
      ledgerMode: "live",
      defaultTimeZone: "Asia/Shanghai",
      now: () => inst("2026-06-18T08:00:00.000Z"),
    });
    // Before the 07:01 failed backfill, 06:00 manual sync recovers the 01:00 missed run
    const beforeBackfillFail = reader.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD" });
    expect(beforeBackfillFail.summary.completenessLabel).toBe("完整");

    // Now add the 07:01 failed scheduled backfill -> later failure MUST supersede earlier missed+manual!
    const failedBackfill = repo.insertRun({
      scheduleId: "daily",
      slot: "2026-06-18",
      attempt: 2,
      triggerKind: "catch-up",
      state: "running",
      startedAt: inst("2026-06-18T07:00:00.000Z"),
    });
    repo.finishRun({
      id: failedBackfill.id,
      state: "failed",
      endedAt: inst("2026-06-18T07:01:00.000Z"),
      error: { code: "timeout", message: "backfill timed out" },
    });
    const afterBackfillFail = reader.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD" });
    expect(afterBackfillFail.summary.completenessLabel).toBe("不完整");
    expect(afterBackfillFail.gaps.some((g) => g.tag === "当日漏跑")).toBe(true);

    // S11: Failed slotD capture recorded at 05:00 with asOf=06:00, recovered by manual capture recorded at 07:10 with broker asOf=05:30
    repo.insertCapture({
      accountId: acc.id,
      asOf: inst("2026-06-18T06:00:00.000Z"),
      recordedAt: inst("2026-06-18T05:00:00.000Z"),
      slot: "2026-06-18",
      origin: { kind: "run", runId: failedBackfill.id },
      outcome: { status: "failed", error: { code: "timeout", message: "slot capture failed" } },
    });
    const recoveryRun = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: inst("2026-06-18T07:10:00.000Z") });
    repo.insertCapture({
      accountId: acc.id,
      asOf: inst("2026-06-18T05:30:00.000Z"),
      sourceAsOf: inst("2026-06-18T05:30:00.000Z"),
      recordedAt: inst("2026-06-18T07:10:05.000Z"),
      origin: { kind: "run", runId: recoveryRun.id },
      outcome: {
        status: "ok",
        lines: [
          { aliasId: alias.id, bucket: "main", qty: dec("10"), reportedValue: { amount: dec("2000"), currency: ccy("USD") } },
        ],
      },
    });
    repo.finishRun({ id: recoveryRun.id, state: "succeeded", endedAt: inst("2026-06-18T07:10:05.000Z") });

    const afterS11Recovery = reader.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD" });
    expect(afterS11Recovery.summary.completenessLabel).toBe("完整");
    expect(afterS11Recovery.gaps.some((g) => g.tag === "同步失败" || g.tag === "当日漏跑")).toBe(false);

    // S12 (R7 F6): Earlier manual capture (recordedAt=05:00, asOf=06:05) must NOT mask a later failed scheduled slotD (recordedAt=07:00, asOf=06:00)
    const dirS12 = mkdtempSync(join(tmpdir(), "chaosland-r7-f6-"));
    tempDirs.push(dirS12);
    const { db: dbS12 } = await openLedgerWriter(join(dirS12, "ledger.sqlite"));
    const repoS12 = createLedgerRepository(dbS12);
    const accS12 = repoS12.insertAccount({
      source: { kind: "connector", connectorId: 401, externalKey: "futu-s12" },
      label: "富途美股 8821",
      createdAt: inst("2026-06-10T00:00:00.000Z"),
    });
    const aaplS12 = repoS12.insertInstrument(
      { class: "equity", symbol: "AAPL", venue: "NASDAQ", market: "US", currency: ccy("USD"), name: "苹果公司" },
      inst("2026-06-10T00:00:00.000Z"),
    );
    const aliasS12 = repoS12.insertAlias({
      scope: { kind: "connector", ref: "401" },
      rawKey: "AAPL",
      rawName: asUntrusted("苹果公司"),
    });
    repoS12.insertAliasBinding({
      aliasId: aliasS12.id,
      recordedAt: inst("2026-06-10T00:00:00.000Z"),
      instrumentId: aaplS12.id,
      by: { kind: "connector", connectorId: 401 },
    });
    const earlyManual = repoS12.insertRun({
      triggerKind: "manual",
      state: "running",
      startedAt: inst("2026-06-18T05:00:00.000Z"),
    });
    repoS12.insertCapture({
      accountId: accS12.id,
      asOf: inst("2026-06-18T06:05:00.000Z"),
      sourceAsOf: inst("2026-06-18T06:05:00.000Z"),
      recordedAt: inst("2026-06-18T05:00:01.000Z"),
      origin: { kind: "run", runId: earlyManual.id },
      outcome: {
        status: "ok",
        lines: [
          { aliasId: aliasS12.id, bucket: "main", qty: dec("10"), reportedValue: { amount: dec("2000"), currency: ccy("USD") } },
        ],
      },
    });
    repoS12.finishRun({ id: earlyManual.id, state: "succeeded", endedAt: inst("2026-06-18T05:00:02.000Z") });
    const laterFailed = repoS12.insertRun({
      scheduleId: "daily",
      slot: "2026-06-18",
      attempt: 1,
      triggerKind: "scheduled",
      state: "running",
      startedAt: inst("2026-06-18T07:00:00.000Z"),
    });
    repoS12.insertCapture({
      accountId: accS12.id,
      asOf: inst("2026-06-18T06:00:00.000Z"),
      recordedAt: inst("2026-06-18T07:00:01.000Z"),
      slot: "2026-06-18",
      origin: { kind: "run", runId: laterFailed.id },
      outcome: { status: "failed", error: { code: "timeout", message: "later scheduled sync failed" } },
    });
    repoS12.finishRun({
      id: laterFailed.id,
      state: "failed",
      endedAt: inst("2026-06-18T07:00:02.000Z"),
      error: { code: "timeout", message: "later scheduled sync failed" },
    });
    const readerS12 = createPortfolioReaderService(dbS12, {
      ledgerMode: "live",
      defaultTimeZone: "Asia/Shanghai",
      now: () => inst("2026-06-18T08:00:00.000Z"),
    });
    const s12Overview = readerS12.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD" });
    expect(s12Overview.summary.completenessLabel).toBe("不完整");
    expect(s12Overview.gaps.some((g) => g.tag === "同步失败")).toBe(true);
    dbS12.close();

    db.close();
  });

  it("[R7 F1/F4/F5] handles dual-capability Futu partial missing-FX toast, Demo Sync price refresh, missing-FX gap dedup, and future price_point date guard", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chaosland-r7-ui-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "ledger.sqlite");
    const { db } = await openLedgerWriter(dbPath);
    const repo = createLedgerRepository(db);

    const asOf = inst("2026-06-18T04:00:00.000Z");
    const accUs = repo.insertAccount({
      source: { kind: "connector", connectorId: 300, externalKey: "futu-us-8821" },
      label: "美股 8821",
      createdAt: asOf,
    });
    const accHk = repo.insertAccount({
      source: { kind: "connector", connectorId: 300, externalKey: "futu-hk-6612" },
      label: "港股 6612",
      createdAt: asOf,
    });
    const aapl = repo.insertInstrument(
      { class: "equity", symbol: "AAPL", venue: "NASDAQ", market: "US", currency: ccy("USD"), name: "苹果公司" },
      asOf,
    );
    const tencent = repo.insertInstrument(
      { class: "equity", symbol: "0700.HK", venue: "HKEX", market: "HK", currency: ccy("HKD"), name: "腾讯控股" },
      asOf,
    );
    const hkdCash = repo.insertInstrument(
      { class: "cash", symbol: "HKD", market: "HK", currency: ccy("HKD"), name: "港元现金" },
      asOf,
    );
    const aAapl = repo.insertAlias({
      scope: { kind: "connector", ref: "300" },
      rawKey: "AAPL",
      rawName: asUntrusted("苹果公司"),
    });
    const aTencent = repo.insertAlias({
      scope: { kind: "connector", ref: "300" },
      rawKey: "0700.HK",
      rawName: asUntrusted("腾讯控股"),
    });
    const aCash = repo.insertAlias({ scope: { kind: "connector", ref: "300" }, rawKey: "HKD", rawName: asUntrusted("港元现金") });
    repo.insertAliasBinding({
      aliasId: aAapl.id,
      recordedAt: asOf,
      instrumentId: aapl.id,
      by: { kind: "connector", connectorId: 300 },
    });
    repo.insertAliasBinding({
      aliasId: aTencent.id,
      recordedAt: asOf,
      instrumentId: tencent.id,
      by: { kind: "connector", connectorId: 300 },
    });
    repo.insertAliasBinding({
      aliasId: aCash.id,
      recordedAt: asOf,
      instrumentId: hkdCash.id,
      by: { kind: "connector", connectorId: 300 },
    });

    const run = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: asOf });
    const capUs = repo.insertCapture({
      accountId: accUs.id,
      asOf,
      sourceAsOf: asOf,
      recordedAt: asOf,
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: [
          { aliasId: aAapl.id, bucket: "main", qty: dec("10"), reportedValue: { amount: dec("2000"), currency: ccy("USD") } },
        ],
      },
    });
    const capHk = repo.insertCapture({
      accountId: accHk.id,
      asOf,
      sourceAsOf: asOf,
      recordedAt: asOf,
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: [
          {
            aliasId: aTencent.id,
            bucket: "main",
            qty: dec("100"),
            reportedPrice: { amount: dec("420"), currency: ccy("HKD") },
            reportedValue: { amount: dec("42000"), currency: ccy("HKD") },
          },
          { aliasId: aCash.id, bucket: "main", qty: dec("5000"), reportedValue: { amount: dec("5000"), currency: ccy("HKD") } },
        ],
      },
    });
    repo.finishRun({
      id: run.id,
      state: "failed",
      endedAt: inst("2026-06-18T04:00:05.000Z"),
      error: { code: "sync-partial-failure", message: "本次同步部分数据源失败或部分成功" },
    });

    // F1: Dual-capability connector (holdings ok + prices partial => notification { succeeded: 1, partial: 1, failed: 0 })
    const outcome = syncOutcomeFromRun(
      {
        runId: run.id,
        state: "partial",
        captures: [
          { accountId: accUs.id, captureId: capUs.id, status: "ok", lineCount: 1 },
          { accountId: accHk.id, captureId: capHk.id, status: "ok", lineCount: 2 },
        ],
        priceResult: {
          fetched: 2,
          failedInstrumentIds: [hkdCash.id],
          fetches: [],
        },
        notification: { kind: "sync-partial", title: "同步部分完成", succeeded: 1, partial: 1, failed: 0, message: "" },
        error: null,
      } as unknown as Parameters<typeof syncOutcomeFromRun>[0],
      1,
      asOf,
      inst("2026-06-18T04:00:05.000Z"),
      db,
    );
    expect(outcome.state).toBe("partial");
    expect(outcome.summary).toBe("账户已同步（2 项成功），但缺少 HKD 汇率，部分持仓暂按原币种展示。");

    // F5a: Insert an isolated future-date price_point (2026-06-19 Asia/Shanghai when now is 2026-06-18)
    repo.insertPricePoint({
      instrumentId: aapl.id,
      asOf: inst("2026-06-18T18:00:00.000Z"), // 2026-06-19 02:00 Asia/Shanghai
      connectorId: 300,
      recordedAt: asOf,
      price: { amount: dec("205"), currency: ccy("USD") },
    });

    const reader = createPortfolioReaderService(db, {
      ledgerMode: "live",
      defaultTimeZone: "Asia/Shanghai",
      now: () => inst("2026-06-18T05:00:00.000Z"),
    });
    const overview = reader.getPortfolioOverview({ displayCurrency: "USD" });
    // F5a: Future price_point local date (2026-06-19) must NOT become default selectedDate
    expect(overview.selectedDate).toBe("2026-06-18");
    // F5b: Equity + Cash both lacking HKD FX must deduplicate into ONE missing-FX gap row with clear reason
    const hkdFxGaps = overview.gaps.filter((g) => g.tag === "缺少汇率" && g.title === "缺少 HKD 汇率");
    expect(hkdFxGaps).toHaveLength(1);
    expect(hkdFxGaps[0]?.reason).toBe("当日持仓与现金无法折算");
    db.close();

    // F4: Demo Sync must refresh demo price_point timestamps so no stale-price gaps appear on today
    const demoDir = mkdtempSync(join(tmpdir(), "chaosland-r7-demo-"));
    tempDirs.push(demoDir);
    const { db: demoDb } = await openLedgerWriter(join(demoDir, "demo.sqlite"));
    ensureDemoLedgerSeeded(demoDb);
    const demoNow = inst("2026-12-22T06:00:00.000Z");
    const demoWriter = createPortfolioWriterService(demoDb, { ledgerMode: "demo", now: () => demoNow });
    const demoSync = await demoWriter.triggerSync();
    expect(demoSync.status).toBe("ok");
    const demoReader = createPortfolioReaderService(demoDb, {
      ledgerMode: "demo",
      defaultTimeZone: "Asia/Shanghai",
      now: () => demoNow,
    });
    const demoOverview = demoReader.getPortfolioOverview({ displayCurrency: "USD" });
    expect(demoOverview.selectedDate).toBe("2026-12-22");
    expect(demoOverview.gaps.filter((g) => g.tag === "行情偏旧")).toHaveLength(0);
    expect(demoOverview.summary.completenessLabel).toBe("完整");
    demoDb.close();
  });
});
