import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionFactRegistry, verifyNumericProvenance } from "@chaosland/ai";
import type { Currency, Decimal, Instant } from "@chaosland/kernel";
import { openLedgerReader, openLedgerWriter } from "@chaosland/ledger";
import { afterEach, describe, expect, it } from "vitest";
import {
  BLOCK_A_ITEMS,
  BLOCK_B_ITEMS,
  BLOCK_K_ITEMS,
  type BlockAItemId,
  type BlockKItemId,
  buildLynchReport,
  checkFalsifiers,
  computeBlockBFromFundamentals,
  computeLynchScore,
  computeValuationScore,
  defaultLynchManifest,
  evaluateInstrumentFromLedger,
  exact,
  exCmp,
  exDiv,
  type FalsifierStatus,
  findInstrumentIdBySymbol,
  formatExact,
  LYNCH_METHOD_CONSTANT_KEYS,
  LYNCH_REPORT_SECTIONS,
  type LynchCategory,
  LynchInputError,
  type LynchJudgments,
  LynchManifestError,
  type LynchThesisInput,
  type Mark,
  markA1FromNetDebtToEbitda,
  normalizeSymbol,
  parseFalsifier,
  parseLynchCategory,
  parseLynchManifest,
  parseReportSections,
  pegScore,
  ratioBand,
  SymbolNormalizationError,
  toMethodConstantDeclarations,
  verdictFor,
  verifyLynchReport,
} from "../src/index.js";

const d = (s: string) => s as Decimal;
const inst = (s: string) => s as Instant;
const ccy = (s: string) => s as Currency;

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function marks<Id extends string>(items: readonly { readonly id: Id }[], values: readonly Mark[]): Record<Id, Mark> {
  if (values.length !== items.length) throw new Error("mark count mismatch");
  return Object.fromEntries(items.map((item, i) => [item.id, values[i]])) as Record<Id, Mark>;
}

const T_INSTRUMENT = inst("2026-12-01T00:00:00.000Z");
const T_FUND = inst("2026-12-15T21:00:00.000Z");
const T_PRICE = inst("2026-12-17T21:00:00.000Z");
const KNOWN_AT = inst("2026-12-18T07:00:00.000Z");
const PERIOD_END = inst("2026-09-30T00:00:00.000Z");

type FundamentalSpec = readonly [metric: string, value: string, unit: string, period?: string];

type CompanySpec = {
  readonly key: string;
  readonly symbol: string;
  readonly name: string;
  readonly market: "US" | "HK" | "CN";
  readonly currency: "USD" | "HKD" | "CNY";
  readonly venue: string;
  readonly price: string;
  readonly fundamentals: readonly FundamentalSpec[];
  readonly peHistory?: readonly string[];
  readonly judgments: LynchJudgments;
  readonly thesis: LynchThesisInput | null;
  readonly expected: {
    readonly category: LynchCategory;
    readonly falsifiers: readonly FalsifierStatus[];
    readonly missingKeys: readonly string[];
    readonly valuationStatus: "ok" | "missing";
  };
};

const ALL_YES_A = (overrides: Partial<Record<BlockAItemId, Mark>> = {}): LynchJudgments["blockA"] => {
  const out: Partial<Record<BlockAItemId, { mark: Mark; reason: string }>> = {};
  for (const { id, label } of BLOCK_A_ITEMS) {
    if (id === "A1_net_cash_low_lev") continue;
    out[id] = { mark: overrides[id] ?? "yes", reason: `${label}按公开披露判断` };
  }
  return out;
};

const K_MARKS = (values: readonly Mark[]): LynchJudgments["blockK"] => {
  const out: Partial<Record<BlockKItemId, { mark: Mark; reason: string }>> = {};
  BLOCK_K_ITEMS.forEach(({ id, label }, i) => {
    out[id] = { mark: values[i] ?? "no", reason: `${label}按业务描述判断` };
  });
  return out;
};

function thesis(
  symbol: string,
  revision: number,
  falsifiers: readonly string[],
  extra: { buy?: readonly string[]; sell?: readonly string[] } = {},
): LynchThesisInput {
  // front matter falsifiers start at line 6; body sections follow
  let line = 6 + falsifiers.length + 3;
  const buy = (extra.buy ?? ["生意简单，护城河清楚"]).map((text) => ({ lineNo: line++, text }));
  line += 1;
  const sell = (extra.sell ?? ["估值明显透支时减仓"]).map((text) => ({ lineNo: line++, text }));
  return {
    notePath: `theses/${symbol}.md`,
    revision,
    instrument: symbol,
    status: "holding",
    reviewBy: "2027-03-01",
    buyThesis: buy,
    sellCriteria: sell,
    // falsifiers live in the front matter (lines 6..)
    falsifiers: falsifiers.map((text, i) => ({ lineNo: 6 + i, text })),
  };
}

/** Ten fictional / sanitized companies covering all six categories, US / HK / A-shares, full and missing data. */
const COMPANIES: readonly CompanySpec[] = [
  {
    key: "fast-full-us",
    symbol: "XCHP",
    name: "示例芯片",
    market: "US",
    currency: "USD",
    venue: "XNAS",
    price: "95",
    fundamentals: [
      ["eps_ttm", "2.5", "USD"],
      ["eps_growth_yoy", "20", "percent"],
      ["net_debt", "2", "USD_B"],
      ["ebitda_ttm", "5", "USD_B"],
      ["revenue_growth_yoy", "18", "percent"],
      ["net_income_growth_yoy", "22", "percent"],
      ["roe", "16", "percent"],
      ["roic", "12", "percent"],
      ["operating_cash_flow_ttm", "3", "USD_B"],
      ["capex_ttm", "1.2", "USD_B"],
      ["inventory", "1.1", "USD_B"],
      ["inventory_prev_year", "1", "USD_B"],
    ],
    judgments: {
      category: "fast_grower",
      categoryReason: "营收和利润都在高速增长",
      blockA: ALL_YES_A({ A3_no_customer_conc: "partial", A5_recurring: "partial", A6_buyback: "no" }),
      blockK: K_MARKS(["no", "no", "no", "no", "no", "no", "no", "no", "yes", "no"]),
    },
    thesis: thesis("XCHP", 3, ["PEG > 2", "营收增速 < 15%", "数据中心营收连续两季同比下滑"], {
      buy: ["数据中心需求每年增长超过 25%，公司份额稳定"],
    }),
    expected: {
      category: "fast_grower",
      falsifiers: ["clear", "clear", "qualitative_review"],
      missingKeys: [],
      valuationStatus: "ok",
    },
  },
  {
    key: "stalwart-us",
    symbol: "XPLS",
    name: "示例泳池",
    market: "US",
    currency: "USD",
    venue: "XNAS",
    price: "200",
    fundamentals: [
      ["eps_ttm", "10", "USD"],
      ["eps_growth_yoy", "8", "percent"],
      ["net_debt", "1.5", "USD_B"],
      ["ebitda_ttm", "1", "USD_B"],
      ["revenue_growth_yoy", "7", "percent"],
      ["net_income_growth_yoy", "9", "percent"],
      ["roe", "0.3", "ratio"],
      ["operating_cash_flow_ttm", "800", "USD_M"],
      ["capex_ttm", "-150", "USD_M"],
      ["inventory_growth_yoy", "12", "percent"],
    ],
    peHistory: ["12", "15", "16", "18", "19", "22", "24", "25", "27", "30"],
    judgments: {
      category: "stalwart",
      categoryReason: "成熟行业龙头，增速平稳",
      blockA: ALL_YES_A({ A4_moat_niche: "partial" }),
      blockK: K_MARKS(["yes", "yes", "no", "no", "no", "partial", "no", "no", "yes", "no"]),
    },
    thesis: thesis("XPLS", 7, ["P/E > 30", "ROE < 8%"]),
    expected: { category: "stalwart", falsifiers: ["clear", "clear"], missingKeys: [], valuationStatus: "ok" },
  },
  {
    key: "cyclical-hk",
    symbol: "8512.HK",
    name: "示例钢铁",
    market: "HK",
    currency: "HKD",
    venue: "XHKG",
    price: "9.6",
    fundamentals: [
      ["eps_ttm", "1.2", "HKD"],
      ["eps_growth_yoy", "-15", "percent"],
      ["book_value_per_share", "12", "HKD/share"],
      ["total_debt", "30", "HKD_B"],
      ["cash_and_equivalents", "10", "HKD_B"],
      ["ebitda_ttm", "12", "HKD_B"],
      ["revenue_growth_yoy", "-6", "percent"],
      ["net_income_growth_yoy", "-15", "percent"],
      ["roe", "9", "percent"],
      ["operating_cash_flow_ttm", "15", "HKD_B"],
      ["capex_ttm", "9", "HKD_B"],
    ],
    judgments: {
      category: "cyclical",
      categoryReason: "盈利跟随钢价周期波动",
      blockA: ALL_YES_A({ A2_earnings_quality: "partial", A4_moat_niche: "no", A5_recurring: "no", A6_buyback: "partial" }),
      blockK: K_MARKS(["yes", "yes", "partial", "no", "partial", "yes", "partial", "yes", "yes", "no"]),
      valuation: { cyclePos: d("0.3") },
    },
    thesis: thesis("8512.HK", 2, ["P/B > 1.5", "净负债/EBITDA > 2.5"]),
    expected: {
      category: "cyclical",
      falsifiers: ["clear", "clear"],
      missingKeys: ["inventory_growth"],
      valuationStatus: "ok",
    },
  },
  {
    key: "asset-hk-futu",
    symbol: "HK.03999",
    name: "示例地产",
    market: "HK",
    currency: "HKD",
    venue: "XHKG",
    price: "4",
    fundamentals: [
      ["eps_ttm", "0.2", "HKD"],
      ["eps_growth_yoy", "2", "percent"],
      ["nav_per_share", "8", "HKD/share"],
      ["net_debt", "5", "HKD_B"],
      ["ebitda_ttm", "2.5", "HKD_B"],
      ["revenue_growth_yoy", "1", "percent"],
      ["net_income_growth_yoy", "-3", "percent"],
      ["roe", "3", "percent"],
      ["roic", "4", "percent"],
      ["operating_cash_flow_ttm", "1.5", "HKD_B"],
      ["capex_ttm", "0.5", "HKD_B"],
      ["inventory", "0", "HKD"],
      ["inventory_prev_year", "0", "HKD"],
    ],
    judgments: {
      category: "asset_play",
      categoryReason: "持有大量按成本入账的土地",
      blockA: ALL_YES_A({ A3_no_customer_conc: "yes", A5_recurring: "partial", A6_buyback: "no" }),
      blockK: K_MARKS(["yes", "yes", "no", "no", "yes", "yes", "yes", "yes", "no", "partial"]),
    },
    thesis: thesis("3999.HK", 1, ["P/NAV > 0.9"]),
    expected: { category: "asset_play", falsifiers: ["clear"], missingKeys: [], valuationStatus: "ok" },
  },
  {
    key: "slow-cn",
    symbol: "601999.SS",
    name: "示例公用",
    market: "CN",
    currency: "CNY",
    venue: "XSHG",
    price: "10",
    fundamentals: [
      ["eps_ttm", "0.6", "CNY"],
      ["eps_growth_yoy", "3", "percent"],
      ["dividend_per_share_ttm", "0.45", "CNY/share"],
      ["net_debt", "40", "CNY_B"],
      ["ebitda_ttm", "20", "CNY_B"],
      ["revenue", "52", "CNY_B"],
      ["revenue_prev_year", "50", "CNY_B"],
      ["net_income", "10.3", "CNY_B"],
      ["net_income_prev_year", "10", "CNY_B"],
      ["roe", "11", "percent"],
      ["roic", "7", "percent"],
      ["operating_cash_flow_ttm", "25", "CNY_B"],
      ["capex_ttm", "18", "CNY_B"],
      ["inventory", "2", "CNY_B"],
      ["inventory_prev_year", "2", "CNY_B"],
    ],
    judgments: {
      category: "slow_grower",
      categoryReason: "受管制的公用事业，增长慢但分红稳定",
      blockA: ALL_YES_A({ A6_buyback: "no" }),
      blockK: K_MARKS(["yes", "yes", "no", "no", "no", "no", "no", "yes", "yes", "no"]),
      valuation: { payoutCover: d("0.8") },
    },
    thesis: thesis("601999.SS", 4, ["股息率 < 3%"]),
    expected: { category: "slow_grower", falsifiers: ["clear"], missingKeys: [], valuationStatus: "ok" },
  },
  {
    key: "turnaround-cn-bare",
    symbol: "300866",
    name: "示例航运",
    market: "CN",
    currency: "CNY",
    venue: "XSHE",
    price: "5",
    fundamentals: [
      ["eps_ttm", "-0.3", "CNY"],
      ["shares_outstanding", "1000000000", "shares"],
      ["total_debt", "6", "CNY_B"],
      ["cash_and_equivalents", "2", "CNY_B"],
      ["ebitda_ttm", "1.2", "CNY_B"],
      ["normalized_earnings", "1", "CNY_B"],
      ["revenue_growth_yoy", "-20", "percent"],
      ["net_income_growth_yoy", "-80", "percent"],
      ["roe", "-5", "percent"],
      ["operating_cash_flow_ttm", "0.4", "CNY_B"],
      ["capex_ttm", "0.6", "CNY_B"],
      ["inventory_growth_yoy", "-25", "percent"],
    ],
    judgments: {
      category: "turnaround",
      categoryReason: "运价暴跌后亏损，但现金能撑过低谷",
      blockA: ALL_YES_A({ A2_earnings_quality: "no", A4_moat_niche: "partial", A5_recurring: "no", A6_buyback: "no" }),
      blockK: K_MARKS(["yes", "yes", "partial", "no", "yes", "yes", "yes", "partial", "no", "yes"]),
      valuation: { survivability: d("0.6") },
    },
    thesis: thesis("300866", 5, ["净负债/EBITDA > 2.5", "运价指数跌回前低"]),
    expected: {
      category: "turnaround",
      falsifiers: ["triggered", "qualitative_review"],
      missingKeys: [],
      valuationStatus: "ok",
    },
  },
  {
    key: "fast-missing-us",
    symbol: "XSFT",
    name: "示例软件",
    market: "US",
    currency: "USD",
    venue: "XNYS",
    price: "50",
    fundamentals: [
      ["eps_ttm", "1", "USD"],
      ["eps_growth_yoy", "25", "percent"],
      ["revenue_growth_yoy", "30", "percent"],
      ["operating_cash_flow_ttm", "400", "USD_M"],
    ],
    judgments: {
      category: "fast_grower",
      categoryReason: "订阅收入高速增长",
      blockA: ALL_YES_A({ A3_no_customer_conc: "partial", A6_buyback: "no" }),
      blockK: K_MARKS(["no", "no", "no", "no", "no", "no", "no", "no", "no", "no"]),
    },
    thesis: thesis("XSFT", 2, ["ROIC < 8%", "PEG > 1.8", "大客户流失"]),
    expected: {
      category: "fast_grower",
      falsifiers: ["missing_data", "triggered", "qualitative_review"],
      missingKeys: ["net_debt_to_ebitda", "roe_roic", "capex_ttm", "inventory_growth"],
      valuationStatus: "ok",
    },
  },
  {
    key: "stalwart-missing-hk",
    symbol: "1288.HK",
    name: "示例医药",
    market: "HK",
    currency: "HKD",
    venue: "XHKG",
    price: "36",
    fundamentals: [
      ["eps_ttm", "3", "HKD"],
      ["eps_growth_yoy", "9", "percent"],
      ["revenue_growth_yoy", "8", "percent"],
      ["net_income_growth_yoy", "9", "percent"],
      ["roe", "14", "percent"],
      ["net_debt", "-4", "HKD_B"],
      ["ebitda_ttm", "6", "HKD_B"],
      ["operating_cash_flow_ttm", "5", "HKD_B"],
      ["capex_ttm", "2", "HKD_B"],
      ["inventory_growth_yoy", "10", "percent"],
    ],
    judgments: {
      category: "stalwart",
      categoryReason: "处方药龙头，增长稳定",
      blockA: ALL_YES_A({ A3_no_customer_conc: "partial" }),
      blockK: K_MARKS(["no", "partial", "no", "no", "no", "yes", "no", "no", "yes", "no"]),
    },
    thesis: thesis("1288.HK", 1, ["集采导致核心产品降价"]),
    expected: {
      category: "stalwart",
      falsifiers: ["qualitative_review"],
      missingKeys: ["pe_history"],
      valuationStatus: "missing",
    },
  },
  {
    key: "fast-cn-triggered",
    symbol: "300999.SZ",
    name: "示例消费",
    market: "CN",
    currency: "CNY",
    venue: "XSHE",
    price: "60",
    fundamentals: [
      ["eps_ttm", "1.5", "CNY"],
      ["eps_growth_yoy", "30", "percent"],
      ["net_debt", "-3", "CNY_B"],
      ["ebitda_ttm", "4", "CNY_B"],
      ["revenue_growth_yoy", "26", "percent"],
      ["net_income_growth_yoy", "31", "percent"],
      ["roe", "24", "percent"],
      ["roic", "21", "percent"],
      ["operating_cash_flow_ttm", "3.5", "CNY_B"],
      ["capex_ttm", "1", "CNY_B"],
      ["inventory", "1.5", "CNY_B"],
      ["inventory_prev_year", "1", "CNY_B"],
    ],
    judgments: {
      category: "fast_grower",
      categoryReason: "新品类快速扩张",
      blockA: ALL_YES_A({ A6_buyback: "partial" }),
      blockK: K_MARKS(["no", "no", "no", "no", "partial", "no", "no", "no", "yes", "no"]),
    },
    thesis: thesis("300999.SZ", 6, ["P/E > 30", "营收增速 < 10%"], { sell: ["P/E 超过 45 倍时卖出一半"] }),
    expected: { category: "fast_grower", falsifiers: ["triggered", "clear"], missingKeys: [], valuationStatus: "ok" },
  },
  {
    key: "cyclical-missing-us",
    symbol: "XMIN",
    name: "示例矿业",
    market: "US",
    currency: "USD",
    venue: "XNYS",
    price: "42",
    fundamentals: [
      ["eps_ttm", "6", "USD"],
      ["revenue_growth_yoy", "40", "percent"],
      ["net_income_growth_yoy", "70", "percent"],
      ["roe", "22", "percent"],
      ["operating_cash_flow_ttm", "2", "USD_B"],
      ["capex_ttm", "1.6", "USD_B"],
    ],
    judgments: {
      category: "cyclical",
      categoryReason: "铜价上行带动盈利",
      blockA: { A2_earnings_quality: { mark: "partial", reason: "盈利依赖铜价" } },
      blockK: { K2_dull_business: { mark: "yes", reason: "采矿业务无人关注" } },
      valuation: { cyclePos: d("0.8") },
    },
    thesis: null,
    expected: {
      category: "cyclical",
      falsifiers: [],
      missingKeys: ["book_value_per_share", "net_debt_to_ebitda", "inventory_growth"],
      valuationStatus: "missing",
    },
  },
];

async function seedLedger(companies: readonly CompanySpec[]): Promise<{ dbPath: string; ids: Map<string, number> }> {
  const dir = mkdtempSync(path.join(tmpdir(), "chaosland-v9-"));
  tempDirs.push(dir);
  const dbPath = path.join(dir, "ledger.sqlite");
  const writer = await openLedgerWriter(dbPath);
  const ids = new Map<string, number>();
  try {
    const { repo } = writer;
    for (const c of companies) {
      const rec = repo.insertInstrument(
        { class: "equity", symbol: c.symbol, venue: c.venue, market: c.market, currency: ccy(c.currency), name: c.name },
        T_INSTRUMENT,
      );
      ids.set(c.key, rec.id);
      repo.insertPricePoint({
        instrumentId: rec.id,
        asOf: T_PRICE,
        connectorId: 10,
        recordedAt: T_PRICE,
        price: { amount: d(c.price), currency: ccy(c.currency) },
      });
      for (const [metric, value, unit, period] of c.fundamentals) {
        repo.insertFundamentalPoint({
          instrumentId: rec.id,
          metric,
          period: period ?? "FY2026",
          periodEnd: PERIOD_END,
          asOf: T_FUND,
          connectorId: 20,
          recordedAt: T_FUND,
          value: d(value),
          unit,
        });
      }
      (c.peHistory ?? []).forEach((value, i) => {
        const year = 2016 + i;
        repo.insertFundamentalPoint({
          instrumentId: rec.id,
          metric: "pe_history",
          period: `FY${year}`,
          periodEnd: inst(`${year}-12-31T00:00:00.000Z`),
          asOf: T_FUND,
          connectorId: 20,
          recordedAt: T_FUND,
          value: d(value),
          unit: "ratio",
        });
      });
    }
  } finally {
    writer.close();
  }
  return { dbPath, ids };
}

describe("[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval", () => {
  it("implements every Block A/B/C/K formula and all six valuation rulers exactly per lynch-source.md, reproducing MRVL=5.3 and POOL=6.6", () => {
    // --- Fast Grower PEG ruler, including every breakpoint and the MRVL point (PEG 1.9 -> C 1.4) ---
    const peg = (x: string) => formatExact(pegScore(d(x)), 4);
    expect(peg("0.3")).toBe("10.0000");
    expect(peg("0.5")).toBe("10.0000");
    expect(peg("0.75")).toBe("8.0000");
    expect(peg("1.0")).toBe("6.0000");
    expect(peg("1.25")).toBe("4.5000");
    expect(peg("1.5")).toBe("3.0000");
    expect(peg("1.9")).toBe("1.4000");
    expect(exCmp(pegScore(d("1.9")), exact(d("1.4")))).toBe(0);
    expect(peg("2.0")).toBe("1.0000");
    expect(peg("2.5")).toBe("0.5000");
    expect(peg("3")).toBe("0.0000");
    expect(peg("4.9")).toBe("0.0000");
    expect(() => pegScore(d("0"))).toThrow(LynchInputError);
    expect(() => pegScore(d("-1.2"))).toThrow(LynchInputError);

    // --- _ratio_band(x, cheap, mid, rich) ---
    const band = (x: string) => formatExact(ratioBand(d(x), d("0.6"), d("1.2"), d("2.0")), 4);
    expect(band("0.5")).toBe("10.0000");
    expect(band("0.6")).toBe("10.0000");
    expect(band("0.9")).toBe("7.5000");
    expect(band("1.2")).toBe("5.0000");
    expect(band("1.6")).toBe("2.5000");
    expect(band("2.0")).toBe("0.0000");
    expect(band("3")).toBe("0.0000");
    expect(exCmp(ratioBand(d("0.8"), d("0.6"), d("1.2"), d("2.0")), exDiv(exact(d("25")), exact(d("3"))))).toBe(0);
    expect(() => ratioBand(d("1"), d("2"), d("1"), d("3"))).toThrow(LynchInputError);

    // --- All six category rulers ---
    const v = (cat: string, inputs: Parameters<typeof computeValuationScore>[1]) =>
      formatExact(computeValuationScore(cat, inputs).score, 4);
    expect(v("fast_grower", { peg: d("1.9") })).toBe("1.4000");
    expect(v("stalwart", { pePctile: d("0") })).toBe("10.0000");
    expect(v("stalwart", { pePctile: d("0.4") })).toBe("6.0000");
    expect(v("stalwart", { pePctile: d("1") })).toBe("0.0000");
    expect(() => v("stalwart", { pePctile: d("1.2") })).toThrow(LynchInputError);
    // Cyclical: 0.6 × band(PB 0.8) + 0.4 × (10 − 0.5 × 10) = 0.6 × 25/3 + 2 = 7 (default cycle position 0.5)
    const cyc = computeValuationScore("cyclical", { pb: d("0.8") });
    expect(formatExact(cyc.score, 4)).toBe("7.0000");
    expect(cyc.defaultsUsed).toEqual(["c_cyclical_cycle_pos_default"]);
    expect(v("cyclical", { pb: d("0.8"), cyclePos: d("0.3") })).toBe("7.8000");
    expect(v("asset_play", { pNav: d("0.5") })).toBe("10.0000");
    expect(v("asset_play", { pNav: d("0.65") })).toBe("7.5000");
    expect(v("asset_play", { pNav: d("1.0") })).toBe("2.5000");
    expect(v("asset_play", { pNav: d("1.5") })).toBe("0.0000");
    // Slow Grower: 0.7 × min(4.5/6 × 10, 10) + 0.3 × 0.7 × 10 = 5.25 + 2.1 (default cover 0.7)
    expect(v("slow_grower", { divYieldPct: d("4.5") })).toBe("7.3500");
    expect(v("slow_grower", { divYieldPct: d("9"), payoutCover: d("1") })).toBe("10.0000");
    expect(v("slow_grower", { divYieldPct: d("4.5"), payoutCover: d("0.8") })).toBe("7.6500");
    // Turnaround: 0.6 × survivability × 10 + 0.4 × band(EV/norm; 6/12/20), default multiple 12 -> band 5
    const turn = computeValuationScore("turnaround", { survivability: d("0.5") });
    expect(formatExact(turn.score, 4)).toBe("5.0000");
    expect(turn.defaultsUsed).toEqual(["c_turn_ev_default"]);
    expect(v("turnaround", { survivability: d("0.5"), evNormEarn: d("16") })).toBe("4.0000");
    expect(v("turnaround", { survivability: d("0.6"), evNormEarn: d("9") })).toBe("6.6000");
    expect(v("turnaround", { survivability: d("1"), evNormEarn: d("4") })).toBe("10.0000");
    // Undefined categories (Story Stock) and missing required inputs are rejected.
    expect(() => computeValuationScore("story_stock", { peg: d("1") })).toThrow(LynchInputError);
    expect(() => parseLynchCategory("Story Stock")).toThrow(LynchInputError);
    expect(parseLynchCategory("Fast Grower")).toBe("fast_grower");
    expect(parseLynchCategory("困境反转")).toBe("turnaround");
    expect(() => computeValuationScore("fast_grower", {})).toThrow(LynchInputError);
    expect(() => computeValuationScore("turnaround", {})).toThrow(LynchInputError);

    // --- Block A1 thresholds (Net Debt / EBITDA <1 yes, 1–2.5 partial, >2.5 no) ---
    expect(markA1FromNetDebtToEbitda(d("-0.5"))).toBe("yes");
    expect(markA1FromNetDebtToEbitda(d("0.99"))).toBe("yes");
    expect(markA1FromNetDebtToEbitda(d("1"))).toBe("partial");
    expect(markA1FromNetDebtToEbitda(d("2.5"))).toBe("partial");
    expect(markA1FromNetDebtToEbitda(d("2.51"))).toBe("no");

    // --- Block B from fundamentals, every boundary ---
    const b = (f: Parameters<typeof computeBlockBFromFundamentals>[0]) => {
      const res = computeBlockBFromFundamentals(f);
      return { marks: Object.fromEntries(res.items.map((i) => [i.id, i.mark])), res };
    };
    expect(b({ revenueGrowthPct: d("15") }).marks.B1_rev_growth).toBe("yes");
    expect(b({ revenueGrowthPct: d("14.99") }).marks.B1_rev_growth).toBe("partial");
    expect(b({ revenueGrowthPct: d("5") }).marks.B1_rev_growth).toBe("partial");
    expect(b({ revenueGrowthPct: d("4.99") }).marks.B1_rev_growth).toBe("no");
    expect(b({}).marks.B1_rev_growth).toBe("partial");
    expect(b({}).res.missing.map((m) => m.key)).toEqual([
      "revenue_growth",
      "earnings_growth",
      "roe_roic",
      "operating_cash_flow_ttm",
      "capex_ttm",
      "inventory_growth",
    ]);
    expect(b({ revenueGrowthPct: d("10"), earningsGrowthPct: d("10") }).marks.B2_earn_ge_rev).toBe("yes");
    expect(b({ revenueGrowthPct: d("10"), earningsGrowthPct: d("5") }).marks.B2_earn_ge_rev).toBe("partial");
    expect(b({ revenueGrowthPct: d("10"), earningsGrowthPct: d("0") }).marks.B2_earn_ge_rev).toBe("no");
    expect(b({ revenueGrowthPct: d("-10"), earningsGrowthPct: d("-3") }).marks.B2_earn_ge_rev).toBe("yes");
    expect(b({ revenueGrowthPct: d("10"), earningsGrowthPct: d("-3") }).marks.B2_earn_ge_rev).toBe("no");
    expect(b({ roePct: d("15") }).marks.B3_roic).toBe("partial");
    expect(b({ roePct: d("15.01") }).marks.B3_roic).toBe("yes");
    expect(b({ roicPct: d("8") }).marks.B3_roic).toBe("partial");
    expect(b({ roicPct: d("7.99") }).marks.B3_roic).toBe("no");
    expect(b({ roePct: d("20"), roicPct: d("10") }).marks.B3_roic).toBe("partial");
    expect(b({ roePct: d("20"), roicPct: d("10.02") }).marks.B3_roic).toBe("yes");
    // B4 uses FCF = OCF − |capex| (fixes §6: old code looked at OCF only); falls back to OCF with explicit basis.
    const fcfNeg = b({ operatingCashFlow: d("100"), capex: d("120") });
    expect(fcfNeg.marks.B4_fcf).toBe("no");
    expect(fcfNeg.res.items.find((i) => i.id === "B4_fcf")?.rule).toBe("fcf");
    expect(b({ operatingCashFlow: d("100"), capex: d("-30") }).res.items.find((i) => i.id === "B4_fcf")?.values).toEqual({
      freeCashFlow: "70",
    });
    const ocfOnly = b({ operatingCashFlow: d("100") });
    expect(ocfOnly.marks.B4_fcf).toBe("yes");
    expect(ocfOnly.res.items.find((i) => i.id === "B4_fcf")?.rule).toBe("ocf_fallback");
    expect(ocfOnly.res.items.find((i) => i.id === "B4_fcf")?.basis).toContain("口径回退");
    expect(ocfOnly.res.missing.map((m) => m.key)).toContain("capex_ttm");
    expect(b({ operatingCashFlow: d("-1"), capex: d("0") }).marks.B4_fcf).toBe("no");
    // B5 real comparison (old code hard-coded partial).
    expect(b({ revenueGrowthPct: d("12"), inventoryGrowthPct: d("10") }).marks.B5_inventory).toBe("yes");
    expect(b({ revenueGrowthPct: d("12"), inventoryGrowthPct: d("12") }).marks.B5_inventory).toBe("yes");
    expect(b({ revenueGrowthPct: d("10"), inventoryGrowthPct: d("12") }).marks.B5_inventory).toBe("no");
    const invMissing = b({ revenueGrowthPct: d("10") });
    expect(invMissing.marks.B5_inventory).toBe("partial");
    expect(invMissing.res.missing.map((m) => m.key)).toContain("inventory_growth");

    // --- Composite, Block K and verdict boundaries ---
    const allYes = computeLynchScore({
      blockA: marks(BLOCK_A_ITEMS, ["yes", "yes", "yes", "yes", "yes", "yes"]),
      blockB: marks(BLOCK_B_ITEMS, ["yes", "yes", "yes", "yes", "yes"]),
      blockK: marks(BLOCK_K_ITEMS, Array(10).fill("yes")),
      valuationScore: exact(d("10")),
    });
    expect(allYes.composite).toBe("10");
    expect(allYes.verdict).toBe("typical");
    const allNo = computeLynchScore({
      blockA: marks(BLOCK_A_ITEMS, Array(6).fill("no")),
      blockB: marks(BLOCK_B_ITEMS, Array(5).fill("no")),
      blockK: marks(BLOCK_K_ITEMS, Array(10).fill("no")),
      valuationScore: exact(d("0")),
    });
    expect(allNo.composite).toBe("0");
    expect(allNo.verdictLabel).toBe("不符合，跳过");
    const kOnly = computeLynchScore({
      blockA: marks(BLOCK_A_ITEMS, Array(6).fill("no")),
      blockB: marks(BLOCK_B_ITEMS, Array(5).fill("no")),
      blockK: marks(BLOCK_K_ITEMS, ["yes", "yes", "partial", ...Array(7).fill("no")]),
      valuationScore: exact(d("0")),
    });
    expect(formatExact(kOnly.kSum, 1)).toBe("2.5");
    expect(formatExact(kOnly.kSub, 2)).toBe("2.50");
    // composite = round(0.90 × 0 + 0.10 × 2.5, 1) = round(0.25, 1) = 0.3 (ROUND_HALF_UP on the exact value)
    expect(kOnly.composite).toBe("0.3");
    expect(verdictFor(d("8.0"))).toBe("typical");
    expect(verdictFor(d("7.9"))).toBe("partial_strong");
    expect(verdictFor(d("6.5"))).toBe("partial_strong");
    expect(verdictFor(d("6.4"))).toBe("neutral");
    expect(verdictFor(d("5.0"))).toBe("neutral");
    expect(verdictFor(d("4.9"))).toBe("skip");
    expect(() =>
      computeLynchScore({
        blockA: { ...marks(BLOCK_A_ITEMS, Array(6).fill("yes")), A6_buyback: "maybe" as Mark },
        blockB: marks(BLOCK_B_ITEMS, Array(5).fill("yes")),
        blockK: marks(BLOCK_K_ITEMS, Array(10).fill("yes")),
        valuationScore: exact(d("5")),
      }),
    ).toThrow(LynchInputError);

    // --- MRVL 2026-07-29: A=4.5/6→7.5, B=4/5→8.0, PEG 1.9→C=1.4; 财务 5.82, 特征 1.0, 综合 5.3 ---
    const mrvl = computeLynchScore({
      blockA: marks(BLOCK_A_ITEMS, ["partial", "yes", "partial", "yes", "partial", "yes"]),
      blockB: marks(BLOCK_B_ITEMS, ["yes", "yes", "partial", "yes", "partial"]),
      blockK: marks(BLOCK_K_ITEMS, ["no", "no", "no", "no", "no", "no", "no", "no", "yes", "no"]),
      valuationScore: computeValuationScore("fast_grower", { peg: d("1.9") }).score,
    });
    expect(exCmp(mrvl.aSum, exact(d("4.5")))).toBe(0);
    expect(exCmp(mrvl.aSub, exact(d("7.5")))).toBe(0);
    expect(exCmp(mrvl.bSub, exact(d("8")))).toBe(0);
    expect(exCmp(mrvl.c, exact(d("1.4")))).toBe(0);
    expect(exCmp(mrvl.financial, exact(d("5.82")))).toBe(0);
    expect(exCmp(mrvl.kSub, exact(d("1")))).toBe(0);
    expect(exCmp(mrvl.compositeExact, exact(d("5.338")))).toBe(0);
    expect(mrvl.composite).toBe("5.3");
    expect(mrvl.verdictLabel).toBe("中性，等催化剂或更好价位");

    // --- POOL 2026-07-07: A=5.5/6→9.17 (exactly 55/6), B=2.5/5→5.0, pe_pctile 0.4→C=6.0; 财务 6.97, 特征 3.0, 综合 6.6 ---
    const pool = computeLynchScore({
      blockA: marks(BLOCK_A_ITEMS, ["yes", "yes", "yes", "yes", "yes", "partial"]),
      blockB: marks(BLOCK_B_ITEMS, ["partial", "partial", "yes", "partial", "no"]),
      blockK: marks(BLOCK_K_ITEMS, ["yes", "yes", "no", "no", "no", "yes", "no", "no", "no", "no"]),
      valuationScore: computeValuationScore("stalwart", { pePctile: d("0.4") }).score,
    });
    expect(exCmp(pool.aSub, exDiv(exact(d("55")), exact(d("6"))))).toBe(0);
    expect(formatExact(pool.aSub, 2)).toBe("9.17");
    expect(exCmp(pool.bSub, exact(d("5")))).toBe(0);
    expect(exCmp(pool.c, exact(d("6")))).toBe(0);
    expect(exCmp(pool.financial, exDiv(exact(d("209")), exact(d("30"))))).toBe(0);
    expect(formatExact(pool.financial, 2)).toBe("6.97");
    expect(exCmp(pool.kSub, exact(d("3")))).toBe(0);
    expect(exCmp(pool.compositeExact, exact(d("6.57")))).toBe(0);
    expect(pool.composite).toBe("6.6");
    expect(pool.verdictLabel).toBe("部分符合（偏强）");
  });

  it("declares every method constant in the extension manifest and converts them to verifier MethodConstantDeclarations", () => {
    const manifest = defaultLynchManifest();
    expect(manifest.id).toBe("lynch");
    expect(manifest.version).toBe("1.0.0");
    expect(manifest.entries).toEqual([{ id: "advise", kind: "native", title: "生成 Lynch 建议" }]);
    const expected: Record<string, [string, string]> = {
      a1_nd_ebitda_yes_below: ["1", "method_threshold"],
      a1_nd_ebitda_no_above: ["2.5", "method_threshold"],
      b1_rev_growth_yes_min: ["15", "percent"],
      b1_rev_growth_partial_min: ["5", "percent"],
      b3_return_yes_above: ["15", "percent"],
      b3_return_partial_min: ["8", "percent"],
      c_fast_peg_bp1: ["0.5", "method_threshold"],
      c_fast_score_bp1: ["10", "method_threshold"],
      c_fast_peg_bp2: ["1", "method_threshold"],
      c_fast_score_bp2: ["6", "method_threshold"],
      c_fast_peg_bp3: ["1.5", "method_threshold"],
      c_fast_score_bp3: ["3", "method_threshold"],
      c_fast_peg_bp4: ["2", "method_threshold"],
      c_fast_score_bp4: ["1", "method_threshold"],
      c_fast_score_bp5: ["0", "method_threshold"],
      c_stalwart_scale: ["10", "method_threshold"],
      c_cyclical_pb_cheap: ["0.6", "method_threshold"],
      c_cyclical_pb_mid: ["1.2", "method_threshold"],
      c_cyclical_pb_rich: ["2", "method_threshold"],
      c_cyclical_w_pb: ["0.6", "method_threshold"],
      c_cyclical_w_cycle: ["0.4", "method_threshold"],
      c_cyclical_cycle_pos_default: ["0.5", "method_threshold"],
      c_asset_pnav_cheap: ["0.5", "method_threshold"],
      c_asset_pnav_mid: ["0.8", "method_threshold"],
      c_asset_pnav_rich: ["1.2", "method_threshold"],
      c_slow_div_yield_cap: ["6", "percent"],
      c_slow_w_div: ["0.7", "method_threshold"],
      c_slow_w_cover: ["0.3", "method_threshold"],
      c_slow_cover_default: ["0.7", "method_threshold"],
      c_turn_w_surv: ["0.6", "method_threshold"],
      c_turn_w_ev: ["0.4", "method_threshold"],
      c_turn_ev_cheap: ["6", "method_threshold"],
      c_turn_ev_mid: ["12", "method_threshold"],
      c_turn_ev_rich: ["20", "method_threshold"],
      c_turn_ev_default: ["12", "method_threshold"],
      w_fin_a: ["0.4", "method_threshold"],
      w_fin_b: ["0.3", "method_threshold"],
      w_fin_c: ["0.3", "method_threshold"],
      w_comp_fin: ["0.9", "method_threshold"],
      w_comp_k: ["0.1", "method_threshold"],
      verdict_typical_min: ["8", "method_threshold"],
      verdict_partial_strong_min: ["6.5", "method_threshold"],
      verdict_neutral_min: ["5", "method_threshold"],
    };
    for (const [key, [value, unit]] of Object.entries(expected)) {
      const c = manifest.constants[key as keyof typeof manifest.constants];
      expect(c, key).toBeDefined();
      expect([c.value, c.unit], key).toEqual([value, unit]);
    }
    expect(manifest.constants.w_fin_a.literal).toBe("0.40");
    expect(manifest.constants.verdict_typical_min.literal).toBe("8.0");

    const decls = toMethodConstantDeclarations(manifest);
    expect(decls).toHaveLength(LYNCH_METHOD_CONSTANT_KEYS.length);
    for (const decl of decls) expect(decl.uri).toMatch(/^method:\/\/lynch\/[a-z0-9_]+$/);
    expect(new Set(decls.map((x) => x.uri)).size).toBe(decls.length);

    // The declarations plug straight into packages/ai's verifier.
    const registry = new SessionFactRegistry();
    const okText =
      "PEG 高于 2.0[method:lynch/c_fast_peg_bp4] 估值分降到 1[method://lynch/c_fast_score_bp4]；营收增速低于 5%[method:lynch/b1_rev_growth_partial_min] 记不符合；财务权重 0.40[method:lynch/w_fin_a]。";
    expect(verifyNumericProvenance(okText, registry, { sessionId: "s", declaredMethodConstants: decls }).valid).toBe(true);
    const undeclared = verifyNumericProvenance("PEG 低于 1[method:lynch/peg_cheap] 算便宜", registry, {
      sessionId: "s",
      declaredMethodConstants: decls,
    });
    expect(undeclared.errors.map((e) => e.code)).toEqual(["undeclared_method_constant"]);
    const wrongValue = verifyNumericProvenance("PEG 高于 2.5[method:lynch/c_fast_peg_bp4]", registry, {
      sessionId: "s",
      declaredMethodConstants: decls,
    });
    expect(wrongValue.errors.map((e) => e.code)).toEqual(["method_value_mismatch"]);
    const wrongContext = verifyNumericProvenance("营收增速低于 5 倍[method:lynch/b1_rev_growth_partial_min]", registry, {
      sessionId: "s",
      declaredMethodConstants: decls,
    });
    expect(wrongContext.errors.map((e) => e.code)).toEqual(["method_context_mismatch"]);

    // Loader rejections: page entries, native on non-builtin, write grants, missing / unknown / duplicate constants.
    const raw = JSON.parse(JSON.stringify(rawManifest()));
    expect(() => parseLynchManifest({ ...raw, entries: [{ id: "advise", kind: "page", title: "x" }] })).toThrow(
      LynchManifestError,
    );
    expect(() => parseLynchManifest({ ...raw, builtin: false })).toThrow(/native/);
    expect(() => parseLynchManifest({ ...raw, grants: [...raw.grants, "note_write"] })).toThrow(/只读/);
    expect(() => parseLynchManifest({ ...raw, methodConstants: raw.methodConstants.slice(1) })).toThrow(/缺少/);
    expect(() =>
      parseLynchManifest({ ...raw, methodConstants: [...raw.methodConstants, { ...raw.methodConstants[0], key: "peg_cheap" }] }),
    ).toThrow(/未知/);
    expect(() => parseLynchManifest({ ...raw, methodConstants: [...raw.methodConstants, raw.methodConstants[0]] })).toThrow(
      /重复/,
    );
    expect(() =>
      parseLynchManifest({
        ...raw,
        methodConstants: raw.methodConstants.map((c: { key: string }) => (c.key === "w_fin_a" ? { ...c, value: "0.4x" } : c)),
      }),
    ).toThrow(/十进制/);
  });

  it("normalizes US/HK/A-share symbols without misclassifying HK or A-shares as US", async () => {
    const n = (raw: string, hint?: string) => {
      const r = normalizeSymbol(raw, hint);
      return [r.market, r.canonical, r.futu];
    };
    expect(n("AAPL")).toEqual(["US", "AAPL", "US.AAPL"]);
    expect(n("nvda")).toEqual(["US", "NVDA", "US.NVDA"]);
    expect(n("BRK-B")).toEqual(["US", "BRK.B", "US.BRK.B"]);
    expect(n("US.MRVL")).toEqual(["US", "MRVL", "US.MRVL"]);
    expect(n("0700.HK")).toEqual(["HK", "0700.HK", "HK.00700"]);
    expect(n("700.hk")).toEqual(["HK", "0700.HK", "HK.00700"]);
    expect(n("2318.HK")).toEqual(["HK", "2318.HK", "HK.02318"]);
    expect(n("1810.HK")).toEqual(["HK", "1810.HK", "HK.01810"]);
    expect(n("HK.09896")).toEqual(["HK", "9896.HK", "HK.09896"]);
    expect(n("00700")).toEqual(["HK", "0700.HK", "HK.00700"]);
    expect(n("600519.SS")).toEqual(["CN", "600519.SS", "SH.600519"]);
    expect(n("600519.SH")).toEqual(["CN", "600519.SS", "SH.600519"]);
    expect(n("SH.600519")).toEqual(["CN", "600519.SS", "SH.600519"]);
    expect(n("300308.SZ")).toEqual(["CN", "300308.SZ", "SZ.300308"]);
    expect(n("300866")).toEqual(["CN", "300866.SZ", "SZ.300866"]);
    expect(n("000001")).toEqual(["CN", "000001.SZ", "SZ.000001"]);
    expect(n("688981")).toEqual(["CN", "688981.SS", "SH.688981"]);
    expect(n("830799")).toEqual(["CN", "830799.BJ", "BJ.830799"]);
    // Regression for lynch-source.md §6: none of the repo's HK / A-share spellings may come out as US.
    for (const raw of ["1810.HK", "HK.09896", "300308.SZ", "300866", "0700.HK", "2318.HK", "600519.SS"]) {
      expect(normalizeSymbol(raw).market, raw).not.toBe("US");
      expect(normalizeSymbol(raw).futu.startsWith("US."), raw).toBe(false);
    }
    expect(() => normalizeSymbol("")).toThrow(SymbolNormalizationError);
    expect(() => normalizeSymbol("12345678")).toThrow(SymbolNormalizationError);
    expect(() => normalizeSymbol("60051.SS")).toThrow(SymbolNormalizationError);
    expect(() => normalizeSymbol("ABC", "HK")).toThrow(SymbolNormalizationError);
    expect(() => normalizeSymbol("0700", "CN")).toThrow(SymbolNormalizationError);

    // The ledger lookup resolves any spelling to the stored instrument.
    const { dbPath, ids } = await seedLedger(COMPANIES);
    const db = openLedgerReader(dbPath);
    try {
      expect(findInstrumentIdBySymbol(db, "3999.HK")).toBe(ids.get("asset-hk-futu"));
      expect(findInstrumentIdBySymbol(db, "HK.3999")).toBe(ids.get("asset-hk-futu"));
      expect(findInstrumentIdBySymbol(db, "SZ.300866")).toBe(ids.get("turnaround-cn-bare"));
      expect(findInstrumentIdBySymbol(db, "601999.SH")).toBe(ids.get("slow-cn"));
      expect(findInstrumentIdBySymbol(db, "HK.08512")).toBe(ids.get("cyclical-hk"));
      expect(findInstrumentIdBySymbol(db, "xchp")).toBe(ids.get("fast-full-us"));
      expect(findInstrumentIdBySymbol(db, "8513.HK")).toBeNull();
    } finally {
      db.close();
    }
  });

  it("recomputes valuation inputs and composite score from live ledger prices instead of freezing them", async () => {
    const base = COMPANIES[0] as CompanySpec;
    const { dbPath, ids } = await seedLedger([base]);
    const instrumentId = ids.get(base.key) as number;
    const tUp = inst("2026-12-18T21:00:00.000Z");
    const tDown = inst("2026-12-19T21:00:00.000Z");
    const writer = await openLedgerWriter(dbPath);
    try {
      writer.repo.insertPricePoint({
        instrumentId,
        asOf: tUp,
        connectorId: 10,
        recordedAt: tUp,
        price: { amount: d("245"), currency: ccy("USD") },
      });
      writer.repo.insertPricePoint({
        instrumentId,
        asOf: tDown,
        connectorId: 10,
        recordedAt: tDown,
        price: { amount: d("40"), currency: ccy("USD") },
      });
    } finally {
      writer.close();
    }

    const db = openLedgerReader(dbPath);
    try {
      const run = (knownAt: Instant) => {
        const registry = new SessionFactRegistry();
        const sessionId = `dyn-${knownAt}`;
        const ev = evaluateInstrumentFromLedger(db, { instrumentId, knownAt, sessionId, registry, judgments: base.judgments });
        return { ev, registry, sessionId };
      };
      const atBase = run(KNOWN_AT);
      const atUp = run(inst("2026-12-19T07:00:00.000Z"));
      const atDown = run(inst("2026-12-20T07:00:00.000Z"));

      // Price 95 -> P/E 38 -> PEG 1.9 -> C 1.4 -> composite 5.3 (same as the MRVL benchmark shape)
      expect(atBase.ev.priceFact?.value).toBe("95");
      expect(atBase.ev.comparable.pe?.value).toBe("38");
      expect(atBase.ev.comparable.peg?.value).toBe("1.9");
      expect(formatExact(atBase.ev.score.c, 2)).toBe("1.40");
      expect(atBase.ev.score.composite).toBe("5.3");
      // Price 245 -> P/E 98 -> PEG 4.9 -> C 0 -> composite drops (§6: the old pipeline froze PEG at 1.9 and kept 5.3)
      expect(atUp.ev.priceFact?.value).toBe("245");
      expect(atUp.ev.comparable.pe?.value).toBe("98");
      expect(atUp.ev.comparable.peg?.value).toBe("4.9");
      expect(formatExact(atUp.ev.score.c, 2)).toBe("0.00");
      expect(atUp.ev.score.composite).toBe("4.9");
      expect(atUp.ev.score.verdict).toBe("skip");
      // Price 40 -> P/E 16 -> PEG 0.8 -> C 7.6 -> composite rises
      expect(atDown.ev.comparable.peg?.value).toBe("0.8");
      expect(formatExact(atDown.ev.score.c, 2)).toBe("7.60");
      expect(atDown.ev.score.composite).toBe("7");
      expect(atDown.ev.score.verdict).toBe("partial_strong");
      // Bitemporal: re-evaluating at the original knownAt still sees only the original price.
      expect(run(KNOWN_AT).ev.score.composite).toBe("5.3");

      // Every run's report re-verifies with zero violations against its own session facts.
      for (const r of [atBase, atUp, atDown]) {
        const report = buildLynchReport(r.ev, { thesis: base.thesis, registry: r.registry });
        const verdict = verifyLynchReport(report, r.registry, {
          sessionId: r.sessionId,
          knownAt: r.ev.knownAt,
          theses: base.thesis ? [base.thesis] : [],
        });
        expect(verdict.provenance.errors).toEqual([]);
        expect(verdict.valid).toBe(true);
      }
      // A stale report (base price) cited against the newer session is rejected: numbers are bound to their own session.
      const stale = buildLynchReport(atBase.ev, { thesis: base.thesis, registry: atBase.registry });
      const crossSession = verifyLynchReport(stale, atUp.registry, {
        sessionId: atUp.sessionId,
        knownAt: atUp.ev.knownAt,
        theses: base.thesis ? [base.thesis] : [],
      });
      expect(crossSession.valid).toBe(false);
      expect(crossSession.provenance.errors.some((e) => e.code === "unknown_fact")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("parses and compares thesis falsifiers into triggered/clear/missing_data/qualitative_review with note line citations", () => {
    expect(parseFalsifier("PEG > 2")).toEqual({
      kind: "quantitative",
      metric: "peg",
      operator: "gt",
      threshold: "2",
      thresholdIsPercent: false,
    });
    expect(parseFalsifier("P/E > 30")).toMatchObject({ kind: "quantitative", metric: "pe", operator: "gt", threshold: "30" });
    expect(parseFalsifier("市盈率高于 45 倍")).toMatchObject({
      kind: "quantitative",
      metric: "pe",
      operator: "gt",
      threshold: "45",
    });
    expect(parseFalsifier("净负债/EBITDA > 2.5")).toMatchObject({ metric: "net_debt_to_ebitda", threshold: "2.5" });
    expect(parseFalsifier("营收增速 < 5%")).toMatchObject({ metric: "revenue_growth", operator: "lt", threshold: "5" });
    expect(parseFalsifier("ROE < 8%")).toMatchObject({ metric: "roe", operator: "lt", threshold: "8" });
    expect(parseFalsifier("ROIC ≤ 8")).toMatchObject({ metric: "roic", operator: "lte", threshold: "8" });
    expect(parseFalsifier("营收增速跌破 －３％")).toMatchObject({ metric: "revenue_growth", operator: "lt", threshold: "-3" });
    expect(parseFalsifier("数据中心营收连续两季同比下滑").kind).toBe("qualitative");
    expect(parseFalsifier("PEG > 2%").kind).toBe("qualitative");
    expect(parseFalsifier("营收增速 < 3 倍").kind).toBe("qualitative");

    const t = thesis("DEMO", 12, ["PEG > 2", "ROE < 8%", "ROIC < 8%", "P/E > 30", "管理层换人"]);
    const checks = checkFalsifiers(t, {
      peg: { value: d("2.35"), factId: "f_peg", precision: 2 },
      roe: { value: d("12"), factId: "f_roe", precision: 2 },
      pe: { value: d("30"), factId: "f_pe", precision: 2 },
    });
    expect(checks.map((c) => c.status)).toEqual(["triggered", "clear", "missing_data", "clear", "qualitative_review"]);
    expect(checks.map((c) => c.ref)).toEqual([
      "note://theses/DEMO.md@12#L6",
      "note://theses/DEMO.md@12#L7",
      "note://theses/DEMO.md@12#L8",
      "note://theses/DEMO.md@12#L9",
      "note://theses/DEMO.md@12#L10",
    ]);
    expect(() => checkFalsifiers({ ...t, notePath: "notes/DEMO.txt" }, {})).toThrow();
    expect(() => checkFalsifiers({ ...t, revision: 0 }, {})).toThrow();
  });

  it("evaluates 10 sample companies from a SQLite ledger into six-section advice with cited falsifiers, explicit missing data, and zero provenance violations", async () => {
    expect(COMPANIES).toHaveLength(10);
    expect(new Set(COMPANIES.map((c) => c.expected.category))).toEqual(
      new Set(["fast_grower", "stalwart", "cyclical", "asset_play", "slow_grower", "turnaround"]),
    );
    expect(new Set(COMPANIES.map((c) => c.market))).toEqual(new Set(["US", "HK", "CN"]));
    const statusesCovered = new Set(COMPANIES.flatMap((c) => c.expected.falsifiers));
    expect(statusesCovered).toEqual(new Set(["triggered", "clear", "missing_data", "qualitative_review"]));

    const { dbPath, ids } = await seedLedger(COMPANIES);
    const db = openLedgerReader(dbPath);
    const expectedTitles = LYNCH_REPORT_SECTIONS.map((s) => s.title);
    let trueValid = 0;
    let falseRejections = 0;
    let tamperedCaught = 0;
    let tamperedTotal = 0;
    try {
      for (const company of COMPANIES) {
        const registry = new SessionFactRegistry();
        const sessionId = `v9-${company.key}`;
        const ev = evaluateInstrumentFromLedger(db, {
          instrumentId: ids.get(company.key) as number,
          knownAt: KNOWN_AT,
          sessionId,
          registry,
          judgments: company.judgments,
        });
        const label = `${company.key} (${company.symbol})`;

        // Category is one of the six and consistent with ledger data.
        expect(ev.category, label).toBe(company.expected.category);
        expect(ev.categoryCheck.status, `${label}: ${ev.categoryCheck.reason}`).not.toBe("questionable");
        expect(ev.instrument.normalized.market, label).toBe(company.market);
        expect(ev.valuation.status, label).toBe(company.expected.valuationStatus);

        // Missing data is explicit and complete.
        const missingKeys = ev.missingData.map((m) => m.key);
        for (const key of company.expected.missingKeys) expect(missingKeys, `${label} missing ${key}`).toContain(key);
        if (company.expected.missingKeys.length === 0) {
          expect(
            missingKeys.filter((k) => !k.startsWith("judgment_")),
            label,
          ).toEqual([]);
        }

        const report = buildLynchReport(ev, { thesis: company.thesis, registry });
        // Six fixed sections, in order, exactly once.
        expect(
          parseReportSections(report.text).map((s) => s.title),
          label,
        ).toEqual(expectedTitles);
        for (const s of report.sections) expect(s.body.trim().length, `${label} ${s.title}`).toBeGreaterThan(0);
        const missingBody = report.sections.find((s) => s.key === "missing")?.body ?? "";
        if (ev.missingData.length === 0) {
          expect(missingBody, label).toContain("无");
        } else {
          for (const m of ev.missingData) expect(missingBody, `${label} missing label`).toContain(m.label);
        }
        if (ev.valuation.status === "missing") {
          expect(report.sections.find((s) => s.key === "conclusion")?.body, label).toContain("估值输入缺数据");
        }

        // Every falsifier is classified as expected and cited back to its line and revision.
        expect(
          report.falsifierChecks.map((c) => c.status),
          label,
        ).toEqual(company.expected.falsifiers);
        const falsifierBody = report.sections.find((s) => s.key === "falsifiers")?.body ?? "";
        for (const check of report.falsifierChecks) {
          const ref = `note://theses/${company.thesis?.instrument}.md@${company.thesis?.revision}#L${check.lineNo}`;
          expect(check.ref, label).toBe(ref);
          expect(falsifierBody, label).toContain(ref);
        }
        if (company.thesis) {
          for (const line of [...company.thesis.buyThesis, ...company.thesis.sellCriteria]) {
            expect(report.text, label).toContain(`#L${line.lineNo}`);
          }
        } else {
          expect(falsifierBody, label).toContain("还没有写持仓逻辑");
        }

        // Whole-report provenance: 0 violations (0 true errors, 0 false rejections).
        const verdict = verifyLynchReport(report, registry, {
          sessionId,
          knownAt: KNOWN_AT,
          theses: company.thesis ? [company.thesis] : [],
        });
        expect(verdict.provenance.errors, `${label}\n${report.text}`).toEqual([]);
        expect(verdict.noteRefErrors, label).toEqual([]);
        expect(verdict.structureOk, label).toBe(true);
        expect(verdict.valid, label).toBe(true);
        expect(verdict.provenance.checkedNumbers.length, label).toBeGreaterThan(20);
        if (verdict.valid) trueValid += 1;
        else falseRejections += 1;

        // Tampering is caught: a changed composite, a stripped citation, and a wrong note line.
        const compositeCite = `[fact:${ev.scoreFacts.composite.factId}]`;
        const shown = `${formatExact(exact(ev.scoreFacts.composite.value), 1)}${compositeCite}`;
        expect(report.text, label).toContain(shown);
        const bumped = ev.score.composite === "9.9" ? "1.1" : "9.9";
        const tampers = [report.text.replace(shown, `${bumped}${compositeCite}`), report.text.replace(compositeCite, "")];
        if (report.noteRefs[0])
          tampers.push(report.text.replace(report.noteRefs[0], report.noteRefs[0].replace(/#L\d+$/, "#L999")));
        for (const tampered of tampers) {
          tamperedTotal += 1;
          const res = verifyLynchReport(tampered, registry, {
            sessionId,
            knownAt: KNOWN_AT,
            theses: company.thesis ? [company.thesis] : [],
            knownTickers: report.knownTickers,
          });
          if (!res.valid) tamperedCaught += 1;
        }
      }
    } finally {
      db.close();
    }
    expect({ trueValid, falseRejections }).toEqual({ trueValid: 10, falseRejections: 0 });
    expect(tamperedCaught).toBe(tamperedTotal);
    expect(tamperedTotal).toBeGreaterThanOrEqual(29);
  });
});

function rawManifest(): {
  grants: string[];
  methodConstants: { key: string; value: string }[];
  [k: string]: unknown;
} {
  // Rebuild the raw JSON shape from the parsed default manifest (keeps the test independent of the file path).
  const m = defaultLynchManifest();
  return {
    id: m.id,
    version: m.version,
    builtin: m.builtin,
    displayName: m.displayName,
    description: m.description,
    entries: m.entries.map((e) => ({ ...e })),
    grants: [...m.grants],
    methodConstants: LYNCH_METHOD_CONSTANT_KEYS.map((key) => {
      const c = m.constants[key];
      return { key, value: c.literal, unit: c.unit, description: c.description, source: c.source };
    }),
  };
}
