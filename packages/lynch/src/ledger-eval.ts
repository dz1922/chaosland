import type { DatabaseSync } from "node:sqlite";
import {
  computeInstrumentMetrics,
  type FactRecord,
  type InstrumentMetricsResult,
  parseMonetaryUnit,
  type SessionFactRegistry,
} from "@chaosland/ai";
import { type Decimal, type Instant, mulDecimal } from "@chaosland/kernel";
import {
  type ExactLike,
  type ExactScore,
  exAbs,
  exAdd,
  exact,
  exCmp,
  exDiv,
  exFactValue,
  exMul,
  exSign,
  exSub,
  toExact,
} from "./exact.js";
import { defaultLynchManifest, type LynchManifest, type LynchMethodConstantKey, lynchMethodUri } from "./manifest.js";
import { findNumericProse } from "./prose.js";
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

const HUNDRED = exact("100" as Decimal);
const EX_ZERO = exact("0" as Decimal);
const EX_ONE = exact("1" as Decimal);

export type LynchJudgment = {
  readonly mark: Mark;
  /** Model / user reason. Must be number free (no digits, no Chinese-numeral quantities): numbers belong to facts. */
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
  /** Effective-time cutoff for prices / filings. Must not be later than `knownAt` (bitemporal: never read the future). */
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
  /** Registered value (display form). */
  readonly value: Decimal;
  /** Exact value fed to the ruler. */
  readonly exact: ExactScore;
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
  /** Digit free. */
  readonly missingReason: string | null;
  /** Digit-free notes on the data basis (口径), e.g. the Fast Grower trailing fallback. */
  readonly basisNotes: readonly string[];
  /** Fast Grower: true when trailing P/E or trailing growth stood in for the forward (expected) basis. */
  readonly trailingFallback: boolean;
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

export type LynchTurnBinding = {
  readonly turnId?: string;
  readonly turnIndex?: number;
  readonly turnSeq?: number;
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
  /** Turn this evaluation ran under; the report verifier binds citations to it. */
  readonly turn: LynchTurnBinding;
  /** Every fact registered by THIS evaluation (the report may cite only these, plus its own thesis quotes). */
  readonly factIds: readonly string[];
  readonly category: LynchCategory;
  readonly categoryReason: string | null;
  readonly categoryCheck: CategoryCheck;
  readonly metrics: InstrumentMetricsResult;
  readonly priceFact: FactRecord | null;
  /** Comparable current values for falsifier checks (percent metrics in percent units, with exact rationals). */
  readonly comparable: Readonly<Partial<Record<FalsifierMetric, LynchMetricValue>>>;
  readonly blockA: readonly ChecklistOutcome<BlockAItemId>[];
  readonly blockB: readonly BlockBOutcome[];
  readonly blockK: readonly ChecklistOutcome<BlockKItemId>[];
  readonly valuation: ValuationOutcome;
  readonly score: LynchScore;
  readonly scoreFacts: ScoreFacts;
  readonly missingData: readonly MissingDataItem[];
};

type LedgerRow = {
  readonly metric: string;
  readonly period: string;
  readonly period_end: string;
  readonly as_of: string;
  readonly recorded_at: string;
  readonly connector_id: number;
  readonly value: Decimal;
  readonly unit: string;
};

type ExactFact = { readonly fact: FactRecord; readonly exact: ExactScore };

class FactWriter {
  constructor(
    private readonly registry: SessionFactRegistry,
    private readonly ctx: {
      readonly sessionId: string;
      readonly toolCallId: string;
      readonly knownAt: Instant;
      readonly turn: LynchTurnBinding;
    },
    private readonly manifest: LynchManifest,
  ) {}

  private turnMeta() {
    const t = this.ctx.turn;
    return {
      ...(t.turnId !== undefined ? { turnId: t.turnId } : {}),
      ...(t.turnIndex !== undefined ? { turnIndex: t.turnIndex } : {}),
      ...(t.turnSeq !== undefined ? { turnSeq: t.turnSeq } : {}),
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

  /**
   * Registers an exact rational. The stored value is the exact expansion when it terminates, otherwise the rational
   * rounded ONCE to `precision` — so displaying it is always a single rounding of the true value (never 4.99499… → 4.995
   * → 5.00), and nothing has to abort on a display inconsistency.
   */
  exactFact(input: {
    readonly label: string;
    readonly x: ExactScore;
    readonly unit: string;
    readonly precision: number;
    readonly formula: string;
    readonly inputFactIds: readonly string[];
    readonly constantKeys?: readonly LynchMethodConstantKey[];
    readonly toolName?: string;
    readonly note?: string;
  }): ExactFact {
    const { value, exactStored } = exFactValue(input.x, input.precision);
    const notes = [input.note, exactStored ? undefined : "精确值不是有限小数，已按显示精度四舍五入一次后登记"].filter(
      (n): n is string => n !== undefined,
    );
    const fact = this.derived({
      label: input.label,
      value,
      unit: input.unit,
      precision: input.precision,
      formula: input.formula,
      inputFactIds: input.inputFactIds,
      ...(input.constantKeys !== undefined ? { constantKeys: input.constantKeys } : {}),
      ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
      ...(notes.length > 0 ? { note: notes.join("；") } : {}),
    });
    return { fact, exact: input.x };
  }

  ledgerRow(label: string, row: LedgerRow, instrumentId: number): FactRecord {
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
          metric: row.metric,
          period: row.period,
          as_of: row.as_of,
          connector_id: row.connector_id,
          recorded_at: row.recorded_at,
        },
      },
    });
  }
}

// ---------------------------------------------------------------------------
// Units
// ---------------------------------------------------------------------------

function isPercentUnit(rawUnit: string): boolean {
  const unit = rawUnit.trim().toLowerCase();
  return unit === "percent" || unit === "%" || unit === "pct";
}

function percentExact(fact: FactRecord): ExactScore | null {
  const unit = fact.unit.trim().toLowerCase();
  if (isPercentUnit(unit)) return exact(fact.value);
  if (unit === "ratio" || unit === "decimal") return exMul(exact(fact.value), HUNDRED);
  return null;
}

type Money = { readonly exact: ExactScore; readonly currency: string; readonly fact: FactRecord };

/** A currency TOTAL (e.g. `USD_B`, `CNY`); per-share units are rejected. */
function moneyTotal(fact: FactRecord | undefined): Money | null {
  if (!fact) return null;
  const parsed = parseMonetaryUnit(fact.unit);
  if (!parsed || parsed.isPerShare) return null;
  return { exact: exact(mulDecimal(fact.value, parsed.multiplier)), currency: parsed.currency, fact };
}

/**
 * A PER-SHARE amount (EPS / BVPS / NAV per share / DPS). Only explicit per-share units are accepted — `<CCY>/share`,
 * `<CCY>/sh` and `<CCY>_PER_SHARE` (the forms `parseMonetaryUnit` flags as per-share). Totals such as `USD`, `USD_M`
 * or `CNY_B` are refused so a company-wide amount can never be divided into a share price.
 */
function perShareStrict(fact: FactRecord | undefined): Money | null {
  if (!fact) return null;
  const parsed = parseMonetaryUnit(fact.unit);
  if (!parsed?.isPerShare) return null;
  return { exact: exact(mulDecimal(fact.value, parsed.multiplier)), currency: parsed.currency, fact };
}

/** The quote itself is a per-share price whose unit is the bare currency code. */
function priceMoney(fact: FactRecord | null): Money | null {
  if (!fact) return null;
  const parsed = parseMonetaryUnit(fact.unit);
  if (!parsed) return null;
  return { exact: exact(mulDecimal(fact.value, parsed.multiplier)), currency: parsed.currency, fact };
}

function isSharesUnit(unit: string): boolean {
  const u = unit.trim().toLowerCase();
  return u === "shares" || u === "share" || unit.trim() === "股";
}

// ---------------------------------------------------------------------------
// Financial periods (同比 and cross-metric comparisons need strictly aligned periods)
// ---------------------------------------------------------------------------

type PeriodType = "annual" | "ttm" | "ytd" | "quarterly" | "semiannual" | "unknown";

type PeriodInfo = {
  readonly type: PeriodType;
  /** `Q1`–`Q4` / `H1`–`H2` / `3M`/`6M`/`9M` for sub-annual periods. */
  readonly sub: string | null;
  readonly year: number | null;
  readonly period: string;
  /** `YYYY-MM-DD`. */
  readonly periodEnd: string;
  readonly asOf: string;
};

/** Same classification as packages/ai metrics, plus strict separation of YTD cumulative vs standalone quarterly. */
function classifyPeriod(metric: string, period: string): PeriodType {
  const p = period.trim().toUpperCase();
  if (/(?:SINGLE_Q|STANDALONE_Q|Q_ONLY|QUARTER_ONLY)/.test(p)) return "quarterly";
  if (/(?:^|[^A-Z0-9])(?:YTD|CUMULATIVE|YEAR_TO_DATE|9M|6M|3M)(?:$|[^A-Z0-9])/.test(p)) return "ytd";
  if (metric.toLowerCase().endsWith("_ttm") || /(?:^|[^A-Z0-9])(?:TTM|LTM|12M)(?:$|[^A-Z0-9])/.test(p)) return "ttm";
  if (/^(?:FY\d{4}|\d{4}FY|\d{4})$/.test(p) || /(?:^|[^A-Z0-9])(?:ANNUAL|FULL_YEAR|FY)(?:$|[^A-Z0-9])/.test(p)) return "annual";
  if (/(?:^|[^A-Z])Q[1-4](?:$|[^0-9A-Z])/.test(p) || p.includes("QUARTER")) return "quarterly";
  if (/(?:^|[^A-Z])H[12](?:$|[^0-9A-Z])/.test(p) || p.includes("SEMI") || p.includes("HALF")) return "semiannual";
  return "unknown";
}

function periodInfo(metricFamily: string, row: LedgerRow): PeriodInfo {
  const p = row.period.trim().toUpperCase();
  const type = classifyPeriod(metricFamily, row.period);
  const sub =
    type === "quarterly"
      ? (/Q[1-4]/.exec(p)?.[0] ?? null)
      : type === "ytd"
        ? (/(?:Q[1-4]|H[12]|(?:3|6|9)M)/.exec(p)?.[0] ?? null)
        : type === "semiannual"
          ? (/H[12]/.exec(p)?.[0] ?? null)
          : null;
  const yearMatch = /(?:19|20|21)\d{2}/.exec(p);
  return {
    type,
    sub,
    year: yearMatch ? Number.parseInt(yearMatch[0], 10) : null,
    period: row.period,
    periodEnd: row.period_end.slice(0, 10),
    asOf: row.as_of,
  };
}

/** Same reporting period: same period type (FY/TTM/YTD/same quarter) ending on the same date. */
function samePeriod(a: PeriodInfo, b: PeriodInfo): boolean {
  return a.type !== "unknown" && a.type === b.type && a.sub === b.sub && a.periodEnd === b.periodEnd;
}

/** `prev` is exactly one year before `cur` with the same period type (FY↔FY, TTM↔TTM, Q3↔prior-year Q3, YTD↔YTD). */
function isPriorYear(cur: PeriodInfo, prev: PeriodInfo): boolean {
  if (cur.type === "unknown" || cur.type !== prev.type || cur.sub !== prev.sub) return false;
  if ((cur.type === "quarterly" || cur.type === "ytd" || cur.type === "semiannual") && cur.sub === null) return false;
  const days = (Date.parse(`${cur.periodEnd}T00:00:00Z`) - Date.parse(`${prev.periodEnd}T00:00:00Z`)) / 86_400_000;
  if (!Number.isFinite(days) || days < 358 || days > 372) return false;
  if (cur.year !== null && prev.year !== null && cur.year - prev.year !== 1) return false;
  return true;
}

/** OCF and capex must share period label, period type, period end AND as-of. */
function sameCashFlowPeriod(a: PeriodInfo, b: PeriodInfo): boolean {
  return samePeriod(a, b) && a.period === b.period && a.asOf === b.asOf;
}

// ---------------------------------------------------------------------------
// Ledger queries (same selection rule as packages/ai metrics: latest period_end, then latest as_of)
// ---------------------------------------------------------------------------

function queryLatestRows(db: DatabaseSync, instrumentId: number, knownAt: Instant, asOfCutoff: Instant): Map<string, LedgerRow> {
  const rows = db
    .prepare(
      `SELECT metric, period, period_end, as_of, recorded_at, connector_id, value, unit
       FROM fundamental_point
       WHERE instrument_id = ? AND recorded_at <= ? AND as_of <= ?
       ORDER BY metric ASC, period_end DESC, as_of DESC, recorded_at DESC, connector_id ASC`,
    )
    .all(instrumentId, knownAt, asOfCutoff) as LedgerRow[];
  const latest = new Map<string, LedgerRow>();
  for (const row of rows) if (!latest.has(row.metric)) latest.set(row.metric, row);
  return latest;
}

function queryHistory(
  db: DatabaseSync,
  instrumentId: number,
  metric: string,
  knownAt: Instant,
  asOfCutoff: Instant,
): LedgerRow[] {
  const rows = db
    .prepare(
      `SELECT metric, period, period_end, as_of, recorded_at, connector_id, value, unit
       FROM fundamental_point
       WHERE instrument_id = ? AND metric = ? AND recorded_at <= ? AND as_of <= ?
       ORDER BY period_end ASC, period ASC, as_of DESC, recorded_at DESC, connector_id ASC`,
    )
    .all(instrumentId, metric, knownAt, asOfCutoff) as LedgerRow[];
  const byPeriod = new Map<string, LedgerRow>();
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
 * §8-I: numbers in prose must come from tools. Judgment reasons are prose written by the model, so any number in them —
 * Arabic digits or Chinese-numeral quantities such as 「百分之九十九」「十年」 — would be unprovenanced; reject up front.
 * Valuation judgments that are fractions of one are range-checked here so a bad judgment fails loudly before scoring.
 */
function assertValidJudgments(j: LynchJudgments): void {
  const texts: string[] = [];
  if (j.categoryReason !== undefined) texts.push(j.categoryReason);
  for (const item of Object.values(j.blockA ?? {})) if (item) texts.push(item.reason);
  for (const item of Object.values(j.blockK ?? {})) if (item) texts.push(item.reason);
  for (const text of texts) {
    const hit = findNumericProse(text);
    if (hit !== null) {
      throw new LynchInputError(`判断理由不能包含数字（数字必须来自账本或工具）：「${text}」里有「${hit}」`);
    }
  }
  const v = j.valuation ?? {};
  for (const [name, label] of [
    ["cyclePos", "周期位置"],
    ["payoutCover", "派息覆盖"],
    ["survivability", "存活力"],
  ] as const) {
    const value = v[name];
    if (value === undefined) continue;
    const x = exact(value);
    if (exCmp(x, EX_ZERO) < 0 || exCmp(x, EX_ONE) > 0) throw new LynchInputError(`${label}判断必须在零到一之间`);
  }
}

function assertDigitFree(text: string, where: string): void {
  if (/[0-9０-９]/.test(text)) throw new Error(`internal: ${where} must be digit free, got 「${text}」`);
}

export function evaluateInstrumentFromLedger(db: DatabaseSync, options: EvaluateLynchOptions): LynchEvaluation {
  const manifest = options.manifest ?? defaultLynchManifest();
  const category = parseLynchCategory(options.judgments.category);
  assertValidJudgments(options.judgments);
  const knownAt = options.knownAt;
  // Bitemporal hard rule: the effective-time cutoff may never be later than what we knew (§8 bitemporal reads).
  if (options.asOf !== undefined && options.asOf > knownAt) {
    throw new LynchInputError("数据生效时点（asOf）不能晚于数据截至时点（knownAt），不能读取尚未知道的价格或财报");
  }
  const asOfCutoff = options.asOf ?? knownAt;
  const sessionId = options.sessionId;
  const registry = options.registry;
  const factCountBefore = registry.listBySession(sessionId).length;
  const toolCallId = options.toolCallId ?? "lynch_advise";
  const turn: LynchTurnBinding = {
    ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
    ...(options.turnIndex !== undefined ? { turnIndex: options.turnIndex } : {}),
    ...(options.turnSeq !== undefined ? { turnSeq: options.turnSeq } : {}),
  };
  const writer = new FactWriter(registry, { sessionId, toolCallId, knownAt, turn }, manifest);

  const metrics = computeInstrumentMetrics({
    db,
    instrumentId: options.instrumentId,
    sessionId,
    ...turn,
    toolCallId,
    knownAt,
    asOf: asOfCutoff,
    registry,
  });

  const marketRow = db.prepare("SELECT market FROM instrument WHERE id = ?").get(options.instrumentId) as
    | { market: string }
    | undefined;
  const normalized = normalizeSymbol(metrics.symbol, marketRow?.market ?? null);
  const sym = metrics.symbol;
  const instrumentId = options.instrumentId;

  const ff = metrics.fundamentalFacts;
  const rows = queryLatestRows(db, instrumentId, knownAt, asOfCutoff);
  /** Ledger row + metrics fact for a metric, only when both agree on the selected record. */
  const source = (metric: string): { fact: FactRecord; row: LedgerRow } | null => {
    const fact = ff[metric];
    const row = rows.get(metric);
    if (!fact || !row) return null;
    const ids = fact.lineage.sourceIds ?? {};
    if (ids.period !== row.period || ids.as_of !== row.as_of) return null;
    return { fact, row };
  };
  const firstSource = (...names: string[]) => {
    for (const name of names) {
      const s = source(name);
      if (s) return { name, ...s };
    }
    return null;
  };
  const getFact = (factId: string) => registry.getForSession(sessionId, factId);

  const missing: MissingDataItem[] = [];
  const addMissing = (item: MissingDataItem) => {
    if (!missing.some((m) => m.key === item.key)) missing.push(item);
  };
  const comparable: Partial<Record<FalsifierMetric, LynchMetricValue>> = {};
  const setComparable = (metric: FalsifierMetric, ef: ExactFact) => {
    comparable[metric] = { value: ef.fact.value, factId: ef.fact.factId, precision: ef.fact.precision, exact: ef.exact };
  };

  const priceFact = metrics.priceFact;
  const priceRaw = priceMoney(priceFact);
  const price = priceRaw && exSign(priceRaw.exact) > 0 ? priceRaw : null;
  if (!priceFact) addMissing({ key: "price", label: "最新价格", affects: "所有随价格变化的估值输入" });
  else if (!price)
    addMissing({ key: "price", label: "可用的最新价格（价格不为正或单位无法识别）", affects: "所有随价格变化的估值输入" });

  // --- Growth rates (Block B, falsifiers, category check) --------------------------
  type Growth = ExactFact & { readonly period: PeriodInfo };
  type GrowthAttempt = {
    readonly growth: Growth | null;
    readonly misaligned: boolean;
    readonly zeroBase: boolean;
    readonly bothZero: boolean;
  };
  const NO_GROWTH: GrowthAttempt = { growth: null, misaligned: false, zeroBase: false, bothZero: false };

  const directGrowth = (metric: string, label: string): Growth | null => {
    const s = source(metric);
    if (!s) return null;
    const pct = percentExact(s.fact);
    if (pct === null) return null;
    const period = periodInfo(metric, s.row);
    if (isPercentUnit(s.fact.unit) && s.fact.precision === 2) return { fact: s.fact, exact: pct, period };
    const ef = writer.exactFact({
      label: `${sym} ${label}`,
      x: pct,
      unit: "percent",
      precision: 2,
      formula: `${metric} (as percent)`,
      inputFactIds: [s.fact.factId],
    });
    return { ...ef, period };
  };

  /** Year-over-year growth from two levels; the prior row must be exactly one aligned year earlier. */
  const levelGrowth = (
    curMetrics: readonly string[],
    prevMetric: string,
    label: string,
    unitMode: "total" | "per_share" = "total",
  ): GrowthAttempt => {
    const parseAmount = unitMode === "per_share" ? perShareStrict : moneyTotal;
    const cur = firstSource(...curMetrics);
    if (!cur) return NO_GROWTH;
    const curMoney = parseAmount(cur.fact);
    if (!curMoney) return NO_GROWTH;
    const curInfo = periodInfo(cur.name, cur.row);
    const candidates: { row: LedgerRow; fact: () => FactRecord }[] = [];
    const prev = source(prevMetric);
    if (prev) candidates.push({ row: prev.row, fact: () => prev.fact });
    for (const row of queryHistory(db, instrumentId, cur.name, knownAt, asOfCutoff)) {
      if (row.period === cur.row.period) continue;
      candidates.push({ row, fact: () => writer.ledgerRow(`${sym} ${cur.name} ${row.period}`, row, instrumentId) });
    }
    for (const cand of candidates) {
      // Classify the prior row as the same series as the current one (e.g. `revenue_prev_year` of `revenue_ttm` is TTM).
      if (!isPriorYear(curInfo, periodInfo(cur.name, cand.row))) continue;
      const prevFact = cand.fact();
      const prevMoney = parseAmount(prevFact);
      if (!prevMoney || prevMoney.currency !== curMoney.currency) continue;
      if (exSign(prevMoney.exact) === 0) {
        return { growth: null, misaligned: false, zeroBase: true, bothZero: exSign(curMoney.exact) === 0 };
      }
      const x = exMul(exDiv(exSub(curMoney.exact, prevMoney.exact), exAbs(prevMoney.exact)), HUNDRED);
      const ef = writer.exactFact({
        label: `${sym} ${label}`,
        x,
        unit: "percent",
        precision: 2,
        formula: `(${cur.name} - ${cur.name}@prior_year) / abs(${cur.name}@prior_year) * 100`,
        inputFactIds: [cur.fact.factId, prevFact.factId],
      });
      return { growth: { ...ef, period: curInfo }, misaligned: false, zeroBase: false, bothZero: false };
    }
    return { growth: null, misaligned: candidates.length > 0, zeroBase: false, bothZero: false };
  };

  const revenueAttempt: GrowthAttempt = (() => {
    const direct = directGrowth("revenue_growth_yoy", "营收增速");
    return direct ? { ...NO_GROWTH, growth: direct } : levelGrowth(["revenue", "revenue_ttm"], "revenue_prev_year", "营收增速");
  })();
  const revenueGrowth = revenueAttempt.growth;
  if (revenueAttempt.misaligned) {
    addMissing({
      key: "revenue_growth",
      label: "上年同期营收（当期和上年同期营收的期间不对齐，不能做同比）",
      affects: "营收增速、利润增速对比、存货对比",
    });
  }
  if (revenueGrowth) setComparable("revenue_growth", revenueGrowth);

  let earningsBasis = "同一财报期间的净利润同比对比营收同比";
  let earningsGrowth: Growth | null = directGrowth("net_income_growth_yoy", "利润增速");
  let earningsMisaligned = false;
  if (!earningsGrowth) {
    const att = levelGrowth(["net_income", "net_income_ttm"], "net_income_prev_year", "利润增速");
    earningsGrowth = att.growth;
    earningsMisaligned = att.misaligned;
  }
  // Exact per-share EPS YoY fallback: enforces explicit per-share units and rational arithmetic (never rounded metrics_get).
  const epsAttempt: GrowthAttempt = (() => {
    const direct = directGrowth("eps_growth_yoy", "每股收益增速") ?? directGrowth("earnings_growth_yoy", "每股收益增速");
    return direct
      ? { ...NO_GROWTH, growth: direct }
      : levelGrowth(["eps_ttm", "eps"], "eps_prev_year", "每股收益增速", "per_share");
  })();
  const epsGrowth: Growth | null = epsAttempt.growth;
  if (!earningsGrowth && epsGrowth) {
    earningsGrowth = epsGrowth;
    earningsBasis = "口径：缺当期或上年同期净利润，用同一期间的每股收益同比代替";
  }
  if (!earningsGrowth && (earningsMisaligned || epsAttempt.misaligned)) {
    addMissing({
      key: "earnings_growth",
      label: "上年同期利润（当期和上年同期利润的期间不对齐，不能做同比）",
      affects: "利润增速对比",
    });
  }
  if (earningsGrowth) setComparable("earnings_growth", earningsGrowth);

  const asPercent = (metric: string, label: string): ExactFact | null => {
    const s = source(metric);
    if (!s) return null;
    const pct = percentExact(s.fact);
    if (pct === null) return null;
    if (isPercentUnit(s.fact.unit) && s.fact.precision === 2) return { fact: s.fact, exact: pct };
    return writer.exactFact({
      label: `${sym} ${label}`,
      x: pct,
      unit: "percent",
      precision: 2,
      formula: `${metric} (as percent)`,
      inputFactIds: [s.fact.factId],
    });
  };
  const roe = asPercent("roe", "ROE");
  const roic = asPercent("roic", "ROIC");
  if (roe) setComparable("roe", roe);
  if (roic) setComparable("roic", roic);

  // B4: OCF and capex only combine when they come from the very same period AND as-of.
  const ocfSrc = firstSource("operating_cash_flow_ttm", "operating_cash_flow");
  const capexSrc = firstSource("capex_ttm", "capex");
  const ocf = ocfSrc ? moneyTotal(ocfSrc.fact) : null;
  const capex = capexSrc ? moneyTotal(capexSrc.fact) : null;
  const capexAligned =
    ocf !== null &&
    capex !== null &&
    ocfSrc !== null &&
    capexSrc !== null &&
    capex.currency === ocf.currency &&
    sameCashFlowPeriod(periodInfo(ocfSrc.name, ocfSrc.row), periodInfo(capexSrc.name, capexSrc.row));

  let inventoryNotApplicable = false;
  let inventoryGrowth: Growth | null = directGrowth("inventory_growth_yoy", "存货增速");
  if (!inventoryGrowth) {
    const att = levelGrowth(["inventory"], "inventory_prev_year", "存货增速");
    inventoryGrowth = att.growth;
    if (att.bothZero) inventoryNotApplicable = true;
    if (att.misaligned) {
      addMissing({ key: "inventory_growth", label: "上年同期存货（当期和上年同期存货的期间不对齐）", affects: "存货健康" });
    }
  }

  const bInputs: BlockBFundamentals = {
    revenueGrowthPct: revenueGrowth?.exact ?? null,
    earningsGrowthPct: earningsGrowth?.exact ?? null,
    earningsRevenueAligned: revenueGrowth && earningsGrowth ? samePeriod(revenueGrowth.period, earningsGrowth.period) : true,
    roePct: roe?.exact ?? null,
    roicPct: roic?.exact ?? null,
    operatingCashFlow: ocf?.exact ?? null,
    capex: capex?.exact ?? null,
    capexAligned: capex === null ? true : capexAligned,
    inventoryGrowthPct: inventoryGrowth?.exact ?? null,
    inventoryRevenueAligned: revenueGrowth && inventoryGrowth ? samePeriod(revenueGrowth.period, inventoryGrowth.period) : true,
    inventoryNotApplicable,
  };
  const blockBRaw = computeBlockBFromFundamentals(bInputs, manifest);
  for (const item of blockBRaw.missing) addMissing(item);

  const blockB: BlockBOutcome[] = blockBRaw.items.map((item) => {
    const valueFacts: Record<string, FactRecord> = {};
    if (item.values.revenueGrowthPct !== undefined && revenueGrowth) valueFacts.revenueGrowthPct = revenueGrowth.fact;
    if (item.values.earningsGrowthPct !== undefined && earningsGrowth) valueFacts.earningsGrowthPct = earningsGrowth.fact;
    if (item.values.inventoryGrowthPct !== undefined && inventoryGrowth) valueFacts.inventoryGrowthPct = inventoryGrowth.fact;
    if (item.values.returnPct !== undefined) {
      const inputs = [roe, roic].filter((f): f is ExactFact => f !== null).map((f) => f.fact.factId);
      valueFacts.returnPct = writer.exactFact({
        label: `${sym} 资本回报（ROE/ROIC）`,
        x: item.values.returnPct,
        unit: "percent",
        precision: 2,
        formula: inputs.length === 2 ? "(roe + roic) / 2" : roe ? "roe" : "roic",
        inputFactIds: inputs,
      }).fact;
    }
    if (item.values.freeCashFlow !== undefined && ocf && capex) {
      valueFacts.freeCashFlow = writer.exactFact({
        label: `${sym} 自由现金流`,
        x: item.values.freeCashFlow,
        unit: ocf.currency,
        precision: 2,
        formula: "operating_cash_flow - abs(capex)（同一期间）",
        inputFactIds: [ocf.fact.factId, capex.fact.factId],
      }).fact;
    }
    if (item.values.operatingCashFlow !== undefined && ocf) {
      valueFacts.operatingCashFlow = writer.exactFact({
        label: `${sym} 经营现金流`,
        x: ocf.exact,
        unit: ocf.currency,
        precision: 2,
        formula: "operating_cash_flow",
        inputFactIds: [ocf.fact.factId],
      }).fact;
    }
    const basis = item.id === "B2_earn_ge_rev" && item.rule === "compare_growth" ? earningsBasis : item.basis;
    return { ...item, basis, valueFacts };
  });

  // --- A1: Net Debt / EBITDA recomputed exactly from metrics_get inputs ----------------
  const ndEntry = metrics.metrics.net_debt_to_ebitda;
  let ndEbitda: ExactFact | null = null;
  if (ndEntry.status === "ok") {
    const [ndId, ebId] = ndEntry.inputFactIds;
    const nd = moneyTotal(ndId ? getFact(ndId) : undefined);
    const eb = moneyTotal(ebId ? getFact(ebId) : undefined);
    const x = nd && eb && nd.currency === eb.currency && exSign(eb.exact) > 0 ? exDiv(nd.exact, eb.exact) : exact(ndEntry.value);
    ndEbitda = writer.exactFact({
      label: `${sym} 净负债/EBITDA`,
      x,
      unit: "ratio",
      precision: 2,
      formula: ndEntry.formula,
      inputFactIds: [ndEntry.factId],
    });
    setComparable("net_debt_to_ebitda", ndEbitda);
  }

  // --- P/E (trailing) with strict per-share EPS ------------------------------------------
  const peEntry = metrics.metrics.pe;
  let trailingPe: ExactFact | null = null;
  let peMissingReason: string | null = null;
  if (peEntry.status === "ok") {
    if (peEntry.formula.startsWith("price /")) {
      const epsSrc = firstSource("eps_ttm", "eps");
      const eps = perShareStrict(epsSrc?.fact);
      if (!eps) {
        peMissingReason = "每股收益的单位不是每股口径（可能写成了公司总额），无法计算市盈率";
        addMissing({
          key: "eps_per_share_unit",
          label: "按每股口径记录的每股收益（现有记录的单位不是每股）",
          affects: "市盈率、PEG 和相关估值",
        });
      } else {
        const x = peEntry.formula === "price / eps_ttm" && price ? exDiv(price.exact, eps.exact) : exact(peEntry.value);
        trailingPe = writer.exactFact({
          label: `${sym} 市盈率（历史滚动）`,
          x,
          unit: "ratio",
          precision: 2,
          formula: peEntry.formula,
          inputFactIds: [peEntry.factId],
        });
      }
    } else {
      trailingPe = writer.exactFact({
        label: `${sym} 市盈率（历史滚动）`,
        x: exact(peEntry.value),
        unit: "ratio",
        precision: 2,
        formula: peEntry.formula,
        inputFactIds: [peEntry.factId],
      });
    }
  } else {
    peMissingReason =
      peEntry.status === "not_applicable"
        ? "盈利为负或为零，无法计算市盈率"
        : peEntry.status === "incompatible_unit"
          ? "价格和每股收益的币种、单位或期间口径不一致，无法计算市盈率"
          : "缺价格或每股收益，无法计算市盈率";
  }
  if (trailingPe) setComparable("pe", trailingPe);

  const positive = (x: ExactFact | null): x is ExactFact => x !== null && exSign(x.exact) > 0;
  const trailingGrowth: ExactFact | null = epsGrowth;
  const pegOf = (pe: ExactFact, growth: ExactFact, label: string): ExactFact =>
    writer.exactFact({
      label: `${sym} ${label}`,
      x: exDiv(pe.exact, growth.exact),
      unit: "ratio",
      precision: 2,
      formula: "pe / earnings_growth_pct",
      inputFactIds: [pe.fact.factId, growth.fact.factId],
    });
  const trailingPeg =
    positive(trailingPe) && positive(trailingGrowth) ? pegOf(trailingPe, trailingGrowth, "PEG（历史滚动口径）") : null;

  // --- Block A ------------------------------------------------------------------
  const judgedA = options.judgments.blockA ?? {};
  const blockA: ChecklistOutcome<BlockAItemId>[] = BLOCK_A_ITEMS.map(({ id, label }) => {
    if (id === "A1_net_cash_low_lev") {
      if (ndEbitda) {
        return {
          id,
          label,
          mark: markA1FromNetDebtToEbitda(ndEbitda.exact, manifest),
          reason: "按账本净负债/EBITDA 自动判定",
          source: "ledger" as const,
          factIds: [ndEbitda.fact.factId],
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
  const valInputs: { -readonly [K in keyof ValuationInputs]?: ExactScore } = {};
  const basisNotes: string[] = [];
  let trailingFallback = false;
  let valuationMissing: string | null = null;
  const categoryLabel = LYNCH_CATEGORY_LABELS[category];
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
      const fact = judgmentFact(`${sym} ${label}（判断）`, judged);
      valInputs[name] = exact(judged);
      inputs.push({
        name,
        label,
        value: judged,
        exact: exact(judged),
        origin: "judgment",
        fact,
        methodKey: null,
        unitKind: "ratio",
      });
    } else {
      const value = manifest.constants[defaultKey].value;
      valInputs[name] = exact(value);
      inputs.push({
        name,
        label,
        value,
        exact: exact(value),
        origin: "default",
        fact: null,
        methodKey: defaultKey,
        unitKind: "ratio",
      });
    }
  };
  const ledgerInput = (name: keyof ValuationInputs, label: string, ef: ExactFact, unitKind: "ratio" | "percent") => {
    valInputs[name] = ef.exact;
    inputs.push({
      name,
      label,
      value: ef.fact.value,
      exact: ef.exact,
      origin: "ledger",
      fact: ef.fact,
      methodKey: null,
      unitKind,
    });
  };
  /** price / per-share denominator; every failure reason is digit free. */
  const priceRatio = (
    metricNames: readonly string[],
    label: string,
    denomLabel: string,
    formula: string,
  ): { ef: ExactFact | null; reason: string | null } => {
    if (!price || !priceFact) return { ef: null, reason: "缺可用的最新价格" };
    const src = firstSource(...metricNames);
    if (!src) return { ef: null, reason: `缺${denomLabel}` };
    const denom = perShareStrict(src.fact);
    if (!denom) return { ef: null, reason: `${denomLabel}的单位不是每股口径，不能直接和股价相除` };
    if (denom.currency !== price.currency) return { ef: null, reason: `${denomLabel}和价格的币种不一致` };
    if (exSign(denom.exact) <= 0) return { ef: null, reason: `${denomLabel}为负或为零，无法计算${label}` };
    return {
      ef: writer.exactFact({
        label: `${sym} ${label}`,
        x: exDiv(price.exact, denom.exact),
        unit: "ratio",
        precision: 2,
        formula,
        inputFactIds: [priceFact.factId, src.fact.factId],
      }),
      reason: null,
    };
  };

  switch (category) {
    case "fast_grower": {
      // lynch-source.md §3: PEG on forward (NTM) P/E and expected growth; trailing figures only as a labelled fallback.
      let forwardPe: ExactFact | null = null;
      const fwdEpsSrc = firstSource("forward_eps", "forward_eps_ntm");
      if (fwdEpsSrc && price && priceFact) {
        const fwdEps = perShareStrict(fwdEpsSrc.fact);
        if (fwdEps && fwdEps.currency === price.currency && exSign(fwdEps.exact) > 0) {
          forwardPe = writer.exactFact({
            label: `${sym} 预期市盈率`,
            x: exDiv(price.exact, fwdEps.exact),
            unit: "ratio",
            precision: 2,
            formula: `price / ${fwdEpsSrc.name}`,
            inputFactIds: [priceFact.factId, fwdEpsSrc.fact.factId],
          });
        } else {
          basisNotes.push("账本里的预期每股收益单位不是每股口径、币种不一致或不为正，没有采用");
        }
      }
      let forwardGrowth: ExactFact | null = null;
      let forwardGrowthLabel = "预期盈利增速";
      for (const [metric, label] of [
        ["forward_eps_growth_pct", "预期盈利增速"],
        ["eps_growth_3y_cagr_pct", "三年盈利复合增速"],
      ] as const) {
        const g = asPercent(metric, label);
        if (g) {
          forwardGrowth = g;
          forwardGrowthLabel = label;
          break;
        }
      }
      const peLeg = forwardPe ?? trailingPe;
      const growthLeg = forwardGrowth ?? trailingGrowth;
      const fallbackParts: string[] = [];
      if (!forwardPe && peLeg) fallbackParts.push("市盈率用历史滚动市盈率");
      if (!forwardGrowth && growthLeg) fallbackParts.push("盈利增速用历史同比增速");
      if (!forwardPe || !forwardGrowth) {
        addMissing({
          key: "forward_estimates",
          label: "分析师预期数据（预期每股收益、预期盈利增速）：本次使用历史滚动口径替代预期口径",
          affects: "估值（快速成长估值标准）",
        });
      }
      if (fallbackParts.length > 0) {
        trailingFallback = true;
        basisNotes.push(`使用历史滚动口径替代预期口径（${fallbackParts.join("，")}）`);
      }
      if (forwardPe) basisNotes.push("市盈率用预期市盈率");
      if (forwardGrowth) basisNotes.push(`盈利增速用${forwardGrowthLabel}`);
      if (!peLeg) {
        valuationMissing = peMissingReason ?? "缺市盈率";
      } else if (!growthLeg) {
        valuationMissing = "缺盈利增速";
      } else if (!positive(peLeg) || !positive(growthLeg)) {
        valuationMissing = "市盈率或盈利增速不为正，PEG 不适用";
      }
      if (valuationMissing === null && peLeg && growthLeg) {
        const peg =
          peLeg === trailingPe && growthLeg === trailingGrowth && trailingPeg
            ? trailingPeg
            : pegOf(peLeg, growthLeg, trailingFallback ? "PEG（含历史滚动口径）" : "PEG（预期口径）");
        ledgerInput("peg", "PEG", peg, "ratio");
        setComparable("peg", peg);
      } else {
        addMissing({ key: "peg", label: "PEG（需要价格、每股收益与盈利增速）", affects: "估值（快速成长估值标准）" });
      }
      break;
    }
    case "stalwart": {
      const history = queryHistory(db, instrumentId, "pe_history", knownAt, asOfCutoff);
      if (!trailingPe) {
        valuationMissing = peMissingReason ?? "缺当前市盈率";
        addMissing({ key: "pe", label: "当前市盈率（需要价格与每股口径的滚动每股收益）", affects: "估值（稳健股估值标准）" });
      } else if (history.length < MIN_PE_HISTORY) {
        valuationMissing = "市盈率历史序列不足";
        addMissing({ key: "pe_history", label: "多年市盈率历史序列", affects: "估值（稳健股估值标准）" });
      } else {
        const currentPe = trailingPe;
        const histFacts = history.map((row) => writer.ledgerRow(`${sym} 历史市盈率 ${row.period}`, row, instrumentId));
        const below = histFacts.filter((f) => exCmp(exact(f.value), currentPe.exact) < 0).length;
        const ef = writer.exactFact({
          label: `${sym} 市盈率历史分位`,
          x: exDiv(exact(String(below) as Decimal), exact(String(histFacts.length) as Decimal)),
          unit: "ratio",
          precision: 2,
          formula: "count(pe_history < pe) / count(pe_history)",
          inputFactIds: [currentPe.fact.factId, ...histFacts.map((f) => f.factId)],
        });
        ledgerInput("pePctile", "市盈率历史分位", ef, "ratio");
      }
      break;
    }
    case "cyclical": {
      const r = priceRatio(["book_value_per_share", "bvps"], "市净率", "每股净资产", "price / book_value_per_share");
      if (r.ef) {
        ledgerInput("pb", "市净率", r.ef, "ratio");
        setComparable("pb", r.ef);
      } else {
        valuationMissing = r.reason;
        addMissing({ key: "book_value_per_share", label: `每股净资产（${r.reason}）`, affects: "估值（周期股估值标准）" });
      }
      useJudgmentOrDefault("cyclePos", "周期位置", vj.cyclePos, "c_cyclical_cycle_pos_default");
      break;
    }
    case "asset_play": {
      const r = priceRatio(["nav_per_share"], "P/NAV", "每股资产价值（NAV）", "price / nav_per_share");
      if (r.ef) {
        ledgerInput("pNav", "P/NAV", r.ef, "ratio");
        setComparable("p_nav", r.ef);
      } else {
        valuationMissing = r.reason;
        addMissing({ key: "nav_per_share", label: `每股资产价值估算（${r.reason}）`, affects: "估值（资产隐藏估值标准）" });
      }
      break;
    }
    case "slow_grower": {
      const dpsSrc = firstSource("dividend_per_share_ttm", "dividend_per_share");
      const dps = perShareStrict(dpsSrc?.fact);
      let reason: string | null = null;
      if (!price || !priceFact) reason = "缺可用的最新价格";
      else if (!dpsSrc) reason = "缺每股股息";
      else if (!dps) reason = "每股股息的单位不是每股口径，不能直接和股价相除";
      else if (dps.currency !== price.currency) reason = "每股股息和价格的币种不一致";
      else if (exSign(dps.exact) < 0) reason = "每股股息为负，数据无效";
      if (reason === null && dps && dpsSrc && price && priceFact) {
        const ef = writer.exactFact({
          label: `${sym} 股息率`,
          x: exMul(exDiv(dps.exact, price.exact), HUNDRED),
          unit: "percent",
          precision: 2,
          formula: `${dpsSrc.name} / price * 100`,
          inputFactIds: [dpsSrc.fact.factId, priceFact.factId],
        });
        ledgerInput("divYieldPct", "股息率", ef, "percent");
        setComparable("div_yield", ef);
      } else {
        valuationMissing = reason;
        addMissing({ key: "dividend_per_share_ttm", label: `每股股息（${reason}）`, affects: "估值（慢成长估值标准）" });
      }
      useJudgmentOrDefault("payoutCover", "派息覆盖", vj.payoutCover, "c_slow_cover_default");
      break;
    }
    case "turnaround": {
      if (vj.survivability !== undefined) {
        const fact = judgmentFact(`${sym} 存活力（判断）`, vj.survivability);
        valInputs.survivability = exact(vj.survivability);
        inputs.push({
          name: "survivability",
          label: "存活力",
          value: vj.survivability,
          exact: exact(vj.survivability),
          origin: "judgment",
          fact,
          methodKey: null,
          unitKind: "ratio",
        });
      } else {
        valuationMissing = "缺存活力判断";
        addMissing({
          key: "survivability",
          label: "存活力判断（现金、债务到期、烧钱速度）",
          affects: "估值（困境反转估值标准）",
        });
      }
      const ev = computeEvToNormalizedEarnings();
      if (ev.ef) {
        ledgerInput("evNormEarn", "EV/正常化盈利", ev.ef, "ratio");
      } else {
        addMissing({
          key: "ev_norm_earn",
          label: `EV/正常化盈利（${ev.reason}）`,
          affects: "估值（困境反转估值标准，暂用默认倍数）",
        });
        const value = manifest.constants.c_turn_ev_default.value;
        valInputs.evNormEarn = exact(value);
        inputs.push({
          name: "evNormEarn",
          label: "EV/正常化盈利",
          value,
          exact: exact(value),
          origin: "default",
          fact: null,
          methodKey: "c_turn_ev_default",
          unitKind: "ratio",
        });
      }
      break;
    }
  }

  function computeEvToNormalizedEarnings(): { ef: ExactFact | null; reason: string } {
    if (!price || !priceFact) return { ef: null, reason: "缺可用的最新价格" };
    const sharesSrc = source("shares_outstanding");
    if (!sharesSrc) return { ef: null, reason: "缺总股本" };
    if (!isSharesUnit(sharesSrc.fact.unit)) return { ef: null, reason: "总股本的单位不是股数" };
    const marketCap = exMul(price.exact, exact(sharesSrc.fact.value));
    let netDebt: ExactScore | null = null;
    let netDebtCurrency: string | null = null;
    let netDebtInputs: string[] = [];
    const nd = moneyTotal(source("net_debt")?.fact);
    if (nd) {
      netDebt = nd.exact;
      netDebtCurrency = nd.currency;
      netDebtInputs = [nd.fact.factId];
    } else {
      const debt = moneyTotal(source("total_debt")?.fact);
      const cash = moneyTotal(firstSource("cash_and_equivalents", "cash")?.fact);
      if (debt && cash && debt.currency === cash.currency) {
        netDebt = exSub(debt.exact, cash.exact);
        netDebtCurrency = debt.currency;
        netDebtInputs = [debt.fact.factId, cash.fact.factId];
      }
    }
    if (netDebt === null || netDebtCurrency === null) return { ef: null, reason: "缺净负债" };
    if (netDebtCurrency !== price.currency) return { ef: null, reason: "净负债与价格币种不一致" };
    let norm: ExactScore;
    let normCurrency: string;
    let normInputs: string[];
    const normLedger = moneyTotal(source("normalized_earnings")?.fact);
    if (normLedger) {
      norm = normLedger.exact;
      normCurrency = normLedger.currency;
      normInputs = [normLedger.fact.factId];
    } else if (vj.normalizedEarnings) {
      const parsed = parseMonetaryUnit(vj.normalizedEarnings.unit);
      if (!parsed || parsed.isPerShare) return { ef: null, reason: "正常化盈利单位无法识别" };
      const base = mulDecimal(vj.normalizedEarnings.amount, parsed.multiplier);
      const jf = writer.derived({
        label: `${sym} 正常化盈利（判断）`,
        value: base,
        unit: parsed.currency,
        precision: 2,
        formula: "judgment",
        inputFactIds: [],
        toolName: "lynch_judgment",
        note: "模型判断输入（非账本数据）",
      });
      norm = exact(base);
      normCurrency = parsed.currency;
      normInputs = [jf.factId];
    } else {
      return { ef: null, reason: "缺正常化盈利" };
    }
    if (normCurrency !== price.currency) return { ef: null, reason: "正常化盈利与价格币种不一致" };
    if (exSign(norm) <= 0) return { ef: null, reason: "正常化盈利不为正" };
    const evExact = exAdd(marketCap, netDebt);
    const evFact = writer.exactFact({
      label: `${sym} 企业价值（EV）`,
      x: evExact,
      unit: price.currency,
      precision: 2,
      formula: "price * shares_outstanding + net_debt",
      inputFactIds: [priceFact.factId, sharesSrc.fact.factId, ...netDebtInputs],
    });
    return {
      ef: writer.exactFact({
        label: `${sym} EV/正常化盈利`,
        x: exDiv(evExact, norm),
        unit: "ratio",
        precision: 2,
        formula: "enterprise_value / normalized_earnings",
        inputFactIds: [evFact.fact.factId, ...normInputs],
      }),
      reason: "",
    };
  }

  let valuation: ValuationOutcome | null = null;
  if (valuationMissing === null) {
    try {
      const v = computeValuationScore(category, valInputs, manifest);
      valuation = {
        status: "ok",
        category,
        ruler: v.ruler,
        score: v.score,
        inputs,
        constantKeys: v.constantKeys,
        missingReason: null,
        basisNotes,
        trailingFallback,
      };
    } catch (error) {
      // Ledger-derived inputs outside the method's domain (e.g. a negative yield) degrade to missing data, never a crash.
      if (!(error instanceof LynchInputError)) throw error;
      valuationMissing = "估值输入超出方法允许的范围，按缺数据处理";
      addMissing({
        key: "valuation_input_range",
        label: "处在方法允许范围内的估值输入",
        affects: `估值（${categoryLabel}估值标准）`,
      });
    }
  }
  if (valuation === null) {
    valuation = {
      status: "missing",
      category,
      ruler: categoryLabel,
      score: exact(manifest.constants.c_missing_score.value),
      inputs,
      constantKeys: ["c_missing_score"],
      missingReason: valuationMissing,
      basisNotes,
      trailingFallback,
    };
  }

  // Comparable PEG for falsifiers on non-Fast-Grower categories: trailing basis.
  if (!comparable.peg && trailingPeg) setComparable("peg", trailingPeg);

  // --- Composite ------------------------------------------------------------------
  const marksA = Object.fromEntries(blockA.map((i) => [i.id, i.mark])) as Record<BlockAItemId, Mark>;
  const marksB = Object.fromEntries(blockB.map((i) => [i.id, i.mark])) as Record<BlockBOutcome["id"], Mark>;
  const marksK = Object.fromEntries(blockK.map((i) => [i.id, i.mark])) as Record<BlockKItemId, Mark>;
  const score = computeLynchScore({ blockA: marksA, blockB: marksB, blockK: marksK, valuationScore: valuation.score }, manifest);

  const markKeys: LynchMethodConstantKey[] = ["mark_yes", "mark_partial", "mark_no"];
  const scoreFact = (
    label: string,
    x: ExactScore,
    formula: string,
    inputFactIds: readonly string[],
    constantKeys: readonly LynchMethodConstantKey[],
  ) => writer.exactFact({ label: `${sym} ${label}`, x, unit: "ratio", precision: 2, formula, inputFactIds, constantKeys }).fact;
  const aSumFact = scoreFact(
    "质量/业务合计",
    score.aSum,
    "sum(mark(A))",
    blockA.flatMap((i) => i.factIds),
    markKeys,
  );
  const aSubFact = scoreFact(
    "质量/业务子分",
    score.aSub,
    "sum(A) / count(A) * 10",
    [aSumFact.factId],
    ["block_a_item_count", "block_scale"],
  );
  const bSumFact = scoreFact(
    "量化指标合计",
    score.bSum,
    "sum(mark(B))",
    blockB.flatMap((i) => Object.values(i.valueFacts).map((f) => f.factId)),
    markKeys,
  );
  const bSubFact = scoreFact(
    "量化指标子分",
    score.bSub,
    "sum(B) / count(B) * 10",
    [bSumFact.factId],
    ["block_b_item_count", "block_scale"],
  );
  const cFact = scoreFact(
    "估值分",
    score.c,
    valuation.status === "ok" ? `valuation_score(${category})` : "c_missing_score",
    valuation.inputs.flatMap((i) => (i.fact ? [i.fact.factId] : [])),
    [...valuation.constantKeys, ...valuation.inputs.flatMap((i) => (i.methodKey ? [i.methodKey] : []))],
  );
  const kSumFact = scoreFact("特征合计", score.kSum, "sum(mark(K))", [], markKeys);
  const kSubFact = scoreFact(
    "特征分",
    score.kSub,
    "sum(K) / count(K) * 10",
    [kSumFact.factId],
    ["block_k_item_count", "block_scale"],
  );
  const financialFact = scoreFact(
    "财务得分",
    score.financial,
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
  comparable.composite = {
    value: compositeFact.value,
    factId: compositeFact.factId,
    precision: 1,
    exact: exact(compositeFact.value),
  };

  const categoryCheck = checkCategory(category, {
    revenueGrowthPct: revenueGrowth?.exact ?? null,
    earningsGrowthPct: earningsGrowth?.exact ?? null,
    hasDividend: source("dividend_per_share_ttm") !== null || source("dividend_per_share") !== null,
    hasBookValue: source("book_value_per_share") !== null || source("bvps") !== null,
    hasNav: source("nav_per_share") !== null,
    hasSurvivability: vj.survivability !== undefined,
    manifest,
  });

  // Report prose built from these strings must stay number free (V8: no unprovenanced number, not even a bare zero).
  for (const item of missing) {
    assertDigitFree(item.label, "missing label");
    assertDigitFree(item.affects, "missing affects");
  }
  if (valuation.missingReason !== null) assertDigitFree(valuation.missingReason, "valuation missing reason");
  for (const note of valuation.basisNotes) assertDigitFree(note, "valuation basis note");
  assertDigitFree(categoryCheck.reason, "category check reason");

  const factIds = registry
    .listBySession(sessionId)
    .slice(factCountBefore)
    .map((f) => f.factId);

  return {
    instrument: {
      id: metrics.instrumentId,
      symbol: metrics.symbol,
      name: metrics.name,
      currency: metrics.currency,
      normalized,
    },
    knownAt,
    sessionId,
    turn,
    factIds,
    category,
    categoryReason: options.judgments.categoryReason ?? null,
    categoryCheck,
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

/** Sanity check that the judged category is consistent with ledger data (V9 「分类合理」). Exact comparisons. */
export function checkCategory(
  category: LynchCategory,
  data: {
    readonly revenueGrowthPct: ExactLike | null;
    readonly earningsGrowthPct: ExactLike | null;
    readonly hasDividend: boolean;
    readonly hasBookValue: boolean;
    readonly hasNav: boolean;
    readonly hasSurvivability: boolean;
    readonly manifest?: LynchManifest;
  },
): CategoryCheck {
  const manifest = data.manifest ?? defaultLynchManifest();
  const fastMin = exact(manifest.constants.b1_rev_growth_yes_min.value);
  const slowMax = exact(manifest.constants.b1_rev_growth_partial_min.value);
  const growths = [data.revenueGrowthPct, data.earningsGrowthPct].filter((g): g is ExactLike => g !== null).map(toExact);
  const anyAtLeast = (t: ExactScore) => growths.some((g) => exCmp(g, t) >= 0);
  const allBelow = (t: ExactScore) => growths.length > 0 && growths.every((g) => exCmp(g, t) < 0);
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
        : { status: "questionable", reason: "没有分红记录，慢成长的股息估值标准无法使用" };
    case "cyclical":
      return data.hasBookValue
        ? { status: "plausible", reason: "有每股净资产，可用市净率衡量周期位置" }
        : { status: "unverifiable", reason: "缺每股净资产，无法用周期股估值标准核对" };
    case "asset_play":
      return data.hasNav
        ? { status: "plausible", reason: "有资产价值估算，可用 P/NAV 衡量" }
        : { status: "unverifiable", reason: "缺资产价值估算，无法用资产隐藏估值标准核对" };
    case "turnaround":
      return data.hasSurvivability
        ? { status: "plausible", reason: "已对存活力做出判断，可按困境反转衡量" }
        : { status: "unverifiable", reason: "缺存活力判断，无法按困境反转衡量" };
  }
}
