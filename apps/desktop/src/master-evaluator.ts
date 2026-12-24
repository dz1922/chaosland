import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  computeInstrumentMetrics,
  evaluateSafeCalc,
  type FactRecord,
  formatDataCutoffFooter,
  type InstrumentMetricsResult,
  SessionFactRegistry,
  verifyNumericProvenance,
} from "@chaosland/ai";
import { HostCommandError } from "@chaosland/host/protocol";
import {
  absDecimal,
  type Currency,
  compareDecimal,
  type Decimal,
  divDecimal,
  type Instant,
  mulDecimal,
  parseDecimal,
} from "@chaosland/kernel";
import { holdingsAt, resolveHiddenAccountsAt } from "@chaosland/ledger";
import { type LynchThesisInput, normalizeSymbol } from "@chaosland/lynch";
import {
  citedFactIds,
  collectFactDetails,
  type FactDrawerDetail,
  factDisplayValue,
  formatAmount,
  METRIC_LABELS,
  type ReportSegment,
  segmentize,
  thesisInputFromLedger,
  unitLabel,
} from "./advisor-engine.js";
import { formatLocalTime } from "./cognition-service.js";
import type { LedgerMode } from "./desktop-protocol.js";
import { getMasterPersona, type MasterPersona, type NonLynchMasterId } from "./master-personas.js";
import { findP7ForbiddenTerms } from "./ui-terms.js";

// Structured single-stock evaluation engine for Warren Buffett, Duan Yongping, and Charlie Munger.
// Always read-only against the ledger, locked to a single knownAt, and verified for numeric provenance.

export const MASTER_VERDICT_CODES = ["fit", "watch", "caution", "outside_circle"] as const;
export type MasterVerdictCode = (typeof MASTER_VERDICT_CODES)[number];

export const MASTER_VERDICT_LABELS: Readonly<Record<MasterVerdictCode, string>> = {
  fit: "符合框架",
  watch: "值得跟踪",
  caution: "需要警惕",
  outside_circle: "暂不在能力圈",
};

export const MASTER_DIMENSION_STATUSES = ["supported", "caution", "insufficient", "red_flag"] as const;
export type MasterDimensionStatus = (typeof MASTER_DIMENSION_STATUSES)[number];

export const MASTER_DIMENSION_STATUS_LABELS: Readonly<Record<MasterDimensionStatus, string>> = {
  supported: "有据支撑",
  caution: "需重点核查",
  insufficient: "数据不足",
  red_flag: "触发红线",
};

export type MasterChecklistKind = "veto" | "counterpoint" | "stop_doing";

export const MASTER_CHECKLIST_KIND_LABELS: Readonly<Record<MasterChecklistKind, string>> = {
  veto: "否决项",
  stop_doing: "不为清单",
  counterpoint: "反论追问",
};

export type MasterSnapshotFact = {
  readonly label: string;
  readonly valueText: string;
  readonly factId: string | null;
  readonly missing?: boolean;
};

export type MasterDimensionResult = {
  readonly id: string;
  readonly title: string;
  readonly status: MasterDimensionStatus;
  readonly statusLabel: string;
  readonly conclusion: readonly ReportSegment[];
  readonly evidence: readonly ReportSegment[];
  readonly unknownsAndRisks: readonly ReportSegment[];
};

export type MasterChecklistItem = {
  readonly title: string;
  readonly kind: MasterChecklistKind;
  readonly kindLabel: string;
  readonly detail: readonly ReportSegment[];
};

export type MasterThesisFalsifierCheck = {
  readonly text: string;
  readonly line: number;
  readonly revision: number;
  readonly note: string;
};

export type MasterThesisCheck = {
  readonly hasThesis: boolean;
  readonly revision: number | null;
  readonly summary: readonly ReportSegment[];
  readonly falsifiers: readonly MasterThesisFalsifierCheck[];
};

export type MasterEvaluationView = {
  readonly evaluationId: string;
  readonly ledgerMode: LedgerMode;
  readonly masterId: NonLynchMasterId;
  readonly masterName: string;
  readonly masterSubtitle: string;
  readonly instrumentId: number;
  readonly symbol: string;
  readonly displayName: string;
  readonly currency: string;
  readonly knownAt: string;
  readonly knownTime: string;
  readonly engine: "assistant" | "offline";
  readonly engineLabel: string;
  readonly usage: string;
  readonly fallbackNotice: string | null;
  readonly verdictCode: MasterVerdictCode;
  readonly verdictLabel: string;
  readonly stanceSummary: readonly ReportSegment[];
  readonly snapshotFacts: readonly MasterSnapshotFact[];
  readonly dimensions: readonly MasterDimensionResult[];
  readonly checklistTitle: string;
  readonly redFlagsAndCounterpoints: readonly MasterChecklistItem[];
  readonly thesisCheck: MasterThesisCheck;
  readonly missingData: readonly string[];
  readonly verified: boolean;
  readonly blocked: boolean;
  readonly blockedReason: string | null;
  readonly verifyIssues: readonly string[];
  readonly factDetails: Readonly<Record<string, FactDrawerDetail>>;
  readonly footer: string;
};

export const MASTER_OFFLINE_ENGINE_LABEL = "本地框架评估（只读）";
export const MASTER_ASSISTANT_ENGINE_LABEL = "本机 AI 深度评估（只读）";
export const MASTER_OFFLINE_FALLBACK_NOTICE = "当前使用本地框架评估，接入本机 AI 后可获得更深入的定性分析。";
export const MASTER_MISSING_TEXT = "当前未收录该项数据，待核实";
export const MASTER_BLOCKED_REASON = "数字出处核对未通过，未显示，也不能保存。请重新评估。";

const EXTRA_FUNDAMENTAL_METRICS = [
  "revenue_ttm",
  "revenue_growth_yoy",
  "net_income_growth_yoy",
  "roe",
  "roic",
  "operating_cash_flow_ttm",
  "capex_ttm",
  "cash",
  "total_debt",
  "net_debt",
  "forward_pe",
  "pb",
  "dividend_yield",
] as const;

const ESSENTIAL_FUNDAMENTAL_KEYS: readonly { readonly key: string; readonly label: string }[] = [
  { key: "pe", label: "市盈率" },
  { key: "revenue_growth_yoy", label: "营收同比增速" },
  { key: "roe", label: "净资产收益率" },
  { key: "roic", label: "投入资本回报率" },
  { key: "operating_cash_flow_ttm", label: "经营现金流" },
  { key: "net_debt_to_ebitda", label: "净负债/息税折旧摊销前利润" },
];

const SPELLED_AMOUNT_RE =
  /百分之(?!百)[〇零一二两三四五六七八九十]|[〇零一二两三四五六七八九十百千万亿点]{2,}(?:多|余)?(?:美元|港元|港币|人民币|欧元|日元|英镑|元|块|股(?![价市权息东票本])|倍)/;

const MARKET_LABELS: Readonly<Record<string, string>> = {
  US: "美股",
  HK: "港股",
  CN: "A 股",
  CRYPTO: "数字资产",
  OTHER: "其他市场",
};

export type MasterTurnMeta = {
  readonly turnId: string;
  readonly turnIndex: number;
  readonly turnSeq: number;
  readonly knownAt: Instant;
};

export type MasterStockContext = {
  readonly instrumentId: number;
  readonly symbol: string;
  readonly name: string | null;
  readonly displayName: string;
  readonly market: string;
  readonly marketLabel: string;
  readonly currency: string;
  readonly currencyLabel: string;
  readonly displayCurrency: Currency;
  readonly knownAt: Instant;
  readonly knownTime: string;
  readonly footer: string;
  readonly sessionId: string;
  readonly turn: MasterTurnMeta;
  readonly registry: SessionFactRegistry;
  readonly qtyFact: FactRecord | null;
  readonly usdValueFact: FactRecord | null;
  readonly displayValueFact: FactRecord | null;
  readonly totalUsdFact: FactRecord | null;
  readonly weightPctFact: FactRecord | null;
  readonly priceFact: FactRecord | null;
  readonly computedMetrics: InstrumentMetricsResult["metrics"];
  readonly fundamentals: Readonly<Record<string, FactRecord>>;
  readonly thesis: LynchThesisInput | null;
  readonly snapshotFacts: readonly MasterSnapshotFact[];
  readonly missingData: readonly string[];
  readonly knownTickers: readonly string[];
};

type FundamentalRow = {
  readonly metric: string;
  readonly period: string;
  readonly period_end: string;
  readonly value: string;
  readonly unit: string;
  readonly as_of: string;
  readonly connector_id: number;
  readonly recorded_at: string;
};

function queryLatestFundamental(db: DatabaseSync, instrumentId: number, metric: string, knownAt: Instant): FundamentalRow | null {
  const row = db
    .prepare(
      `SELECT metric, period, period_end, value, unit, as_of, connector_id, recorded_at
         FROM fundamental_point
        WHERE instrument_id = ? AND metric = ? AND recorded_at <= ? AND as_of <= ?
        ORDER BY period_end DESC, as_of DESC, recorded_at DESC, connector_id ASC
        LIMIT 1`,
    )
    .get(instrumentId, metric, knownAt, knownAt) as FundamentalRow | undefined;
  return row ?? null;
}

function metricPrecision(metric: string, unit: string): number {
  if (unit === "percent" || metric.endsWith("_yoy") || metric === "roe" || metric === "roic" || metric === "dividend_yield") {
    return 2;
  }
  if (unit === "ratio" || metric.includes("pe") || metric === "pb") return 2;
  return 2;
}

const YI = "100000000" as Decimal;
const SCALED_UNIT_MULT: Readonly<Record<string, Decimal>> = {
  K: "1000" as Decimal,
  M: "1000000" as Decimal,
  B: "1000000000" as Decimal,
};

function normalizeScaledMoneyFact(
  fact: FactRecord,
  registry: SessionFactRegistry,
  sessionId: string,
  turnMeta: Record<string, unknown>,
  nextCallId: () => string,
  knownAt: Instant,
): FactRecord {
  const m = /^([A-Z]{3})_(K|M|B)$/.exec(fact.unit);
  if (!m) return fact;
  const baseCcy = m[1] as string;
  const mult = SCALED_UNIT_MULT[m[2] as string];
  if (!mult) return fact;
  const baseVal = mulDecimal(fact.value, mult);
  return registry.register({
    value: baseVal,
    unit: baseCcy,
    precision: 2,
    sessionId,
    ...turnMeta,
    toolCallId: nextCallId(),
    toolName: "fundamentals_get",
    knownAt,
    asOf: fact.asOf ?? null,
    ...(fact.label ? { label: fact.label } : {}),
    lineage: {
      kind: "derived",
      formula: `${fact.factId} * ${mult}`,
      inputFactIds: [fact.factId],
    },
  });
}

function formatMoneyDisplay(fact: FactRecord): string {
  if (/^[A-Z]{3}$/.test(fact.unit)) {
    const abs = absDecimal(fact.value);
    if (compareDecimal(abs, YI) >= 0) {
      const inYi = divDecimal(fact.value, YI, { scale: 2, rounding: "half-up" });
      if (inYi.ok) {
        return `${formatAmount(inYi.value, 2)} 亿${unitLabel(fact.unit)}`;
      }
    }
  }
  return factDisplayValue(fact);
}

function formatFactInline(fact: FactRecord): string {
  return `${formatMoneyDisplay(fact)} [fact:${fact.factId}]`;
}

function formatMetricInline(metric: InstrumentMetricsResult["metrics"][keyof InstrumentMetricsResult["metrics"]]): string | null {
  if (metric.status !== "ok") return null;
  const amount = formatAmount(metric.value, Math.min(Math.max(metric.precision, 0), 4));
  const unit = unitLabel(metric.unit);
  const shown = unit === "%" ? `${amount}%` : `${amount} ${unit}`;
  return `${shown} [fact:${metric.factId}]`;
}

function numericValue(fact: FactRecord | null | undefined): number | null {
  if (!fact) return null;
  const n = Number(fact.value);
  return Number.isFinite(n) ? n : null;
}

function computedNumericValue(
  metric: InstrumentMetricsResult["metrics"][keyof InstrumentMetricsResult["metrics"]],
): number | null {
  if (metric.status !== "ok") return null;
  const n = Number(metric.value);
  return Number.isFinite(n) ? n : null;
}

export type CollectContextOptions = {
  readonly instrumentId: number;
  readonly knownAt: Instant;
  readonly timeZone: string;
  readonly displayCurrency: Currency;
  readonly sessionId?: string;
  readonly registry?: SessionFactRegistry;
  readonly turn?: MasterTurnMeta;
};

/** Reads one stock's real ledger holdings, available fundamentals, and user thesis locked to `knownAt`. */
export function collectMasterStockContext(db: DatabaseSync, options: CollectContextOptions): MasterStockContext {
  const inst = db
    .prepare("SELECT id, symbol, name, class, market, currency FROM instrument WHERE id = ?")
    .get(options.instrumentId) as
    | { id: number; symbol: string; name: string | null; class: string; market: string; currency: string }
    | undefined;
  if (inst?.class !== "equity") {
    throw new HostCommandError("notice", "大师单股评估只支持股票");
  }

  const registry = options.registry ?? new SessionFactRegistry();
  const sessionId = options.sessionId ?? `master-${randomUUID()}`;
  const turn: MasterTurnMeta = options.turn ?? {
    turnId: `${sessionId}-t1`,
    turnIndex: 1,
    turnSeq: 1,
    knownAt: options.knownAt,
  };
  const turnMeta = {
    turnId: turn.turnId,
    turnIndex: turn.turnIndex,
    turnSeq: turn.turnSeq,
  };

  let callSeq = 0;
  const nextCallId = () => {
    callSeq += 1;
    return `${turn.turnId}-m${callSeq}`;
  };

  // 1. Real holdings & position weight from ledger at knownAt.
  const hiddenAccountIds = resolveHiddenAccountsAt(db, options.knownAt);
  const holdingsView = holdingsAt(db, {
    cutoff: options.knownAt,
    knownAt: options.knownAt,
    mode: "day",
    policy: {
      staleRule: "market-calendar",
      manualMaxAgeDays: 30,
      captureMaxAgeHours: 36,
      hidden: hiddenAccountIds,
      display: options.displayCurrency,
      dayTz: options.timeZone,
    },
  });

  const holding = holdingsView.holdings.find((h) => Number(h.instrumentId) === inst.id) ?? null;
  let qtyFact: FactRecord | null = null;
  let usdValueFact: FactRecord | null = null;
  let displayValueFact: FactRecord | null = null;
  let totalUsdFact: FactRecord | null = null;
  let weightPctFact: FactRecord | null = null;

  const holdingIds = holding ? holding.lines.map((l) => `${l.accountId}:${l.captureId}:${l.lineNo}`) : [];
  const captureIds = holding ? Array.from(new Set(holding.lines.map((l) => Number(l.captureId)))) : [];

  if (holding) {
    qtyFact = registry.register({
      value: holding.qty,
      unit: "shares",
      precision: 4,
      sessionId,
      ...turnMeta,
      toolCallId: nextCallId(),
      toolName: "holdings_get",
      knownAt: options.knownAt,
      asOf: options.knownAt,
      label: `${inst.symbol} qty`,
      lineage: {
        kind: "holding",
        sourceTable: "position_line",
        sourceIds: { instrument_id: inst.id },
        holdingIds,
        captureIds,
      },
    });
    if (holding.usd !== null) {
      usdValueFact = registry.register({
        value: holding.usd,
        unit: "USD",
        precision: 2,
        sessionId,
        ...turnMeta,
        toolCallId: nextCallId(),
        toolName: "holdings_get",
        knownAt: options.knownAt,
        asOf: options.knownAt,
        label: `${inst.symbol} USD value`,
        lineage: {
          kind: "holding",
          sourceTable: "position_line",
          sourceIds: { instrument_id: inst.id },
          holdingIds,
          captureIds,
        },
      });
    }
    if (holding.display !== null) {
      displayValueFact = registry.register({
        value: holding.display.amount,
        unit: holding.display.currency,
        precision: 2,
        sessionId,
        ...turnMeta,
        toolCallId: nextCallId(),
        toolName: "holdings_get",
        knownAt: options.knownAt,
        asOf: options.knownAt,
        label: `${inst.symbol} display value`,
        lineage: {
          kind: "holding",
          sourceTable: "position_line",
          sourceIds: { instrument_id: inst.id },
          holdingIds,
          captureIds,
        },
      });
    }
  }

  if (holdingsView.total.usd !== null && Number(holdingsView.total.usd) > 0) {
    const allHoldingIds = holdingsView.holdings.flatMap((h) => h.lines.map((l) => `${l.accountId}:${l.captureId}:${l.lineNo}`));
    totalUsdFact = registry.register({
      value: holdingsView.total.usd,
      unit: "USD",
      precision: 2,
      sessionId,
      ...turnMeta,
      toolCallId: nextCallId(),
      toolName: "holdings_get",
      knownAt: options.knownAt,
      asOf: options.knownAt,
      label: "Portfolio total (USD)",
      lineage: {
        kind: "holding",
        sourceTable: "position_line",
        holdingIds: allHoldingIds,
      },
    });
  }

  if (usdValueFact && totalUsdFact) {
    try {
      const calcOut = evaluateSafeCalc({
        expression: `(${usdValueFact.factId} / ${totalUsdFact.factId}) * 100`,
        factIds: [usdValueFact.factId, totalUsdFact.factId],
        unit: "percent",
        displayPrecision: 2,
        label: `${inst.name || inst.symbol} 占合并持仓比例`,
        registry,
        sessionId,
        ...turnMeta,
        toolCallId: nextCallId(),
        knownAt: options.knownAt,
      });
      weightPctFact = calcOut.fact;
    } catch {
      weightPctFact = null;
    }
  }

  // 2. Metrics & fundamentals from ledger at knownAt.
  let metricsResult: InstrumentMetricsResult;
  try {
    metricsResult = computeInstrumentMetrics({
      db,
      instrumentId: inst.id,
      sessionId,
      ...turnMeta,
      toolCallId: nextCallId(),
      knownAt: options.knownAt,
      asOf: options.knownAt,
      registry,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/not found/i.test(msg)) throw err;
    const missingEntry = (metric: "pe" | "earnings_growth" | "peg" | "net_debt_to_ebitda") => ({
      metric,
      status: "missing" as const,
      formula: "",
      missingFields: [],
      inputFactIds: [],
      reason: MASTER_MISSING_TEXT,
    });
    metricsResult = {
      instrumentId: inst.id,
      symbol: inst.symbol,
      name: inst.name,
      currency: inst.currency,
      knownAt: options.knownAt,
      priceFact: null,
      fundamentalFacts: {},
      metrics: {
        pe: missingEntry("pe"),
        earnings_growth: missingEntry("earnings_growth"),
        peg: missingEntry("peg"),
        net_debt_to_ebitda: missingEntry("net_debt_to_ebitda"),
      },
    };
  }

  const fundamentals: Record<string, FactRecord> = {};
  for (const [key, fact] of Object.entries(metricsResult.fundamentalFacts)) {
    fundamentals[key] = normalizeScaledMoneyFact(fact, registry, sessionId, turnMeta, nextCallId, options.knownAt);
  }
  for (const key of EXTRA_FUNDAMENTAL_METRICS) {
    if (fundamentals[key]) continue;
    const row = queryLatestFundamental(db, inst.id, key, options.knownAt);
    if (!row) continue;
    const parsed = parseDecimal(row.value);
    if (!parsed.ok) continue;
    const rawFact = registry.register({
      value: parsed.value,
      unit: row.unit,
      precision: metricPrecision(key, row.unit),
      sessionId,
      ...turnMeta,
      toolCallId: nextCallId(),
      toolName: "fundamentals_get",
      knownAt: options.knownAt,
      asOf: row.as_of as Instant,
      label: `${inst.symbol} ${key}`,
      lineage: {
        kind: "fundamental",
        sourceTable: "fundamental_point",
        sourceIds: {
          instrument_id: inst.id,
          connector_id: row.connector_id,
          metric: key,
          period: row.period,
          as_of: row.as_of,
        },
      },
    });
    fundamentals[key] = normalizeScaledMoneyFact(rawFact, registry, sessionId, turnMeta, nextCallId, options.knownAt);
  }

  // 3. User thesis at knownAt.
  let thesis: LynchThesisInput | null = null;
  try {
    const candidate = thesisInputFromLedger(db, inst.symbol, options.knownAt);
    if (candidate && normalizeSymbol(candidate.instrument).canonical === normalizeSymbol(inst.symbol).canonical) {
      thesis = candidate;
    }
  } catch {
    thesis = null;
  }

  // 4. Snapshot cards & explicit missing data inventory.
  const currencyLabel = unitLabel(inst.currency);
  const snapshotFacts: MasterSnapshotFact[] = [];
  if (qtyFact) {
    snapshotFacts.push({
      label: "当前持仓数量",
      valueText: `${formatAmount(qtyFact.value, 4).replace(/\.?0+$/, "")} 股`,
      factId: qtyFact.factId,
    });
  } else {
    snapshotFacts.push({ label: "当前持仓数量", valueText: "当前账本未持有", factId: null });
  }
  const preferredValFact =
    displayValueFact && displayValueFact.unit !== "USD" ? displayValueFact : (usdValueFact ?? displayValueFact);
  if (preferredValFact) {
    snapshotFacts.push({
      label: "折算市值",
      valueText: factDisplayValue(preferredValFact),
      factId: preferredValFact.factId,
    });
  } else if (qtyFact) {
    snapshotFacts.push({ label: "折算市值", valueText: MASTER_MISSING_TEXT, factId: null, missing: true });
  }
  if (weightPctFact) {
    snapshotFacts.push({
      label: "占合并持仓比例",
      valueText: `${formatAmount(weightPctFact.value, 2)}%`,
      factId: weightPctFact.factId,
    });
  }
  snapshotFacts.push({ label: "估值币种", valueText: currencyLabel, factId: null });
  if (metricsResult.priceFact) {
    snapshotFacts.push({
      label: "最新价格",
      valueText: factDisplayValue(metricsResult.priceFact),
      factId: metricsResult.priceFact.factId,
    });
  } else {
    snapshotFacts.push({ label: "最新价格", valueText: MASTER_MISSING_TEXT, factId: null, missing: true });
  }

  const addSnapshotMetric = (label: string, fact: FactRecord | null | undefined) => {
    if (!fact) return;
    snapshotFacts.push({ label, valueText: factDisplayValue(fact), factId: fact.factId });
  };
  if (metricsResult.metrics.pe.status === "ok") {
    snapshotFacts.push({
      label: "市盈率",
      valueText: `${formatAmount(metricsResult.metrics.pe.value, 2)} 倍`,
      factId: metricsResult.metrics.pe.factId,
    });
  }
  addSnapshotMetric("净资产收益率", fundamentals.roe);
  addSnapshotMetric("投入资本回报率", fundamentals.roic);
  addSnapshotMetric("营收同比增速", fundamentals.revenue_growth_yoy);
  addSnapshotMetric("经营现金流", fundamentals.operating_cash_flow_ttm);
  if (metricsResult.metrics.net_debt_to_ebitda.status === "ok") {
    snapshotFacts.push({
      label: "净负债/息税折旧摊销前利润",
      valueText: `${formatAmount(metricsResult.metrics.net_debt_to_ebitda.value, 2)} 倍`,
      factId: metricsResult.metrics.net_debt_to_ebitda.factId,
    });
  }

  const missingData: string[] = [];
  if (!metricsResult.priceFact) missingData.push(`最新价格（${MASTER_MISSING_TEXT}）`);
  for (const item of ESSENTIAL_FUNDAMENTAL_KEYS) {
    const hasComputed =
      (item.key === "pe" && metricsResult.metrics.pe.status === "ok") ||
      (item.key === "net_debt_to_ebitda" && metricsResult.metrics.net_debt_to_ebitda.status === "ok");
    const hasRaw = Boolean(fundamentals[item.key]);
    if (!hasComputed && !hasRaw) missingData.push(`${item.label}（${MASTER_MISSING_TEXT}）`);
  }
  if (!thesis) missingData.push("个人持仓逻辑与证伪条件（当前未撰写，建议补充）");

  const knownTickers = Array.from(
    new Set([inst.symbol, ...(db.prepare("SELECT symbol FROM instrument").all() as { symbol: string }[]).map((r) => r.symbol)]),
  );

  const knownTime = formatLocalTime(options.knownAt, options.timeZone);
  const footer = `${formatDataCutoffFooter(options.knownAt, options.timeZone).replace("数据截至", "数据截止至")}（${knownTime}）`;
  const displayName = inst.name ? `${inst.name}（${inst.symbol}）` : inst.symbol;

  return {
    instrumentId: inst.id,
    symbol: inst.symbol,
    name: inst.name,
    displayName,
    market: inst.market,
    marketLabel: MARKET_LABELS[inst.market] ?? "股票市场",
    currency: inst.currency,
    currencyLabel,
    displayCurrency: options.displayCurrency,
    knownAt: options.knownAt,
    knownTime,
    footer,
    sessionId,
    turn,
    registry,
    qtyFact,
    usdValueFact,
    displayValueFact,
    totalUsdFact,
    weightPctFact,
    priceFact: metricsResult.priceFact,
    computedMetrics: metricsResult.metrics,
    fundamentals,
    thesis,
    snapshotFacts,
    missingData,
    knownTickers,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Deterministic offline evaluation (used in demo mode, when local AI is not ready, or on AI fallback)
// ---------------------------------------------------------------------------------------------------------------

type DraftDimension = {
  readonly id: string;
  readonly title: string;
  readonly status: MasterDimensionStatus;
  readonly conclusion: string;
  readonly evidence: string;
  readonly unknownsAndRisks: string;
};

type DraftChecklistItem = {
  readonly title: string;
  readonly kind: MasterChecklistKind;
  readonly detail: string;
};

type DraftEvaluation = {
  readonly verdictCode: MasterVerdictCode;
  readonly stanceSummary: string;
  readonly dimensions: readonly DraftDimension[];
  readonly redFlagsAndCounterpoints: readonly DraftChecklistItem[];
  readonly thesisSummary: string;
};

function positionSentence(ctx: MasterStockContext): string {
  if (!ctx.qtyFact) return "当前账本未持有该标的。";
  const qtyText = `${formatAmount(ctx.qtyFact.value, 4).replace(/\.?0+$/, "")} 股 [fact:${ctx.qtyFact.factId}]`;
  const valFact =
    ctx.displayValueFact && ctx.displayValueFact.unit !== "USD"
      ? ctx.displayValueFact
      : (ctx.usdValueFact ?? ctx.displayValueFact);
  const valPart = valFact ? `，折算市值 ${formatFactInline(valFact)}` : "";
  const weightPart = ctx.weightPctFact
    ? `，占合并持仓 ${formatAmount(ctx.weightPctFact.value, 2)}% [fact:${ctx.weightPctFact.factId}]`
    : "";
  return `当前持有 ${qtyText}${valPart}${weightPart}。`;
}

function thesisCheckLines(ctx: MasterStockContext): {
  readonly hasThesis: boolean;
  readonly revision: number | null;
  readonly falsifiers: readonly MasterThesisFalsifierCheck[];
} {
  if (!ctx.thesis) {
    return { hasThesis: false, revision: null, falsifiers: [] };
  }
  const rev = ctx.thesis.revision;
  return {
    hasThesis: true,
    revision: rev,
    falsifiers: ctx.thesis.falsifiers.map((f) => ({
      text: f.text,
      line: f.lineNo,
      revision: rev,
      note: "请结合最新财报与行业变化逐条复核该证伪条件",
    })),
  };
}

function availableReturnText(ctx: MasterStockContext): {
  readonly text: string;
  readonly strong: boolean | null;
} {
  const roe = ctx.fundamentals.roe;
  const roic = ctx.fundamentals.roic;
  const parts: string[] = [];
  if (roe) parts.push(`净资产收益率 ${formatFactInline(roe)}`);
  if (roic) parts.push(`投入资本回报率 ${formatFactInline(roic)}`);
  if (parts.length === 0) {
    return { text: `净资产收益率与投入资本回报率：${MASTER_MISSING_TEXT}。`, strong: null };
  }
  const roeNum = numericValue(roe);
  const roicNum = numericValue(roic);
  const high = (roeNum !== null && roeNum >= 15) || (roicNum !== null && roicNum >= 12);
  const weak = (roeNum !== null && roeNum < 8) || (roicNum !== null && roicNum < 6);
  return { text: `账本记录显示：${parts.join("，")}。`, strong: high ? true : weak ? false : null };
}

function valuationSignals(ctx: MasterStockContext): {
  readonly text: string;
  readonly pe: number | null;
  readonly expensive: boolean;
  readonly reasonable: boolean;
} {
  const parts: string[] = [];
  const peInline = formatMetricInline(ctx.computedMetrics.pe);
  const peNum = computedNumericValue(ctx.computedMetrics.pe);
  if (peInline) parts.push(`市盈率 ${peInline}`);
  if (ctx.fundamentals.forward_pe) parts.push(`预期市盈率 ${formatFactInline(ctx.fundamentals.forward_pe)}`);
  if (ctx.fundamentals.pb) parts.push(`市净率 ${formatFactInline(ctx.fundamentals.pb)}`);
  if (ctx.fundamentals.dividend_yield) parts.push(`股息率 ${formatFactInline(ctx.fundamentals.dividend_yield)}`);
  if (ctx.priceFact) parts.push(`最新价格 ${formatFactInline(ctx.priceFact)}`);
  if (parts.length === 0) {
    return { text: `价格与估值倍数：${MASTER_MISSING_TEXT}。`, pe: null, expensive: false, reasonable: false };
  }
  return {
    text: `账本估值记录：${parts.join("，")}。`,
    pe: peNum,
    expensive: peNum !== null && peNum > 35,
    reasonable: peNum !== null && peNum > 0 && peNum <= 25,
  };
}

function cashAndDebtSignals(ctx: MasterStockContext): {
  readonly text: string;
  readonly highDebt: boolean;
  readonly healthyCash: boolean | null;
} {
  const parts: string[] = [];
  const ocf = ctx.fundamentals.operating_cash_flow_ttm;
  const capex = ctx.fundamentals.capex_ttm;
  const cash = ctx.fundamentals.cash;
  const debt = ctx.fundamentals.total_debt;
  const ndEbitda = formatMetricInline(ctx.computedMetrics.net_debt_to_ebitda);
  const ndNum = computedNumericValue(ctx.computedMetrics.net_debt_to_ebitda);
  if (ocf) parts.push(`经营现金流 ${formatFactInline(ocf)}`);
  if (capex) parts.push(`资本开支 ${formatFactInline(capex)}`);
  if (cash) parts.push(`账面现金 ${formatFactInline(cash)}`);
  if (debt) parts.push(`有息负债 ${formatFactInline(debt)}`);
  if (ndEbitda) parts.push(`净负债/息税折旧摊销前利润 ${ndEbitda}`);
  if (parts.length === 0) {
    return { text: `现金流与负债结构：${MASTER_MISSING_TEXT}。`, highDebt: false, healthyCash: null };
  }
  const ocfNum = numericValue(ocf);
  return {
    text: `账本财务稳健数据：${parts.join("，")}。`,
    highDebt: ndNum !== null && ndNum > 3,
    healthyCash: ocfNum !== null ? ocfNum > 0 : null,
  };
}

function growthSignals(ctx: MasterStockContext): {
  readonly text: string;
  readonly declining: boolean;
  readonly growing: boolean;
} {
  const parts: string[] = [];
  const revG = ctx.fundamentals.revenue_growth_yoy;
  const niG = ctx.fundamentals.net_income_growth_yoy;
  const epsG = formatMetricInline(ctx.computedMetrics.earnings_growth);
  const revNum = numericValue(revG);
  const niNum = numericValue(niG);
  if (revG) parts.push(`营收同比增速 ${formatFactInline(revG)}`);
  if (niG) parts.push(`净利润同比增速 ${formatFactInline(niG)}`);
  if (epsG) parts.push(`盈利增速 ${epsG}`);
  if (parts.length === 0) {
    return { text: `营收与盈利增速：${MASTER_MISSING_TEXT}。`, declining: false, growing: false };
  }
  return {
    text: `账本增长记录：${parts.join("，")}。`,
    declining: (revNum !== null && revNum < 0) || (niNum !== null && niNum < 0),
    growing: (revNum !== null && revNum > 0) || (niNum !== null && niNum > 0),
  };
}

function buildOfflineDraft(persona: MasterPersona, ctx: MasterStockContext): DraftEvaluation {
  const ret = availableReturnText(ctx);
  const val = valuationSignals(ctx);
  const cashDebt = cashAndDebtSignals(ctx);
  const growth = growthSignals(ctx);
  const weightNum = numericValue(ctx.weightPctFact);
  const highConcentration = weightNum !== null && weightNum >= 25;
  const hasFundamentals =
    Object.keys(ctx.fundamentals).length > 0 ||
    ctx.computedMetrics.pe.status === "ok" ||
    ctx.computedMetrics.net_debt_to_ebitda.status === "ok";
  const thesisNote = ctx.thesis
    ? `已读取你撰写的持仓逻辑（含买入理由与证伪条件），请逐条对照账本数据复核。`
    : `尚未撰写${ctx.displayName}的持仓逻辑与证伪条件，难以验证当前判断是否真正处于能力圈内。`;

  const posText = positionSentence(ctx);

  let dimensions: DraftDimension[];
  let checklist: DraftChecklistItem[];

  if (persona.id === "buffett") {
    dimensions = [
      {
        id: "circle_of_competence",
        title: "能力圈与生意可理解度",
        status: ctx.thesis ? (hasFundamentals ? "supported" : "caution") : "insufficient",
        conclusion: ctx.thesis
          ? "已写明个人买入逻辑，可继续核验长期盈利路径是否足够清晰。"
          : "尚未写明这门生意的赚钱逻辑与证伪条件，能力圈边界还不清楚。",
        evidence: `${posText}${thesisNote}`,
        unknownsAndRisks: "本机账本不保存行业格局与竞争演进资料，需自行核实十年后核心业务是否仍容易预测。",
      },
      {
        id: "moat_economics",
        title: "护城河与生意经济学",
        status: ret.strong === true ? "supported" : ret.strong === false ? "caution" : "insufficient",
        conclusion:
          ret.strong === true
            ? "资本回报率具备护城河特征，仍需确认定价权与竞争壁垒能否长期维持。"
            : ret.strong === false
              ? "账本记录的资本回报率偏低，护城河强度需要重点质疑。"
              : "缺少资本回报率等核心生意经济学指标，暂无法确认护城河成色。",
        evidence: `${ret.text}${growth.text}`,
        unknownsAndRisks: "护城河真伪不能只看单期财务数字，还需核查客户转换成本、品牌溢价和竞争对手扩产情况。",
      },
      {
        id: "financial_owner_earnings",
        title: "财务稳健与所有者盈余",
        status: cashDebt.highDebt
          ? "red_flag"
          : cashDebt.healthyCash === true
            ? "supported"
            : cashDebt.healthyCash === false
              ? "red_flag"
              : "insufficient",
        conclusion: cashDebt.highDebt
          ? "债务负担偏重，行业逆风时存在财务压力与本金受损风险。"
          : cashDebt.healthyCash === false
            ? "经营现金流为负，需警惕账面利润与真实所有者盈余背离。"
            : cashDebt.healthyCash === true
              ? "经营现金流为正，建议继续核对维持性资本开支后的真实所有者盈余。"
              : "现金流与负债指标未完整收录，无法确认财务安全垫。",
        evidence: cashDebt.text,
        unknownsAndRisks: "账本未拆分维持性资本开支与扩张性资本开支，也未收录表外担保或或有负债，待核实。",
      },
      {
        id: "management_capital_allocation",
        title: "管理层治理与资本配置",
        status: "insufficient",
        conclusion: "管理层诚信、回购时机与并购纪律属于定性治理项，当前未收录该项数据，待核实。",
        evidence: "本机账本只记录持仓与已同步的基础财务指标，不含年报致股东信、高管持股变动或并购回报历史。",
        unknownsAndRisks: "需重点核查管理层是否在低估时回购、是否把留存利润投向高回报主业，避免盲目跨界并购。",
      },
      {
        id: "valuation_margin_of_safety",
        title: "估值与安全边际",
        status: val.expensive ? "caution" : val.reasonable ? "supported" : "insufficient",
        conclusion: val.expensive
          ? "当前估值倍数偏高，隐含了较乐观的增长预期，安全边际偏薄。"
          : val.reasonable
            ? "当前估值倍数处于相对温和区间，但仍须结合保守盈利基准核对安全边际。"
            : "缺少完整市盈率或保守盈利基准，暂无法估算足够的安全边际。",
        evidence: `${val.text}${highConcentration ? "当前仓位占比较高，对估值容错率要求更严。" : ""}`,
        unknownsAndRisks: "估值不是单一静态倍数，需测试利润率回落或增速放缓情景下的下行空间。",
      },
    ];

    checklist = [
      {
        title: "能力圈否决检查",
        kind: "veto",
        detail: ctx.thesis
          ? "已存在持仓逻辑，请检查其中是否清楚写明了「为什么它十年后仍能赚到钱」，而不是只写短期涨跌预期。"
          : "尚未撰写持仓逻辑，按巴菲特原则，说不清商业模式与长期盈利驱动时应先划入「暂不在能力圈」。",
      },
      {
        title: "财务杠杆与现金流红线",
        kind: "veto",
        detail: cashDebt.highDebt
          ? `检测到净负债相对盈利水平偏高，${cashDebt.text}需重点防范逆风期被迫融资或永久性亏损。`
          : `若缺少现金流或债务明细，必须先补齐财报核实；${cashDebt.text}`,
      },
      {
        title: "最强反论追问",
        kind: "counterpoint",
        detail: `如果未来行业竞争加剧导致利润率下滑、增长不及预期，当前持仓假设里哪一条会最先被证伪？${
          growth.declining ? `当前账本已显示增长承压（${growth.text}），更需正视反面证据。` : ""
        }`,
      },
    ];
  } else if (persona.id === "duan") {
    dimensions = [
      {
        id: "know_or_pass",
        title: "能力圈与「懂不懂」",
        status: ctx.thesis ? "caution" : "insufficient",
        conclusion: ctx.thesis
          ? "你已记录持仓逻辑，关键在于检验：假如股价大幅回撤且市场关闭多年，你是否依然敢安心持有。"
          : "尚未写下看懂这家公司的理由，按段永平「不懂不做」原则，应先彻底弄懂再谈仓位。",
        evidence: `${posText}${thesisNote}`,
        unknownsAndRisks: "把听说来的口碑或热门叙事当成「真懂」是最常见的误区，需要用自己的话讲透商业逻辑。",
      },
      {
        id: "right_business",
        title: "对的生意与商业模式",
        status: ret.strong === true && !growth.declining ? "supported" : ret.strong === false ? "caution" : "insufficient",
        conclusion:
          ret.strong === true && !growth.declining
            ? "财务回报体现出较好的生意质量，需进一步核实差异化壁垒和十年后的现金流前景。"
            : ret.strong === false
              ? "账本回报率偏弱，需警惕是否属于「产品不错但商业模式很苦」的生意。"
              : "核心商业模式指标尚未完整收录，暂无法判断这门生意是否足够省心赚钱。",
        evidence: `${ret.text}${growth.text}`,
        unknownsAndRisks: "差异化与定价权来自用户真实选择而非短期补贴，账本外需核实竞品替代压力与行业价格战风险。",
      },
      {
        id: "right_people_culture",
        title: "对的人与企业文化",
        status: "insufficient",
        conclusion: "企业是否本分、是否专注用户长期价值属于核心定性项，当前未收录该项数据，待核实。",
        evidence: "本机账本不含企业文化、管理层言行一致性与组织治理记录。",
        unknownsAndRisks: "需核查公司过往在面对短期利益诱惑时，是否做过伤害用户或违背本分的决定。",
      },
      {
        id: "right_price_opportunity_cost",
        title: "对的价格与机会成本",
        status: val.expensive ? "caution" : val.reasonable ? "supported" : "insufficient",
        conclusion: val.expensive
          ? "当前估值倍数偏高，按全资买下公司看未来现金流回本的老板视角，机会成本优势不够明显。"
          : val.reasonable
            ? "估值倍数相对温和，请代入「全资买下整家公司」的视角对比无风险收益与其他更懂的标的。"
            : "缺少完整估值和现金流数据，暂无法做严谨的未来现金流折现与机会成本比较。",
        evidence: `${val.text}${cashDebt.text}`,
        unknownsAndRisks: "决策只看现在手里的现金放哪里更划算，绝不能被历史买入价套牢心态。",
      },
      {
        id: "stop_doing_equanimity",
        title: "不为清单与平常心检查",
        status: highConcentration && !ctx.thesis ? "red_flag" : highConcentration ? "caution" : "supported",
        conclusion:
          highConcentration && !ctx.thesis
            ? "仓位占比较重却尚未写明持仓逻辑，触发「不懂却重仓」的不为清单提醒。"
            : highConcentration
              ? "仓位较为集中，请确认这是建立在真正看懂的基础上，而非情绪化重仓。"
              : "仓位结构未见极端失衡，仍须守住不借钱、不加杠杆、不追短线涨跌的底线。",
        evidence: posText,
        unknownsAndRisks: "本机账本不记录场外融资或情绪波动，请自查是否存在借钱买股或为了回本硬扛的问题。",
      },
    ];

    checklist = [
      {
        title: "不为清单：不懂不做、不碰高风险杠杆",
        kind: "stop_doing",
        detail: ctx.thesis
          ? "请核对当前持有是否完全基于对生意的理解，绝不借钱加杠杆，也不因短期涨幅冲动追买。"
          : "当前未记录买入逻辑与证伪条件，请警惕踩中「没真看懂却持有」的不为红线。",
      },
      {
        title: "不为清单：分清好产品与好商业模式",
        kind: "stop_doing",
        detail: `${ret.text} 如果一家公司产品受欢迎但没有差异化护城河、只能靠打价格战生存，长期现金流很难令人满意。`,
      },
      {
        title: "机会成本反论追问",
        kind: "counterpoint",
        detail: "抛开历史成本价：假如今天手里全是现金，面对同样的价格和更懂的备选公司，你还会第一顺位买下它吗？",
      },
    ];
  } else {
    // Charlie Munger
    dimensions = [
      {
        id: "inversion_failure_paths",
        title: "逆向思考：怎么会亏大钱",
        status: cashDebt.highDebt || growth.declining ? "red_flag" : hasFundamentals ? "caution" : "insufficient",
        conclusion:
          cashDebt.highDebt || growth.declining
            ? "账本已出现债务偏重或增速下滑的逆风信号，必须优先推演最坏情境下的本金损失路径。"
            : hasFundamentals
              ? "当前基础指标未触发明显财务警报，但仍需主动假设行业颠覆、利润率腰斩等致命情景。"
              : "财务与债务数据不足，无法排除隐藏的资产负债表或现金流断链风险。",
        evidence: `${cashDebt.text}${growth.text}`,
        unknownsAndRisks: "真正致命的亏损往往来自技术替代、监管突变或过度乐观的线性外推，账本历史数据无法自动预警。",
      },
      {
        id: "mental_models_moat",
        title: "多元思维模型与竞争优势",
        status: ret.strong === true ? "supported" : ret.strong === false ? "caution" : "insufficient",
        conclusion:
          ret.strong === true
            ? "回报率数据提供了初步印证，还需从规模效应、网络效应、转换成本等多模型交叉验证。"
            : ret.strong === false
              ? "资本回报偏低，需警惕竞争格局分散或缺乏结构性生态位。"
              : "缺少净资产收益率与投入资本回报率等核心数据，暂无法用多模型交叉印证护城河。",
        evidence: ret.text,
        unknownsAndRisks: "避免只靠单一指标下结论，必须推演竞争对手在理性自利驱动下会如何反击。",
      },
      {
        id: "incentives_governance",
        title: "激励机制与管理层行为",
        status: "insufficient",
        conclusion: "管理层与员工、渠道的激励机制是否指向长期每股价值，当前未收录该项数据，待核实。",
        evidence: "本机账本不含薪酬方案、股权激励条款与历史资本配置记录。",
        unknownsAndRisks: "「告诉我激励是什么，我就告诉你结果是什么」——若考核偏重短期规模或股价，往往暗藏治理隐患。",
      },
      {
        id: "wonderful_business_fair_price",
        title: "好公司合理价与长期复利",
        status: val.expensive ? "caution" : val.reasonable && ret.strong === true ? "supported" : "insufficient",
        conclusion: val.expensive
          ? "当前估值倍数偏高，即便公司质地不错，过高的买入价也会压缩长期复利与容错空间。"
          : val.reasonable && ret.strong === true
            ? "较高资本回报与温和估值组合值得持续研究，仍需核实未来复利跑道长度。"
            : "现有数据尚不足以同时证明「卓越生意」与「合理价格」，应警惕平庸烟蒂或高价幻觉。",
        evidence: `${val.text}${ret.text}`,
        unknownsAndRisks: "长期复利取决于再投资回报率而非静态低市盈率，需核查新增资本的边际回报变化。",
      },
      {
        id: "psychological_bias_check",
        title: "心理误判与持仓偏误自查",
        status: ctx.thesis ? (highConcentration ? "caution" : "supported") : "caution",
        conclusion: ctx.thesis
          ? "已写下持仓逻辑与证伪条件，请专门寻找多项最强反面证据，检验自己是否陷入确认偏误。"
          : "尚未写下书面证伪标准，极易在行情波动时受沉没成本、锚定效应和从众心理支配。",
        evidence: `${posText}${thesisNote}`,
        unknownsAndRisks: "人脑天生偏爱证实自己原有的判断，若你无法比空头更有力地反驳自己的观点，就还没有资格重仓。",
      },
    ];

    checklist = [
      {
        title: "逆向避坑：致命下行路径未封堵",
        kind: "veto",
        detail: `${cashDebt.text} 请列出可能让这家公司盈利永久性受损的多种最坏情况，并确认每种情况都有足够安全垫。`,
      },
      {
        title: "激励偏差与治理隐患检查",
        kind: "veto",
        detail: "当前账本未收录治理与激励数据，待核实：管理层是否通过合理资本配置增厚长期价值，还是在盲目扩张规模？",
      },
      {
        title: "反论追问：最可能推翻你的证据是什么",
        kind: "counterpoint",
        detail: "如果请你站在最理性的反对派立场上写下做空备忘录，哪一条事实最能动摇你持有这只股票的信心？",
      },
    ];
  }

  // Determine overall verdict conservatively based on real data coverage and red flags.
  const redFlagCount = dimensions.filter((d) => d.status === "red_flag").length;
  const supportedCount = dimensions.filter((d) => d.status === "supported").length;
  const insufficientCount = dimensions.filter((d) => d.status === "insufficient").length;

  let verdictCode: MasterVerdictCode;
  if (redFlagCount > 0) {
    verdictCode = "caution";
  } else if (!hasFundamentals && !ctx.thesis) {
    verdictCode = "outside_circle";
  } else if (supportedCount >= 3 && insufficientCount <= 1) {
    verdictCode = "fit";
  } else if (insufficientCount >= 3) {
    verdictCode = ctx.thesis ? "watch" : "outside_circle";
  } else {
    verdictCode = "watch";
  }

  const stanceSummary =
    verdictCode === "fit"
      ? `按${persona.name}框架的本地初审，${ctx.displayName}在已收录的账本指标上表现较稳健，仍需结合定性治理与反论持续核查。${posText}`
      : verdictCode === "caution"
        ? `按${persona.name}框架的本地初审，${ctx.displayName}触发了重点警惕项（财务风险、增速承压或未写逻辑即重仓），建议优先复核风险与证伪条件。${posText}`
        : verdictCode === "outside_circle"
          ? `按${persona.name}框架，${ctx.displayName}当前缺少足够的基本面数据或个人持仓逻辑支撑，应先划入「暂不在能力圈」，补齐资料后再判断。${posText}`
          : `按${persona.name}框架的本地初审，${ctx.displayName}具备继续跟踪的基础，但治理、护城河等关键定性维度仍待补充核实。${posText}`;

  const thesisSummary = ctx.thesis
    ? `已关联你保存的持仓逻辑，请逐条对照${persona.name}框架复核买入前提与证伪条件是否依然成立。`
    : `你还没有为${ctx.displayName}写下持仓逻辑与证伪条件，建议在「持仓逻辑」页补充，便于后续逐条对照检验。`;

  return {
    verdictCode,
    stanceSummary,
    dimensions,
    redFlagsAndCounterpoints: checklist,
    thesisSummary,
  };
}

function finalizeDraftEvaluation(input: {
  readonly mode: LedgerMode;
  readonly persona: MasterPersona;
  readonly ctx: MasterStockContext;
  readonly draft: DraftEvaluation;
  readonly engine: "assistant" | "offline";
  readonly engineLabel: string;
  readonly usage: string;
  readonly fallbackNotice: string | null;
  readonly db: DatabaseSync;
  readonly timeZone: string;
  readonly knownAccountSuffixes?: readonly string[];
}): { readonly ok: true; readonly view: MasterEvaluationView } | { readonly ok: false; readonly issues: readonly string[] } {
  const allTexts: string[] = [
    input.draft.stanceSummary,
    input.draft.thesisSummary,
    ...input.draft.dimensions.flatMap((d) => [d.conclusion, d.evidence, d.unknownsAndRisks]),
    ...input.draft.redFlagsAndCounterpoints.flatMap((c) => [c.title, c.detail]),
  ];
  const combinedText = allTexts.join("\n");

  const issues: string[] = [];
  if (SPELLED_AMOUNT_RE.test(combinedText)) {
    issues.push("包含未附带账本出处的中文数字金额或比例");
  }
  const provenance = verifyNumericProvenance(combinedText, input.ctx.registry, {
    sessionId: input.ctx.sessionId,
    turn: input.ctx.turn,
    knownTickers: input.ctx.knownTickers,
    ...(input.knownAccountSuffixes ? { knownAccountSuffixes: input.knownAccountSuffixes } : {}),
  });
  if (!provenance.valid) {
    for (const err of provenance.errors) {
      issues.push(`数字「${err.tokenText}」核对未通过`);
    }
  }
  const forbidden = findP7ForbiddenTerms(
    combinedText.replace(/\[fact:(?:\/\/)?[A-Za-z0-9_./-]+\]/g, "").replace(/note:\/\/\S+/g, ""),
  );
  if (forbidden.length > 0) {
    issues.push(`包含不面向普通用户的技术术语：${forbidden.join("、")}`);
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const rootFactIds = new Set<string>([
    ...citedFactIds(combinedText),
    ...input.ctx.snapshotFacts.map((f) => f.factId).filter((id): id is string => id !== null),
  ]);
  const factDetails = collectFactDetails(input.ctx.registry, rootFactIds, input.timeZone, { db: input.db });
  const thesisMeta = thesisCheckLines(input.ctx);

  const view: MasterEvaluationView = {
    evaluationId: `me_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`,
    ledgerMode: input.mode,
    masterId: input.persona.id as NonLynchMasterId,
    masterName: input.persona.name,
    masterSubtitle: input.persona.subtitle,
    instrumentId: input.ctx.instrumentId,
    symbol: input.ctx.symbol,
    displayName: input.ctx.displayName,
    currency: input.ctx.currencyLabel,
    knownAt: input.ctx.knownAt,
    knownTime: input.ctx.knownTime,
    engine: input.engine,
    engineLabel: input.engineLabel,
    usage: input.usage,
    fallbackNotice: input.fallbackNotice,
    verdictCode: input.draft.verdictCode,
    verdictLabel: MASTER_VERDICT_LABELS[input.draft.verdictCode],
    stanceSummary: segmentize(input.draft.stanceSummary),
    snapshotFacts: input.ctx.snapshotFacts,
    dimensions: input.draft.dimensions.map((d) => ({
      id: d.id,
      title: d.title,
      status: d.status,
      statusLabel: MASTER_DIMENSION_STATUS_LABELS[d.status],
      conclusion: segmentize(d.conclusion),
      evidence: segmentize(d.evidence),
      unknownsAndRisks: segmentize(d.unknownsAndRisks),
    })),
    checklistTitle: input.persona.checklistTitle,
    redFlagsAndCounterpoints: input.draft.redFlagsAndCounterpoints.map((item) => ({
      title: item.title,
      kind: item.kind,
      kindLabel: MASTER_CHECKLIST_KIND_LABELS[item.kind],
      detail: segmentize(item.detail),
    })),
    thesisCheck: {
      hasThesis: thesisMeta.hasThesis,
      revision: thesisMeta.revision,
      summary: segmentize(input.draft.thesisSummary),
      falsifiers: thesisMeta.falsifiers,
    },
    missingData: input.ctx.missingData,
    verified: true,
    blocked: false,
    blockedReason: null,
    verifyIssues: [],
    factDetails,
    footer: input.ctx.footer,
  };
  return { ok: true, view };
}

export type EvaluateMasterOfflineOptions = {
  readonly mode: LedgerMode;
  readonly masterId: NonLynchMasterId;
  readonly instrumentId: number;
  readonly knownAt: Instant;
  readonly timeZone: string;
  readonly displayCurrency: Currency;
  readonly fallbackNotice?: string | null;
  readonly usage?: string;
};

/** Deterministic, read-only local framework evaluation for Buffett, Duan, or Munger. */
export function evaluateMasterOffline(db: DatabaseSync, options: EvaluateMasterOfflineOptions): MasterEvaluationView {
  const persona = getMasterPersona(options.masterId);
  const ctx = collectMasterStockContext(db, {
    instrumentId: options.instrumentId,
    knownAt: options.knownAt,
    timeZone: options.timeZone,
    displayCurrency: options.displayCurrency,
  });
  const draft = buildOfflineDraft(persona, ctx);
  const finalized = finalizeDraftEvaluation({
    mode: options.mode,
    persona,
    ctx,
    draft,
    engine: "offline",
    engineLabel: MASTER_OFFLINE_ENGINE_LABEL,
    usage: options.usage ?? "本地框架评估",
    fallbackNotice: options.fallbackNotice === undefined ? MASTER_OFFLINE_FALLBACK_NOTICE : options.fallbackNotice,
    db,
    timeZone: options.timeZone,
  });
  if (!finalized.ok) {
    return blockedMasterView(options.mode, persona, ctx, "offline", MASTER_OFFLINE_ENGINE_LABEL, finalized.issues);
  }
  return finalized.view;
}

export function blockedMasterView(
  mode: LedgerMode,
  persona: MasterPersona,
  ctx: MasterStockContext,
  engine: "assistant" | "offline",
  engineLabel: string,
  issues: readonly string[],
): MasterEvaluationView {
  return {
    evaluationId: "",
    ledgerMode: mode,
    masterId: persona.id as NonLynchMasterId,
    masterName: persona.name,
    masterSubtitle: persona.subtitle,
    instrumentId: ctx.instrumentId,
    symbol: ctx.symbol,
    displayName: ctx.displayName,
    currency: ctx.currencyLabel,
    knownAt: ctx.knownAt,
    knownTime: ctx.knownTime,
    engine,
    engineLabel,
    usage: engine === "assistant" ? "本机 AI 评估（已拦截）" : "本地框架评估（已拦截）",
    fallbackNotice: null,
    verdictCode: "outside_circle",
    verdictLabel: "出处核对未通过",
    stanceSummary: [],
    snapshotFacts: [],
    dimensions: [],
    checklistTitle: persona.checklistTitle,
    redFlagsAndCounterpoints: [],
    thesisCheck: { hasThesis: ctx.thesis !== null, revision: null, summary: [], falsifiers: [] },
    missingData: [],
    verified: false,
    blocked: true,
    blockedReason: MASTER_BLOCKED_REASON,
    verifyIssues: issues.length > 0 ? issues : ["数字出处核对未通过"],
    factDetails: {},
    footer: ctx.footer,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Local AI prompt builder & strict response parser (with provenance verification)
// ---------------------------------------------------------------------------------------------------------------

function serializeContextForAi(ctx: MasterStockContext): string {
  const lines: string[] = [
    `标的：${ctx.displayName}（市场：${ctx.marketLabel}，估值币种：${ctx.currencyLabel}）`,
    `数据截止时间：${ctx.knownTime}`,
    "【已收录的真实账本事实（如在文中引用任何下列数字，必须原样写出数值并紧跟对应的 [fact:编号]）】",
  ];
  if (ctx.qtyFact) {
    lines.push(`· 持有数量：${formatAmount(ctx.qtyFact.value, 4).replace(/\.?0+$/, "")} 股 [fact:${ctx.qtyFact.factId}]`);
  } else {
    lines.push("· 当前账本未持有该股票");
  }
  if (ctx.usdValueFact) lines.push(`· 美元折算市值：${formatFactInline(ctx.usdValueFact)}`);
  if (ctx.displayValueFact && ctx.displayValueFact.unit !== "USD") {
    lines.push(`· 显示币种市值：${formatFactInline(ctx.displayValueFact)}`);
  }
  if (ctx.weightPctFact) {
    lines.push(`· 占合并持仓比例：${formatAmount(ctx.weightPctFact.value, 2)}% [fact:${ctx.weightPctFact.factId}]`);
  }
  if (ctx.priceFact) lines.push(`· 最新价格：${formatFactInline(ctx.priceFact)}`);
  for (const [key, entry] of Object.entries(ctx.computedMetrics)) {
    const inline = formatMetricInline(entry);
    if (inline) lines.push(`· ${METRIC_LABELS[key] ?? key}：${inline}`);
  }
  for (const [key, fact] of Object.entries(ctx.fundamentals)) {
    lines.push(`· ${METRIC_LABELS[key] ?? key}：${formatFactInline(fact)}`);
  }

  lines.push("【当前账本未收录的数据（严禁编造这些指标的数值，提到时必须写「当前未收录该项数据，待核实」）】");
  if (ctx.missingData.length === 0) {
    lines.push("· 核心基础指标均已收录，但管理层治理、企业文化与竞争格局等定性信息需结合客观审视标明未知。");
  } else {
    for (const m of ctx.missingData) lines.push(`· ${m}`);
  }

  lines.push("【用户已撰写的持仓逻辑】");
  if (!ctx.thesis) {
    lines.push("· 用户尚未撰写该标的的持仓逻辑与证伪条件。");
  } else {
    lines.push(`· 当前状态：${ctx.thesis.status}`);
    if (ctx.thesis.buyThesis.length > 0) {
      lines.push("· 买入理由与关键假设：");
      for (const l of ctx.thesis.buyThesis.slice(0, 12)) lines.push(`  - ${l.text}`);
    }
    if (ctx.thesis.sellCriteria.length > 0) {
      lines.push("· 卖出条件：");
      for (const l of ctx.thesis.sellCriteria.slice(0, 8)) lines.push(`  - ${l.text}`);
    }
    if (ctx.thesis.falsifiers.length > 0) {
      lines.push("· 证伪条件：");
      for (const l of ctx.thesis.falsifiers.slice(0, 10)) lines.push(`  - ${l.text}`);
    }
  }
  return lines.join("\n");
}

export function buildMasterAiPrompt(persona: MasterPersona, ctx: MasterStockContext): string {
  const allowedIds = persona.dimensions.map((d) => `"${d.id}"`).join("、");
  return [
    persona.promptTemplate,
    "",
    "以下是本次评估锁定的唯一真实账本上下文（如需查更多只读账本明细，也只能调用提供的只读账本工具）：",
    serializeContextForAi(ctx),
    "",
    "严格规则（违反任意一条会导致整份评估被拦截）：",
    "1. 只输出一个合法的 JSON 对象，不要附加任何解释或代码块标记。",
    "2. 文本里出现的每一个账本数字（金额、股数、价格、比例、市盈率、增速等），都必须紧跟对应的 [fact:事实编号]；不要引用上下文或工具结果以外的任何数字，不要凭记忆补充任何财报数字，也不要用中文数字写金额或百分比。",
    "3. 账本里未收录的指标必须明确写「当前未收录该项数据，待核实」，并把对应维度状态标为 insufficient 或 caution。",
    "4. 全部用普通人易懂的简体中文书写，不要出现英文术语或代码词。",
    `5. dimensions 必须严格覆盖这五个维度标识（按顺序）：${allowedIds}。`,
    "6. verdictCode 只能是 fit（符合框架）、watch（值得跟踪）、caution（需要警惕）、outside_circle（暂不在能力圈）之一。",
    "7. 每个维度的 status 只能是 supported（有据支撑）、caution（需重点核查）、insufficient（数据不足）、red_flag（触发红线）之一。",
    "8. checklist 项的 kind 只能是 veto、stop_doing、counterpoint 之一，至少包含两项且必须包含反论追问。",
    "",
    "请严格按下面字段结构输出：",
    '{"verdictCode":"watch","stanceSummary":"一句话核心判断与立场摘要","dimensions":[{"id":"维度标识","status":"caution","conclusion":"该维度核心结论","evidence":"基于账本或持仓逻辑的依据","unknownsAndRisks":"未知项与主要风险点"}],"redFlagsAndCounterpoints":[{"title":"简短标题","kind":"counterpoint","detail":"具体说明"}],"thesisSummary":"针对用户已有持仓逻辑的核对意见"}',
  ].join("\n");
}

export const MASTER_AI_REVISE_PROMPT = [
  "刚才输出的评估没有通过结构或数字出处核对（存在未附带 [fact:事实编号] 的数字、编造了账本外数字、或包含面向开发者而非普通用户的英文技术词）。",
  "请按原 JSON 结构重新输出一份完整评估，只输出 JSON 对象本身：",
  "· 账本里提供的数字原样引用并紧跟 [fact:编号]；",
  "· 账本没有的数据直接写「当前未收录该项数据，待核实」；",
  "· 概念性文字中一律不要出现任何数字或中文数字金额，全部使用纯中文表达。",
].join("\n");

function cleanTextField(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\r\n?/g, "\n").trim();
  if (trimmed.length === 0) return null;
  return trimmed.slice(0, maxLen);
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export type ParseMasterAiOptions = {
  readonly mode: LedgerMode;
  readonly persona: MasterPersona;
  readonly ctx: MasterStockContext;
  readonly db: DatabaseSync;
  readonly timeZone: string;
  readonly usage: string;
  readonly knownAccountSuffixes?: readonly string[];
};

export function parseAndVerifyMasterAiReply(
  rawText: string,
  options: ParseMasterAiOptions,
): { readonly ok: true; readonly view: MasterEvaluationView } | { readonly ok: false; readonly issues: readonly string[] } {
  const obj = extractJsonObject(rawText);
  if (!obj) return { ok: false, issues: ["返回内容不是有效的结构化评估结果"] };

  const verdictCode = obj.verdictCode;
  if (typeof verdictCode !== "string" || !(MASTER_VERDICT_CODES as readonly string[]).includes(verdictCode)) {
    return { ok: false, issues: ["核心判断结论无效"] };
  }
  const stanceSummary = cleanTextField(obj.stanceSummary, 600);
  if (!stanceSummary) return { ok: false, issues: ["缺少核心立场摘要"] };

  if (!Array.isArray(obj.dimensions)) return { ok: false, issues: ["缺少逐维度审视结果"] };
  const rawDims = new Map<string, Record<string, unknown>>();
  for (const item of obj.dimensions) {
    if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      const id = (item as Record<string, unknown>).id;
      if (typeof id === "string") rawDims.set(id, item as Record<string, unknown>);
    }
  }

  const dimensions: DraftDimension[] = [];
  for (const spec of options.persona.dimensions) {
    const item = rawDims.get(spec.id);
    if (!item) return { ok: false, issues: [`缺少评估维度：${spec.title}`] };
    const status = item.status;
    if (typeof status !== "string" || !(MASTER_DIMENSION_STATUSES as readonly string[]).includes(status)) {
      return { ok: false, issues: [`维度「${spec.title}」状态无效`] };
    }
    const conclusion = cleanTextField(item.conclusion, 500);
    const evidence = cleanTextField(item.evidence, 600);
    const unknownsAndRisks = cleanTextField(item.unknownsAndRisks, 500);
    if (!conclusion || !evidence || !unknownsAndRisks) {
      return { ok: false, issues: [`维度「${spec.title}」内容不完整`] };
    }
    dimensions.push({
      id: spec.id,
      title: spec.title,
      status: status as MasterDimensionStatus,
      conclusion,
      evidence,
      unknownsAndRisks,
    });
  }

  if (!Array.isArray(obj.redFlagsAndCounterpoints) || obj.redFlagsAndCounterpoints.length === 0) {
    return { ok: false, issues: ["缺少否决项与反论追问"] };
  }
  const redFlagsAndCounterpoints: DraftChecklistItem[] = [];
  for (const rawItem of obj.redFlagsAndCounterpoints.slice(0, 6)) {
    if (typeof rawItem !== "object" || rawItem === null || Array.isArray(rawItem)) continue;
    const rec = rawItem as Record<string, unknown>;
    const title = cleanTextField(rec.title, 120);
    const detail = cleanTextField(rec.detail, 500);
    const kind = rec.kind;
    if (title && detail && (kind === "veto" || kind === "stop_doing" || kind === "counterpoint")) {
      redFlagsAndCounterpoints.push({ title, kind, detail });
    }
  }
  if (redFlagsAndCounterpoints.length === 0) {
    return { ok: false, issues: ["否决项与反论追问内容不完整"] };
  }

  const thesisSummary =
    cleanTextField(obj.thesisSummary, 500) ??
    (options.ctx.thesis
      ? "已参考你的持仓逻辑，请结合上述各维度核对关键假设与证伪条件。"
      : `当前未撰写${options.ctx.displayName}的持仓逻辑，建议补充后再复查。`);

  return finalizeDraftEvaluation({
    mode: options.mode,
    persona: options.persona,
    ctx: options.ctx,
    draft: {
      verdictCode: verdictCode as MasterVerdictCode,
      stanceSummary,
      dimensions,
      redFlagsAndCounterpoints,
      thesisSummary,
    },
    engine: "assistant",
    engineLabel: MASTER_ASSISTANT_ENGINE_LABEL,
    usage: options.usage,
    fallbackNotice: null,
    db: options.db,
    timeZone: options.timeZone,
    ...(options.knownAccountSuffixes ? { knownAccountSuffixes: options.knownAccountSuffixes } : {}),
  });
}
