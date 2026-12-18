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

type InstrumentRow = {
  readonly id: number;
  readonly symbol: string;
  readonly name: string;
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
      readonly status: "missing" | "not_applicable";
      readonly formula: string;
      readonly missingFields: readonly string[];
      readonly inputFactIds: readonly string[];
      readonly reason: string;
    };

export type InstrumentMetricsResult = {
  readonly instrumentId: number;
  readonly symbol: string;
  readonly name: string;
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

function queryInstrument(db: DatabaseSync, instrumentId: number, knownAt: Instant | null): InstrumentRow | undefined {
  const row = db
    .prepare(
      `SELECT i.id, i.symbol, i.market, i.currency,
              COALESCE(
                (SELECT h.name FROM instrument_name_history h
                 WHERE h.instrument_id = i.id AND (? IS NULL OR h.recorded_at <= ?)
                 ORDER BY h.recorded_at DESC, h.rowid DESC LIMIT 1),
                i.name
              ) AS name
       FROM instrument i
       WHERE i.id = ?`,
    )
    .get(knownAt, knownAt, instrumentId) as InstrumentRow | undefined;
  return row;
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

  // Deduplicate by connector at the latest as_of keeping the latest recorded_at <= knownAt, then deterministic lowest connector_id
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

  // Deduplicate (metric, period, as_of, connector_id) by latest recorded_at, then select latest period_end/as_of per metric
  const latestByMetric = new Map<string, FundamentalRow>();
  for (const row of rows) {
    if (!latestByMetric.has(row.metric)) {
      latestByMetric.set(row.metric, row);
    }
  }
  return latestByMetric;
}

export type ComputeMetricsInput = {
  readonly db: DatabaseSync;
  readonly instrumentId: number;
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly knownAt: Instant | null;
  readonly asOf?: Instant | null;
  readonly registry: SessionFactRegistry;
};

export function computeInstrumentMetrics(input: ComputeMetricsInput): InstrumentMetricsResult {
  const { db, instrumentId, sessionId, toolCallId, knownAt, registry } = input;
  const asOfCutoff = input.asOf ?? knownAt;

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
      precision: row.unit === "percent" ? 2 : 4,
      sessionId,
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
  const epsTtmFact = fundamentalFacts.eps_ttm ?? fundamentalFacts.eps;
  const marketCapFact = fundamentalFacts.market_cap;
  const netIncomeFact = fundamentalFacts.net_income_ttm ?? fundamentalFacts.net_income;

  if (priceFact && epsTtmFact) {
    if (compareDecimal(epsTtmFact.value, ZERO) <= 0) {
      peEntry = {
        metric: "pe",
        status: "not_applicable",
        formula: "price / eps_ttm",
        missingFields: [],
        inputFactIds: [priceFact.factId, epsTtmFact.factId],
        reason: "eps_ttm is zero or negative; P/E is not applicable",
      };
    } else {
      const div = divDecimal(priceFact.value, epsTtmFact.value, { scale: METRIC_DIVISION_SCALE, rounding: "half-even" });
      if (!div.ok) {
        throw new Error(div.error.message);
      }
      peFact = registry.register({
        value: div.value,
        unit: "ratio",
        precision: 2,
        sessionId,
        toolCallId,
        toolName: "metrics_get",
        knownAt,
        label: `${instrument.symbol} P/E`,
        lineage: {
          kind: "metric",
          formula: "price / eps_ttm",
          inputFactIds: [priceFact.factId, epsTtmFact.factId],
        },
      });
      peEntry = {
        metric: "pe",
        status: "ok",
        factId: peFact.factId,
        value: peFact.value,
        unit: peFact.unit,
        precision: peFact.precision,
        formula: "price / eps_ttm",
        inputFactIds: [priceFact.factId, epsTtmFact.factId],
      };
    }
  } else if (marketCapFact && netIncomeFact) {
    if (compareDecimal(netIncomeFact.value, ZERO) <= 0) {
      peEntry = {
        metric: "pe",
        status: "not_applicable",
        formula: "market_cap / net_income_ttm",
        missingFields: [],
        inputFactIds: [marketCapFact.factId, netIncomeFact.factId],
        reason: "net_income_ttm is zero or negative; P/E is not applicable",
      };
    } else {
      const div = divDecimal(marketCapFact.value, netIncomeFact.value, { scale: METRIC_DIVISION_SCALE, rounding: "half-even" });
      if (!div.ok) {
        throw new Error(div.error.message);
      }
      peFact = registry.register({
        value: div.value,
        unit: "ratio",
        precision: 2,
        sessionId,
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
      reason: `Missing required inputs for P/E: ${missingFields.join(", ")}`,
    };
  }

  // 2. Earnings growth (%) = eps_growth_yoy (normalized to percent) OR (eps_ttm - eps_prev_year) / abs(eps_prev_year) * 100
  let growthEntry: ComputedMetricEntry;
  let growthFact: FactRecord | null = null;
  const directGrowthFact = fundamentalFacts.eps_growth_yoy ?? fundamentalFacts.earnings_growth_yoy;
  const epsPrevFact = fundamentalFacts.eps_prev_year;

  if (directGrowthFact) {
    const isPercentUnit = directGrowthFact.unit === "percent" || directGrowthFact.unit === "%";
    const normalizedPct = isPercentUnit ? directGrowthFact.value : mulDecimal(directGrowthFact.value, HUNDRED);
    const formula = isPercentUnit ? "eps_growth_yoy" : "eps_growth_yoy * 100";
    growthFact = registry.register({
      value: normalizedPct,
      unit: "percent",
      precision: 2,
      sessionId,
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
  } else if (epsTtmFact && epsPrevFact) {
    if (isZeroDecimal(epsPrevFact.value)) {
      growthEntry = {
        metric: "earnings_growth",
        status: "not_applicable",
        formula: "(eps_ttm - eps_prev_year) / abs(eps_prev_year) * 100",
        missingFields: [],
        inputFactIds: [epsTtmFact.factId, epsPrevFact.factId],
        reason: "eps_prev_year is zero; earnings growth cannot be divided by zero",
      };
    } else {
      const diff = subDecimal(epsTtmFact.value, epsPrevFact.value);
      const ratio = divDecimal(diff, absDecimal(epsPrevFact.value), { scale: METRIC_DIVISION_SCALE, rounding: "half-even" });
      if (!ratio.ok) throw new Error(ratio.error.message);
      const pct = mulDecimal(ratio.value, HUNDRED);
      growthFact = registry.register({
        value: pct,
        unit: "percent",
        precision: 2,
        sessionId,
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
      reason: `Missing required inputs for earnings growth: ${missingFields.join(", ")}`,
    };
  }

  // 3. PEG = pe / earnings_growth (percentage points, Lynch convention: PE 15.6 / growth 30% = 0.52)
  let pegEntry: ComputedMetricEntry;
  if (peFact && growthFact) {
    if (compareDecimal(peFact.value, ZERO) <= 0 || compareDecimal(growthFact.value, ZERO) <= 0) {
      pegEntry = {
        metric: "peg",
        status: "not_applicable",
        formula: "pe / earnings_growth_pct",
        missingFields: [],
        inputFactIds: [peFact.factId, growthFact.factId],
        reason: "PEG requires positive P/E and positive earnings growth",
      };
    } else {
      const pegDiv = divDecimal(peFact.value, growthFact.value, { scale: METRIC_DIVISION_SCALE, rounding: "half-even" });
      if (!pegDiv.ok) throw new Error(pegDiv.error.message);
      const pegFact = registry.register({
        value: pegDiv.value,
        unit: "ratio",
        precision: 2,
        sessionId,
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
      reason: `Cannot compute PEG without ${missingFields.join(" and ")}`,
    };
  }

  // 4. Net Debt / EBITDA = net_debt / ebitda_ttm (where net_debt = total_debt - cash_and_equivalents if not directly reported)
  let netDebtToEbitdaEntry: ComputedMetricEntry;
  const directNetDebt = fundamentalFacts.net_debt;
  const totalDebt = fundamentalFacts.total_debt;
  const cash = fundamentalFacts.cash_and_equivalents ?? fundamentalFacts.cash;
  const ebitda = fundamentalFacts.ebitda_ttm ?? fundamentalFacts.ebitda;

  let netDebtFact: FactRecord | null = directNetDebt ?? null;
  let netDebtFormula = "net_debt / ebitda_ttm";

  if (!netDebtFact && totalDebt && cash) {
    const computedNetDebt = subDecimal(totalDebt.value, cash.value);
    netDebtFact = registry.register({
      value: computedNetDebt,
      unit: totalDebt.unit,
      precision: 2,
      sessionId,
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
    netDebtFormula = "(total_debt - cash_and_equivalents) / ebitda_ttm";
  }

  if (netDebtFact && ebitda) {
    if (compareDecimal(ebitda.value, ZERO) <= 0) {
      netDebtToEbitdaEntry = {
        metric: "net_debt_to_ebitda",
        status: "not_applicable",
        formula: netDebtFormula,
        missingFields: [],
        inputFactIds: [netDebtFact.factId, ebitda.factId],
        reason: "ebitda_ttm is zero or negative; Net Debt / EBITDA is not meaningful",
      };
    } else {
      const ratioDiv = divDecimal(netDebtFact.value, ebitda.value, { scale: METRIC_DIVISION_SCALE, rounding: "half-even" });
      if (!ratioDiv.ok) throw new Error(ratioDiv.error.message);
      const ratioFact = registry.register({
        value: ratioDiv.value,
        unit: "ratio",
        precision: 2,
        sessionId,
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
      reason: `Missing required inputs for Net Debt / EBITDA: ${missingFields.join(", ")}`,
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
