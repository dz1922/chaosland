import type { DatabaseSync } from "node:sqlite";
import {
  absDecimal,
  compareDecimal,
  type Decimal,
  divDecimal,
  type Instant,
  isZeroDecimal,
  mulDecimal,
  subDecimal,
} from "@chaosland/kernel";
import type { FactRecord, SessionFactRegistry } from "./fact-registry.js";

const HUNDRED = "100" as Decimal;
const ZERO = "0" as Decimal;
const METRIC_DIVISION_SCALE = 8;
const SENTINEL_RECORDED_AT = "0000-01-01T00:00:00.000Z";

type InstrumentRow = {
  readonly id: number;
  readonly symbol: string;
  readonly name: string | null;
  readonly market: string;
  readonly currency: string;
};

type PriceRow = {
  readonly instrument_id: number;
  readonly as_of: Instant;
  readonly connector_id: number;
  readonly recorded_at: Instant;
  readonly price_amount: Decimal;
  readonly price_ccy: string;
};

type FundamentalRow = {
  readonly instrument_id: number;
  readonly metric: string;
  readonly period: string;
  readonly period_end: Instant;
  readonly as_of: Instant;
  readonly connector_id: number;
  readonly recorded_at: Instant;
  readonly value: Decimal;
  readonly unit: string;
};

type SplitRow = {
  readonly id: number;
  readonly effective_date: string;
  readonly recorded_at: Instant;
  readonly ratio_num: Decimal;
  readonly ratio_den: Decimal;
};

type ParsedMonetaryUnit = {
  readonly currency: string;
  readonly multiplier: Decimal;
  readonly isPerShare: boolean;
};

export type ComputedMetricEntry =
  | {
      readonly metric: "pe" | "earnings_growth" | "peg" | "net_debt_to_ebitda";
      readonly status: "ok";
      readonly factId: string;
      readonly value: Decimal;
      readonly unit: string;
      readonly precision: number;
      readonly formula: string;
      readonly inputFactIds: readonly string[];
    }
  | {
      readonly metric: "pe" | "earnings_growth" | "peg" | "net_debt_to_ebitda";
      readonly status: "missing" | "not_applicable" | "incompatible_unit";
      readonly formula: string;
      readonly missingFields: readonly string[];
      readonly inputFactIds: readonly string[];
      readonly reason: string;
    };

export type InstrumentMetricsResult = {
  readonly instrumentId: number;
  readonly symbol: string;
  readonly name: string | null;
  readonly currency: string;
  readonly knownAt: Instant | null;
  readonly priceFact: FactRecord | null;
  readonly fundamentalFacts: Readonly<Record<string, FactRecord>>;
  readonly metrics: {
    readonly pe: ComputedMetricEntry;
    readonly earnings_growth: ComputedMetricEntry;
    readonly peg: ComputedMetricEntry;
    readonly net_debt_to_ebitda: ComputedMetricEntry;
  };
};

const SCALE_MULTIPLIERS: Readonly<Record<string, Decimal>> = {
  "": "1" as Decimal,
  K: "1000" as Decimal,
  THOUSAND: "1000" as Decimal,
  WAN: "10000" as Decimal,
  M: "1000000" as Decimal,
  MN: "1000000" as Decimal,
  MILLION: "1000000" as Decimal,
  YI: "100000000" as Decimal,
  B: "1000000000" as Decimal,
  BN: "1000000000" as Decimal,
  BILLION: "1000000000" as Decimal,
  T: "1000000000000" as Decimal,
  TN: "1000000000000" as Decimal,
  TRILLION: "1000000000000" as Decimal,
};

function normalizeCurrencyCode(code: string): string {
  const upper = code.trim().toUpperCase();
  return upper === "RMB" ? "CNY" : upper;
}

export function parseMonetaryUnit(rawUnit: string): ParsedMonetaryUnit | null {
  const trimmed = rawUnit.trim();
  if (trimmed.length === 0) return null;

  // Per-share forms: "USD/share", "HKD/sh", "USD_PER_SHARE"
  const perShareMatch = /^([A-Za-z]{3})(?:\/(?:share|sh)|_per_share)$/i.exec(trimmed);
  if (perShareMatch) {
    return {
      currency: normalizeCurrencyCode(perShareMatch[1] ?? ""),
      multiplier: "1" as Decimal,
      isPerShare: true,
    };
  }

  // Scaled currency forms: "USD", "USD_K", "USD_M", "USD_B", "USD_T", "USD M", "USD_MILLION", "CNY_YI", etc.
  const scaledMatch = /^([A-Za-z]{3})(?:[_\s/-]*(K|THOUSAND|WAN|M|MN|MILLION|YI|B|BN|BILLION|T|TN|TRILLION))?$/i.exec(trimmed);
  if (scaledMatch) {
    const ccy = normalizeCurrencyCode(scaledMatch[1] ?? "");
    const scaleKey = (scaledMatch[2] ?? "").toUpperCase();
    const mult = SCALE_MULTIPLIERS[scaleKey];
    if (!mult) return null;
    return { currency: ccy, multiplier: mult, isPerShare: false };
  }

  return null;
}

export type PeriodType = "annual" | "ttm" | "quarterly" | "semiannual" | "unknown";

export function classifyPeriodType(metricName: string, period: string): PeriodType {
  const trimmed = period.trim().toUpperCase();
  const isStandaloneQuarter = /(?:SINGLE_Q|STANDALONE_Q|Q_ONLY|QUARTER_ONLY)/.test(trimmed);
  if (isStandaloneQuarter) return "quarterly";

  if (metricName.toLowerCase().endsWith("_ttm") || /(?:^|[^A-Z0-9])(?:TTM|LTM|12M)(?:$|[^A-Z0-9])/.test(trimmed)) {
    return "ttm";
  }
  if (/^(?:FY\d{4}|\d{4}FY|\d{4})$/.test(trimmed) || /(?:^|[^A-Z0-9])(?:ANNUAL|FULL_YEAR|FY)(?:$|[^A-Z0-9])/.test(trimmed)) {
    return "annual";
  }
  if (/(?:^|[^A-Z])Q[1-4](?:$|[^0-9A-Z])/.test(trimmed) || trimmed.includes("QUARTER")) {
    return "quarterly";
  }
  if (/(?:^|[^A-Z])H[12](?:$|[^0-9A-Z])/.test(trimmed) || trimmed.includes("SEMI") || trimmed.includes("HALF")) {
    return "semiannual";
  }
  return "unknown";
}

function isAnnualizedOrTtmPeriod(metricName: string, period: string): boolean {
  const periodType = classifyPeriodType(metricName, period);
  return periodType === "annual" || periodType === "ttm";
}

function queryInstrument(db: DatabaseSync, instrumentId: number, knownAt: Instant | null): InstrumentRow | undefined {
  const row = db
    .prepare(
      `SELECT i.id, i.symbol, i.market, i.currency,
              (SELECT h.name FROM instrument_name_history h
               WHERE h.instrument_id = i.id AND (? IS NULL OR h.recorded_at <= ?)
               ORDER BY h.recorded_at DESC, h.rowid DESC LIMIT 1) AS hist_name,
              i.name AS current_name
       FROM instrument i
       WHERE i.id = ?
         AND (
           ? IS NULL
           OR EXISTS (
             SELECT 1 FROM instrument_name_history h
             WHERE h.instrument_id = i.id
               AND h.recorded_at > ?
               AND h.recorded_at <= ?
           )
           OR EXISTS (SELECT 1 FROM alias_binding b WHERE b.instrument_id = i.id AND b.recorded_at <= ?)
           OR EXISTS (
             SELECT 1 FROM position_line pl
             JOIN capture cap ON cap.id = pl.capture_id
             WHERE cap.recorded_at <= ?
               AND (
                 SELECT ab2.instrument_id FROM alias_binding ab2
                 WHERE ab2.alias_id = pl.alias_id AND ab2.recorded_at <= ?
                 ORDER BY ab2.recorded_at DESC LIMIT 1
               ) = i.id
           )
           OR EXISTS (SELECT 1 FROM price_point p WHERE p.instrument_id = i.id AND p.recorded_at <= ?)
           OR EXISTS (SELECT 1 FROM fundamental_point f WHERE f.instrument_id = i.id AND f.recorded_at <= ?)
           OR EXISTS (SELECT 1 FROM corporate_action c WHERE c.instrument_id = i.id AND c.recorded_at <= ?)
         )`,
    )
    .get(
      knownAt,
      knownAt,
      instrumentId,
      knownAt,
      SENTINEL_RECORDED_AT,
      knownAt,
      knownAt,
      knownAt,
      knownAt,
      knownAt,
      knownAt,
      knownAt,
    ) as
    | {
        readonly id: number;
        readonly symbol: string;
        readonly market: string;
        readonly currency: string;
        readonly hist_name: string | null;
        readonly current_name: string;
      }
    | undefined;
  if (!row) return undefined;
  return {
    id: row.id,
    symbol: row.symbol,
    market: row.market,
    currency: row.currency,
    // Never fall back to future instrument.name when querying at a fixed knownAt.
    name: knownAt !== null ? row.hist_name : (row.hist_name ?? row.current_name),
  };
}

function queryLatestPrice(
  db: DatabaseSync,
  instrumentId: number,
  knownAt: Instant | null,
  asOfCutoff: Instant | null,
): PriceRow | undefined {
  const rows = db
    .prepare(
      `SELECT instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy
       FROM price_point
       WHERE instrument_id = ?
         AND (? IS NULL OR recorded_at <= ?)
         AND (? IS NULL OR as_of <= ?)
       ORDER BY as_of DESC, recorded_at DESC, connector_id ASC`,
    )
    .all(instrumentId, knownAt, knownAt, asOfCutoff, asOfCutoff) as PriceRow[];

  if (rows.length === 0) return undefined;
  const latestAsOf = rows[0]?.as_of;
  if (!latestAsOf) return undefined;

  const latestAtAsOf = new Map<number, PriceRow>();
  for (const row of rows) {
    if (row.as_of !== latestAsOf) break;
    if (!latestAtAsOf.has(row.connector_id)) {
      latestAtAsOf.set(row.connector_id, row);
    }
  }
  const candidates = Array.from(latestAtAsOf.values()).sort((a, b) => a.connector_id - b.connector_id);
  return candidates[0];
}

function queryLatestFundamentals(
  db: DatabaseSync,
  instrumentId: number,
  knownAt: Instant | null,
  asOfCutoff: Instant | null,
): Map<string, FundamentalRow> {
  const rows = db
    .prepare(
      `SELECT instrument_id, metric, period, period_end, as_of, connector_id, recorded_at, value, unit
       FROM fundamental_point
       WHERE instrument_id = ?
         AND (? IS NULL OR recorded_at <= ?)
         AND (? IS NULL OR as_of <= ?)
       ORDER BY metric ASC, period_end DESC, as_of DESC, recorded_at DESC, connector_id ASC`,
    )
    .all(instrumentId, knownAt, knownAt, asOfCutoff, asOfCutoff) as FundamentalRow[];

  const latestByMetric = new Map<string, FundamentalRow>();
  for (const row of rows) {
    if (!latestByMetric.has(row.metric)) {
      latestByMetric.set(row.metric, row);
    }
  }
  return latestByMetric;
}

function querySplitsBetween(
  db: DatabaseSync,
  instrumentId: number,
  afterDateExclusive: string,
  upToDateInclusive: string,
  knownAt: Instant | null,
): SplitRow[] {
  return db
    .prepare(
      `SELECT id, effective_date, recorded_at, ratio_num, ratio_den
       FROM corporate_action
       WHERE instrument_id = ?
         AND kind = 'split'
         AND effective_date > ?
         AND effective_date <= ?
         AND (? IS NULL OR recorded_at <= ?)
       ORDER BY effective_date ASC, recorded_at ASC, id ASC`,
    )
    .all(instrumentId, afterDateExclusive, upToDateInclusive, knownAt, knownAt) as SplitRow[];
}

export type ComputeMetricsInput = {
  readonly db: DatabaseSync;
  readonly instrumentId: number;
  readonly sessionId: string;
  readonly turnId?: string | null;
  readonly turnIndex?: number | null;
  readonly turnSeq?: number | null;
  readonly toolCallId: string;
  readonly knownAt: Instant | null;
  readonly asOf?: Instant | null;
  readonly registry: SessionFactRegistry;
};

export function computeInstrumentMetrics(input: ComputeMetricsInput): InstrumentMetricsResult {
  const { db, instrumentId, sessionId, turnId, turnIndex, turnSeq, toolCallId, knownAt, registry } = input;
  const asOfCutoff = input.asOf ?? knownAt;
  const turnMeta = {
    ...(turnId !== undefined ? { turnId } : {}),
    ...(turnIndex !== undefined ? { turnIndex } : {}),
    ...(turnSeq !== undefined ? { turnSeq } : {}),
  };

  const instrument = queryInstrument(db, instrumentId, knownAt);
  if (!instrument) {
    throw new Error(`Instrument ${instrumentId} not found`);
  }

  const latestPrice = queryLatestPrice(db, instrumentId, knownAt, asOfCutoff);
  const priceFact = latestPrice
    ? registry.register({
        value: latestPrice.price_amount,
        unit: latestPrice.price_ccy,
        precision: 2,
        sessionId,
        ...turnMeta,
        toolCallId,
        toolName: "metrics_get",
        knownAt,
        asOf: latestPrice.as_of,
        label: `${instrument.symbol} price`,
        lineage: {
          kind: "price",
          sourceTable: "price_point",
          sourceIds: {
            instrument_id: latestPrice.instrument_id,
            as_of: latestPrice.as_of,
            connector_id: latestPrice.connector_id,
            recorded_at: latestPrice.recorded_at,
          },
        },
      })
    : null;

  const latestFundamentals = queryLatestFundamentals(db, instrumentId, knownAt, asOfCutoff);
  const fundamentalFacts: Record<string, FactRecord> = {};

  for (const [metricName, row] of latestFundamentals) {
    fundamentalFacts[metricName] = registry.register({
      value: row.value,
      unit: row.unit,
      precision: row.unit === "percent" || row.unit === "%" ? 2 : 4,
      sessionId,
      ...turnMeta,
      toolCallId,
      toolName: "metrics_get",
      knownAt,
      asOf: row.as_of,
      label: `${instrument.symbol} ${metricName}`,
      lineage: {
        kind: "fundamental",
        sourceTable: "fundamental_point",
        sourceIds: {
          instrument_id: row.instrument_id,
          metric: row.metric,
          period: row.period,
          as_of: row.as_of,
          connector_id: row.connector_id,
          recorded_at: row.recorded_at,
        },
      },
    });
  }

  // 1. P/E = price / eps_ttm (fallback: market_cap / net_income_ttm)
  let peEntry: ComputedMetricEntry;
  let peFact: FactRecord | null = null;
  const epsRow = latestFundamentals.get("eps_ttm") ?? latestFundamentals.get("eps");
  const epsTtmFact = epsRow ? fundamentalFacts[epsRow.metric] : undefined;
  const marketCapRow = latestFundamentals.get("market_cap");
  const marketCapFact = marketCapRow ? fundamentalFacts.market_cap : undefined;
  const netIncomeRow = latestFundamentals.get("net_income_ttm") ?? latestFundamentals.get("net_income");
  const netIncomeFact = netIncomeRow ? fundamentalFacts[netIncomeRow.metric] : undefined;

  if (priceFact && latestPrice && epsTtmFact && epsRow) {
    const priceUnit = parseMonetaryUnit(latestPrice.price_ccy);
    const epsUnit = parseMonetaryUnit(epsRow.unit);

    if (!priceUnit || !epsUnit) {
      peEntry = {
        metric: "pe",
        status: "incompatible_unit",
        formula: "price / eps_ttm",
        missingFields: [],
        inputFactIds: [priceFact.factId, epsTtmFact.factId],
        reason: `股价币种（${latestPrice.price_ccy}）或每股收益单位（${epsRow.unit}）无法识别，拒绝计算市盈率`,
      };
    } else if (priceUnit.currency !== epsUnit.currency) {
      peEntry = {
        metric: "pe",
        status: "incompatible_unit",
        formula: "price / eps_ttm",
        missingFields: [],
        inputFactIds: [priceFact.factId, epsTtmFact.factId],
        reason: `股价币种（${priceUnit.currency}）与每股收益币种（${epsUnit.currency}）不一致，无法直接计算市盈率`,
      };
    } else if (!isAnnualizedOrTtmPeriod(epsRow.metric, epsRow.period)) {
      peEntry = {
        metric: "pe",
        status: "incompatible_unit",
        formula: "price / eps_ttm",
        missingFields: [],
        inputFactIds: [priceFact.factId, epsTtmFact.factId],
        reason: `每股收益指标 ${epsRow.metric} 期间（${epsRow.period}）非年化/TTM口径，不能直接用于计算市盈率`,
      };
    } else if (compareDecimal(epsTtmFact.value, ZERO) <= 0) {
      peEntry = {
        metric: "pe",
        status: "not_applicable",
        formula: "price / eps_ttm",
        missingFields: [],
        inputFactIds: [priceFact.factId, epsTtmFact.factId],
        reason: "每股收益小于或等于 0，市盈率不适用",
      };
    } else {
      // Adjust pre-split EPS for any stock splits recorded <= knownAt between eps.period_end and price.as_of
      const epsDate = epsRow.period_end.slice(0, 10);
      const priceDate = latestPrice.as_of.slice(0, 10);
      const splits = priceDate > epsDate ? querySplitsBetween(db, instrumentId, epsDate, priceDate, knownAt) : [];

      let effectiveEps = mulDecimal(epsTtmFact.value, epsUnit.multiplier);
      let formula = "price / eps_ttm";
      if (splits.length > 0) {
        for (const split of splits) {
          const scaled = mulDecimal(effectiveEps, split.ratio_den);
          const adjusted = divDecimal(scaled, split.ratio_num, { scale: METRIC_DIVISION_SCALE, rounding: "half-up" });
          if (!adjusted.ok) throw new Error(adjusted.error.message);
          effectiveEps = adjusted.value;
        }
        formula = "price / split_adjusted(eps_ttm)";
      }

      const effectivePrice = mulDecimal(priceFact.value, priceUnit.multiplier);
      const div = divDecimal(effectivePrice, effectiveEps, { scale: METRIC_DIVISION_SCALE, rounding: "half-up" });
      if (!div.ok) {
        throw new Error(div.error.message);
      }
      peFact = registry.register({
        value: div.value,
        unit: "ratio",
        precision: 2,
        sessionId,
        ...turnMeta,
        toolCallId,
        toolName: "metrics_get",
        knownAt,
        label: `${instrument.symbol} P/E`,
        lineage: {
          kind: "metric",
          formula,
          inputFactIds: [priceFact.factId, epsTtmFact.factId],
          ...(splits.length > 0 ? { sourceIds: { split_ids: splits.map((s) => String(s.id)) } } : {}),
        },
      });
      peEntry = {
        metric: "pe",
        status: "ok",
        factId: peFact.factId,
        value: peFact.value,
        unit: peFact.unit,
        precision: peFact.precision,
        formula,
        inputFactIds: [priceFact.factId, epsTtmFact.factId],
      };
    }
  } else if (marketCapFact && marketCapRow && netIncomeFact && netIncomeRow) {
    const mcUnit = parseMonetaryUnit(marketCapRow.unit);
    const niUnit = parseMonetaryUnit(netIncomeRow.unit);

    if (!mcUnit || !niUnit || mcUnit.currency !== niUnit.currency || mcUnit.isPerShare || niUnit.isPerShare) {
      peEntry = {
        metric: "pe",
        status: "incompatible_unit",
        formula: "market_cap / net_income_ttm",
        missingFields: [],
        inputFactIds: [marketCapFact.factId, netIncomeFact.factId],
        reason: `市值单位（${marketCapRow.unit}）与净利润单位（${netIncomeRow.unit}）币种或总额量纲不兼容，拒绝计算市盈率`,
      };
    } else if (!isAnnualizedOrTtmPeriod(netIncomeRow.metric, netIncomeRow.period)) {
      peEntry = {
        metric: "pe",
        status: "incompatible_unit",
        formula: "market_cap / net_income_ttm",
        missingFields: [],
        inputFactIds: [marketCapFact.factId, netIncomeFact.factId],
        reason: `净利润指标 ${netIncomeRow.metric} 期间（${netIncomeRow.period}）非年化/TTM口径，不能直接计算市盈率`,
      };
    } else if (compareDecimal(netIncomeFact.value, ZERO) <= 0) {
      peEntry = {
        metric: "pe",
        status: "not_applicable",
        formula: "market_cap / net_income_ttm",
        missingFields: [],
        inputFactIds: [marketCapFact.factId, netIncomeFact.factId],
        reason: "净利润小于或等于 0，市盈率不适用",
      };
    } else {
      const baseMc = mulDecimal(marketCapFact.value, mcUnit.multiplier);
      const baseNi = mulDecimal(netIncomeFact.value, niUnit.multiplier);
      const div = divDecimal(baseMc, baseNi, { scale: METRIC_DIVISION_SCALE, rounding: "half-up" });
      if (!div.ok) {
        throw new Error(div.error.message);
      }
      peFact = registry.register({
        value: div.value,
        unit: "ratio",
        precision: 2,
        sessionId,
        ...turnMeta,
        toolCallId,
        toolName: "metrics_get",
        knownAt,
        label: `${instrument.symbol} P/E`,
        lineage: {
          kind: "metric",
          formula: "market_cap / net_income_ttm",
          inputFactIds: [marketCapFact.factId, netIncomeFact.factId],
        },
      });
      peEntry = {
        metric: "pe",
        status: "ok",
        factId: peFact.factId,
        value: peFact.value,
        unit: peFact.unit,
        precision: peFact.precision,
        formula: "market_cap / net_income_ttm",
        inputFactIds: [marketCapFact.factId, netIncomeFact.factId],
      };
    }
  } else {
    const missingFields: string[] = [];
    if (!priceFact) missingFields.push("price");
    if (!epsTtmFact) missingFields.push("eps_ttm");
    peEntry = {
      metric: "pe",
      status: "missing",
      formula: "price / eps_ttm",
      missingFields,
      inputFactIds: [priceFact?.factId, epsTtmFact?.factId].filter((id): id is string => Boolean(id)),
      reason: `缺少计算市盈率所需字段：${missingFields.join(", ")}`,
    };
  }

  // 2. Earnings growth (%) = eps_growth_yoy (strict percent vs ratio/decimal check) OR (eps_ttm - eps_prev_year) / abs(eps_prev_year) * 100
  let growthEntry: ComputedMetricEntry;
  let growthFact: FactRecord | null = null;
  const directGrowthRow = latestFundamentals.get("eps_growth_yoy") ?? latestFundamentals.get("earnings_growth_yoy");
  const directGrowthFact = directGrowthRow ? fundamentalFacts[directGrowthRow.metric] : undefined;
  const epsPrevRow = latestFundamentals.get("eps_prev_year");
  const epsPrevFact = epsPrevRow ? fundamentalFacts.eps_prev_year : undefined;

  if (directGrowthFact && directGrowthRow) {
    const normalizedUnit = directGrowthRow.unit.trim().toLowerCase();
    const isPercentUnit =
      normalizedUnit === "percent" || normalizedUnit === "%" || normalizedUnit === "pct" || normalizedUnit === "percentage";
    const isRatioUnit = normalizedUnit === "ratio" || normalizedUnit === "decimal";

    if (!isPercentUnit && !isRatioUnit) {
      growthEntry = {
        metric: "earnings_growth",
        status: "incompatible_unit",
        formula: "eps_growth_yoy",
        missingFields: [],
        inputFactIds: [directGrowthFact.factId],
        reason: `盈利增速单位（${directGrowthRow.unit}）不明确（非 percent/ratio/decimal），拒绝自动换算`,
      };
    } else {
      const normalizedPct = isPercentUnit ? directGrowthFact.value : mulDecimal(directGrowthFact.value, HUNDRED);
      const formula = isPercentUnit ? "eps_growth_yoy" : "eps_growth_yoy * 100";
      growthFact = registry.register({
        value: normalizedPct,
        unit: "percent",
        precision: 2,
        sessionId,
        ...turnMeta,
        toolCallId,
        toolName: "metrics_get",
        knownAt,
        label: `${instrument.symbol} earnings growth (%)`,
        lineage: {
          kind: "metric",
          formula,
          inputFactIds: [directGrowthFact.factId],
        },
      });
      growthEntry = {
        metric: "earnings_growth",
        status: "ok",
        factId: growthFact.factId,
        value: growthFact.value,
        unit: growthFact.unit,
        precision: growthFact.precision,
        formula,
        inputFactIds: [directGrowthFact.factId],
      };
    }
  } else if (epsTtmFact && epsRow && epsPrevFact && epsPrevRow) {
    const curUnit = parseMonetaryUnit(epsRow.unit);
    const prevUnit = parseMonetaryUnit(epsPrevRow.unit);
    const curPeriodType = classifyPeriodType(epsRow.metric, epsRow.period);
    const prevPeriodType = classifyPeriodType(epsPrevRow.metric, epsPrevRow.period);
    if (!curUnit || !prevUnit || curUnit.currency !== prevUnit.currency || curUnit.isPerShare !== prevUnit.isPerShare) {
      growthEntry = {
        metric: "earnings_growth",
        status: "incompatible_unit",
        formula: "(eps_ttm - eps_prev_year) / abs(eps_prev_year) * 100",
        missingFields: [],
        inputFactIds: [epsTtmFact.factId, epsPrevFact.factId],
        reason: `当期每股收益单位（${epsRow.unit}）与上年同期单位（${epsPrevRow.unit}）币种或量纲不一致，无法计算盈利增速`,
      };
    } else if (curPeriodType === "unknown" || prevPeriodType === "unknown" || curPeriodType !== prevPeriodType) {
      growthEntry = {
        metric: "earnings_growth",
        status: "incompatible_unit",
        formula: "(eps_ttm - eps_prev_year) / abs(eps_prev_year) * 100",
        missingFields: [],
        inputFactIds: [epsTtmFact.factId, epsPrevFact.factId],
        reason: `当期期间类型（${epsRow.period} -> ${curPeriodType}）与基期期间类型（${epsPrevRow.period} -> ${prevPeriodType}）不兼容，拒绝混算盈利增速`,
      };
    } else if (isZeroDecimal(epsPrevFact.value)) {
      growthEntry = {
        metric: "earnings_growth",
        status: "not_applicable",
        formula: "(eps_ttm - eps_prev_year) / abs(eps_prev_year) * 100",
        missingFields: [],
        inputFactIds: [epsTtmFact.factId, epsPrevFact.factId],
        reason: "上年同期每股收益为 0，盈利增速不适用",
      };
    } else {
      const curBase = mulDecimal(epsTtmFact.value, curUnit.multiplier);
      const prevBase = mulDecimal(epsPrevFact.value, prevUnit.multiplier);
      const diff = subDecimal(curBase, prevBase);
      const ratio = divDecimal(diff, absDecimal(prevBase), { scale: METRIC_DIVISION_SCALE, rounding: "half-up" });
      if (!ratio.ok) throw new Error(ratio.error.message);
      const pct = mulDecimal(ratio.value, HUNDRED);
      growthFact = registry.register({
        value: pct,
        unit: "percent",
        precision: 2,
        sessionId,
        ...turnMeta,
        toolCallId,
        toolName: "metrics_get",
        knownAt,
        label: `${instrument.symbol} earnings growth (%)`,
        lineage: {
          kind: "metric",
          formula: "(eps_ttm - eps_prev_year) / abs(eps_prev_year) * 100",
          inputFactIds: [epsTtmFact.factId, epsPrevFact.factId],
        },
      });
      growthEntry = {
        metric: "earnings_growth",
        status: "ok",
        factId: growthFact.factId,
        value: growthFact.value,
        unit: growthFact.unit,
        precision: growthFact.precision,
        formula: "(eps_ttm - eps_prev_year) / abs(eps_prev_year) * 100",
        inputFactIds: [epsTtmFact.factId, epsPrevFact.factId],
      };
    }
  } else {
    const missingFields: string[] = [];
    if (!epsTtmFact) missingFields.push("eps_ttm");
    missingFields.push("eps_growth_yoy (or eps_prev_year)");
    growthEntry = {
      metric: "earnings_growth",
      status: "missing",
      formula: "eps_growth_yoy OR (eps_ttm - eps_prev_year) / abs(eps_prev_year) * 100",
      missingFields,
      inputFactIds: [epsTtmFact?.factId].filter((id): id is string => Boolean(id)),
      reason: `缺少计算盈利增速所需字段：${missingFields.join(", ")}`,
    };
  }

  // 3. PEG = pe / earnings_growth (percentage points)
  let pegEntry: ComputedMetricEntry;
  if (peFact && growthFact) {
    if (compareDecimal(peFact.value, ZERO) <= 0 || compareDecimal(growthFact.value, ZERO) <= 0) {
      pegEntry = {
        metric: "peg",
        status: "not_applicable",
        formula: "pe / earnings_growth_pct",
        missingFields: [],
        inputFactIds: [peFact.factId, growthFact.factId],
        reason: "PEG 要求市盈率与盈利增速均为正数，当前不适用",
      };
    } else {
      const pegDiv = divDecimal(peFact.value, growthFact.value, { scale: METRIC_DIVISION_SCALE, rounding: "half-up" });
      if (!pegDiv.ok) throw new Error(pegDiv.error.message);
      const pegFact = registry.register({
        value: pegDiv.value,
        unit: "ratio",
        precision: 2,
        sessionId,
        ...turnMeta,
        toolCallId,
        toolName: "metrics_get",
        knownAt,
        label: `${instrument.symbol} PEG`,
        lineage: {
          kind: "metric",
          formula: "pe / earnings_growth_pct",
          inputFactIds: [peFact.factId, growthFact.factId],
        },
      });
      pegEntry = {
        metric: "peg",
        status: "ok",
        factId: pegFact.factId,
        value: pegFact.value,
        unit: pegFact.unit,
        precision: pegFact.precision,
        formula: "pe / earnings_growth_pct",
        inputFactIds: [peFact.factId, growthFact.factId],
      };
    }
  } else if (peEntry.status === "incompatible_unit" || growthEntry.status === "incompatible_unit") {
    pegEntry = {
      metric: "peg",
      status: "incompatible_unit",
      formula: "pe / earnings_growth_pct",
      missingFields: [],
      inputFactIds: [...peEntry.inputFactIds, ...growthEntry.inputFactIds],
      reason: `前置指标量纲/口径不兼容，无法计算 PEG（${peEntry.status === "incompatible_unit" ? peEntry.reason : growthEntry.status === "incompatible_unit" ? growthEntry.reason : ""}）`,
    };
  } else if (peEntry.status === "not_applicable" || growthEntry.status === "not_applicable") {
    pegEntry = {
      metric: "peg",
      status: "not_applicable",
      formula: "pe / earnings_growth_pct",
      missingFields: [],
      inputFactIds: [...peEntry.inputFactIds, ...growthEntry.inputFactIds],
      reason: `前置指标不适用（${peEntry.status === "not_applicable" ? peEntry.reason : growthEntry.status === "not_applicable" ? growthEntry.reason : ""}），因此 PEG 不适用`,
    };
  } else {
    const missingFields: string[] = [];
    if (!peFact) missingFields.push("pe");
    if (!growthFact) missingFields.push("earnings_growth");
    pegEntry = {
      metric: "peg",
      status: "missing",
      formula: "pe / earnings_growth_pct",
      missingFields,
      inputFactIds: [peFact?.factId, growthFact?.factId].filter((id): id is string => Boolean(id)),
      reason: `缺少计算 PEG 所需前置指标：${missingFields.join(", ")}`,
    };
  }

  // 4. Net Debt / EBITDA with strict currency and unit-scale normalization (USD / USD_K / USD_M / USD_B)
  let netDebtToEbitdaEntry: ComputedMetricEntry;
  const directNetDebtRow = latestFundamentals.get("net_debt");
  const directNetDebt = directNetDebtRow ? fundamentalFacts.net_debt : undefined;
  const totalDebtRow = latestFundamentals.get("total_debt");
  const totalDebt = totalDebtRow ? fundamentalFacts.total_debt : undefined;
  const cashRow = latestFundamentals.get("cash_and_equivalents") ?? latestFundamentals.get("cash");
  const cash = cashRow ? fundamentalFacts[cashRow.metric] : undefined;
  const ebitdaRow = latestFundamentals.get("ebitda_ttm") ?? latestFundamentals.get("ebitda");
  const ebitda = ebitdaRow ? fundamentalFacts[ebitdaRow.metric] : undefined;

  let netDebtFact: FactRecord | null = directNetDebt ?? null;
  let netDebtBaseValue: Decimal | null = null;
  let netDebtCurrency: string | null = null;
  let netDebtFormula = "net_debt / ebitda_ttm";
  let netDebtIncompatibleReason: string | null = null;
  let netDebtInputIds: string[] = [];

  if (directNetDebt && directNetDebtRow) {
    netDebtInputIds = [directNetDebt.factId];
    const parsedNd = parseMonetaryUnit(directNetDebtRow.unit);
    if (!parsedNd) {
      netDebtIncompatibleReason = `净负债单位（${directNetDebtRow.unit}）无法识别，拒绝计算净负债/EBITDA`;
    } else if (parsedNd.isPerShare) {
      netDebtIncompatibleReason = `净负债单位（${directNetDebtRow.unit}）为每股量纲，必须使用总金额量纲（currency_total）`;
    } else {
      netDebtBaseValue = mulDecimal(directNetDebt.value, parsedNd.multiplier);
      netDebtCurrency = parsedNd.currency;
    }
  } else if (totalDebt && totalDebtRow && cash && cashRow) {
    netDebtInputIds = [totalDebt.factId, cash.factId];
    netDebtFormula = "(total_debt - cash_and_equivalents) / ebitda_ttm";
    const parsedDebt = parseMonetaryUnit(totalDebtRow.unit);
    const parsedCash = parseMonetaryUnit(cashRow.unit);
    if (!parsedDebt || !parsedCash) {
      netDebtIncompatibleReason = `总负债单位（${totalDebtRow.unit}）或现金单位（${cashRow.unit}）无法识别，拒绝计算净负债`;
    } else if (parsedDebt.isPerShare || parsedCash.isPerShare) {
      netDebtIncompatibleReason = `总负债单位（${totalDebtRow.unit}）或现金单位（${cashRow.unit}）为每股量纲，必须使用总金额量纲（currency_total）`;
    } else if (parsedDebt.currency !== parsedCash.currency) {
      netDebtIncompatibleReason = `总负债币种（${parsedDebt.currency}）与现金币种（${parsedCash.currency}）不一致，无法相减计算净负债`;
    } else {
      const debtBase = mulDecimal(totalDebt.value, parsedDebt.multiplier);
      const cashBase = mulDecimal(cash.value, parsedCash.multiplier);
      netDebtBaseValue = subDecimal(debtBase, cashBase);
      netDebtCurrency = parsedDebt.currency;
      netDebtFact = registry.register({
        value: netDebtBaseValue,
        unit: netDebtCurrency,
        precision: 2,
        sessionId,
        ...turnMeta,
        toolCallId,
        toolName: "metrics_get",
        knownAt,
        label: `${instrument.symbol} net_debt`,
        lineage: {
          kind: "metric",
          formula: "total_debt - cash_and_equivalents",
          inputFactIds: [totalDebt.factId, cash.factId],
        },
      });
    }
  }

  if (netDebtIncompatibleReason) {
    netDebtToEbitdaEntry = {
      metric: "net_debt_to_ebitda",
      status: "incompatible_unit",
      formula: netDebtFormula,
      missingFields: [],
      inputFactIds: [...netDebtInputIds, ...(ebitda ? [ebitda.factId] : [])],
      reason: netDebtIncompatibleReason,
    };
  } else if (netDebtFact && netDebtBaseValue !== null && netDebtCurrency !== null && ebitda && ebitdaRow) {
    const parsedEbitda = parseMonetaryUnit(ebitdaRow.unit);
    if (!parsedEbitda) {
      netDebtToEbitdaEntry = {
        metric: "net_debt_to_ebitda",
        status: "incompatible_unit",
        formula: netDebtFormula,
        missingFields: [],
        inputFactIds: [netDebtFact.factId, ebitda.factId],
        reason: `EBITDA 单位（${ebitdaRow.unit}）无法识别，拒绝计算净负债/EBITDA`,
      };
    } else if (parsedEbitda.isPerShare) {
      netDebtToEbitdaEntry = {
        metric: "net_debt_to_ebitda",
        status: "incompatible_unit",
        formula: netDebtFormula,
        missingFields: [],
        inputFactIds: [netDebtFact.factId, ebitda.factId],
        reason: `EBITDA 单位（${ebitdaRow.unit}）为每股量纲，必须使用总金额量纲（currency_total）`,
      };
    } else if (parsedEbitda.currency !== netDebtCurrency) {
      netDebtToEbitdaEntry = {
        metric: "net_debt_to_ebitda",
        status: "incompatible_unit",
        formula: netDebtFormula,
        missingFields: [],
        inputFactIds: [netDebtFact.factId, ebitda.factId],
        reason: `净负债币种（${netDebtCurrency}）与 EBITDA 币种（${parsedEbitda.currency}）不一致，无法计算净负债/EBITDA`,
      };
    } else if (!isAnnualizedOrTtmPeriod(ebitdaRow.metric, ebitdaRow.period)) {
      netDebtToEbitdaEntry = {
        metric: "net_debt_to_ebitda",
        status: "incompatible_unit",
        formula: netDebtFormula,
        missingFields: [],
        inputFactIds: [netDebtFact.factId, ebitda.factId],
        reason: `EBITDA 指标 ${ebitdaRow.metric} 期间（${ebitdaRow.period}）非年化/TTM口径，不能直接计算净负债/EBITDA`,
      };
    } else if (compareDecimal(ebitda.value, ZERO) <= 0) {
      netDebtToEbitdaEntry = {
        metric: "net_debt_to_ebitda",
        status: "not_applicable",
        formula: netDebtFormula,
        missingFields: [],
        inputFactIds: [netDebtFact.factId, ebitda.factId],
        reason: "EBITDA 小于或等于 0，净负债/EBITDA 不适用",
      };
    } else {
      const ebitdaBase = mulDecimal(ebitda.value, parsedEbitda.multiplier);
      const ratioDiv = divDecimal(netDebtBaseValue, ebitdaBase, { scale: METRIC_DIVISION_SCALE, rounding: "half-up" });
      if (!ratioDiv.ok) throw new Error(ratioDiv.error.message);
      const ratioFact = registry.register({
        value: ratioDiv.value,
        unit: "ratio",
        precision: 2,
        sessionId,
        ...turnMeta,
        toolCallId,
        toolName: "metrics_get",
        knownAt,
        label: `${instrument.symbol} Net Debt / EBITDA`,
        lineage: {
          kind: "metric",
          formula: netDebtFormula,
          inputFactIds: [netDebtFact.factId, ebitda.factId],
        },
      });
      netDebtToEbitdaEntry = {
        metric: "net_debt_to_ebitda",
        status: "ok",
        factId: ratioFact.factId,
        value: ratioFact.value,
        unit: ratioFact.unit,
        precision: ratioFact.precision,
        formula: netDebtFormula,
        inputFactIds: [netDebtFact.factId, ebitda.factId],
      };
    }
  } else {
    const missingFields: string[] = [];
    if (!netDebtFact) {
      if (!totalDebt) missingFields.push("net_debt (or total_debt)");
      if (!cash) missingFields.push("cash_and_equivalents");
    }
    if (!ebitda) missingFields.push("ebitda_ttm");
    netDebtToEbitdaEntry = {
      metric: "net_debt_to_ebitda",
      status: "missing",
      formula: netDebtFormula,
      missingFields,
      inputFactIds: [netDebtFact?.factId, ebitda?.factId].filter((id): id is string => Boolean(id)),
      reason: `缺少计算净负债/EBITDA 所需字段：${missingFields.join(", ")}`,
    };
  }

  return {
    instrumentId: instrument.id,
    symbol: instrument.symbol,
    name: instrument.name,
    currency: instrument.currency,
    knownAt,
    priceFact,
    fundamentalFacts,
    metrics: {
      pe: peEntry,
      earnings_growth: growthEntry,
      peg: pegEntry,
      net_debt_to_ebitda: netDebtToEbitdaEntry,
    },
  };
}
