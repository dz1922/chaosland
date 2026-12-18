import type { DatabaseSync } from "node:sqlite";
import {
  computeInstrumentMetrics,
  type FactRecord,
  type InstrumentMetricsResult,
  parseMonetaryUnit,
  type SessionFactRegistry,
} from "@chaosland/ai";
import {
  absDecimal,
  addDecimal,
  compareDecimal,
  type Decimal,
  divDecimal,
  type Instant,
  isZeroDecimal,
  mulDecimal,
  roundDecimal,
  subDecimal,
} from "@chaosland/kernel";
import { type ExactScore, exact, exDiv, exRound } from "./exact.js";
import { defaultLynchManifest, type LynchManifest, type LynchMethodConstantKey, lynchMethodUri } from "./manifest.js";
import {
  BLOCK_A_ITEMS,
  BLOCK_K_ITEMS,
  type BlockAItemId,
  type BlockBFundamentals,
  type BlockBItemResult,
  type BlockKItemId,
  computeBlockBFromFundamentals,
  computeLynchScore,
  computeValuationScore,
  LYNCH_CATEGORY_LABELS,
  type LynchCategory,
  LynchInputError,
  type LynchScore,
  type Mark,
  type MissingDataItem,
  markA1FromNetDebtToEbitda,
  parseLynchCategory,
  type ValuationInputs,
} from "./scoring.js";
import { type NormalizedSymbol, normalizeSymbol, SymbolNormalizationError } from "./symbols.js";
import type { FalsifierMetric, LynchMetricValue } from "./thesis.js";

const SCALE = 8;
const HUNDRED = "100" as Decimal;
const ZERO = "0" as Decimal;

export type LynchJudgment = {
  readonly mark: Mark;
  /** Model / user reason. Must be digit free (numbers belong to facts, not prose). */
  readonly reason: string;
};

/** Inputs that are inherently judgment (lynch-source.md §5). Price-dependent ratios are NEVER taken from here. */
export type LynchValuationJudgments = {
  readonly cyclePos?: Decimal;
  readonly payoutCover?: Decimal;
  readonly survivability?: Decimal;
  /** Normalized earnings used only when the ledger has no `normalized_earnings` fundamental. */
  readonly normalizedEarnings?: { readonly amount: Decimal; readonly unit: string };
};

export type LynchJudgments = {
  readonly category: LynchCategory | string;
  readonly categoryReason?: string;
  readonly blockA?: Partial<Record<BlockAItemId, LynchJudgment>>;
  readonly blockK?: Partial<Record<BlockKItemId, LynchJudgment>>;
  readonly valuation?: LynchValuationJudgments;
};

export type EvaluateLynchOptions = {
  readonly instrumentId: number;
  readonly knownAt: Instant;
  readonly asOf?: Instant;
  readonly sessionId: string;
  readonly registry: SessionFactRegistry;
  readonly toolCallId?: string;
  readonly turnId?: string;
  readonly turnIndex?: number;
  readonly turnSeq?: number;
  readonly judgments: LynchJudgments;
  readonly manifest?: LynchManifest;
};

export type ItemSource = "ledger" | "judgment" | "missing";

export type ChecklistOutcome<Id extends string> = {
  readonly id: Id;
  readonly label: string;
  readonly mark: Mark;
  readonly reason: string;
  readonly source: ItemSource;
  /** Facts that decided a ledger-scored item. */
  readonly factIds: readonly string[];
};

export type BlockBOutcome = BlockBItemResult & {
  /** Facts for each value in `values` (same keys). */
  readonly valueFacts: Readonly<Record<string, FactRecord>>;
};

export type ValuationInputOrigin = "ledger" | "judgment" | "default";

export type ValuationInputOutcome = {
  readonly name: keyof ValuationInputs;
  readonly label: string;
  readonly value: Decimal;
  readonly origin: ValuationInputOrigin;
  /** Fact for ledger / judgment inputs; null for method defaults. */
  readonly fact: FactRecord | null;
  /** Method constant for defaults. */
  readonly methodKey: LynchMethodConstantKey | null;
  readonly unitKind: "ratio" | "percent";
};

export type ValuationOutcome = {
  readonly status: "ok" | "missing";
  readonly category: LynchCategory;
  readonly ruler: string;
  readonly score: ExactScore;
  readonly inputs: readonly ValuationInputOutcome[];
  readonly constantKeys: readonly LynchMethodConstantKey[];
  readonly missingReason: string | null;
};

export type CategoryCheck = {
  readonly status: "plausible" | "questionable" | "unverifiable";
  /** Digit free. */
  readonly reason: string;
};

export type ScoreFacts = {
  readonly aSum: FactRecord;
  readonly aSub: FactRecord;
  readonly bSum: FactRecord;
  readonly bSub: FactRecord;
  readonly c: FactRecord;
  readonly kSum: FactRecord;
  readonly kSub: FactRecord;
  readonly financial: FactRecord;
  readonly composite: FactRecord;
};

export type LynchEvaluation = {
  readonly instrument: {
    readonly id: number;
    readonly symbol: string;
    readonly name: string | null;
    readonly currency: string;
    readonly normalized: NormalizedSymbol;
  };
  readonly knownAt: Instant;
  readonly sessionId: string;
  readonly category: LynchCategory;
  readonly categoryReason: string | null;
  readonly categoryCheck: CategoryCheck;
  readonly metrics: InstrumentMetricsResult;
  readonly priceFact: FactRecord | null;
  /** Comparable current values for falsifier checks (percent metrics in percent units). */
  readonly comparable: Readonly<Partial<Record<FalsifierMetric, LynchMetricValue>>>;
  readonly blockA: readonly ChecklistOutcome<BlockAItemId>[];
  readonly blockB: readonly BlockBOutcome[];
  readonly blockK: readonly ChecklistOutcome<BlockKItemId>[];
  readonly valuation: ValuationOutcome;
  readonly score: LynchScore;
  readonly scoreFacts: ScoreFacts;
  readonly missingData: readonly MissingDataItem[];
};

type FundamentalHistoryRow = {
  readonly period: string;
  readonly period_end: string;
  readonly as_of: string;
  readonly recorded_at: string;
  readonly connector_id: number;
  readonly value: Decimal;
  readonly unit: string;
};

class FactWriter {
  constructor(
    private readonly registry: SessionFactRegistry,
    private readonly ctx: {
      readonly sessionId: string;
      readonly toolCallId: string;
      readonly knownAt: Instant;
      readonly turnId?: string;
      readonly turnIndex?: number;
      readonly turnSeq?: number;
    },
    private readonly manifest: LynchManifest,
  ) {}

  private turnMeta() {
    return {
      ...(this.ctx.turnId !== undefined ? { turnId: this.ctx.turnId } : {}),
      ...(this.ctx.turnIndex !== undefined ? { turnIndex: this.ctx.turnIndex } : {}),
      ...(this.ctx.turnSeq !== undefined ? { turnSeq: this.ctx.turnSeq } : {}),
    };
  }

  derived(input: {
    readonly label: string;
    readonly value: Decimal;
    readonly unit: string;
    readonly precision: number;
    readonly formula: string;
    readonly inputFactIds: readonly string[];
    readonly constantKeys?: readonly LynchMethodConstantKey[];
    readonly toolName?: string;
    readonly note?: string;
  }): FactRecord {
    return this.registry.register({
      value: input.value,
      unit: input.unit,
      precision: input.precision,
      sessionId: this.ctx.sessionId,
      ...this.turnMeta(),
      toolCallId: this.ctx.toolCallId,
      toolName: input.toolName ?? "lynch_score",
      knownAt: this.ctx.knownAt,
      label: input.label,
      lineage: {
        kind: "derived",
        formula: input.formula,
        inputFactIds: [...input.inputFactIds],
        ...(input.constantKeys && input.constantKeys.length > 0
          ? {
              constants: input.constantKeys.map((k) => ({
                name: k,
                value: this.manifest.constants[k].value,
                uri: lynchMethodUri(k),
              })),
            }
          : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
      },
    });
  }

  /** Registers an exact score; asserts its stored value rounds to the same display as the exact rational. */
  score(
    label: string,
    x: ExactScore,
    precision: number,
    formula: string,
    inputFactIds: readonly string[],
    constantKeys: readonly LynchMethodConstantKey[],
  ): FactRecord {
    const stored = exRound(x, 12);
    const viaStored = roundDecimal(stored, precision, "half-up");
    if (!viaStored.ok || compareDecimal(viaStored.value, exRound(x, precision)) !== 0) {
      throw new Error(`score fact ${label} would display inconsistently at precision ${precision}`);
    }
    return this.derived({ label, value: stored, unit: "ratio", precision, formula, inputFactIds, constantKeys });
  }

  ledgerRow(label: string, row: FundamentalHistoryRow, instrumentId: number, metric: string): FactRecord {
    return this.registry.register({
      value: row.value,
      unit: row.unit,
      precision: 2,
      sessionId: this.ctx.sessionId,
      ...this.turnMeta(),
      toolCallId: this.ctx.toolCallId,
      toolName: "fundamentals_get",
      knownAt: this.ctx.knownAt,
      asOf: row.as_of as Instant,
      label,
      lineage: {
        kind: "fundamental",
        sourceTable: "fundamental_point",
        sourceIds: {
          instrument_id: instrumentId,
          metric,
          period: row.period,
          as_of: row.as_of,
          connector_id: row.connector_id,
          recorded_at: row.recorded_at,
        },
      },
    });
  }
}

function div(a: Decimal, b: Decimal): Decimal {
  const res = divDecimal(a, b, { scale: SCALE, rounding: "half-up" });
  if (!res.ok) throw new Error(res.error.message);
  return res.value;
}

function isPercentUnit(rawUnit: string): boolean {
  const unit = rawUnit.trim().toLowerCase();
  return unit === "percent" || unit === "%" || unit === "pct";
}

function percentFromFact(fact: FactRecord): Decimal | null {
  const unit = fact.unit.trim().toLowerCase();
  if (isPercentUnit(unit)) return fact.value;
  if (unit === "ratio" || unit === "decimal") return mulDecimal(fact.value, HUNDRED);
  return null;
}

type MoneyBase = { readonly value: Decimal; readonly currency: string; readonly fact: FactRecord };

function moneyTotal(fact: FactRecord | undefined): MoneyBase | null {
  if (!fact) return null;
  const parsed = parseMonetaryUnit(fact.unit);
  if (!parsed || parsed.isPerShare) return null;
  return { value: mulDecimal(fact.value, parsed.multiplier), currency: parsed.currency, fact };
}

function perShare(fact: FactRecord | undefined): MoneyBase | null {
  if (!fact) return null;
  const parsed = parseMonetaryUnit(fact.unit);
  if (!parsed) return null;
  return { value: mulDecimal(fact.value, parsed.multiplier), currency: parsed.currency, fact };
}

function firstFact(facts: Readonly<Record<string, FactRecord>>, ...names: string[]): FactRecord | undefined {
  for (const name of names) {
    const f = facts[name];
    if (f) return f;
  }
  return undefined;
}

function queryHistory(
  db: DatabaseSync,
  instrumentId: number,
  metric: string,
  knownAt: Instant,
  asOfCutoff: Instant,
): FundamentalHistoryRow[] {
  const rows = db
    .prepare(
      `SELECT period, period_end, as_of, recorded_at, connector_id, value, unit
       FROM fundamental_point
       WHERE instrument_id = ? AND metric = ? AND recorded_at <= ? AND as_of <= ?
       ORDER BY period_end ASC, period ASC, as_of DESC, recorded_at DESC, connector_id ASC`,
    )
    .all(instrumentId, metric, knownAt, asOfCutoff) as FundamentalHistoryRow[];
  const byPeriod = new Map<string, FundamentalHistoryRow>();
  for (const row of rows) {
    if (!byPeriod.has(row.period)) byPeriod.set(row.period, row);
  }
  return [...byPeriod.values()];
}

/** Looks up an instrument by any US/HK/A-share spelling (`0700.HK`, `HK.00700`, `700`, `600519.SH`, `SH.600519` …). */
export function findInstrumentIdBySymbol(db: DatabaseSync, rawSymbol: string): number | null {
  const target = normalizeSymbol(rawSymbol);
  const rows = db.prepare("SELECT id, symbol, market FROM instrument WHERE class != 'cash' ORDER BY id").all() as {
    id: number;
    symbol: string;
    market: string;
  }[];
  for (const row of rows) {
    try {
      const n = normalizeSymbol(row.symbol, row.market);
      if (n.canonical === target.canonical && n.market === target.market) return row.id;
    } catch (error) {
      if (!(error instanceof SymbolNormalizationError)) throw error;
    }
  }
  return null;
}

const MIN_PE_HISTORY = 3;

/**
 * §8-I: numbers in prose must come from tools. Judgment reasons are prose written by the model, so any digit in them
 * would be an unprovenanced number; reject them up front instead of letting the report fail verification later.
 */
function assertDigitFreeJudgments(j: LynchJudgments): void {
  const texts: string[] = [];
  if (j.categoryReason !== undefined) texts.push(j.categoryReason);
  for (const item of Object.values(j.blockA ?? {})) if (item) texts.push(item.reason);
  for (const item of Object.values(j.blockK ?? {})) if (item) texts.push(item.reason);
  for (const text of texts) {
    if (/[0-9０-９]/.test(text)) {
      throw new LynchInputError(`判断理由不能包含数字（数字必须来自账本或工具）：「${text}」`);
    }
  }
}

export function evaluateInstrumentFromLedger(db: DatabaseSync, options: EvaluateLynchOptions): LynchEvaluation {
  const manifest = options.manifest ?? defaultLynchManifest();
  const category = parseLynchCategory(options.judgments.category);
  assertDigitFreeJudgments(options.judgments);
  const toolCallId = options.toolCallId ?? "lynch_advise";
  const knownAt = options.knownAt;
  const asOfCutoff = options.asOf ?? knownAt;
  const writer = new FactWriter(
    options.registry,
    {
      sessionId: options.sessionId,
      toolCallId,
      knownAt,
      ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
      ...(options.turnIndex !== undefined ? { turnIndex: options.turnIndex } : {}),
      ...(options.turnSeq !== undefined ? { turnSeq: options.turnSeq } : {}),
    },
    manifest,
  );

  const metrics = computeInstrumentMetrics({
    db,
    instrumentId: options.instrumentId,
    sessionId: options.sessionId,
    ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
    ...(options.turnIndex !== undefined ? { turnIndex: options.turnIndex } : {}),
    ...(options.turnSeq !== undefined ? { turnSeq: options.turnSeq } : {}),
    toolCallId,
    knownAt,
    asOf: asOfCutoff,
    registry: options.registry,
  });

  const marketRow = db.prepare("SELECT market FROM instrument WHERE id = ?").get(options.instrumentId) as
    | { market: string }
    | undefined;
  const normalized = normalizeSymbol(metrics.symbol, marketRow?.market ?? null);

  const ff = metrics.fundamentalFacts;
  const missing: MissingDataItem[] = [];
  const addMissing = (item: MissingDataItem) => {
    if (!missing.some((m) => m.key === item.key)) missing.push(item);
  };
  const comparable: Partial<Record<FalsifierMetric, LynchMetricValue>> = {};
  const setComparable = (metric: FalsifierMetric, fact: FactRecord, value?: Decimal) => {
    comparable[metric] = { value: value ?? fact.value, factId: fact.factId, precision: fact.precision };
  };

  const priceFact = metrics.priceFact;
  const price = priceFact ? perShare(priceFact) : null;
  if (!priceFact) addMissing({ key: "price", label: "最新价格", affects: "所有随价格变化的估值输入" });

  // --- metrics_get outputs ---------------------------------------------------
  const metricFact = (entry: InstrumentMetricsResult["metrics"][keyof InstrumentMetricsResult["metrics"]]) =>
    entry.status === "ok" ? options.registry.getForSession(options.sessionId, entry.factId) : undefined;
  const peFact = metricFact(metrics.metrics.pe);
  const pegFact = metricFact(metrics.metrics.peg);
  const ndEbitdaFact = metricFact(metrics.metrics.net_debt_to_ebitda);
  const epsGrowthFact = metricFact(metrics.metrics.earnings_growth);
  if (peFact) setComparable("pe", peFact);
  if (pegFact) setComparable("peg", pegFact);
  if (ndEbitdaFact) setComparable("net_debt_to_ebitda", ndEbitdaFact);

  // --- Block B raw inputs ------------------------------------------------------
  const asPercentFact = (raw: FactRecord | undefined, label: string, formula: string): FactRecord | undefined => {
    if (!raw) return undefined;
    const pct = percentFromFact(raw);
    if (pct === null) return undefined;
    if (isPercentUnit(raw.unit) && raw.precision === 2) return raw;
    return writer.derived({
      label: `${metrics.symbol} ${label}`,
      value: pct,
      unit: "percent",
      precision: 2,
      formula,
      inputFactIds: [raw.factId],
    });
  };

  let revenueGrowthFact: FactRecord | undefined = asPercentFact(
    firstFact(ff, "revenue_growth_yoy"),
    "营收增速",
    "revenue_growth_yoy (as percent)",
  );
  if (!revenueGrowthFact) {
    const cur = moneyTotal(firstFact(ff, "revenue", "revenue_ttm"));
    const prev = moneyTotal(firstFact(ff, "revenue_prev_year"));
    if (cur && prev && cur.currency === prev.currency && !isZeroDecimal(prev.value)) {
      revenueGrowthFact = writer.derived({
        label: `${metrics.symbol} 营收增速`,
        value: mulDecimal(div(subDecimal(cur.value, prev.value), absDecimal(prev.value)), HUNDRED),
        unit: "percent",
        precision: 2,
        formula: "(revenue - revenue_prev_year) / abs(revenue_prev_year) * 100",
        inputFactIds: [cur.fact.factId, prev.fact.factId],
      });
    }
  }
  if (revenueGrowthFact) setComparable("revenue_growth", revenueGrowthFact);

  let earningsGrowthFact: FactRecord | undefined;
  let earningsBasis = "年度净利润同比";
  earningsGrowthFact = asPercentFact(firstFact(ff, "net_income_growth_yoy"), "利润增速", "net_income_growth_yoy (as percent)");
  if (!earningsGrowthFact) {
    const cur = moneyTotal(firstFact(ff, "net_income", "net_income_ttm"));
    const prev = moneyTotal(firstFact(ff, "net_income_prev_year"));
    if (cur && prev && cur.currency === prev.currency && !isZeroDecimal(prev.value)) {
      earningsGrowthFact = writer.derived({
        label: `${metrics.symbol} 利润增速`,
        value: mulDecimal(div(subDecimal(cur.value, prev.value), absDecimal(prev.value)), HUNDRED),
        unit: "percent",
        precision: 2,
        formula: "(net_income - net_income_prev_year) / abs(net_income_prev_year) * 100",
        inputFactIds: [cur.fact.factId, prev.fact.factId],
      });
    } else if (epsGrowthFact) {
      earningsGrowthFact = epsGrowthFact;
      earningsBasis = "口径：缺净利润两期数据，用每股收益同比代替";
    }
  }
  if (earningsGrowthFact) setComparable("earnings_growth", earningsGrowthFact);

  const roeRaw = asPercentFact(firstFact(ff, "roe"), "ROE", "roe (as percent)");
  const roicRaw = asPercentFact(firstFact(ff, "roic"), "ROIC", "roic (as percent)");
  const roePct = roeRaw?.value ?? null;
  const roicPct = roicRaw?.value ?? null;
  if (roeRaw) setComparable("roe", roeRaw);
  if (roicRaw) setComparable("roic", roicRaw);

  const ocf = moneyTotal(firstFact(ff, "operating_cash_flow_ttm", "operating_cash_flow"));
  const capexRaw = moneyTotal(firstFact(ff, "capex_ttm", "capex"));
  const capex = ocf && capexRaw && capexRaw.currency === ocf.currency ? capexRaw : null;

  let inventoryGrowthFact: FactRecord | undefined;
  let inventoryNotApplicable = false;
  inventoryGrowthFact = asPercentFact(firstFact(ff, "inventory_growth_yoy"), "存货增速", "inventory_growth_yoy (as percent)");
  if (!inventoryGrowthFact) {
    const cur = moneyTotal(firstFact(ff, "inventory"));
    const prev = moneyTotal(firstFact(ff, "inventory_prev_year"));
    if (cur && prev && cur.currency === prev.currency) {
      if (isZeroDecimal(prev.value) && isZeroDecimal(cur.value)) {
        inventoryNotApplicable = true;
      } else if (!isZeroDecimal(prev.value)) {
        inventoryGrowthFact = writer.derived({
          label: `${metrics.symbol} 存货增速`,
          value: mulDecimal(div(subDecimal(cur.value, prev.value), absDecimal(prev.value)), HUNDRED),
          unit: "percent",
          precision: 2,
          formula: "(inventory - inventory_prev_year) / abs(inventory_prev_year) * 100",
          inputFactIds: [cur.fact.factId, prev.fact.factId],
        });
      }
    }
  }

  const bInputs: BlockBFundamentals = {
    revenueGrowthPct: revenueGrowthFact?.value ?? null,
    earningsGrowthPct: earningsGrowthFact?.value ?? null,
    roePct,
    roicPct,
    operatingCashFlow: ocf?.value ?? null,
    capex: capex?.value ?? null,
    inventoryGrowthPct: inventoryGrowthFact?.value ?? null,
    inventoryNotApplicable,
  };
  const blockBRaw = computeBlockBFromFundamentals(bInputs, manifest);
  for (const item of blockBRaw.missing) addMissing(item);

  const moneyFact = (label: string, value: Decimal, currency: string, formula: string, inputs: readonly string[]) =>
    writer.derived({ label, value, unit: currency, precision: 2, formula, inputFactIds: inputs });

  const blockB: BlockBOutcome[] = blockBRaw.items.map((item) => {
    const valueFacts: Record<string, FactRecord> = {};
    if (item.values.revenueGrowthPct !== undefined && revenueGrowthFact) valueFacts.revenueGrowthPct = revenueGrowthFact;
    if (item.values.earningsGrowthPct !== undefined && earningsGrowthFact) valueFacts.earningsGrowthPct = earningsGrowthFact;
    if (item.values.inventoryGrowthPct !== undefined && inventoryGrowthFact) valueFacts.inventoryGrowthPct = inventoryGrowthFact;
    if (item.values.returnPct !== undefined) {
      const inputs = [roeRaw, roicRaw].filter((f): f is FactRecord => f !== undefined).map((f) => f.factId);
      valueFacts.returnPct = writer.derived({
        label: `${metrics.symbol} 资本回报（ROE/ROIC）`,
        value: item.values.returnPct,
        unit: "percent",
        precision: 2,
        formula: inputs.length === 2 ? "(roe + roic) / 2" : inputs.length === 1 && roeRaw ? "roe" : "roic",
        inputFactIds: inputs,
      });
    }
    if (item.values.freeCashFlow !== undefined && ocf && capex) {
      valueFacts.freeCashFlow = moneyFact(
        `${metrics.symbol} 自由现金流`,
        item.values.freeCashFlow,
        ocf.currency,
        "operating_cash_flow_ttm - abs(capex_ttm)",
        [ocf.fact.factId, capex.fact.factId],
      );
    }
    if (item.values.operatingCashFlow !== undefined && ocf) {
      valueFacts.operatingCashFlow = moneyFact(
        `${metrics.symbol} 经营现金流`,
        ocf.value,
        ocf.currency,
        "operating_cash_flow_ttm",
        [ocf.fact.factId],
      );
    }
    const basis = item.id === "B2_earn_ge_rev" && item.rule === "compare_growth" ? earningsBasis : item.basis;
    return { ...item, basis, valueFacts };
  });

  // --- Block A ------------------------------------------------------------------
  const judgedA = options.judgments.blockA ?? {};
  const blockA: ChecklistOutcome<BlockAItemId>[] = BLOCK_A_ITEMS.map(({ id, label }) => {
    if (id === "A1_net_cash_low_lev") {
      if (ndEbitdaFact) {
        return {
          id,
          label,
          mark: markA1FromNetDebtToEbitda(ndEbitdaFact.value, manifest),
          reason: "按账本净负债/EBITDA 自动判定",
          source: "ledger" as const,
          factIds: [ndEbitdaFact.factId],
        };
      }
      addMissing({
        key: "net_debt_to_ebitda",
        label: "净负债/EBITDA（需要净负债或有息负债与现金、EBITDA）",
        affects: "净现金/低杠杆",
      });
    }
    const j = judgedA[id];
    if (j) return { id, label, mark: j.mark, reason: j.reason, source: "judgment" as const, factIds: [] };
    if (id === "A1_net_cash_low_lev") {
      return { id, label, mark: "partial" as Mark, reason: "缺账本数据，按部分符合计", source: "missing" as const, factIds: [] };
    }
    addMissing({ key: `judgment_${id}`, label: `模型判断：${label}`, affects: "质量/业务" });
    return { id, label, mark: "partial" as Mark, reason: "缺判断，按部分符合计", source: "missing" as const, factIds: [] };
  });

  // --- Block K ------------------------------------------------------------------
  const judgedK = options.judgments.blockK ?? {};
  const blockK: ChecklistOutcome<BlockKItemId>[] = BLOCK_K_ITEMS.map(({ id, label }) => {
    const j = judgedK[id];
    if (j) return { id, label, mark: j.mark, reason: j.reason, source: "judgment" as const, factIds: [] };
    addMissing({ key: `judgment_${id}`, label: `模型判断：${label}`, affects: "特征" });
    return { id, label, mark: "partial" as Mark, reason: "缺判断，按部分符合计", source: "missing" as const, factIds: [] };
  });

  // --- Block C: recompute price-dependent valuation inputs from the ledger --------
  const vj = options.judgments.valuation ?? {};
  const inputs: ValuationInputOutcome[] = [];
  const valInputs: { -readonly [K in keyof ValuationInputs]?: Decimal } = {};
  let valuationMissing: string | null = null;
  const judgmentFact = (label: string, value: Decimal) =>
    writer.derived({
      label,
      value,
      unit: "ratio",
      precision: 2,
      formula: "judgment",
      inputFactIds: [],
      toolName: "lynch_judgment",
      note: "模型判断输入（非账本数据）",
    });
  const useJudgmentOrDefault = (
    name: keyof ValuationInputs,
    label: string,
    judged: Decimal | undefined,
    defaultKey: LynchMethodConstantKey,
  ) => {
    if (judged !== undefined) {
      const fact = judgmentFact(`${metrics.symbol} ${label}（判断）`, judged);
      valInputs[name] = judged;
      inputs.push({ name, label, value: judged, origin: "judgment", fact, methodKey: null, unitKind: "ratio" });
    } else {
      valInputs[name] = manifest.constants[defaultKey].value;
      inputs.push({
        name,
        label,
        value: manifest.constants[defaultKey].value,
        origin: "default",
        fact: null,
        methodKey: defaultKey,
        unitKind: "ratio",
      });
    }
  };
  const ledgerInput = (name: keyof ValuationInputs, label: string, fact: FactRecord, unitKind: "ratio" | "percent") => {
    valInputs[name] = fact.value;
    inputs.push({ name, label, value: fact.value, origin: "ledger", fact, methodKey: null, unitKind });
  };
  const priceRatio = (
    metricNames: readonly string[],
    label: string,
    formula: string,
  ): { fact: FactRecord | null; reason: string | null } => {
    const denomFact = firstFact(ff, ...metricNames);
    const denom = perShare(denomFact);
    if (!price || !priceFact) return { fact: null, reason: "缺最新价格" };
    if (!denom || !denomFact) return { fact: null, reason: `缺${label}所需的每股数据` };
    if (denom.currency !== price.currency) return { fact: null, reason: `${label}所需的每股数据与价格币种不一致` };
    if (compareDecimal(denom.value, ZERO) <= 0) return { fact: null, reason: `${label}所需的每股数据不为正` };
    return {
      fact: writer.derived({
        label: `${metrics.symbol} ${label}`,
        value: div(price.value, denom.value),
        unit: "ratio",
        precision: 2,
        formula,
        inputFactIds: [priceFact.factId, denomFact.factId],
      }),
      reason: null,
    };
  };

  switch (category) {
    case "fast_grower": {
      if (pegFact) {
        ledgerInput("peg", "PEG", pegFact, "ratio");
      } else {
        const entry = metrics.metrics.peg;
        valuationMissing = entry.status === "ok" ? "PEG 不可用" : entry.reason;
        addMissing({ key: "peg", label: "PEG（需要价格、滚动每股收益与盈利增速）", affects: "估值（快速成长尺子）" });
      }
      break;
    }
    case "stalwart": {
      const history = queryHistory(db, options.instrumentId, "pe_history", knownAt, asOfCutoff);
      if (!peFact) {
        valuationMissing = "缺当前市盈率";
        addMissing({ key: "pe", label: "当前市盈率（需要价格与滚动每股收益）", affects: "估值（稳健股尺子）" });
      } else if (history.length < MIN_PE_HISTORY) {
        valuationMissing = "市盈率历史序列不足";
        addMissing({ key: "pe_history", label: "多年市盈率历史序列", affects: "估值（稳健股尺子）" });
      } else {
        const histFacts = history.map((row) =>
          writer.ledgerRow(`${metrics.symbol} 历史市盈率 ${row.period}`, row, options.instrumentId, "pe_history"),
        );
        const below = histFacts.filter((f) => compareDecimal(f.value, peFact.value) < 0).length;
        const pctileExact = exDiv(exact(String(below) as Decimal), exact(String(histFacts.length) as Decimal));
        const pctile = exRound(pctileExact, SCALE);
        const fact = writer.derived({
          label: `${metrics.symbol} 市盈率历史分位`,
          value: pctile,
          unit: "ratio",
          precision: 2,
          formula: "count(pe_history < pe) / count(pe_history)",
          inputFactIds: [peFact.factId, ...histFacts.map((f) => f.factId)],
        });
        ledgerInput("pePctile", "市盈率历史分位", fact, "ratio");
      }
      break;
    }
    case "cyclical": {
      const r = priceRatio(["book_value_per_share", "bvps"], "市净率", "price / book_value_per_share");
      if (r.fact) {
        ledgerInput("pb", "市净率", r.fact, "ratio");
        setComparable("pb", r.fact);
      } else {
        valuationMissing = r.reason;
        addMissing({ key: "book_value_per_share", label: "每股净资产", affects: "估值（周期股尺子）" });
      }
      useJudgmentOrDefault("cyclePos", "周期位置", vj.cyclePos, "c_cyclical_cycle_pos_default");
      break;
    }
    case "asset_play": {
      const r = priceRatio(["nav_per_share"], "P/NAV", "price / nav_per_share");
      if (r.fact) {
        ledgerInput("pNav", "P/NAV", r.fact, "ratio");
        setComparable("p_nav", r.fact);
      } else {
        valuationMissing = r.reason;
        addMissing({ key: "nav_per_share", label: "每股净资产价值（NAV）估算", affects: "估值（资产隐藏尺子）" });
      }
      break;
    }
    case "slow_grower": {
      const dpsFact = firstFact(ff, "dividend_per_share_ttm", "dividend_per_share");
      const dps = perShare(dpsFact);
      if (price && priceFact && dps && dpsFact && dps.currency === price.currency && compareDecimal(price.value, ZERO) > 0) {
        const fact = writer.derived({
          label: `${metrics.symbol} 股息率`,
          value: mulDecimal(div(dps.value, price.value), HUNDRED),
          unit: "percent",
          precision: 2,
          formula: "dividend_per_share_ttm / price * 100",
          inputFactIds: [dpsFact.factId, priceFact.factId],
        });
        ledgerInput("divYieldPct", "股息率", fact, "percent");
        setComparable("div_yield", fact);
      } else {
        valuationMissing = !priceFact ? "缺最新价格" : "缺每股股息或币种不一致";
        addMissing({ key: "dividend_per_share_ttm", label: "每股股息（滚动）", affects: "估值（慢成长尺子）" });
      }
      useJudgmentOrDefault("payoutCover", "派息覆盖", vj.payoutCover, "c_slow_cover_default");
      break;
    }
    case "turnaround": {
      if (vj.survivability !== undefined) {
        const fact = judgmentFact(`${metrics.symbol} 存活力（判断）`, vj.survivability);
        valInputs.survivability = vj.survivability;
        inputs.push({
          name: "survivability",
          label: "存活力",
          value: vj.survivability,
          origin: "judgment",
          fact,
          methodKey: null,
          unitKind: "ratio",
        });
      } else {
        valuationMissing = "缺存活力判断";
        addMissing({ key: "survivability", label: "存活力判断（现金、债务到期、烧钱速度）", affects: "估值（困境反转尺子）" });
      }
      const ev = computeEvToNormalizedEarnings();
      if (ev.fact) {
        ledgerInput("evNormEarn", "EV/正常化盈利", ev.fact, "ratio");
      } else {
        addMissing({
          key: "ev_norm_earn",
          label: `EV/正常化盈利（${ev.reason}）`,
          affects: "估值（困境反转尺子，暂用默认倍数）",
        });
        valInputs.evNormEarn = manifest.constants.c_turn_ev_default.value;
        inputs.push({
          name: "evNormEarn",
          label: "EV/正常化盈利",
          value: manifest.constants.c_turn_ev_default.value,
          origin: "default",
          fact: null,
          methodKey: "c_turn_ev_default",
          unitKind: "ratio",
        });
      }
      break;
    }
  }

  function computeEvToNormalizedEarnings(): { fact: FactRecord | null; reason: string } {
    const sharesFact = firstFact(ff, "shares_outstanding");
    if (!price || !priceFact) return { fact: null, reason: "缺最新价格" };
    if (!sharesFact) return { fact: null, reason: "缺总股本" };
    const mcValue = mulDecimal(price.value, sharesFact.value);
    let netDebt: MoneyBase | null = moneyTotal(firstFact(ff, "net_debt"));
    let netDebtInputs: string[] = netDebt ? [netDebt.fact.factId] : [];
    if (!netDebt) {
      const debt = moneyTotal(firstFact(ff, "total_debt"));
      const cash = moneyTotal(firstFact(ff, "cash_and_equivalents", "cash"));
      if (debt && cash && debt.currency === cash.currency) {
        netDebt = { value: subDecimal(debt.value, cash.value), currency: debt.currency, fact: debt.fact };
        netDebtInputs = [debt.fact.factId, cash.fact.factId];
      }
    }
    if (!netDebt) return { fact: null, reason: "缺净负债" };
    if (netDebt.currency !== price.currency) return { fact: null, reason: "净负债与价格币种不一致" };
    let normInputs: string[];
    let norm: { value: Decimal; currency: string } | null = null;
    const normLedger = moneyTotal(firstFact(ff, "normalized_earnings"));
    if (normLedger) {
      norm = normLedger;
      normInputs = [normLedger.fact.factId];
    } else if (vj.normalizedEarnings) {
      const parsed = parseMonetaryUnit(vj.normalizedEarnings.unit);
      if (!parsed || parsed.isPerShare) return { fact: null, reason: "正常化盈利单位无法识别" };
      const base = mulDecimal(vj.normalizedEarnings.amount, parsed.multiplier);
      const jf = writer.derived({
        label: `${metrics.symbol} 正常化盈利（判断）`,
        value: base,
        unit: parsed.currency,
        precision: 2,
        formula: "judgment",
        inputFactIds: [],
        toolName: "lynch_judgment",
        note: "模型判断输入（非账本数据）",
      });
      norm = { value: base, currency: parsed.currency };
      normInputs = [jf.factId];
    } else {
      return { fact: null, reason: "缺正常化盈利" };
    }
    if (norm.currency !== price.currency) return { fact: null, reason: "正常化盈利与价格币种不一致" };
    if (compareDecimal(norm.value, ZERO) <= 0) return { fact: null, reason: "正常化盈利不为正" };
    const evValue = addDecimal(mcValue, netDebt.value);
    const evFact = writer.derived({
      label: `${metrics.symbol} 企业价值（EV）`,
      value: evValue,
      unit: price.currency,
      precision: 2,
      formula: "price * shares_outstanding + net_debt",
      inputFactIds: [priceFact.factId, sharesFact.factId, ...netDebtInputs],
    });
    return {
      fact: writer.derived({
        label: `${metrics.symbol} EV/正常化盈利`,
        value: div(evValue, norm.value),
        unit: "ratio",
        precision: 2,
        formula: "enterprise_value / normalized_earnings",
        inputFactIds: [evFact.factId, ...normInputs],
      }),
      reason: "",
    };
  }

  let valuation: ValuationOutcome;
  if (valuationMissing === null) {
    const v = computeValuationScore(category, valInputs, manifest);
    valuation = {
      status: "ok",
      category,
      ruler: v.ruler,
      score: v.score,
      inputs,
      constantKeys: v.constantKeys,
      missingReason: null,
    };
  } else {
    valuation = {
      status: "missing",
      category,
      ruler: LYNCH_CATEGORY_LABELS[category],
      score: exact(manifest.constants.c_missing_score.value),
      inputs,
      constantKeys: ["c_missing_score"],
      missingReason: valuationMissing,
    };
  }

  // --- Composite ------------------------------------------------------------------
  const marksA = Object.fromEntries(blockA.map((i) => [i.id, i.mark])) as Record<BlockAItemId, Mark>;
  const marksB = Object.fromEntries(blockB.map((i) => [i.id, i.mark])) as Record<BlockBOutcome["id"], Mark>;
  const marksK = Object.fromEntries(blockK.map((i) => [i.id, i.mark])) as Record<BlockKItemId, Mark>;
  const score = computeLynchScore({ blockA: marksA, blockB: marksB, blockK: marksK, valuationScore: valuation.score }, manifest);

  const sym = metrics.symbol;
  const markKeys: LynchMethodConstantKey[] = ["mark_yes", "mark_partial", "mark_no"];
  const aSumFact = writer.score(
    `${sym} 质量/业务合计`,
    score.aSum,
    2,
    "sum(mark(A))",
    blockA.flatMap((i) => i.factIds),
    markKeys,
  );
  const aSubFact = writer.score(
    `${sym} 质量/业务子分`,
    score.aSub,
    2,
    "sum(A) / count(A) * 10",
    [aSumFact.factId],
    ["block_a_item_count", "block_scale"],
  );
  const bSumFact = writer.score(
    `${sym} 量化指标合计`,
    score.bSum,
    2,
    "sum(mark(B))",
    blockB.flatMap((i) => Object.values(i.valueFacts).map((f) => f.factId)),
    markKeys,
  );
  const bSubFact = writer.score(
    `${sym} 量化指标子分`,
    score.bSub,
    2,
    "sum(B) / count(B) * 10",
    [bSumFact.factId],
    ["block_b_item_count", "block_scale"],
  );
  const cFact = writer.score(
    `${sym} 估值分`,
    score.c,
    2,
    valuation.status === "ok" ? `valuation_score(${category})` : "c_missing_score",
    valuation.inputs.flatMap((i) => (i.fact ? [i.fact.factId] : [])),
    [...valuation.constantKeys, ...valuation.inputs.flatMap((i) => (i.methodKey ? [i.methodKey] : []))],
  );
  const kSumFact = writer.score(`${sym} 特征合计`, score.kSum, 2, "sum(mark(K))", [], markKeys);
  const kSubFact = writer.score(
    `${sym} 特征分`,
    score.kSub,
    2,
    "sum(K) / count(K) * 10",
    [kSumFact.factId],
    ["block_k_item_count", "block_scale"],
  );
  const financialFact = writer.score(
    `${sym} 财务得分`,
    score.financial,
    2,
    "clamp(0.40*A_sub + 0.30*B_sub + 0.30*C, 0, 10)",
    [aSubFact.factId, bSubFact.factId, cFact.factId],
    ["w_fin_a", "w_fin_b", "w_fin_c", "score_min", "score_max"],
  );
  const compositeFact = writer.derived({
    label: `${sym} 综合得分`,
    value: score.composite,
    unit: "ratio",
    precision: 1,
    formula: "round(clamp(0.90*financial + 0.10*K_sub, 0, 10), 1)",
    inputFactIds: [financialFact.factId, kSubFact.factId],
    constantKeys: ["w_comp_fin", "w_comp_k", "score_min", "score_max"],
  });
  comparable.composite = { value: compositeFact.value, factId: compositeFact.factId, precision: 1 };

  return {
    instrument: {
      id: metrics.instrumentId,
      symbol: metrics.symbol,
      name: metrics.name,
      currency: metrics.currency,
      normalized,
    },
    knownAt,
    sessionId: options.sessionId,
    category,
    categoryReason: options.judgments.categoryReason ?? null,
    categoryCheck: checkCategory(category, {
      revenueGrowthPct: revenueGrowthFact?.value ?? null,
      earningsGrowthPct: earningsGrowthFact?.value ?? null,
      hasDividend: firstFact(ff, "dividend_per_share_ttm", "dividend_per_share") !== undefined,
      hasBookValue: firstFact(ff, "book_value_per_share", "bvps") !== undefined,
      hasNav: firstFact(ff, "nav_per_share") !== undefined,
      hasSurvivability: vj.survivability !== undefined,
      manifest,
    }),
    metrics,
    priceFact,
    comparable,
    blockA,
    blockB,
    blockK,
    valuation,
    score,
    scoreFacts: {
      aSum: aSumFact,
      aSub: aSubFact,
      bSum: bSumFact,
      bSub: bSubFact,
      c: cFact,
      kSum: kSumFact,
      kSub: kSubFact,
      financial: financialFact,
      composite: compositeFact,
    },
    missingData: missing,
  };
}

/** Sanity check that the judged category is consistent with ledger data (V9 「分类合理」). */
export function checkCategory(
  category: LynchCategory,
  data: {
    readonly revenueGrowthPct: Decimal | null;
    readonly earningsGrowthPct: Decimal | null;
    readonly hasDividend: boolean;
    readonly hasBookValue: boolean;
    readonly hasNav: boolean;
    readonly hasSurvivability: boolean;
    readonly manifest?: LynchManifest;
  },
): CategoryCheck {
  const manifest = data.manifest ?? defaultLynchManifest();
  const fastMin = manifest.constants.b1_rev_growth_yes_min.value;
  const slowMax = manifest.constants.b1_rev_growth_partial_min.value;
  const growths = [data.revenueGrowthPct, data.earningsGrowthPct].filter((g): g is Decimal => g !== null);
  const anyAtLeast = (t: Decimal) => growths.some((g) => compareDecimal(g, t) >= 0);
  const allBelow = (t: Decimal) => growths.length > 0 && growths.every((g) => compareDecimal(g, t) < 0);
  switch (category) {
    case "fast_grower":
      if (growths.length === 0) return { status: "unverifiable", reason: "缺营收和利润增速，无法核对是否属于快速成长" };
      return anyAtLeast(fastMin)
        ? { status: "plausible", reason: "营收或利润增速达到快速成长的门槛" }
        : { status: "questionable", reason: "营收和利润增速都没有达到快速成长的门槛，分类存疑" };
    case "stalwart":
      if (growths.length === 0) return { status: "unverifiable", reason: "缺营收和利润增速，无法核对是否属于稳健股" };
      return allBelow(slowMax)
        ? { status: "questionable", reason: "增速低于慢成长门槛，更像慢成长" }
        : { status: "plausible", reason: "增速处在稳健股常见区间" };
    case "slow_grower":
      if (growths.length === 0) return { status: "unverifiable", reason: "缺营收和利润增速，无法核对是否属于慢成长" };
      if (anyAtLeast(fastMin)) return { status: "questionable", reason: "增速达到快速成长门槛，不像慢成长" };
      return data.hasDividend
        ? { status: "plausible", reason: "增速不高且有分红记录" }
        : { status: "questionable", reason: "没有分红记录，慢成长的股息尺子无法使用" };
    case "cyclical":
      return data.hasBookValue
        ? { status: "plausible", reason: "有每股净资产，可用市净率衡量周期位置" }
        : { status: "unverifiable", reason: "缺每股净资产，无法用周期股尺子核对" };
    case "asset_play":
      return data.hasNav
        ? { status: "plausible", reason: "有资产价值估算，可用 P/NAV 衡量" }
        : { status: "unverifiable", reason: "缺资产价值估算，无法用资产隐藏尺子核对" };
    case "turnaround":
      return data.hasSurvivability
        ? { status: "plausible", reason: "已对存活力做出判断，可按困境反转衡量" }
        : { status: "unverifiable", reason: "缺存活力判断，无法按困境反转衡量" };
  }
}
