import type { DatabaseSync } from "node:sqlite";
import {
  asUsd,
  type Currency,
  compareDecimal,
  type Decimal,
  type Instant,
  type Money,
  parseCurrency,
  parseInstant,
  type SafeError,
  sumDecimals,
  type Usd,
} from "@chaosland/kernel";
import {
  assertValidTimeZone,
  CalendarValidationError,
  detectSimpleFractionPriceJump,
  getMarketTimeZone,
  instantToLocalDate,
  isPriceStale,
  isSourceAsOfStale,
  parseCalendarDate,
} from "./calendar.js";
import { LedgerValidationError } from "./repository.js";
import type {
  AccountId,
  AccountSource,
  AliasId,
  CaptureId,
  CorporateActionId,
  CorporateActionKind,
  InstrumentClass,
  InstrumentId,
  Market,
  PartialMissingEntry,
  PriceFetchId,
  PricePointRecord,
  RunId,
  RunState,
  RunTriggerKind,
} from "./types.js";

const USD_CURRENCY = "USD" as Currency;
const ZERO_DECIMAL = "0" as Decimal;
const ONE_DECIMAL = "1" as Decimal;
const REPEATING_DECIMAL_SCALE = 28;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const POSITIVE_INT_KEY_RE = /^[1-9]\d*$/;

const INCOMPLETE_GAP_KINDS = new Set<Gap["kind"]>([
  "source-failed",
  "never-captured",
  "source-partial",
  "missing-price",
  "missing-fx",
  "unbound-alias",
  "stale-price",
  "capture-old",
  "missed-slot",
  "source-old",
  "price-fetch-failed",
]);

export type ViewMode = "day" | "now";

export type ViewPolicy = {
  readonly staleRule: "market-calendar";
  readonly manualMaxAgeDays: number;
  readonly captureMaxAgeHours: number;
  readonly hidden: readonly AccountId[];
  readonly display: Currency;
  readonly dayTz: string;
  /**
   * Lower rank value has higher priority when multiple connectors report a price or corporate action
   * at the same timestamp/date. Connectors absent from this map lose to ranked connectors and break ties deterministically.
   * Frozen into `ViewKey.policy` so V4 bitemporal replay is completely self-contained.
   */
  readonly connectorCapabilityRank?: Readonly<Record<string, number>>;
};

export type ViewKey = {
  readonly cutoff: Instant;
  readonly knownAt: Instant | null;
  readonly mode?: ViewMode;
  readonly slot?: string | null;
  readonly policy: ViewPolicy;
};

export type ResolvedViewKey = {
  readonly cutoff: Instant;
  readonly knownAt: Instant | null;
  readonly mode: ViewMode;
  readonly slot: string | null;
  readonly viewLocalDate: string;
  readonly policy: ViewPolicy & { readonly connectorCapabilityRank: Readonly<Record<string, number>> };
};

export type CorporateActionAdjustment = {
  readonly corporateActionId: CorporateActionId;
  readonly effectiveDate: string;
  readonly kind: CorporateActionKind;
  readonly ratioNum: Decimal;
  readonly ratioDen: Decimal;
  readonly label: "按拆股调整";
};

export type KnownCorporateAction = {
  readonly corporateActionId: CorporateActionId;
  readonly instrumentId: InstrumentId;
  readonly effectiveDate: string;
  readonly kind: CorporateActionKind;
  readonly ratioNum: Decimal;
  readonly ratioDen: Decimal;
};

export type ValuationSource = "reported" | "market";

export type PositionValuationDetail =
  | {
      readonly kind: "quoted";
      readonly valuationSource: "market";
      readonly price: PricePointRecord | "cash-par";
      readonly localValue: Money;
      readonly fx: PricePointRecord | "base";
      readonly usd: Usd;
      readonly display: Money | null;
      readonly stale: boolean;
      readonly priceRebasedForCorporateAction: boolean;
    }
  | {
      readonly kind: "reported";
      readonly valuationSource: "reported";
      readonly localValue: Money;
      readonly asOf: Instant;
      readonly sourceAsOf: Instant;
      readonly fx: PricePointRecord | "base";
      readonly usd: Usd;
      readonly display: Money | null;
      readonly stale: boolean;
    }
  | {
      readonly kind: "unpriced";
      readonly valuationSource: ValuationSource | null;
      readonly why: "no-price" | "no-fx" | "unbound-alias";
      readonly localValue?: Money | null;
      readonly localUnitPrice?: Money | null;
    };

export type PositionValuation = {
  readonly accountId: AccountId;
  readonly captureId: CaptureId;
  readonly lineNo: number;
  readonly aliasId: AliasId;
  readonly bucket: string;
  readonly instrumentId: InstrumentId | null;
  readonly instrumentClass: InstrumentClass | null;
  readonly symbol: string | null;
  readonly market: Market | null;
  readonly currency: Currency | null;
  readonly rawQty: Decimal;
  readonly qty: Decimal;
  readonly corporateActionAdjustments: readonly CorporateActionAdjustment[];
  readonly priceRebasedForCorporateAction: boolean;
  readonly catchUp: boolean;
  readonly captureAsOf: Instant;
  readonly captureRecordedAt: Instant;
  readonly sourceAsOf: Instant | null;
  readonly carriedForwardFromCaptureId: CaptureId | null;
  readonly valuationSource: ValuationSource | null;
  readonly valuation: PositionValuationDetail;
  readonly usd: Usd | null;
  readonly display: Money | null;
};

export type HoldingSummary = {
  readonly instrumentId: InstrumentId | null;
  readonly instrumentClass: InstrumentClass | null;
  readonly symbol: string | null;
  readonly market: Market | null;
  readonly currency: Currency | null;
  readonly name: string | null;
  readonly rawQty: Decimal;
  readonly qty: Decimal;
  readonly usd: Usd | null;
  readonly display: Money | null;
  readonly incomplete: boolean;
  readonly accounts: readonly AccountId[];
  readonly corporateActionAdjustments: readonly CorporateActionAdjustment[];
  readonly lines: readonly PositionValuation[];
};

export type AccountHoldingsStatus = "ok" | "partial" | "carried-forward" | "failed-no-history" | "never-captured";

export type AccountHoldingsSummary = {
  readonly accountId: AccountId;
  readonly label: string;
  readonly source: AccountSource;
  readonly status: AccountHoldingsStatus;
  readonly captureId: CaptureId | null;
  readonly latestAttemptCaptureId: CaptureId | null;
  readonly captureAsOf: Instant | null;
  readonly captureRecordedAt: Instant | null;
  readonly sourceAsOf: Instant | null;
  readonly slot: string | null;
  readonly catchUp: boolean;
  readonly positionCount: number;
  readonly usd: Usd;
  readonly display: Money | null;
  readonly incomplete: boolean;
};

export type Gap =
  | {
      readonly kind: "never-captured";
      readonly accountId: AccountId;
    }
  | {
      readonly kind: "source-failed";
      readonly accountId: AccountId;
      readonly captureId: CaptureId;
      readonly error: SafeError;
      readonly carriedForwardCaptureId: CaptureId | null;
    }
  | {
      readonly kind: "source-partial";
      readonly accountId: AccountId;
      readonly captureId: CaptureId;
      readonly bucket: string;
      readonly error: SafeError;
      readonly carriedForwardCaptureId: CaptureId | null;
    }
  | {
      readonly kind: "missed-slot";
      readonly accountId: AccountId;
      readonly slot: string;
      readonly runId: RunId | null;
      readonly reason: "run-missed" | "run-failed" | "capture-failed" | "no-run" | "missing-account-capture";
    }
  | {
      readonly kind: "capture-old";
      readonly accountId: AccountId;
      readonly captureId: CaptureId;
      readonly sourceKind: "manual" | "connector";
      readonly lastAsOf: Instant;
      readonly maxAgeHours: number;
    }
  | {
      readonly kind: "unbound-alias";
      readonly accountId: AccountId;
      readonly captureId: CaptureId;
      readonly lineNo: number;
      readonly aliasId: AliasId;
    }
  | {
      readonly kind: "source-old";
      readonly accountId: AccountId;
      readonly captureId: CaptureId;
      readonly lineNo: number;
      readonly instrumentId: InstrumentId | null;
      readonly market: Market;
      readonly captureAsOf: Instant;
      readonly sourceAsOf: Instant | null;
    }
  | {
      readonly kind: "missing-price";
      readonly accountId: AccountId;
      readonly captureId: CaptureId;
      readonly lineNo: number;
      readonly instrumentId: InstrumentId;
    }
  | {
      readonly kind: "stale-price";
      readonly instrumentId: InstrumentId;
      readonly market: Market;
      readonly lastAsOf: Instant;
    }
  | {
      readonly kind: "price-fetch-failed";
      readonly instrumentId: InstrumentId;
      readonly priceFetchId: PriceFetchId;
      readonly at: Instant;
      readonly error: SafeError;
    }
  | {
      readonly kind: "missing-fx";
      readonly currency: Currency;
      readonly instrumentId: InstrumentId | null;
      readonly reason: "position-to-usd" | "cash-to-usd" | "usd-to-display";
    }
  | {
      readonly kind: "suspected-corporate-action";
      readonly instrumentId: InstrumentId;
      readonly previousAsOf: Instant;
      readonly nextAsOf: Instant;
      readonly previousPrice: Money;
      readonly nextPrice: Money;
      readonly suspectedRatio: readonly [number, number];
    };

export type HoldingsTotal = {
  readonly usd: Usd;
  readonly display: Money | null;
  readonly displayFx: PricePointRecord | "base" | null;
  readonly incomplete: boolean;
  readonly hasGaps: boolean;
};

export type HoldingsView = {
  readonly key: ResolvedViewKey;
  readonly accounts: readonly AccountHoldingsSummary[];
  readonly positions: readonly PositionValuation[];
  readonly holdings: readonly HoldingSummary[];
  readonly gaps: readonly Gap[];
  readonly incomplete: boolean;
  readonly total: HoldingsTotal;
  readonly knownCorporateActions?: readonly KnownCorporateAction[];
};

type AccountRow = {
  readonly id: number;
  readonly source_kind: "connector" | "manual";
  readonly connector_id: number | null;
  readonly external_key: string | null;
  readonly label: string;
  readonly created_at: Instant;
};

type RunRow = {
  readonly id: number;
  readonly schedule_id: string | null;
  readonly slot: string | null;
  readonly attempt: number;
  readonly trigger_kind: RunTriggerKind;
  readonly state: RunState;
  readonly started_at: Instant;
  readonly ended_at: Instant | null;
};

type CaptureRow = {
  readonly id: number;
  readonly account_id: number;
  readonly as_of: Instant;
  readonly recorded_at: Instant;
  readonly slot: string | null;
  readonly source_as_of: Instant | null;
  readonly origin_kind: "run" | "import" | "correction";
  readonly run_id: number | null;
  readonly supersedes: number | null;
  readonly status: "ok" | "partial" | "failed";
  readonly missing_json: string | null;
  readonly error_json: string | null;
};

type FoldedCapture = {
  readonly id: CaptureId;
  readonly accountId: AccountId;
  readonly asOf: Instant;
  readonly recordedAt: Instant;
  readonly effectiveSlot: string | null;
  readonly effectiveRunId: RunId | null;
  readonly sourceAsOf: Instant | null;
  readonly status: "ok" | "partial" | "failed";
  readonly missing: readonly PartialMissingEntry[];
  readonly error: SafeError | null;
};

type PositionLineRow = {
  readonly capture_id: number;
  readonly line_no: number;
  readonly alias_id: number;
  readonly bucket: string;
  readonly qty: Decimal;
  readonly rep_price_amount: Decimal | null;
  readonly rep_price_ccy: Currency | null;
  readonly rep_value_amount: Decimal | null;
  readonly rep_value_ccy: Currency | null;
};

type AliasBindingRow = {
  readonly alias_id: number;
  readonly recorded_at: Instant;
  readonly instrument_id: number | null;
  readonly by_kind: "user" | "connector";
};

type InstrumentRow = {
  readonly id: number;
  readonly class: InstrumentClass;
  readonly symbol: string;
  readonly venue: string;
  readonly market: Market;
  readonly currency: Currency;
  readonly name: string;
};

type CorporateActionRow = {
  readonly id: number;
  readonly instrument_id: number;
  readonly effective_date: string;
  readonly recorded_at: Instant;
  readonly kind: CorporateActionKind;
  readonly ratio_num: Decimal;
  readonly ratio_den: Decimal;
  readonly connector_id: number;
};

type PricePointRow = {
  readonly instrument_id: number;
  readonly as_of: Instant;
  readonly connector_id: number;
  readonly recorded_at: Instant;
  readonly price_amount: Decimal;
  readonly price_ccy: Currency;
};

type SuspectedJumpCandidate = {
  readonly prev: PricePointRow;
  readonly next: PricePointRow;
  readonly ratio: readonly [number, number];
  readonly direction: "split" | "reverse-split";
};

type CachedInstrumentPriceSeries = {
  readonly raw: readonly PricePointRow[];
  readonly collapsed: readonly PricePointRow[];
  readonly jumpCandidates: readonly SuspectedJumpCandidate[];
};

type PriceSeriesBucket = {
  readonly byInstrument: Map<InstrumentId, CachedInstrumentPriceSeries>;
};

type LedgerSnapshotCache = {
  readonly anchorStmt: ReturnType<DatabaseSync["prepare"]>;
  readonly dataVersion: number;
  readonly schemaVersion: number;
  readonly totalChanges: number;
  hasAnySupersedes: boolean | null;
  readonly priceBuckets: Map<string, PriceSeriesBucket>;
};

const MAX_PRICE_BUCKETS_PER_DB = 8;
const snapshotCacheByDb = new WeakMap<DatabaseSync, LedgerSnapshotCache>();

function readDbVersionStamp(db: DatabaseSync): {
  readonly dataVersion: number;
  readonly schemaVersion: number;
  readonly totalChanges: number;
} {
  const dvRow = db.prepare("PRAGMA data_version").get() as Record<string, unknown> | undefined;
  const svRow = db.prepare("PRAGMA schema_version").get() as Record<string, unknown> | undefined;
  const tcRow = db.prepare("SELECT total_changes() AS tc").get() as { tc?: number } | undefined;
  const dv = dvRow ? Number(Object.values(dvRow)[0]) : 0;
  const sv = svRow ? Number(Object.values(svRow)[0]) : 0;
  const tc = typeof tcRow?.tc === "number" ? tcRow.tc : 0;
  return { dataVersion: dv, schemaVersion: sv, totalChanges: tc };
}

function isAnchorAlive(anchorStmt: ReturnType<DatabaseSync["prepare"]>): boolean {
  try {
    anchorStmt.get();
    return true;
  } catch {
    return false;
  }
}

function isDatabaseInTransaction(db: DatabaseSync): boolean {
  const txFlag = (db as unknown as { readonly isTransaction?: unknown }).isTransaction;
  return txFlag === true;
}

function createEphemeralSnapshotCache(db: DatabaseSync): LedgerSnapshotCache {
  return {
    anchorStmt: db.prepare("SELECT 1"),
    dataVersion: -1,
    schemaVersion: -1,
    totalChanges: -1,
    hasAnySupersedes: null,
    priceBuckets: new Map(),
  };
}

function getLedgerSnapshotCache(db: DatabaseSync): LedgerSnapshotCache {
  // Never read from or populate the cross-call snapshot cache while inside an active transaction
  // (including BEGIN and SAVEPOINT) so uncommitted writes rolled back later can never pollute the cache.
  if (isDatabaseInTransaction(db)) {
    return createEphemeralSnapshotCache(db);
  }

  const stamp = readDbVersionStamp(db);
  const existing = snapshotCacheByDb.get(db);
  if (
    existing &&
    isAnchorAlive(existing.anchorStmt) &&
    existing.dataVersion === stamp.dataVersion &&
    existing.schemaVersion === stamp.schemaVersion &&
    existing.totalChanges === stamp.totalChanges
  ) {
    return existing;
  }
  const fresh: LedgerSnapshotCache = {
    anchorStmt: db.prepare("SELECT 1"),
    dataVersion: stamp.dataVersion,
    schemaVersion: stamp.schemaVersion,
    totalChanges: stamp.totalChanges,
    hasAnySupersedes: null,
    priceBuckets: new Map(),
  };
  snapshotCacheByDb.set(db, fresh);
  return fresh;
}

function getOrCreatePriceBucket(cache: LedgerSnapshotCache, bucketKey: string): PriceSeriesBucket {
  const existing = cache.priceBuckets.get(bucketKey);
  if (existing) {
    // Refresh LRU order
    cache.priceBuckets.delete(bucketKey);
    cache.priceBuckets.set(bucketKey, existing);
    return existing;
  }
  if (cache.priceBuckets.size >= MAX_PRICE_BUCKETS_PER_DB) {
    const oldestKey = cache.priceBuckets.keys().next().value;
    if (oldestKey !== undefined) {
      cache.priceBuckets.delete(oldestKey);
    }
  }
  const fresh: PriceSeriesBucket = { byInstrument: new Map() };
  cache.priceBuckets.set(bucketKey, fresh);
  return fresh;
}

function toPricePointRecord(row: PricePointRow): PricePointRecord {
  return {
    instrumentId: row.instrument_id,
    asOf: row.as_of,
    connectorId: row.connector_id,
    recordedAt: row.recorded_at,
    price: { amount: row.price_amount, currency: row.price_ccy },
  };
}

/**
 * Collapses PK-ordered (`as_of ASC, connector_id ASC, recorded_at ASC`) `price_point` rows
 * for one instrument in a single linear pass with zero Map/sort/wrapper allocations.
 * 1) For identical `(as_of, connector_id)`, takes the last row (highest `recorded_at <= knownAt`).
 * 2) For identical `as_of` across connectors, picks lowest `connectorCapabilityRank`, breaking ties by `connector_id ASC`.
 */
function collapseInstrumentPriceRowsAsc(
  raw: readonly PricePointRow[],
  rankConfig: Readonly<Record<string, number>>,
): PricePointRow[] {
  if (raw.length === 0) return [];

  const collapsed: PricePointRow[] = [];
  let curAsOf: Instant | null = null;
  let curConnId = -1;
  let curConnLatest: PricePointRow | null = null;
  let bestForAsOf: PricePointRow | null = null;
  let bestRank = Number.POSITIVE_INFINITY;

  const flushConnector = (): void => {
    if (curConnLatest === null) return;
    const rank = getConnectorRank(curConnLatest.connector_id, rankConfig);
    if (bestForAsOf === null || rank < bestRank || (rank === bestRank && curConnLatest.connector_id < bestForAsOf.connector_id)) {
      bestForAsOf = curConnLatest;
      bestRank = rank;
    }
    curConnLatest = null;
  };

  for (let i = 0; i < raw.length; i += 1) {
    const row = raw[i];
    if (!row) continue;

    if (row.as_of !== curAsOf) {
      flushConnector();
      if (bestForAsOf !== null) {
        collapsed.push(bestForAsOf);
      }
      curAsOf = row.as_of;
      curConnId = row.connector_id;
      curConnLatest = row;
      bestForAsOf = null;
      bestRank = Number.POSITIVE_INFINITY;
      continue;
    }

    if (row.connector_id !== curConnId) {
      flushConnector();
      curConnId = row.connector_id;
      curConnLatest = row;
      continue;
    }

    // Same (as_of, connector_id): rows are ordered recorded_at ASC, so overwrite with newer recorded_at.
    curConnLatest = row;
  }

  flushConnector();
  if (bestForAsOf !== null) {
    collapsed.push(bestForAsOf);
  }
  return collapsed;
}

/**
 * Binary-searches `collapsed` (sorted by `as_of ASC`) for the last row with `as_of <= cutoff`.
 */
function findLatestPriceRowAtOrBefore(collapsed: readonly PricePointRow[], cutoff: Instant): PricePointRow | null {
  let lo = 0;
  let hi = collapsed.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const row = collapsed[mid];
    if (row && row.as_of <= cutoff) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans >= 0 ? (collapsed[ans] ?? null) : null;
}

function precomputeJumpCandidates(collapsed: readonly PricePointRow[]): SuspectedJumpCandidate[] {
  if (collapsed.length < 2) return [];
  const candidates: SuspectedJumpCandidate[] = [];
  for (let i = 1; i < collapsed.length; i += 1) {
    const prev = collapsed[i - 1];
    const next = collapsed[i];
    if (!prev || !next) continue;
    const jump = detectSimpleFractionPriceJump(prev.price_amount, next.price_amount);
    if (jump) {
      candidates.push({
        prev,
        next,
        ratio: jump.ratio,
        direction: jump.direction,
      });
    }
  }
  return candidates;
}

type PriceFetchRow = {
  readonly id: number;
  readonly connector_id: number;
  readonly at: Instant;
  readonly recorded_at: Instant | null;
  readonly status: "ok" | "failed";
  readonly error_json: string | null;
  readonly wanted_json: string | null;
  readonly got_instruments_json: string | null;
};

type EffectiveLineItem = {
  readonly accountId: AccountId;
  readonly accountSourceKind: "manual" | "connector";
  readonly lineCapture: FoldedCapture;
  readonly carriedForwardFromCaptureId: CaptureId | null;
  readonly catchUp: boolean;
  readonly line: PositionLineRow;
};

type BigRational = {
  readonly num: bigint;
  readonly den: bigint;
};

const ONE_RATIONAL: BigRational = { num: 1n, den: 1n };

function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = absBigInt(a);
  let y = absBigInt(b);
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function normalizeRational(num: bigint, den: bigint): BigRational {
  if (den === 0n) {
    throw new LedgerValidationError("Division by zero in rational computation", "DIVISION_BY_ZERO");
  }
  if (num === 0n) {
    return { num: 0n, den: 1n };
  }
  let n = num;
  let d = den;
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const g = gcdBigInt(n, d);
  return { num: n / g, den: d / g };
}

function decimalToRational(value: Decimal): BigRational {
  const s = value.trim();
  const negative = s.startsWith("-");
  const unsigned = negative || s.startsWith("+") ? s.slice(1) : s;
  const dotIdx = unsigned.indexOf(".");
  if (dotIdx === -1) {
    const num = BigInt(unsigned);
    return { num: negative ? -num : num, den: 1n };
  }
  const intPart = unsigned.slice(0, dotIdx);
  const fracPart = unsigned.slice(dotIdx + 1);
  const digits = BigInt(intPart + fracPart);
  const den = 10n ** BigInt(fracPart.length);
  return normalizeRational(negative ? -digits : digits, den);
}

const ZERO_RATIONAL: BigRational = { num: 0n, den: 1n };

function addRational(a: BigRational, b: BigRational): BigRational {
  if (a.num === 0n) return b;
  if (b.num === 0n) return a;
  return normalizeRational(a.num * b.den + b.num * a.den, a.den * b.den);
}

function sumRationals(values: readonly BigRational[]): BigRational {
  let acc = ZERO_RATIONAL;
  for (const v of values) {
    acc = addRational(acc, v);
  }
  return acc;
}

function mulRational(a: BigRational, b: BigRational): BigRational {
  return normalizeRational(a.num * b.num, a.den * b.den);
}

function divRational(a: BigRational, b: BigRational): BigRational {
  if (b.num === 0n) {
    throw new LedgerValidationError("Division by zero in rational computation", "DIVISION_BY_ZERO");
  }
  return normalizeRational(a.num * b.den, a.den * b.num);
}

function formatScaledBigInt(scaled: bigint, scale: number): Decimal {
  if (scaled === 0n) return ZERO_DECIMAL;
  const negative = scaled < 0n;
  const digits = (negative ? -scaled : scaled).toString();
  if (scale === 0) {
    return `${negative ? "-" : ""}${digits}` as Decimal;
  }
  const padded = digits.padStart(scale + 1, "0");
  const intPart = padded.slice(0, padded.length - scale);
  let fracPart = padded.slice(padded.length - scale);
  while (fracPart.endsWith("0")) {
    fracPart = fracPart.slice(0, -1);
  }
  const body = fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
  return `${negative ? "-" : ""}${body}` as Decimal;
}

/**
 * Converts a reduced `BigRational` to canonical `Decimal`.
 * If the reduced denominator has only prime factors 2 and 5, outputs the exact terminating decimal
 * with zero truncation (even below 10^-18). Only true repeating decimals are rounded half-even
 * at `repeatingScale` (default 28) decimal places.
 */
function rationalToDecimal(value: BigRational, repeatingScale = REPEATING_DECIMAL_SCALE): Decimal {
  const r = normalizeRational(value.num, value.den);
  if (r.num === 0n) return ZERO_DECIMAL;

  let remDen = r.den;
  let pow2 = 0;
  let pow5 = 0;
  while (remDen % 2n === 0n) {
    remDen /= 2n;
    pow2 += 1;
  }
  while (remDen % 5n === 0n) {
    remDen /= 5n;
    pow5 += 1;
  }

  if (remDen === 1n) {
    const scale = Math.max(pow2, pow5);
    let scaledNum = r.num;
    if (pow2 < scale) {
      scaledNum *= 2n ** BigInt(scale - pow2);
    }
    if (pow5 < scale) {
      scaledNum *= 5n ** BigInt(scale - pow5);
    }
    return formatScaledBigInt(scaledNum, scale);
  }

  // True repeating decimal: half-even round at `repeatingScale`
  const negative = r.num < 0n;
  const absNum = negative ? -r.num : r.num;
  const factor = 10n ** BigInt(repeatingScale);
  const scaledDividend = absNum * factor;
  let q = scaledDividend / r.den;
  const rem = scaledDividend % r.den;
  const twiceRem = rem * 2n;
  if (twiceRem > r.den || (twiceRem === r.den && q % 2n === 1n)) {
    q += 1n;
  }
  return formatScaledBigInt(negative ? -q : q, repeatingScale);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertDatabaseLike(db: unknown): asserts db is DatabaseSync {
  if (typeof db !== "object" || db === null || typeof (db as { prepare?: unknown }).prepare !== "function") {
    throw new LedgerValidationError("db must be a valid DatabaseSync instance", "INVALID_DATABASE", "db");
  }
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareCapturesDesc(a: FoldedCapture, b: FoldedCapture): number {
  const asOfDiff = compareStrings(b.asOf, a.asOf);
  if (asOfDiff !== 0) return asOfDiff;
  const recDiff = compareStrings(b.recordedAt, a.recordedAt);
  if (recDiff !== 0) return recDiff;
  return b.id - a.id;
}

function getConnectorRank(connectorId: number, rankConfig: Readonly<Record<string, number>>): number {
  const value = rankConfig[String(connectorId)];
  return typeof value === "number" && Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
}

function parseSafeErrorJson(json: string | null): SafeError {
  if (!json) return { code: "unknown-error", message: "" };
  try {
    const parsed = JSON.parse(json) as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof parsed === "object" && parsed !== null) {
      return {
        code: typeof parsed.code === "string" ? parsed.code : "unknown-error",
        message: typeof parsed.message === "string" ? parsed.message : "",
      };
    }
  } catch {
    // fall through
  }
  return { code: "unknown-error", message: "" };
}

function parseMissingJson(json: string | null): PartialMissingEntry[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    const dedup = new Map<string, PartialMissingEntry>();
    for (const item of parsed) {
      if (typeof item === "object" && item !== null && "bucket" in item && typeof item.bucket === "string") {
        if (dedup.has(item.bucket)) continue;
        const rawErr = "error" in item ? item.error : null;
        const safeErr: SafeError =
          typeof rawErr === "object" && rawErr !== null && "code" in rawErr && "message" in rawErr
            ? {
                code: typeof rawErr.code === "string" ? rawErr.code : "unknown-error",
                message: typeof rawErr.message === "string" ? rawErr.message : "",
              }
            : { code: "unknown-error", message: "" };
        dedup.set(item.bucket, { bucket: item.bucket, error: safeErr });
      }
    }
    return Array.from(dedup.values()).sort((a, b) => compareStrings(a.bucket, b.bucket));
  } catch {
    return [];
  }
}

function parseInstrumentIdArrayJson(json: string | null): InstrumentId[] | null {
  if (json === null) return null;
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1);
  } catch {
    return null;
  }
}

function normalizeConnectorCapabilityRank(raw: unknown): Readonly<Record<string, number>> {
  if (raw === undefined) {
    return {};
  }
  if (!isPlainRecord(raw)) {
    throw new LedgerValidationError(
      "viewKey.policy.connectorCapabilityRank must be a plain object mapping connector IDs to finite numbers",
      "INVALID_CONNECTOR_RANK",
      "viewKey.policy.connectorCapabilityRank",
    );
  }
  const normalized: Record<string, number> = {};
  const keys = Object.keys(raw).sort((a, b) => {
    const numA = Number(a);
    const numB = Number(b);
    if (Number.isSafeInteger(numA) && Number.isSafeInteger(numB) && numA !== numB) {
      return numA - numB;
    }
    return compareStrings(a, b);
  });
  for (const k of keys) {
    if (!POSITIVE_INT_KEY_RE.test(k) || !Number.isSafeInteger(Number(k))) {
      throw new LedgerValidationError(
        `viewKey.policy.connectorCapabilityRank key must be a positive safe integer string, got '${k}'`,
        "INVALID_CONNECTOR_RANK",
        `viewKey.policy.connectorCapabilityRank.${k}`,
      );
    }
    const val = raw[k];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new LedgerValidationError(
        `viewKey.policy.connectorCapabilityRank['${k}'] must be a finite number, got '${String(val)}'`,
        "INVALID_CONNECTOR_RANK",
        `viewKey.policy.connectorCapabilityRank.${k}`,
      );
    }
    normalized[k] = val;
  }
  return normalized;
}

function validateAndResolveViewKey(viewKey: ViewKey): ResolvedViewKey {
  if (!isPlainRecord(viewKey)) {
    throw new LedgerValidationError("viewKey must be a plain object", "INVALID_VIEW_KEY", "viewKey");
  }

  if (typeof viewKey.cutoff !== "string") {
    throw new LedgerValidationError(
      `viewKey.cutoff must be a valid Instant string, got '${String(viewKey.cutoff)}'`,
      "INVALID_INSTANT",
      "viewKey.cutoff",
    );
  }
  const cutoffParsed = parseInstant(viewKey.cutoff);
  if (!cutoffParsed.ok) {
    throw new LedgerValidationError(
      `viewKey.cutoff must be a valid Instant, got '${String(viewKey.cutoff)}'`,
      "INVALID_INSTANT",
      "viewKey.cutoff",
    );
  }

  let knownAt: Instant | null = null;
  if (viewKey.knownAt !== null) {
    if (typeof viewKey.knownAt !== "string") {
      throw new LedgerValidationError(
        `viewKey.knownAt must be a valid Instant string or null, got '${String(viewKey.knownAt)}'`,
        "INVALID_INSTANT",
        "viewKey.knownAt",
      );
    }
    const knownAtParsed = parseInstant(viewKey.knownAt);
    if (!knownAtParsed.ok) {
      throw new LedgerValidationError(
        `viewKey.knownAt must be a valid Instant or null, got '${String(viewKey.knownAt)}'`,
        "INVALID_INSTANT",
        "viewKey.knownAt",
      );
    }
    knownAt = knownAtParsed.value;
  }

  if (viewKey.mode !== undefined && viewKey.mode !== "day" && viewKey.mode !== "now") {
    throw new LedgerValidationError(
      `viewKey.mode must be 'day' or 'now', got '${String(viewKey.mode)}'`,
      "INVALID_MODE",
      "viewKey.mode",
    );
  }

  if (viewKey.slot !== undefined && viewKey.slot !== null && typeof viewKey.slot !== "string") {
    throw new LedgerValidationError(
      `viewKey.slot must be a YYYY-MM-DD string, null, or omitted, got '${String(viewKey.slot)}'`,
      "INVALID_SLOT",
      "viewKey.slot",
    );
  }

  const rawPolicy: unknown = viewKey.policy;
  if (!isPlainRecord(rawPolicy)) {
    throw new LedgerValidationError("viewKey.policy must be a plain object", "INVALID_POLICY", "viewKey.policy");
  }
  const policy = rawPolicy as ViewPolicy;

  if (policy.staleRule !== "market-calendar") {
    throw new LedgerValidationError(
      `viewKey.policy.staleRule must be 'market-calendar', got '${String(policy.staleRule)}'`,
      "INVALID_STALE_RULE",
      "viewKey.policy.staleRule",
    );
  }
  if (typeof policy.manualMaxAgeDays !== "number" || !Number.isFinite(policy.manualMaxAgeDays) || policy.manualMaxAgeDays < 0) {
    throw new LedgerValidationError(
      `viewKey.policy.manualMaxAgeDays must be a non-negative finite number, got '${String(policy.manualMaxAgeDays)}'`,
      "INVALID_THRESHOLD",
      "viewKey.policy.manualMaxAgeDays",
    );
  }
  if (
    typeof policy.captureMaxAgeHours !== "number" ||
    !Number.isFinite(policy.captureMaxAgeHours) ||
    policy.captureMaxAgeHours < 0
  ) {
    throw new LedgerValidationError(
      `viewKey.policy.captureMaxAgeHours must be a non-negative finite number, got '${String(policy.captureMaxAgeHours)}'`,
      "INVALID_THRESHOLD",
      "viewKey.policy.captureMaxAgeHours",
    );
  }
  if (typeof policy.display !== "string") {
    throw new LedgerValidationError(
      `viewKey.policy.display must be a valid Currency string, got '${String(policy.display)}'`,
      "INVALID_CURRENCY",
      "viewKey.policy.display",
    );
  }
  const displayParsed = parseCurrency(policy.display);
  if (!displayParsed.ok) {
    throw new LedgerValidationError(
      `viewKey.policy.display must be a valid Currency, got '${String(policy.display)}'`,
      "INVALID_CURRENCY",
      "viewKey.policy.display",
    );
  }

  let validDayTz: string;
  try {
    validDayTz = assertValidTimeZone(policy.dayTz, "viewKey.policy.dayTz");
  } catch (err) {
    if (err instanceof CalendarValidationError) {
      throw new LedgerValidationError(err.message, "INVALID_TIMEZONE", "viewKey.policy.dayTz");
    }
    throw err;
  }

  if (!Array.isArray(policy.hidden)) {
    throw new LedgerValidationError(
      "viewKey.policy.hidden must be an array of positive safe integer AccountIds",
      "INVALID_HIDDEN",
      "viewKey.policy.hidden",
    );
  }
  const hiddenSet = new Set<AccountId>();
  for (let i = 0; i < policy.hidden.length; i += 1) {
    const id = policy.hidden[i];
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
      throw new LedgerValidationError(
        `viewKey.policy.hidden[${i}] must be a positive safe integer AccountId, got '${String(id)}'`,
        "INVALID_HIDDEN",
        `viewKey.policy.hidden[${i}]`,
      );
    }
    hiddenSet.add(id);
  }
  const hiddenNormalized = Array.from(hiddenSet).sort((a, b) => a - b);

  const normalizedRank = normalizeConnectorCapabilityRank(policy.connectorCapabilityRank);

  const cutoffLocalDate = instantToLocalDate(cutoffParsed.value, validDayTz);

  let mode: ViewMode;
  let slot: string | null;
  if (viewKey.mode === "now") {
    if (viewKey.slot != null) {
      throw new LedgerValidationError(
        "viewKey.slot must be null or omitted when viewKey.mode is 'now'",
        "INVALID_SLOT",
        "viewKey.slot",
      );
    }
    mode = "now";
    slot = null;
  } else if (viewKey.mode === "day") {
    mode = "day";
    slot = viewKey.slot ?? cutoffLocalDate;
    try {
      parseCalendarDate(slot, "viewKey.slot");
    } catch (err) {
      if (err instanceof CalendarValidationError) {
        throw new LedgerValidationError(err.message, "INVALID_SLOT", "viewKey.slot");
      }
      throw err;
    }
  } else if (viewKey.slot === null) {
    mode = "now";
    slot = null;
  } else if (typeof viewKey.slot === "string") {
    mode = "day";
    slot = viewKey.slot;
    try {
      parseCalendarDate(slot, "viewKey.slot");
    } catch (err) {
      if (err instanceof CalendarValidationError) {
        throw new LedgerValidationError(err.message, "INVALID_SLOT", "viewKey.slot");
      }
      throw err;
    }
  } else {
    mode = "day";
    slot = cutoffLocalDate;
  }

  const viewLocalDate = mode === "day" && slot !== null ? slot : cutoffLocalDate;

  return {
    cutoff: cutoffParsed.value,
    knownAt,
    mode,
    slot,
    viewLocalDate,
    policy: {
      staleRule: "market-calendar",
      manualMaxAgeDays: policy.manualMaxAgeDays,
      captureMaxAgeHours: policy.captureMaxAgeHours,
      hidden: hiddenNormalized,
      display: displayParsed.value,
      dayTz: validDayTz,
      connectorCapabilityRank: normalizedRank,
    },
  };
}

/**
 * Resolves the set of hidden account IDs from append-only `account_flag` as of `knownAt`
 * (or current latest when `knownAt` is `null`). Callers use this helper to snapshot `ViewPolicy.hidden`.
 */
export function resolveHiddenAccountsAt(db: DatabaseSync, knownAt: Instant | null): AccountId[] {
  assertDatabaseLike(db);
  if (knownAt !== null) {
    if (typeof knownAt !== "string") {
      throw new LedgerValidationError(
        `knownAt must be a valid Instant string or null, got '${String(knownAt)}'`,
        "INVALID_INSTANT",
        "knownAt",
      );
    }
    const parsed = parseInstant(knownAt);
    if (!parsed.ok) {
      throw new LedgerValidationError(
        `knownAt must be a valid Instant or null, got '${String(knownAt)}'`,
        "INVALID_INSTANT",
        "knownAt",
      );
    }
  }

  const rows = (
    knownAt !== null
      ? db
          .prepare(
            "SELECT account_id, recorded_at, hidden FROM account_flag WHERE recorded_at <= ? ORDER BY account_id ASC, recorded_at DESC",
          )
          .all(knownAt)
      : db.prepare("SELECT account_id, recorded_at, hidden FROM account_flag ORDER BY account_id ASC, recorded_at DESC").all()
  ) as Array<{ account_id: number; recorded_at: string; hidden: number }>;

  const seen = new Set<number>();
  const hidden: AccountId[] = [];
  for (const row of rows) {
    if (seen.has(row.account_id)) continue;
    seen.add(row.account_id);
    if (row.hidden === 1) {
      hidden.push(row.account_id);
    }
  }
  return hidden.sort((a, b) => a - b);
}

/**
 * Pre-filters `knownAt`-visible captures by fact-time (`cutoff`) and slot eligibility BEFORE folding `supersedes` chains,
 * so a post-`cutoff` correction never collapses and hides an eligible pre-`cutoff` capture.
 */
function foldAccountCaptures(
  rawCaptures: readonly CaptureRow[],
  mode: ViewMode,
  targetSlot: string | null,
  cutoff: Instant,
): FoldedCapture[] {
  let hasSupersedes = false;
  for (const cap of rawCaptures) {
    if (cap.supersedes !== null) {
      hasSupersedes = true;
      break;
    }
  }

  // Fast path: no correction/supersedes chains exist for this account (the common case).
  if (!hasSupersedes) {
    const folded: FoldedCapture[] = [];
    for (const cap of rawCaptures) {
      const effSlot = cap.slot;
      let isEligible = false;
      if (mode === "now") {
        isEligible = cap.as_of <= cutoff;
      } else if (targetSlot !== null) {
        isEligible = effSlot === targetSlot || (cap.as_of <= cutoff && (effSlot === null || effSlot < targetSlot));
      }
      if (!isEligible) continue;
      folded.push({
        id: cap.id,
        accountId: cap.account_id,
        asOf: cap.as_of,
        recordedAt: cap.recorded_at,
        effectiveSlot: effSlot,
        effectiveRunId: cap.run_id,
        sourceAsOf: cap.source_as_of,
        status: cap.status,
        missing: cap.status === "partial" ? parseMissingJson(cap.missing_json) : [],
        error: cap.status === "failed" ? parseSafeErrorJson(cap.error_json) : null,
      });
    }
    return folded.sort(compareCapturesDesc);
  }

  const byId = new Map<number, CaptureRow>();
  for (const cap of rawCaptures) {
    byId.set(cap.id, cap);
  }

  // First derive inherited root slot & runId for every knownAt-visible capture
  const rootMeta = new Map<number, { readonly effectiveSlot: string | null; readonly effectiveRunId: RunId | null }>();
  for (const cap of rawCaptures) {
    if (cap.supersedes === null) {
      rootMeta.set(cap.id, {
        effectiveSlot: cap.slot,
        effectiveRunId: cap.run_id,
      });
      continue;
    }
    let root = cap;
    const visited = new Set<number>([root.id]);
    while (root.supersedes !== null) {
      const parent = byId.get(root.supersedes);
      if (!parent || visited.has(parent.id)) break;
      visited.add(parent.id);
      root = parent;
    }
    rootMeta.set(cap.id, {
      effectiveSlot: cap.slot ?? root.slot,
      effectiveRunId: cap.run_id ?? root.run_id,
    });
  }

  // Filter candidates by fact-time & slot eligibility BEFORE folding supersedes
  const eligible = new Map<number, CaptureRow>();
  for (const cap of rawCaptures) {
    const meta = rootMeta.get(cap.id);
    const effSlot = meta?.effectiveSlot ?? null;
    if (mode === "now") {
      if (cap.as_of <= cutoff) {
        eligible.set(cap.id, cap);
      }
    } else if (targetSlot !== null) {
      if (effSlot === targetSlot) {
        eligible.set(cap.id, cap);
      } else if (cap.as_of <= cutoff && (effSlot === null || effSlot < targetSlot)) {
        eligible.set(cap.id, cap);
      }
    }
  }

  // Fold supersedes strictly within the eligible set (walking through any ineligible intermediate hops)
  const supersededIds = new Set<number>();
  for (const cap of eligible.values()) {
    let cur = cap.supersedes;
    if (cur === null) continue;
    const visited = new Set<number>([cap.id]);
    while (cur !== null && !visited.has(cur)) {
      visited.add(cur);
      if (eligible.has(cur)) {
        supersededIds.add(cur);
      }
      const parent = byId.get(cur);
      cur = parent ? parent.supersedes : null;
    }
  }

  const folded: FoldedCapture[] = [];
  for (const cap of eligible.values()) {
    if (supersededIds.has(cap.id)) continue;
    const meta = rootMeta.get(cap.id);
    folded.push({
      id: cap.id,
      accountId: cap.account_id,
      asOf: cap.as_of,
      recordedAt: cap.recorded_at,
      effectiveSlot: meta?.effectiveSlot ?? null,
      effectiveRunId: meta?.effectiveRunId ?? null,
      sourceAsOf: cap.source_as_of,
      status: cap.status,
      missing: cap.status === "partial" ? parseMissingJson(cap.missing_json) : [],
      error: cap.status === "failed" ? parseSafeErrorJson(cap.error_json) : null,
    });
  }

  return folded.sort(compareCapturesDesc);
}

function gapSortKey(gap: Gap): string {
  switch (gap.kind) {
    case "never-captured":
      return `01|${String(gap.accountId).padStart(10, "0")}`;
    case "source-failed":
      return `02|${String(gap.accountId).padStart(10, "0")}|${String(gap.captureId).padStart(10, "0")}`;
    case "source-partial":
      return `03|${String(gap.accountId).padStart(10, "0")}|${String(gap.captureId).padStart(10, "0")}|${gap.bucket}`;
    case "missed-slot":
      return `04|${String(gap.accountId).padStart(10, "0")}|${gap.slot}|${gap.reason}`;
    case "capture-old":
      return `05|${String(gap.accountId).padStart(10, "0")}|${String(gap.captureId).padStart(10, "0")}`;
    case "unbound-alias":
      return `06|${String(gap.accountId).padStart(10, "0")}|${String(gap.captureId).padStart(10, "0")}|${String(gap.lineNo).padStart(10, "0")}|${String(gap.aliasId).padStart(10, "0")}`;
    case "source-old":
      return `07|${String(gap.accountId).padStart(10, "0")}|${String(gap.captureId).padStart(10, "0")}|${String(gap.lineNo).padStart(10, "0")}`;
    case "missing-price":
      return `08|${String(gap.accountId).padStart(10, "0")}|${String(gap.captureId).padStart(10, "0")}|${String(gap.lineNo).padStart(10, "0")}|${String(gap.instrumentId).padStart(10, "0")}`;
    case "stale-price":
      return `09|${String(gap.instrumentId).padStart(10, "0")}|${gap.lastAsOf}`;
    case "price-fetch-failed":
      return `10|${String(gap.instrumentId).padStart(10, "0")}|${String(gap.priceFetchId).padStart(10, "0")}`;
    case "missing-fx":
      return `11|${gap.currency}|${gap.reason}`;
    case "suspected-corporate-action":
      return `12|${String(gap.instrumentId).padStart(10, "0")}|${gap.previousAsOf}|${gap.nextAsOf}`;
  }
}

function makePlaceholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

/**
 * Pure read-only bitemporal portfolio valuation engine (04 §2, §7, §8 C/J/L/O).
 * Executes only SELECT queries and works identically on both writer and `mode=ro` reader connections.
 */
export function holdingsAt(db: DatabaseSync, viewKey: ViewKey): HoldingsView {
  assertDatabaseLike(db);
  const key = validateAndResolveViewKey(viewKey);
  const { cutoff, knownAt, mode, slot: targetSlot, viewLocalDate, policy } = key;
  const hiddenSet = new Set<AccountId>(policy.hidden);
  const cutoffMs = Date.parse(cutoff);
  const rankConfig = policy.connectorCapabilityRank;
  const snapshotCache = getLedgerSnapshotCache(db);

  // Per-call memoization for timezone formatting & staleness checks (avoids repeated Intl/Date work on shared timestamps)
  const localDateCache = new Map<string, string>();
  const cachedInstantToLocalDate = (instant: Instant, tz: string): string => {
    const cacheKey = `${tz}|${instant}`;
    const hit = localDateCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const computed = instantToLocalDate(instant, tz);
    localDateCache.set(cacheKey, computed);
    return computed;
  };

  const priceStaleCache = new Map<string, boolean>();
  const cachedIsPriceStale = (market: Market, priceAsOf: Instant): boolean => {
    const cacheKey = `${market}|${priceAsOf}`;
    const hit = priceStaleCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const computed = isPriceStale(market, priceAsOf, cutoff);
    priceStaleCache.set(cacheKey, computed);
    return computed;
  };

  const sourceAsOfStaleCache = new Map<string, boolean>();
  const cachedIsSourceAsOfStale = (market: Market, sourceAsOf: Instant | null, captureAsOf: Instant): boolean => {
    if (sourceAsOf === null) return true;
    const cacheKey = `${market}|${sourceAsOf}|${captureAsOf}`;
    const hit = sourceAsOfStaleCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const computed = isSourceAsOfStale(market, sourceAsOf, captureAsOf);
    sourceAsOfStaleCache.set(cacheKey, computed);
    return computed;
  };

  // 1. Visible accounts: created_at <= cutoff OR has a capture as_of <= cutoff (and when knownAt !== null,
  //    account.created_at <= knownAt and any qualifying capture has recorded_at <= knownAt), excluding policy.hidden.
  //    This preserves V4 bitemporal determinism while ensuring newly synced accounts (where created_at can trail
  //    capture.as_of by milliseconds) and backdated screenshot imports are immediately visible on their capture dates.
  const rawAccounts = (
    knownAt !== null
      ? db
          .prepare(
            `SELECT id, source_kind, connector_id, external_key, label, created_at
             FROM account
             WHERE created_at <= ?
               AND (
                 created_at <= ?
                 OR EXISTS (
                   SELECT 1 FROM capture c
                   WHERE c.account_id = account.id AND c.as_of <= ? AND c.recorded_at <= ?
                 )
               )
             ORDER BY id ASC`,
          )
          .all(knownAt, cutoff, cutoff, knownAt)
      : db
          .prepare(
            `SELECT id, source_kind, connector_id, external_key, label, created_at
             FROM account
             WHERE created_at <= ?
                OR EXISTS (
                  SELECT 1 FROM capture c
                  WHERE c.account_id = account.id AND c.as_of <= ?
                )
             ORDER BY id ASC`,
          )
          .all(cutoff, cutoff)
  ) as AccountRow[];
  const visibleAccounts = rawAccounts.filter((acct) => !hiddenSet.has(acct.id));

  // Resolve historical account labels at knownAt via append-only account_label_history
  const resolvedAccountLabels = new Map<AccountId, string>();
  if (visibleAccounts.length > 0) {
    if (knownAt !== null) {
      const acctIds = visibleAccounts.map((a) => a.id);
      const placeholders = makePlaceholders(acctIds.length);
      const labelRows = db
        .prepare(
          `SELECT account_id, recorded_at, label
           FROM account_label_history
           WHERE account_id IN (${placeholders}) AND recorded_at <= ?
           ORDER BY account_id ASC, recorded_at DESC`,
        )
        .all(...acctIds, knownAt) as Array<{ account_id: number; recorded_at: string; label: string }>;
      for (const row of labelRows) {
        if (!resolvedAccountLabels.has(row.account_id)) {
          resolvedAccountLabels.set(row.account_id, row.label);
        }
      }
      // If an account has no history row <= knownAt, fall back to its first-inserted immutable history row (lowest rowid)
      // (never to mutable account.label or ORDER BY recorded_at, so subsequent backdated/future inserts cannot alter a locked ViewKey).
      const missingLabelIds = acctIds.filter((id) => !resolvedAccountLabels.has(id));
      if (missingLabelIds.length > 0) {
        const missingPh = makePlaceholders(missingLabelIds.length);
        const earliestRows = db
          .prepare(
            `SELECT account_id, recorded_at, label
             FROM account_label_history
             WHERE account_id IN (${missingPh})
             ORDER BY account_id ASC, rowid ASC`,
          )
          .all(...missingLabelIds) as Array<{ account_id: number; recorded_at: string; label: string }>;
        for (const row of earliestRows) {
          if (!resolvedAccountLabels.has(row.account_id)) {
            resolvedAccountLabels.set(row.account_id, row.label);
          }
        }
      }
    }
    for (const acct of visibleAccounts) {
      if (!resolvedAccountLabels.has(acct.id)) {
        resolvedAccountLabels.set(acct.id, acct.label);
      }
    }
  }

  // 2. Visible runs (started_at <= knownAt when knownAt is fixed; no exemption for state = 'missed')
  const rawRuns = (
    knownAt !== null
      ? db
          .prepare(
            "SELECT id, schedule_id, slot, attempt, trigger_kind, state, started_at, ended_at FROM run WHERE started_at <= ? ORDER BY id ASC",
          )
          .all(knownAt)
      : db
          .prepare("SELECT id, schedule_id, slot, attempt, trigger_kind, state, started_at, ended_at FROM run ORDER BY id ASC")
          .all()
  ) as RunRow[];

  const runById = new Map<RunId, RunRow>();
  const slotDRuns: RunRow[] = [];
  for (const run of rawRuns) {
    runById.set(run.id, run);
    if (mode === "day" && targetSlot !== null && run.slot === targetSlot && run.trigger_kind !== "manual") {
      slotDRuns.push(run);
    }
  }

  function effectiveRunState(run: RunRow): RunState {
    if (knownAt !== null && run.ended_at !== null && run.ended_at > knownAt) {
      return "running";
    }
    return run.state;
  }

  // Inspect scheduled/catch-up runs for targetSlot (bitemporal)
  let slotDRunOutcome:
    | { readonly kind: "in-progress" }
    | {
        readonly kind: "missed";
        readonly runId: RunId | null;
        readonly reason: "run-missed" | "run-failed" | "no-run" | "missing-account-capture";
        readonly runTimestamp: Instant | null;
      } = {
    kind: "missed",
    runId: null,
    reason: "no-run",
    runTimestamp: null,
  };
  if (mode === "day" && targetSlot !== null && slotDRuns.length > 0) {
    const sortedSlotRuns = [...slotDRuns].sort((a, b) => {
      const startDiff = compareStrings(b.started_at, a.started_at);
      if (startDiff !== 0) return startDiff;
      return b.id - a.id;
    });
    const states = sortedSlotRuns.map((r) => ({
      run: r,
      state: effectiveRunState(r),
      effectiveTime: r.ended_at ?? r.started_at,
    }));
    const unresolvedRuns = states
      .filter((s) => s.state === "missed" || s.state === "failed" || s.state === "abandoned")
      .sort((a, b) => {
        const effDiff = compareStrings(b.effectiveTime, a.effectiveTime);
        if (effDiff !== 0) return effDiff;
        const startDiff = compareStrings(b.run.started_at, a.run.started_at);
        if (startDiff !== 0) return startDiff;
        return b.run.id - a.run.id;
      });
    const latestUnresolved = unresolvedRuns[0];
    const runningRun = states.find((s) => s.state === "running");
    const succeededRun = states.find((s) => s.state === "succeeded");

    if (latestUnresolved) {
      slotDRunOutcome = {
        kind: "missed",
        runId: latestUnresolved.run.id,
        reason: latestUnresolved.state === "missed" ? "run-missed" : "run-failed",
        runTimestamp: latestUnresolved.effectiveTime,
      };
    } else if (runningRun) {
      slotDRunOutcome = { kind: "in-progress" };
    } else if (succeededRun) {
      slotDRunOutcome = {
        kind: "missed",
        runId: succeededRun.run.id,
        reason: "missing-account-capture",
        runTimestamp: succeededRun.effectiveTime,
      };
    } else {
      slotDRunOutcome = { kind: "missed", runId: null, reason: "no-run", runTimestamp: null };
    }
  }

  // 3. Visible captures for visible accounts
  // Fast path: when no capture in the ledger has `supersedes IS NOT NULL`, check the single latest capture per account
  // for `slot = targetSlot` (in 'day' mode) or `as_of <= cutoff` (in 'now' mode). If it is 'ok', we avoid scanning
  // hundreds of historical captures for that account. Any account without a direct 'ok' hit falls back to full loading.
  const capturesByAccount = new Map<AccountId, CaptureRow[]>();
  if (visibleAccounts.length > 0) {
    if (snapshotCache.hasAnySupersedes === null) {
      snapshotCache.hasAnySupersedes =
        db.prepare("SELECT 1 FROM capture WHERE supersedes IS NOT NULL LIMIT 1").get() !== undefined;
    }

    const fallbackAcctIds: AccountId[] = [];
    if (!snapshotCache.hasAnySupersedes) {
      if (mode === "day" && targetSlot !== null) {
        const fastStmt =
          knownAt !== null
            ? db.prepare(
                `SELECT id, account_id, as_of, recorded_at, slot, source_as_of, origin_kind, run_id, supersedes, status, missing_json, error_json
                 FROM capture
                 WHERE account_id = ? AND slot = ? AND recorded_at <= ?
                 ORDER BY as_of DESC, recorded_at DESC, id DESC
                 LIMIT 1`,
              )
            : db.prepare(
                `SELECT id, account_id, as_of, recorded_at, slot, source_as_of, origin_kind, run_id, supersedes, status, missing_json, error_json
                 FROM capture
                 WHERE account_id = ? AND slot = ?
                 ORDER BY as_of DESC, recorded_at DESC, id DESC
                 LIMIT 1`,
              );
        for (const acct of visibleAccounts) {
          const row = (knownAt !== null ? fastStmt.get(acct.id, targetSlot, knownAt) : fastStmt.get(acct.id, targetSlot)) as
            | CaptureRow
            | undefined;
          if (row && row.status === "ok") {
            capturesByAccount.set(acct.id, [row]);
          } else {
            fallbackAcctIds.push(acct.id);
          }
        }
      } else {
        const fastStmt =
          knownAt !== null
            ? db.prepare(
                `SELECT id, account_id, as_of, recorded_at, slot, source_as_of, origin_kind, run_id, supersedes, status, missing_json, error_json
                 FROM capture
                 WHERE account_id = ? AND as_of <= ? AND recorded_at <= ?
                 ORDER BY as_of DESC, recorded_at DESC, id DESC
                 LIMIT 1`,
              )
            : db.prepare(
                `SELECT id, account_id, as_of, recorded_at, slot, source_as_of, origin_kind, run_id, supersedes, status, missing_json, error_json
                 FROM capture
                 WHERE account_id = ? AND as_of <= ?
                 ORDER BY as_of DESC, recorded_at DESC, id DESC
                 LIMIT 1`,
              );
        for (const acct of visibleAccounts) {
          const row = (knownAt !== null ? fastStmt.get(acct.id, cutoff, knownAt) : fastStmt.get(acct.id, cutoff)) as
            | CaptureRow
            | undefined;
          if (row && row.status === "ok") {
            capturesByAccount.set(acct.id, [row]);
          } else {
            fallbackAcctIds.push(acct.id);
          }
        }
      }
    } else {
      for (const acct of visibleAccounts) {
        fallbackAcctIds.push(acct.id);
      }
    }

    if (fallbackAcctIds.length > 0) {
      const placeholders = makePlaceholders(fallbackAcctIds.length);
      const sql =
        knownAt !== null
          ? `SELECT id, account_id, as_of, recorded_at, slot, source_as_of, origin_kind, run_id, supersedes, status, missing_json, error_json
             FROM capture
             WHERE account_id IN (${placeholders}) AND recorded_at <= ?
             ORDER BY id ASC`
          : `SELECT id, account_id, as_of, recorded_at, slot, source_as_of, origin_kind, run_id, supersedes, status, missing_json, error_json
             FROM capture
             WHERE account_id IN (${placeholders})
             ORDER BY id ASC`;
      const rows = (
        knownAt !== null ? db.prepare(sql).all(...fallbackAcctIds, knownAt) : db.prepare(sql).all(...fallbackAcctIds)
      ) as CaptureRow[];

      for (const row of rows) {
        const list = capturesByAccount.get(row.account_id);
        if (list) list.push(row);
        else capturesByAccount.set(row.account_id, [row]);
      }
    }
  }

  // Gaps accumulator + dedup sets
  const gaps: Gap[] = [];
  const emittedStalePrice = new Set<InstrumentId>();
  const emittedPriceFetchFailed = new Set<InstrumentId>();
  const emittedMissingFx = new Set<string>();
  const emittedSuspectedCa = new Set<string>();
  let viewIncomplete = false;

  // 4. First pass: fold eligible captures per account & determine candidate captures whose lines must be loaded
  type PreAccountSelection = {
    readonly account: AccountRow;
    readonly accountSource: AccountSource;
    readonly status: AccountHoldingsStatus;
    readonly dataCapture: FoldedCapture | null;
    readonly latestAttemptCapture: FoldedCapture | null;
    readonly catchUp: boolean;
    readonly olderPartialCandidates: readonly FoldedCapture[];
    readonly accountIncomplete: boolean;
  };

  const preSelections: PreAccountSelection[] = [];
  const captureIdsToLoadLines = new Set<CaptureId>();

  for (const acct of visibleAccounts) {
    const accountSource: AccountSource =
      acct.source_kind === "connector"
        ? {
            kind: "connector",
            connectorId: acct.connector_id as number,
            externalKey: acct.external_key as string,
          }
        : { kind: "manual" };

    const folded = foldAccountCaptures(capturesByAccount.get(acct.id) ?? [], mode, targetSlot, cutoff);
    let dataCapture: FoldedCapture | null = null;
    let latestAttemptCapture: FoldedCapture | null = null;
    let status: AccountHoldingsStatus = "never-captured";
    let accountIncomplete = false;
    let eligibleHistorical: FoldedCapture[];

    if (mode === "day" && targetSlot !== null) {
      const slotDChains = folded.filter((c) => c.effectiveSlot === targetSlot);
      const fallbackPool = folded.filter((c) => c.effectiveSlot !== targetSlot);
      eligibleHistorical = [...slotDChains, ...fallbackPool].sort(compareCapturesDesc);

      const latestSlotD = slotDChains[0] ?? null;
      const latestFallback = fallbackPool[0] ?? null;
      const hasSameDayManualCapture =
        latestFallback !== null &&
        (latestFallback.status === "ok" || latestFallback.status === "partial") &&
        cachedInstantToLocalDate(latestFallback.asOf, policy.dayTz) === targetSlot;

      if (latestSlotD !== null) {
        const manualRecoversFailedSlotD =
          hasSameDayManualCapture &&
          latestFallback !== null &&
          (compareStrings(latestFallback.recordedAt, latestSlotD.recordedAt) > 0 ||
            (latestFallback.recordedAt === latestSlotD.recordedAt && latestFallback.id > latestSlotD.id));
        if (latestSlotD.status === "ok" || latestSlotD.status === "partial") {
          latestAttemptCapture = latestSlotD;
          dataCapture = latestSlotD;
          status = latestSlotD.status;
        } else if (manualRecoversFailedSlotD && latestFallback !== null) {
          // A newer same-day successful manual sync recovers an earlier failed scheduled capture for targetSlot.
          latestAttemptCapture = latestFallback;
          dataCapture = latestFallback;
          status = latestFallback.status;
        } else {
          latestAttemptCapture = latestSlotD;
          // §8-C: Latest slot = D attempt failed -> prefer usable ok/partial within slot = D BEFORE falling back to D-1
          const sameSlotUsable = slotDChains.find((c) => c.status === "ok" || c.status === "partial") ?? null;
          const historicalUsable = fallbackPool.find((c) => c.status === "ok" || c.status === "partial") ?? null;
          const fallbackValid = sameSlotUsable ?? historicalUsable ?? null;

          gaps.push({
            kind: "source-failed",
            accountId: acct.id,
            captureId: latestSlotD.id,
            error: latestSlotD.error ?? { code: "capture-failed", message: "" },
            carriedForwardCaptureId: fallbackValid?.id ?? null,
          });
          accountIncomplete = true;
          viewIncomplete = true;

          if (sameSlotUsable === null) {
            gaps.push({
              kind: "missed-slot",
              accountId: acct.id,
              slot: targetSlot,
              runId: latestSlotD.effectiveRunId,
              reason: "capture-failed",
            });
          }

          if (sameSlotUsable !== null) {
            dataCapture = sameSlotUsable;
            status = sameSlotUsable.status === "partial" ? "partial" : "ok";
          } else if (historicalUsable !== null) {
            dataCapture = historicalUsable;
            status = "carried-forward";
          } else {
            status = "failed-no-history";
          }
        }
      } else {
        // No scheduled capture for slot = D.
        // A same-day successful manual sync (ok/partial) recovers targetSlot when:
        // - no scheduled run happened yet (no-run),
        // - the account was added/synced after an earlier scheduled run that covered other accounts (missing-account-capture), or
        // - the manual sync succeeded at/after an earlier failed/missed scheduled run on targetSlot.
        const manualRecoveredSlot =
          hasSameDayManualCapture &&
          latestFallback !== null &&
          (slotDRunOutcome.kind !== "missed" ||
            slotDRunOutcome.reason === "no-run" ||
            slotDRunOutcome.reason === "missing-account-capture" ||
            slotDRunOutcome.runTimestamp === null ||
            compareStrings(latestFallback.recordedAt, slotDRunOutcome.runTimestamp) >= 0 ||
            compareStrings(latestFallback.asOf, slotDRunOutcome.runTimestamp) >= 0);
        if (acct.source_kind === "connector" && slotDRunOutcome.kind === "missed" && !manualRecoveredSlot) {
          gaps.push({
            kind: "missed-slot",
            accountId: acct.id,
            slot: targetSlot,
            runId: slotDRunOutcome.runId,
            reason: slotDRunOutcome.reason,
          });
          accountIncomplete = true;
          viewIncomplete = true;
        }

        if (latestFallback === null) {
          gaps.push({ kind: "never-captured", accountId: acct.id });
          status = "never-captured";
          accountIncomplete = true;
          viewIncomplete = true;
        } else {
          latestAttemptCapture = latestFallback;
          if (latestFallback.status === "failed") {
            const fallbackValid = fallbackPool.find((c) => c.status === "ok" || c.status === "partial") ?? null;
            gaps.push({
              kind: "source-failed",
              accountId: acct.id,
              captureId: latestFallback.id,
              error: latestFallback.error ?? { code: "capture-failed", message: "" },
              carriedForwardCaptureId: fallbackValid?.id ?? null,
            });
            accountIncomplete = true;
            viewIncomplete = true;
            if (fallbackValid !== null) {
              dataCapture = fallbackValid;
              status = "carried-forward";
            } else {
              status = "failed-no-history";
            }
          } else {
            dataCapture = latestFallback;
            status = latestFallback.status;
          }
        }
      }
    } else {
      // mode === "now": folded already filtered to as_of <= cutoff
      eligibleHistorical = folded;
      const latestNow = eligibleHistorical[0] ?? null;
      if (latestNow === null) {
        gaps.push({ kind: "never-captured", accountId: acct.id });
        status = "never-captured";
        accountIncomplete = true;
        viewIncomplete = true;
      } else {
        latestAttemptCapture = latestNow;
        if (latestNow.status === "failed") {
          const fallbackValid = eligibleHistorical.find((c) => c.status === "ok" || c.status === "partial") ?? null;
          gaps.push({
            kind: "source-failed",
            accountId: acct.id,
            captureId: latestNow.id,
            error: latestNow.error ?? { code: "capture-failed", message: "" },
            carriedForwardCaptureId: fallbackValid?.id ?? null,
          });
          accountIncomplete = true;
          viewIncomplete = true;
          if (fallbackValid !== null) {
            dataCapture = fallbackValid;
            status = "carried-forward";
          } else {
            status = "failed-no-history";
          }
        } else {
          dataCapture = latestNow;
          status = latestNow.status;
        }
      }
    }

    let olderPartialCandidates: FoldedCapture[] = [];
    if (dataCapture !== null) {
      captureIdsToLoadLines.add(dataCapture.id);
      if (dataCapture.status === "partial") {
        // Order candidates: same-slot older usable captures first, then historical usable captures, each newest-first
        const sameSlotOlder = eligibleHistorical.filter(
          (c) =>
            c.id !== dataCapture.id &&
            dataCapture.effectiveSlot !== null &&
            c.effectiveSlot === dataCapture.effectiveSlot &&
            (c.status === "ok" || c.status === "partial") &&
            compareCapturesDesc(dataCapture, c) < 0,
        );
        const otherOlder = eligibleHistorical.filter(
          (c) =>
            c.id !== dataCapture.id &&
            (dataCapture.effectiveSlot === null || c.effectiveSlot !== dataCapture.effectiveSlot) &&
            (c.status === "ok" || c.status === "partial") &&
            compareCapturesDesc(dataCapture, c) < 0,
        );
        olderPartialCandidates = [...sameSlotOlder, ...otherOlder];
        for (const cand of olderPartialCandidates) {
          captureIdsToLoadLines.add(cand.id);
        }
      }
    }

    const rootRun = dataCapture?.effectiveRunId != null ? (runById.get(dataCapture.effectiveRunId) ?? null) : null;
    const catchUp = rootRun?.trigger_kind === "catch-up";

    preSelections.push({
      account: acct,
      accountSource,
      status,
      dataCapture,
      latestAttemptCapture,
      catchUp,
      olderPartialCandidates,
      accountIncomplete,
    });
  }

  // 5. Batch-load position_line rows for all needed captures (including partial donor candidates)
  const linesByCapture = new Map<CaptureId, PositionLineRow[]>();
  if (captureIdsToLoadLines.size > 0) {
    const capIds = Array.from(captureIdsToLoadLines).sort((a, b) => a - b);
    const placeholders = makePlaceholders(capIds.length);
    const rows = db
      .prepare(
        `SELECT capture_id, line_no, alias_id, bucket, qty, rep_price_amount, rep_price_ccy, rep_value_amount, rep_value_ccy
         FROM position_line
         WHERE capture_id IN (${placeholders})
         ORDER BY capture_id ASC, line_no ASC`,
      )
      .all(...capIds) as PositionLineRow[];
    for (const row of rows) {
      const list = linesByCapture.get(row.capture_id);
      if (list) list.push(row);
      else linesByCapture.set(row.capture_id, [row]);
    }
  }

  // Second pass: resolve partial buckets (requiring actual evidence of bucket existence in donor) and check capture-old
  type AccountSelection = {
    readonly account: AccountRow;
    readonly accountSource: AccountSource;
    readonly status: AccountHoldingsStatus;
    readonly dataCapture: FoldedCapture | null;
    readonly latestAttemptCapture: FoldedCapture | null;
    readonly catchUp: boolean;
    readonly partialBucketSources: ReadonlyMap<string, FoldedCapture | null>;
    readonly accountIncomplete: boolean;
  };

  const accountSelections: AccountSelection[] = [];

  for (const pre of preSelections) {
    const acct = pre.account;
    let accountIncomplete = pre.accountIncomplete;
    const partialBucketSources = new Map<string, FoldedCapture | null>();
    const emittedCaptureOldIds = new Set<CaptureId>();

    const checkCaptureAge = (cap: FoldedCapture): void => {
      if (emittedCaptureOldIds.has(cap.id)) return;
      const ageMs = cutoffMs - Date.parse(cap.asOf);
      if (acct.source_kind === "manual") {
        if (ageMs > policy.manualMaxAgeDays * MS_PER_DAY) {
          emittedCaptureOldIds.add(cap.id);
          gaps.push({
            kind: "capture-old",
            accountId: acct.id,
            captureId: cap.id,
            sourceKind: "manual",
            lastAsOf: cap.asOf,
            maxAgeHours: policy.manualMaxAgeDays * 24,
          });
          accountIncomplete = true;
          viewIncomplete = true;
        }
      } else if (ageMs > policy.captureMaxAgeHours * MS_PER_HOUR) {
        emittedCaptureOldIds.add(cap.id);
        gaps.push({
          kind: "capture-old",
          accountId: acct.id,
          captureId: cap.id,
          sourceKind: "connector",
          lastAsOf: cap.asOf,
          maxAgeHours: policy.captureMaxAgeHours,
        });
        accountIncomplete = true;
        viewIncomplete = true;
      }
    };

    if (pre.dataCapture !== null) {
      checkCaptureAge(pre.dataCapture);

      if (pre.dataCapture.status === "partial") {
        for (const missingEntry of pre.dataCapture.missing) {
          // Find the latest historical capture that was NOT missing this bucket.
          // - If it contains lines for the bucket, carry forward from it.
          // - If it has 0 lines for the bucket, check whether ANY older historical capture ever observed this bucket:
          //   * If yes, the latest non-missing capture represents an intentional liquidation (carry forward its 0 lines,
          //     never jumping past it to resurrect a liquidated position!).
          //   * If never observed in history, we have no evidence of empty vs unobserved -> donor = null (incomplete).
          const latestNonMissing =
            pre.olderPartialCandidates.find(
              (c) => !(c.status === "partial" && c.missing.some((m) => m.bucket === missingEntry.bucket)),
            ) ?? null;

          let donor: FoldedCapture | null = null;
          if (latestNonMissing !== null) {
            const latestLines = linesByCapture.get(latestNonMissing.id) ?? [];
            if (latestLines.some((l) => l.bucket === missingEntry.bucket)) {
              donor = latestNonMissing;
            } else {
              const bucketEverObserved = pre.olderPartialCandidates.some((c) => {
                if (c.status === "partial" && c.missing.some((m) => m.bucket === missingEntry.bucket)) {
                  return false;
                }
                return (linesByCapture.get(c.id) ?? []).some((l) => l.bucket === missingEntry.bucket);
              });
              if (bucketEverObserved) {
                donor = latestNonMissing;
              }
            }
          }

          partialBucketSources.set(missingEntry.bucket, donor);
          gaps.push({
            kind: "source-partial",
            accountId: acct.id,
            captureId: pre.dataCapture.id,
            bucket: missingEntry.bucket,
            error: missingEntry.error,
            carriedForwardCaptureId: donor?.id ?? null,
          });
          accountIncomplete = true;
          viewIncomplete = true;

          if (donor !== null) {
            checkCaptureAge(donor);
          }
        }
      }
    } else if (pre.latestAttemptCapture !== null) {
      // Only failed attempts exist: check latestAttemptCapture so a recent failed attempt does NOT falsely emit capture-old,
      // while a stopped connector whose latest attempt is older than captureMaxAgeHours DOES emit capture-old.
      checkCaptureAge(pre.latestAttemptCapture);
    }

    accountSelections.push({
      account: acct,
      accountSource: pre.accountSource,
      status: pre.status,
      dataCapture: pre.dataCapture,
      latestAttemptCapture: pre.latestAttemptCapture,
      catchUp: pre.catchUp,
      partialBucketSources,
      accountIncomplete,
    });
  }

  // Build effective lines per account
  const effectiveLinesByAccount = new Map<AccountId, EffectiveLineItem[]>();
  const referencedAliasIds = new Set<AliasId>();

  for (const sel of accountSelections) {
    const items: EffectiveLineItem[] = [];
    if (sel.dataCapture !== null) {
      const missingBuckets = new Set(sel.partialBucketSources.keys());
      const primaryLines = linesByCapture.get(sel.dataCapture.id) ?? [];
      for (const line of primaryLines) {
        if (missingBuckets.has(line.bucket)) continue;
        referencedAliasIds.add(line.alias_id);
        items.push({
          accountId: sel.account.id,
          accountSourceKind: sel.account.source_kind,
          lineCapture: sel.dataCapture,
          carriedForwardFromCaptureId: sel.status === "carried-forward" ? sel.dataCapture.id : null,
          catchUp: sel.catchUp,
          line,
        });
      }

      for (const [bucket, donor] of sel.partialBucketSources) {
        if (!donor) continue;
        const donorLines = (linesByCapture.get(donor.id) ?? []).filter((l) => l.bucket === bucket);
        const donorRootRun = donor.effectiveRunId != null ? (runById.get(donor.effectiveRunId) ?? null) : null;
        for (const line of donorLines) {
          referencedAliasIds.add(line.alias_id);
          items.push({
            accountId: sel.account.id,
            accountSourceKind: sel.account.source_kind,
            lineCapture: donor,
            carriedForwardFromCaptureId: donor.id,
            catchUp: donorRootRun?.trigger_kind === "catch-up",
            line,
          });
        }
      }
    }

    items.sort((a, b) => {
      if (a.lineCapture.id !== b.lineCapture.id) return a.lineCapture.id - b.lineCapture.id;
      return a.line.line_no - b.line.line_no;
    });
    effectiveLinesByAccount.set(sel.account.id, items);
  }

  // 6. Batch-resolve alias_binding (user binding always wins over connector binding, bitemporal)
  const resolvedAliasToInstrument = new Map<AliasId, InstrumentId | null>();
  if (referencedAliasIds.size > 0) {
    const aliasIds = Array.from(referencedAliasIds).sort((a, b) => a - b);
    const placeholders = makePlaceholders(aliasIds.length);
    const sql =
      knownAt !== null
        ? `SELECT alias_id, recorded_at, instrument_id, by_kind
           FROM alias_binding
           WHERE alias_id IN (${placeholders}) AND recorded_at <= ?
           ORDER BY alias_id ASC, recorded_at DESC`
        : `SELECT alias_id, recorded_at, instrument_id, by_kind
           FROM alias_binding
           WHERE alias_id IN (${placeholders})
           ORDER BY alias_id ASC, recorded_at DESC`;
    const rows = (
      knownAt !== null ? db.prepare(sql).all(...aliasIds, knownAt) : db.prepare(sql).all(...aliasIds)
    ) as AliasBindingRow[];

    const latestUser = new Map<AliasId, InstrumentId | null>();
    const latestConnector = new Map<AliasId, InstrumentId | null>();
    for (const row of rows) {
      if (row.by_kind === "user") {
        if (!latestUser.has(row.alias_id)) {
          latestUser.set(row.alias_id, row.instrument_id);
        }
      } else if (!latestConnector.has(row.alias_id)) {
        latestConnector.set(row.alias_id, row.instrument_id);
      }
    }

    for (const aliasId of aliasIds) {
      if (latestUser.has(aliasId)) {
        resolvedAliasToInstrument.set(aliasId, latestUser.get(aliasId) ?? null);
      } else if (latestConnector.has(aliasId)) {
        resolvedAliasToInstrument.set(aliasId, latestConnector.get(aliasId) ?? null);
      } else {
        resolvedAliasToInstrument.set(aliasId, null);
      }
    }
  }

  // 7. Batch-load instruments (all bound held instruments + ALL cash instruments for anti-shadowing FX)
  const heldInstrumentIds = new Set<InstrumentId>();
  for (const instId of resolvedAliasToInstrument.values()) {
    if (instId !== null) heldInstrumentIds.add(instId);
  }

  const instrumentById = new Map<InstrumentId, InstrumentRow>();
  const cashInstrumentsByCurrency = new Map<Currency, InstrumentRow[]>();

  const cashRows = db
    .prepare("SELECT id, class, symbol, venue, market, currency, name FROM instrument WHERE class = 'cash' ORDER BY id ASC")
    .all() as InstrumentRow[];
  for (const row of cashRows) {
    instrumentById.set(row.id, row);
    const list = cashInstrumentsByCurrency.get(row.currency);
    if (list) list.push(row);
    else cashInstrumentsByCurrency.set(row.currency, [row]);
  }

  const missingInstIds = Array.from(heldInstrumentIds)
    .filter((id) => !instrumentById.has(id))
    .sort((a, b) => a - b);
  if (missingInstIds.length > 0) {
    const placeholders = makePlaceholders(missingInstIds.length);
    const rows = db
      .prepare(`SELECT id, class, symbol, venue, market, currency, name FROM instrument WHERE id IN (${placeholders})`)
      .all(...missingInstIds) as InstrumentRow[];
    for (const row of rows) {
      instrumentById.set(row.id, row);
    }
  }

  // Resolve historical instrument names at knownAt via append-only instrument_name_history
  const resolvedInstrumentNames = new Map<InstrumentId, string>();
  if (instrumentById.size > 0) {
    if (knownAt !== null) {
      const allInstIds = Array.from(instrumentById.keys()).sort((a, b) => a - b);
      const placeholders = makePlaceholders(allInstIds.length);
      const nameRows = db
        .prepare(
          `SELECT instrument_id, recorded_at, name
           FROM instrument_name_history
           WHERE instrument_id IN (${placeholders}) AND recorded_at <= ?
           ORDER BY instrument_id ASC, recorded_at DESC`,
        )
        .all(...allInstIds, knownAt) as Array<{ instrument_id: number; recorded_at: string; name: string }>;
      for (const row of nameRows) {
        if (!resolvedInstrumentNames.has(row.instrument_id)) {
          resolvedInstrumentNames.set(row.instrument_id, row.name);
        }
      }
      // If an instrument has no history row <= knownAt, fall back to its first-inserted immutable history row (lowest rowid)
      // (never to mutable instrument.name or ORDER BY recorded_at, so subsequent backdated/future inserts cannot alter a locked ViewKey).
      const missingInstIds = allInstIds.filter((id) => !resolvedInstrumentNames.has(id));
      if (missingInstIds.length > 0) {
        const missingPh = makePlaceholders(missingInstIds.length);
        const earliestRows = db
          .prepare(
            `SELECT instrument_id, recorded_at, name
             FROM instrument_name_history
             WHERE instrument_id IN (${missingPh})
             ORDER BY instrument_id ASC, rowid ASC`,
          )
          .all(...missingInstIds) as Array<{ instrument_id: number; recorded_at: string; name: string }>;
        for (const row of earliestRows) {
          if (!resolvedInstrumentNames.has(row.instrument_id)) {
            resolvedInstrumentNames.set(row.instrument_id, row.name);
          }
        }
      }
    }
    for (const [id, inst] of instrumentById) {
      if (!resolvedInstrumentNames.has(id)) {
        resolvedInstrumentNames.set(id, inst.name);
      }
    }
  }

  // 8. Batch-load price_point for all relevant instruments (held + ALL cash instruments),
  // using PK-aligned ordering (`ORDER BY instrument_id ASC, as_of ASC, connector_id ASC, recorded_at ASC`)
  // and connection-scoped `data_version`-guarded series + jump index so date switches run in O(log N).
  const priceInstrumentIds = new Set<InstrumentId>(heldInstrumentIds);
  for (const cashList of cashInstrumentsByCurrency.values()) {
    for (const cashInst of cashList) {
      priceInstrumentIds.add(cashInst.id);
    }
  }

  const rankSignature = Object.entries(rankConfig)
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
  const priceBucketKey = `${knownAt ?? "*"}|${rankSignature}`;
  const priceBucket = getOrCreatePriceBucket(snapshotCache, priceBucketKey);

  if (priceInstrumentIds.size > 0) {
    const missingIds: InstrumentId[] = [];
    for (const id of priceInstrumentIds) {
      if (!priceBucket.byInstrument.has(id)) {
        missingIds.push(id);
      }
    }
    if (missingIds.length > 0) {
      missingIds.sort((a, b) => a - b);
      const placeholders = makePlaceholders(missingIds.length);
      const sql =
        knownAt !== null
          ? `SELECT instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy
             FROM price_point
             WHERE instrument_id IN (${placeholders}) AND recorded_at <= ?
             ORDER BY instrument_id ASC, as_of ASC, connector_id ASC, recorded_at ASC`
          : `SELECT instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy
             FROM price_point
             WHERE instrument_id IN (${placeholders})
             ORDER BY instrument_id ASC, as_of ASC, connector_id ASC, recorded_at ASC`;
      const rows = (
        knownAt !== null ? db.prepare(sql).all(...missingIds, knownAt) : db.prepare(sql).all(...missingIds)
      ) as PricePointRow[];

      const groupedRaw = new Map<InstrumentId, PricePointRow[]>();
      for (const row of rows) {
        const list = groupedRaw.get(row.instrument_id);
        if (list) list.push(row);
        else groupedRaw.set(row.instrument_id, [row]);
      }

      for (const instId of missingIds) {
        const raw = groupedRaw.get(instId) ?? [];
        const collapsed = collapseInstrumentPriceRowsAsc(raw, rankConfig);
        const inst = instrumentById.get(instId);
        const jumpCandidates = inst && inst.class !== "cash" ? precomputeJumpCandidates(collapsed) : [];
        priceBucket.byInstrument.set(instId, { raw, collapsed, jumpCandidates });
      }
    }
  }

  const latestPriceCache = new Map<InstrumentId, PricePointRecord | null>();
  function selectLatestMarketPrice(instrumentId: InstrumentId): PricePointRecord | null {
    const cached = latestPriceCache.get(instrumentId);
    if (cached !== undefined) return cached;
    const entry = priceBucket.byInstrument.get(instrumentId);
    if (!entry || entry.collapsed.length === 0) {
      latestPriceCache.set(instrumentId, null);
      return null;
    }
    const latestRow = findLatestPriceRowAtOrBefore(entry.collapsed, cutoff);
    const record = latestRow ? toPricePointRecord(latestRow) : null;
    latestPriceCache.set(instrumentId, record);
    return record;
  }

  // 9. Batch-load bitemporal price_fetch rows: recorded_at <= knownAt AND at <= cutoff
  type FailedFetchEntry = {
    readonly id: PriceFetchId;
    readonly connectorId: number;
    readonly at: Instant;
    readonly error: SafeError;
  };
  type OkFetchEntry = {
    readonly id: PriceFetchId;
    readonly connectorId: number;
    readonly at: Instant;
    readonly gotInstruments: readonly InstrumentId[] | null;
  };

  const failedFetchesByInstrument = new Map<InstrumentId, FailedFetchEntry[]>();
  const okFetches: OkFetchEntry[] = [];
  {
    const sql =
      knownAt !== null
        ? `SELECT id, connector_id, at, recorded_at, status, error_json, wanted_json, got_instruments_json
           FROM price_fetch
           WHERE at <= ? AND recorded_at <= ?
           ORDER BY at DESC, id DESC`
        : `SELECT id, connector_id, at, recorded_at, status, error_json, wanted_json, got_instruments_json
           FROM price_fetch
           WHERE at <= ?
           ORDER BY at DESC, id DESC`;
    const rows = (knownAt !== null ? db.prepare(sql).all(cutoff, knownAt) : db.prepare(sql).all(cutoff)) as PriceFetchRow[];

    for (const row of rows) {
      if (row.status === "failed") {
        const wanted = parseInstrumentIdArrayJson(row.wanted_json) ?? [];
        if (wanted.length === 0) continue;
        const error = parseSafeErrorJson(row.error_json);
        for (const instId of wanted) {
          const list = failedFetchesByInstrument.get(instId);
          const item: FailedFetchEntry = { id: row.id, connectorId: row.connector_id, at: row.at, error };
          if (list) list.push(item);
          else failedFetchesByInstrument.set(instId, [item]);
        }
      } else {
        okFetches.push({
          id: row.id,
          connectorId: row.connector_id,
          at: row.at,
          gotInstruments: parseInstrumentIdArrayJson(row.got_instruments_json),
        });
      }
    }
  }

  function checkPriceFetchFailure(instrumentId: InstrumentId): boolean {
    if (emittedPriceFetchFailed.has(instrumentId)) return true;
    const failures = failedFetchesByInstrument.get(instrumentId);
    if (!failures || failures.length === 0) return false;

    const latestFailed = failures[0];
    if (!latestFailed) return false;

    const allRawPoints = priceBucket.byInstrument.get(instrumentId)?.raw ?? [];
    const rawPoints = allRawPoints.filter((pp) => pp.as_of <= cutoff);
    const latestMarketPrice = selectLatestMarketPrice(instrumentId);

    // 1) Recovered if ANY visible price_point (regardless of connector rank) was recorded AFTER failedFetch.at
    //    for a timestamp at or after the current latest effective market quote (or when no prior quote existed).
    //    Backfilling an older historical quote (asOf < latestMarketPrice.asOf) does NOT clear a current fetch failure.
    const recoveredByPricePoint = rawPoints.some(
      (pp) => pp.recorded_at > latestFailed.at && (latestMarketPrice === null || pp.as_of >= latestMarketPrice.asOf),
    );
    if (recoveredByPricePoint) return false;

    // 2) Recovered if a newer visible ok price_fetch explicitly includes this instrument in got_instruments_json
    //    (unless that specific ok fetch window only wrote older historical backfill quotes < latestMarketPrice.asOf;
    //     subsequent historical backfills recorded AFTER okFetch.at never revoke an earlier recovery),
    //    or (for legacy rows without got_instruments_json) a same-connector ok fetch at/after failure that recorded
    //    a point at/after the latest effective asOf.
    const okFetchesAfterFailureAsc = okFetches
      .filter((okFetch) => okFetch.at > latestFailed.at || (okFetch.at === latestFailed.at && okFetch.id > latestFailed.id))
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id - b.id));

    const prevOkAtByConnector = new Map<number, Instant>();
    const recoveredByOkFetch = okFetchesAfterFailureAsc.some((okFetch) => {
      const windowStart = prevOkAtByConnector.get(okFetch.connectorId) ?? latestFailed.at;
      prevOkAtByConnector.set(okFetch.connectorId, okFetch.at);

      const pointsInOkWindow = rawPoints.filter(
        (pp) => pp.connector_id === okFetch.connectorId && pp.recorded_at > windowStart && pp.recorded_at <= okFetch.at,
      );
      const onlyBackfilledOlderQuotes =
        latestMarketPrice !== null &&
        pointsInOkWindow.length > 0 &&
        pointsInOkWindow.every((pp) => pp.as_of < latestMarketPrice.asOf);
      if (onlyBackfilledOlderQuotes) return false;
      if (okFetch.gotInstruments !== null) {
        return okFetch.gotInstruments.includes(instrumentId);
      }
      if (okFetch.connectorId !== latestFailed.connectorId) return false;
      return rawPoints.some(
        (pp) =>
          pp.connector_id === okFetch.connectorId &&
          pp.recorded_at >= okFetch.at &&
          (latestMarketPrice === null || pp.as_of >= latestMarketPrice.asOf),
      );
    });
    if (recoveredByOkFetch) return false;

    emittedPriceFetchFailed.add(instrumentId);
    gaps.push({
      kind: "price-fetch-failed",
      instrumentId,
      priceFetchId: latestFailed.id,
      at: latestFailed.at,
      error: latestFailed.error,
    });
    viewIncomplete = true;
    return true;
  }

  function recordStalePrice(instrument: InstrumentRow, lastAsOf: Instant): void {
    viewIncomplete = true;
    if (emittedStalePrice.has(instrument.id)) return;
    emittedStalePrice.add(instrument.id);
    gaps.push({
      kind: "stale-price",
      instrumentId: instrument.id,
      market: instrument.market,
      lastAsOf,
    });
  }

  function recordMissingFx(
    currency: Currency,
    instrumentId: InstrumentId | null,
    reason: "position-to-usd" | "cash-to-usd" | "usd-to-display",
  ): void {
    viewIncomplete = true;
    const dedupKey = `${currency}|${reason}`;
    if (emittedMissingFx.has(dedupKey)) return;
    emittedMissingFx.add(dedupKey);
    gaps.push({
      kind: "missing-fx",
      currency,
      instrumentId,
      reason,
    });
  }

  type ResolvedFx =
    | {
        readonly ok: true;
        readonly rate: Decimal;
        readonly fx: PricePointRecord | "base";
        readonly instrumentId: InstrumentId | null;
        readonly stale: boolean;
        readonly fetchFailed: boolean;
      }
    | { readonly ok: false };

  /**
   * Anti-shadowing FX resolver shared by non-USD cash holdings, position-to-USD, and display currency conversion.
   * Only considers cash instruments of `currency` that have a visible positive `price_point` (`as_of <= cutoff`, `recorded_at <= knownAt`),
   * selecting the best quote by: latest `as_of` DESC -> lowest `connectorCapabilityRank` ASC -> lowest `instrument_id` ASC -> lowest `connector_id` ASC.
   */
  function resolveFxToUsd(currency: Currency, reason: "position-to-usd" | "cash-to-usd" | "usd-to-display"): ResolvedFx {
    if (currency === USD_CURRENCY) {
      return { ok: true, rate: ONE_DECIMAL, fx: "base", instrumentId: null, stale: false, fetchFailed: false };
    }
    const candidates = cashInstrumentsByCurrency.get(currency) ?? [];
    if (candidates.length === 0) {
      recordMissingFx(currency, null, reason);
      return { ok: false };
    }

    let best: { readonly inst: InstrumentRow; readonly price: PricePointRecord } | null = null;
    for (const cashInst of candidates) {
      const fxPoint = selectLatestMarketPrice(cashInst.id);
      if (!fxPoint || compareDecimal(fxPoint.price.amount, ZERO_DECIMAL) <= 0) {
        continue;
      }
      if (!best) {
        best = { inst: cashInst, price: fxPoint };
        continue;
      }
      const asOfDiff = compareStrings(fxPoint.asOf, best.price.asOf);
      if (asOfDiff > 0) {
        best = { inst: cashInst, price: fxPoint };
        continue;
      }
      if (asOfDiff < 0) continue;

      const candRank = getConnectorRank(fxPoint.connectorId, rankConfig);
      const bestRank = getConnectorRank(best.price.connectorId, rankConfig);
      if (candRank < bestRank) {
        best = { inst: cashInst, price: fxPoint };
        continue;
      }
      if (candRank > bestRank) continue;

      if (cashInst.id < best.inst.id || (cashInst.id === best.inst.id && fxPoint.connectorId < best.price.connectorId)) {
        best = { inst: cashInst, price: fxPoint };
      }
    }

    if (!best) {
      let visibleCandidateId: InstrumentId | null = null;
      for (const cashInst of candidates) {
        const hasVisibleFetchFail = checkPriceFetchFailure(cashInst.id);
        if (visibleCandidateId === null && (heldInstrumentIds.has(cashInst.id) || hasVisibleFetchFail)) {
          visibleCandidateId = cashInst.id;
        }
      }
      // Only attribute missing-fx to a cash instrument that has visible facts in this (cutoff, knownAt) view;
      // otherwise leave instrumentId = null so a later unquoted cash instrument cannot mutate a locked ViewKey.
      recordMissingFx(currency, visibleCandidateId, reason);
      return { ok: false };
    }

    const fetchFailed = checkPriceFetchFailure(best.inst.id);
    const stale = cachedIsPriceStale(best.inst.market, best.price.asOf);
    if (stale) {
      recordStalePrice(best.inst, best.price.asOf);
    }
    return {
      ok: true,
      rate: best.price.price.amount,
      fx: best.price,
      instrumentId: best.inst.id,
      stale,
      fetchFailed,
    };
  }

  const fxResolutionCache = new Map<string, ResolvedFx>();
  function resolveFxToUsdCached(currency: Currency, reason: "position-to-usd" | "cash-to-usd" | "usd-to-display"): ResolvedFx {
    if (currency === USD_CURRENCY) {
      return { ok: true, rate: ONE_DECIMAL, fx: "base", instrumentId: null, stale: false, fetchFailed: false };
    }
    const cacheKey = `${currency}|${reason}`;
    const hit = fxResolutionCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const resolved = resolveFxToUsd(currency, reason);
    fxResolutionCache.set(cacheKey, resolved);
    return resolved;
  }

  // Resolve display currency FX up front using the shared selector
  const displayFxResolved =
    policy.display === USD_CURRENCY
      ? ({ ok: true, rate: ONE_DECIMAL, fx: "base", instrumentId: null, stale: false, fetchFailed: false } as const)
      : resolveFxToUsdCached(policy.display, "usd-to-display");
  const displayFxRate: Decimal | null = displayFxResolved.ok ? displayFxResolved.rate : null;
  const displayFxRecord: PricePointRecord | "base" | null = displayFxResolved.ok ? displayFxResolved.fx : null;

  // 10. Batch-load corporate_action rows for held instruments (recorded_at <= knownAt)
  // Deduplicate by economic event `(instrument_id, effective_date)` across ALL kinds (e.g. split vs stock-dividend).
  const corporateActionsByInstrument = new Map<InstrumentId, CorporateActionRow[]>();
  if (heldInstrumentIds.size > 0) {
    const ids = Array.from(heldInstrumentIds).sort((a, b) => a - b);
    const placeholders = makePlaceholders(ids.length);
    const sql =
      knownAt !== null
        ? `SELECT id, instrument_id, effective_date, recorded_at, kind, ratio_num, ratio_den, connector_id
           FROM corporate_action
           WHERE instrument_id IN (${placeholders}) AND recorded_at <= ?
           ORDER BY instrument_id ASC, effective_date ASC, id ASC`
        : `SELECT id, instrument_id, effective_date, recorded_at, kind, ratio_num, ratio_den, connector_id
           FROM corporate_action
           WHERE instrument_id IN (${placeholders})
           ORDER BY instrument_id ASC, effective_date ASC, id ASC`;
    const rows = (knownAt !== null ? db.prepare(sql).all(...ids, knownAt) : db.prepare(sql).all(...ids)) as CorporateActionRow[];

    const groupedByInst = new Map<InstrumentId, CorporateActionRow[]>();
    for (const row of rows) {
      const list = groupedByInst.get(row.instrument_id);
      if (list) list.push(row);
      else groupedByInst.set(row.instrument_id, [row]);
    }

    for (const [instId, instRows] of groupedByInst) {
      // Step 1: Collapse restatements per (effective_date, connector_id, kind) -> latest recorded_at DESC, id DESC.
      // Preserves distinct independent events from the SAME connector on the same day (e.g. 2:1 split + 3:2 stock-dividend).
      const byDateConnectorKind = new Map<string, CorporateActionRow>();
      for (const row of instRows) {
        const k = `${row.effective_date}|${row.connector_id}|${row.kind}`;
        const prev = byDateConnectorKind.get(k);
        if (!prev || row.recorded_at > prev.recorded_at || (row.recorded_at === prev.recorded_at && row.id > prev.id)) {
          byDateConnectorKind.set(k, row);
        }
      }

      // Step 2: Across different connectors reporting the same effective_date (e.g. one says split, another says stock-dividend),
      // pick the single highest-priority connector for that date (connectorCapabilityRank ASC -> latest recorded_at DESC -> connector_id ASC)
      // and retain all deduplicated actions from that winning connector on that date.
      const rowsByDate = new Map<string, CorporateActionRow[]>();
      for (const row of byDateConnectorKind.values()) {
        const list = rowsByDate.get(row.effective_date);
        if (list) list.push(row);
        else rowsByDate.set(row.effective_date, [row]);
      }

      const selected: CorporateActionRow[] = [];
      for (const dateRows of rowsByDate.values()) {
        const byConnector = new Map<number, CorporateActionRow[]>();
        for (const row of dateRows) {
          const list = byConnector.get(row.connector_id);
          if (list) list.push(row);
          else byConnector.set(row.connector_id, [row]);
        }

        let winningConnectorId: number | null = null;
        let winningRank = Number.POSITIVE_INFINITY;
        let winningLatestRecordedAt = "";
        for (const [connId, connRows] of byConnector) {
          const rank = getConnectorRank(connId, rankConfig);
          let latestRec = "";
          for (const r of connRows) {
            if (r.recorded_at > latestRec) latestRec = r.recorded_at;
          }
          if (
            winningConnectorId === null ||
            rank < winningRank ||
            (rank === winningRank &&
              (latestRec > winningLatestRecordedAt || (latestRec === winningLatestRecordedAt && connId < winningConnectorId)))
          ) {
            winningConnectorId = connId;
            winningRank = rank;
            winningLatestRecordedAt = latestRec;
          }
        }
        if (winningConnectorId !== null) {
          selected.push(...(byConnector.get(winningConnectorId) ?? []));
        }
      }

      const sorted = selected.sort((a, b) => {
        const dateDiff = compareStrings(a.effective_date, b.effective_date);
        if (dateDiff !== 0) return dateDiff;
        return a.id - b.id;
      });
      corporateActionsByInstrument.set(instId, sorted);
    }
  }

  // 11. Check suspected corporate actions (simple-fraction jump without matching direction & ratio corporate_action)
  for (const instId of Array.from(heldInstrumentIds).sort((a, b) => a - b)) {
    const inst = instrumentById.get(instId);
    if (!inst || inst.class === "cash") continue;

    const candidates = priceBucket.byInstrument.get(instId)?.jumpCandidates;
    if (!candidates || candidates.length === 0) continue;

    const actions = corporateActionsByInstrument.get(instId) ?? [];
    const marketTz = getMarketTimeZone(inst.market);

    for (let i = 0; i < candidates.length; i += 1) {
      const cand = candidates[i];
      if (!cand || cand.next.as_of > cutoff) break;

      const prev = cand.prev;
      const next = cand.next;

      const prevDate = cachedInstantToLocalDate(prev.as_of, marketTz);
      const nextDate = cachedInstantToLocalDate(next.as_of, marketTz);

      const intervalActions = actions.filter((ca) =>
        prevDate === nextDate ? ca.effective_date === nextDate : ca.effective_date > prevDate && ca.effective_date <= nextDate,
      );

      let explained = false;
      if (intervalActions.length > 0) {
        let cumFactor = ONE_RATIONAL;
        for (const ca of intervalActions) {
          cumFactor = mulRational(cumFactor, divRational(decimalToRational(ca.ratio_num), decimalToRational(ca.ratio_den)));
        }
        const directionMatches =
          (cand.direction === "split" && cumFactor.num > cumFactor.den) ||
          (cand.direction === "reverse-split" && cumFactor.num < cumFactor.den);
        if (directionMatches) {
          // Unadjusted price drops by factor cumFactor = N/D: expected next ~= prev * D / N
          // Tolerance check: |prev / cumFactor - next| / next <= 0.05  <=>  |prev*D - next*N| * 20 <= next * N
          const prevRat = decimalToRational(prev.price_amount);
          const nextRat = decimalToRational(next.price_amount);
          const lhs = mulRational(prevRat, { num: cumFactor.den, den: 1n });
          const rhs = mulRational(nextRat, { num: cumFactor.num, den: 1n });
          const diffNum = absBigInt(lhs.num * rhs.den - rhs.num * lhs.den);
          const rhsNum = absBigInt(rhs.num * lhs.den);
          if (diffNum * 20n <= rhsNum) {
            explained = true;
          }
        }
      }

      if (explained) continue;

      const dedupKey = `${instId}|${prev.as_of}|${next.as_of}`;
      if (emittedSuspectedCa.has(dedupKey)) continue;
      emittedSuspectedCa.add(dedupKey);

      gaps.push({
        kind: "suspected-corporate-action",
        instrumentId: instId,
        previousAsOf: prev.as_of,
        nextAsOf: next.as_of,
        previousPrice: { amount: prev.price_amount, currency: prev.price_ccy },
        nextPrice: { amount: next.price_amount, currency: next.price_ccy },
        suspectedRatio: cand.ratio,
      });
    }
  }

  // 12. Value every effective position line and build account summaries
  type ExactPositionRationals = {
    readonly qtyRat: BigRational;
    readonly usdRat: BigRational | null;
    readonly displayRat: BigRational | null;
  };
  const displayFxRateRat: BigRational | null = displayFxRate !== null ? decimalToRational(displayFxRate) : null;
  const computeDisplayRational = (
    localValRat: BigRational,
    localCurrency: Currency,
    usdRat: BigRational,
  ): { readonly rat: BigRational; readonly money: Money } | null => {
    if (localCurrency === policy.display) {
      return { rat: localValRat, money: { amount: rationalToDecimal(localValRat), currency: policy.display } };
    }
    if (policy.display === USD_CURRENCY) {
      return { rat: usdRat, money: { amount: rationalToDecimal(usdRat), currency: USD_CURRENCY } };
    }
    if (displayFxRateRat === null) {
      return null;
    }
    const rat = divRational(usdRat, displayFxRateRat);
    return { rat, money: { amount: rationalToDecimal(rat), currency: policy.display } };
  };

  const allPositions: PositionValuation[] = [];
  const exactRationalsByPos = new Map<PositionValuation, ExactPositionRationals>();
  const accountSummaries: AccountHoldingsSummary[] = [];
  const allAccountUsdRats: BigRational[] = [];
  const allAccountDisplayRats: BigRational[] = [];

  for (const sel of accountSelections) {
    const items = effectiveLinesByAccount.get(sel.account.id) ?? [];
    const accountUsdRats: BigRational[] = [];
    const accountDisplayRats: BigRational[] = [];
    let allPricedHaveDisplay = true;
    let accountIncomplete = sel.accountIncomplete;

    for (const item of items) {
      const { line, lineCapture, carriedForwardFromCaptureId, catchUp } = item;
      const instrumentId = resolvedAliasToInstrument.get(line.alias_id) ?? null;
      const instrument = instrumentId !== null ? (instrumentById.get(instrumentId) ?? null) : null;
      const captureLocalDate = cachedInstantToLocalDate(lineCapture.asOf, policy.dayTz);
      const isSameDay = captureLocalDate === viewLocalDate;

      const rawQty = line.qty;
      const rawQtyRat = decimalToRational(rawQty);
      let adjustedQtyRat = rawQtyRat;
      let adjustedQty = rawQty;
      let priceRebasedForCorporateAction = false;
      const adjustments: CorporateActionAdjustment[] = [];

      // §8-L: Independent sourceAsOf freshness check for ALL connector captures regardless of reportedPrice/reportedValue
      const sourceMarket: Market = instrument?.market ?? "OTHER";
      const connectorSourceStale =
        item.accountSourceKind === "connector" &&
        (lineCapture.sourceAsOf === null || cachedIsSourceAsOfStale(sourceMarket, lineCapture.sourceAsOf, lineCapture.asOf));
      if (connectorSourceStale) {
        gaps.push({
          kind: "source-old",
          accountId: sel.account.id,
          captureId: lineCapture.id,
          lineNo: line.line_no,
          instrumentId: instrument?.id ?? null,
          market: sourceMarket,
          captureAsOf: lineCapture.asOf,
          sourceAsOf: lineCapture.sourceAsOf,
        });
        accountIncomplete = true;
        viewIncomplete = true;
      }

      // Whether same-day reported price/value is eligible (for manual captures, also require non-null fresh sourceAsOf)
      const reportedSourceFresh =
        item.accountSourceKind === "connector"
          ? !connectorSourceStale
          : lineCapture.sourceAsOf !== null && !cachedIsSourceAsOfStale(sourceMarket, lineCapture.sourceAsOf, lineCapture.asOf);

      // Unbound alias
      if (instrument === null) {
        gaps.push({
          kind: "unbound-alias",
          accountId: sel.account.id,
          captureId: lineCapture.id,
          lineNo: line.line_no,
          aliasId: line.alias_id,
        });
        accountIncomplete = true;
        viewIncomplete = true;

        // Can only be valued if same-day reported price/value is present with fresh sourceAsOf and FX
        let valuation: PositionValuationDetail = {
          kind: "unpriced",
          valuationSource: null,
          why: "unbound-alias",
        };
        let posUsd: Usd | null = null;
        let posUsdRat: BigRational | null = null;
        let posDisplay: Money | null = null;
        let posDisplayRat: BigRational | null = null;
        let valuationSource: ValuationSource | null = null;

        const hasReported = line.rep_value_amount !== null || line.rep_price_amount !== null;
        if (isSameDay && hasReported) {
          if (!reportedSourceFresh) {
            if (item.accountSourceKind !== "connector") {
              gaps.push({
                kind: "source-old",
                accountId: sel.account.id,
                captureId: lineCapture.id,
                lineNo: line.line_no,
                instrumentId: null,
                market: "OTHER",
                captureAsOf: lineCapture.asOf,
                sourceAsOf: lineCapture.sourceAsOf,
              });
            }
          } else {
            const localValRat =
              line.rep_value_amount !== null && line.rep_value_ccy !== null
                ? decimalToRational(line.rep_value_amount)
                : mulRational(rawQtyRat, decimalToRational(line.rep_price_amount as Decimal));
            const localCurrency = (
              line.rep_value_amount !== null && line.rep_value_ccy !== null ? line.rep_value_ccy : line.rep_price_ccy
            ) as Currency;
            const localValue: Money = { amount: rationalToDecimal(localValRat), currency: localCurrency };
            const fx = resolveFxToUsdCached(localValue.currency, "position-to-usd");
            if (!fx.ok) {
              valuation = {
                kind: "unpriced",
                valuationSource: "reported",
                why: "no-fx",
                localValue,
                localUnitPrice:
                  line.rep_price_amount !== null && line.rep_price_ccy !== null
                    ? { amount: line.rep_price_amount, currency: line.rep_price_ccy }
                    : null,
              };
            } else {
              if (fx.stale || fx.fetchFailed) {
                accountIncomplete = true;
                viewIncomplete = true;
              }
              posUsdRat = mulRational(localValRat, decimalToRational(fx.rate));
              posUsd = asUsd(rationalToDecimal(posUsdRat));
              const disp = computeDisplayRational(localValRat, localValue.currency, posUsdRat);
              if (disp === null) {
                allPricedHaveDisplay = false;
                accountIncomplete = true;
                viewIncomplete = true;
              } else {
                posDisplay = disp.money;
                posDisplayRat = disp.rat;
                accountDisplayRats.push(disp.rat);
              }
              valuationSource = "reported";
              valuation = {
                kind: "reported",
                valuationSource: "reported",
                localValue,
                asOf: lineCapture.asOf,
                sourceAsOf: lineCapture.sourceAsOf as Instant,
                fx: fx.fx,
                usd: posUsd,
                display: posDisplay,
                stale: fx.stale,
              };
              accountUsdRats.push(posUsdRat);
            }
          }
        }

        const posEntry: PositionValuation = {
          accountId: sel.account.id,
          captureId: lineCapture.id,
          lineNo: line.line_no,
          aliasId: line.alias_id,
          bucket: line.bucket,
          instrumentId: null,
          instrumentClass: null,
          symbol: null,
          market: null,
          currency: null,
          rawQty,
          qty: adjustedQty,
          corporateActionAdjustments: adjustments,
          priceRebasedForCorporateAction: false,
          catchUp,
          captureAsOf: lineCapture.asOf,
          captureRecordedAt: lineCapture.recordedAt,
          sourceAsOf: lineCapture.sourceAsOf,
          carriedForwardFromCaptureId,
          valuationSource,
          valuation,
          usd: posUsd,
          display: posDisplay,
        };
        allPositions.push(posEntry);
        exactRationalsByPos.set(posEntry, { qtyRat: adjustedQtyRat, usdRat: posUsdRat, displayRat: posDisplayRat });
        continue;
      }

      // Always run per-instrument price-fetch-failed check even if valued via reported price/value
      if (checkPriceFetchFailure(instrument.id)) {
        accountIncomplete = true;
        viewIncomplete = true;
      }

      // Market-timezone corporate action dates (decoupled from policy.dayTz)
      const marketTz = getMarketTimeZone(instrument.market);
      const captureMarketDate = cachedInstantToLocalDate(lineCapture.asOf, marketTz);
      const viewMarketDate = cachedInstantToLocalDate(cutoff, marketTz);
      const instActions = corporateActionsByInstrument.get(instrument.id) ?? [];

      // Apply corporate actions for manual/screenshot accounts using exact BigInt rational accumulation
      if (item.accountSourceKind === "manual" && instActions.length > 0) {
        let cumFactor = ONE_RATIONAL;
        for (const ca of instActions) {
          if (ca.effective_date > captureMarketDate && ca.effective_date <= viewMarketDate) {
            cumFactor = mulRational(cumFactor, divRational(decimalToRational(ca.ratio_num), decimalToRational(ca.ratio_den)));
            adjustments.push({
              corporateActionId: ca.id,
              effectiveDate: ca.effective_date,
              kind: ca.kind,
              ratioNum: ca.ratio_num,
              ratioDen: ca.ratio_den,
              label: "按拆股调整",
            });
          }
        }
        if (adjustments.length > 0) {
          adjustedQtyRat = mulRational(rawQtyRat, cumFactor);
          adjustedQty = rationalToDecimal(adjustedQtyRat);
        }
      }

      let valuation: PositionValuationDetail;
      let posUsd: Usd | null = null;
      let posUsdRat: BigRational | null = null;
      let posDisplay: Money | null = null;
      let posDisplayRat: BigRational | null = null;
      let valuationSource: ValuationSource | null = null;

      if (instrument.class === "cash") {
        // Cash branch: prefer same-day reportedValue when sourceAsOf is fresh (04 §7 / §8-L)
        const hasCashReportedValue = line.rep_value_amount !== null && line.rep_value_ccy !== null;
        if (isSameDay && hasCashReportedValue && reportedSourceFresh) {
          const localValRat = decimalToRational(line.rep_value_amount as Decimal);
          const localValue: Money = {
            amount: line.rep_value_amount as Decimal,
            currency: line.rep_value_ccy as Currency,
          };
          // Cash reported value still converts cash to USD, so missing FX must record cash-to-usd
          const fx = resolveFxToUsdCached(localValue.currency, "cash-to-usd");
          if (!fx.ok) {
            valuationSource = "reported";
            valuation = {
              kind: "unpriced",
              valuationSource: "reported",
              why: "no-fx",
              localValue,
              localUnitPrice: { amount: "1" as Decimal, currency: localValue.currency },
            };
            accountIncomplete = true;
            viewIncomplete = true;
          } else {
            if (fx.stale || fx.fetchFailed) {
              accountIncomplete = true;
              viewIncomplete = true;
            }
            posUsdRat = mulRational(localValRat, decimalToRational(fx.rate));
            posUsd = asUsd(rationalToDecimal(posUsdRat));
            const disp = computeDisplayRational(localValRat, localValue.currency, posUsdRat);
            if (disp === null) {
              allPricedHaveDisplay = false;
              accountIncomplete = true;
              viewIncomplete = true;
            } else {
              posDisplay = disp.money;
              posDisplayRat = disp.rat;
              accountDisplayRats.push(disp.rat);
            }
            valuationSource = "reported";
            valuation = {
              kind: "reported",
              valuationSource: "reported",
              localValue,
              asOf: lineCapture.asOf,
              sourceAsOf: lineCapture.sourceAsOf as Instant,
              fx: fx.fx,
              usd: posUsd,
              display: posDisplay,
              stale: fx.stale,
            };
            accountUsdRats.push(posUsdRat);
          }
        } else if (instrument.currency === USD_CURRENCY) {
          const localValue: Money = { amount: adjustedQty, currency: USD_CURRENCY };
          posUsdRat = adjustedQtyRat;
          posUsd = asUsd(adjustedQty);
          const disp = computeDisplayRational(adjustedQtyRat, USD_CURRENCY, posUsdRat);
          if (disp === null) {
            allPricedHaveDisplay = false;
            accountIncomplete = true;
            viewIncomplete = true;
          } else {
            posDisplay = disp.money;
            posDisplayRat = disp.rat;
            accountDisplayRats.push(disp.rat);
          }
          valuationSource = "market";
          valuation = {
            kind: "quoted",
            valuationSource: "market",
            price: "cash-par",
            localValue,
            fx: "base",
            usd: posUsd,
            display: posDisplay,
            stale: false,
            priceRebasedForCorporateAction: false,
          };
          accountUsdRats.push(posUsdRat);
        } else {
          // Non-USD cash falls back to shared anti-shadowing FX selector
          const fx = resolveFxToUsdCached(instrument.currency, "cash-to-usd");
          if (!fx.ok || fx.fx === "base") {
            valuationSource = "market";
            valuation = {
              kind: "unpriced",
              valuationSource: "market",
              why: "no-fx",
              localValue: { amount: adjustedQty, currency: instrument.currency },
              localUnitPrice: { amount: "1" as Decimal, currency: instrument.currency },
            };
            accountIncomplete = true;
            viewIncomplete = true;
          } else {
            if (fx.stale || fx.fetchFailed) {
              accountIncomplete = true;
              viewIncomplete = true;
            }
            const localValue: Money = { amount: adjustedQty, currency: instrument.currency };
            posUsdRat = mulRational(adjustedQtyRat, decimalToRational(fx.rate));
            posUsd = asUsd(rationalToDecimal(posUsdRat));
            const disp = computeDisplayRational(adjustedQtyRat, instrument.currency, posUsdRat);
            if (disp === null) {
              allPricedHaveDisplay = false;
              accountIncomplete = true;
              viewIncomplete = true;
            } else {
              posDisplay = disp.money;
              posDisplayRat = disp.rat;
              accountDisplayRats.push(disp.rat);
            }
            valuationSource = "market";
            valuation = {
              kind: "quoted",
              valuationSource: "market",
              price: fx.fx,
              localValue,
              fx: fx.fx,
              usd: posUsd,
              display: posDisplay,
              stale: fx.stale,
              priceRebasedForCorporateAction: false,
            };
            accountUsdRats.push(posUsdRat);
          }
        }
      } else {
        // Non-cash instrument valuation
        const hasReported = line.rep_value_amount !== null || line.rep_price_amount !== null;
        let useReported = false;

        if (isSameDay && hasReported) {
          if (!reportedSourceFresh) {
            if (item.accountSourceKind !== "connector") {
              gaps.push({
                kind: "source-old",
                accountId: sel.account.id,
                captureId: lineCapture.id,
                lineNo: line.line_no,
                instrumentId: instrument.id,
                market: instrument.market,
                captureAsOf: lineCapture.asOf,
                sourceAsOf: lineCapture.sourceAsOf,
              });
              accountIncomplete = true;
              viewIncomplete = true;
            }
          } else {
            useReported = true;
          }
        }

        if (useReported) {
          // Same-day reportedValue is used directly (never multiplied by split ratio);
          // same-day reportedPrice is multiplied by rawQty at capture time (never post-split adjustedQty).
          const localValRat =
            line.rep_value_amount !== null && line.rep_value_ccy !== null
              ? decimalToRational(line.rep_value_amount)
              : mulRational(rawQtyRat, decimalToRational(line.rep_price_amount as Decimal));
          const localCurrency = (
            line.rep_value_amount !== null && line.rep_value_ccy !== null ? line.rep_value_ccy : line.rep_price_ccy
          ) as Currency;
          const localValue: Money = { amount: rationalToDecimal(localValRat), currency: localCurrency };
          const fx = resolveFxToUsdCached(localValue.currency, "position-to-usd");
          if (!fx.ok) {
            valuationSource = "reported";
            valuation = {
              kind: "unpriced",
              valuationSource: "reported",
              why: "no-fx",
              localValue,
              localUnitPrice:
                line.rep_price_amount !== null && line.rep_price_ccy !== null
                  ? { amount: line.rep_price_amount, currency: line.rep_price_ccy }
                  : null,
            };
            accountIncomplete = true;
            viewIncomplete = true;
          } else {
            if (fx.stale || fx.fetchFailed) {
              accountIncomplete = true;
              viewIncomplete = true;
            }
            posUsdRat = mulRational(localValRat, decimalToRational(fx.rate));
            posUsd = asUsd(rationalToDecimal(posUsdRat));
            const disp = computeDisplayRational(localValRat, localValue.currency, posUsdRat);
            if (disp === null) {
              allPricedHaveDisplay = false;
              accountIncomplete = true;
              viewIncomplete = true;
            } else {
              posDisplay = disp.money;
              posDisplayRat = disp.rat;
              accountDisplayRats.push(disp.rat);
            }
            valuationSource = "reported";
            valuation = {
              kind: "reported",
              valuationSource: "reported",
              localValue,
              asOf: lineCapture.asOf,
              sourceAsOf: lineCapture.sourceAsOf as Instant,
              fx: fx.fx,
              usd: posUsd,
              display: posDisplay,
              stale: fx.stale,
            };
            accountUsdRats.push(posUsdRat);
          }
        } else {
          // Market price valuation with priceMarketDate-aligned quantity (never multiply post-split qty by pre-split price)
          const pricePoint = selectLatestMarketPrice(instrument.id);
          if (!pricePoint) {
            gaps.push({
              kind: "missing-price",
              accountId: sel.account.id,
              captureId: lineCapture.id,
              lineNo: line.line_no,
              instrumentId: instrument.id,
            });
            valuationSource = "market";
            valuation = { kind: "unpriced", valuationSource: "market", why: "no-price" };
            accountIncomplete = true;
            viewIncomplete = true;
          } else {
            const priceStale = cachedIsPriceStale(instrument.market, pricePoint.asOf);
            if (priceStale) {
              recordStalePrice(instrument, pricePoint.asOf);
              accountIncomplete = true;
              viewIncomplete = true;
            }

            const priceMarketDate = cachedInstantToLocalDate(pricePoint.asOf, marketTz);
            let valuationQtyRat = rawQtyRat;
            if (instActions.length > 0) {
              if (priceMarketDate > captureMarketDate) {
                for (const ca of instActions) {
                  if (ca.effective_date > captureMarketDate && ca.effective_date <= priceMarketDate) {
                    valuationQtyRat = mulRational(
                      valuationQtyRat,
                      divRational(decimalToRational(ca.ratio_num), decimalToRational(ca.ratio_den)),
                    );
                  }
                }
              } else if (priceMarketDate < captureMarketDate) {
                for (const ca of instActions) {
                  if (ca.effective_date > priceMarketDate && ca.effective_date <= captureMarketDate) {
                    valuationQtyRat = divRational(
                      valuationQtyRat,
                      divRational(decimalToRational(ca.ratio_num), decimalToRational(ca.ratio_den)),
                    );
                  }
                }
              }
              priceRebasedForCorporateAction = instActions.some(
                (ca) => ca.effective_date > priceMarketDate && ca.effective_date <= viewMarketDate,
              );
            }

            const localValRat = mulRational(valuationQtyRat, decimalToRational(pricePoint.price.amount));
            const localValue: Money = {
              amount: rationalToDecimal(localValRat),
              currency: pricePoint.price.currency,
            };
            const fx = resolveFxToUsdCached(localValue.currency, "position-to-usd");
            if (!fx.ok) {
              valuationSource = "market";
              valuation = {
                kind: "unpriced",
                valuationSource: "market",
                why: "no-fx",
                localValue,
                localUnitPrice: pricePoint.price,
              };
              accountIncomplete = true;
              viewIncomplete = true;
            } else {
              if (fx.stale || fx.fetchFailed) {
                accountIncomplete = true;
                viewIncomplete = true;
              }
              posUsdRat = mulRational(localValRat, decimalToRational(fx.rate));
              posUsd = asUsd(rationalToDecimal(posUsdRat));
              const disp = computeDisplayRational(localValRat, localValue.currency, posUsdRat);
              if (disp === null) {
                allPricedHaveDisplay = false;
                accountIncomplete = true;
                viewIncomplete = true;
              } else {
                posDisplay = disp.money;
                posDisplayRat = disp.rat;
                accountDisplayRats.push(disp.rat);
              }
              valuationSource = "market";
              valuation = {
                kind: "quoted",
                valuationSource: "market",
                price: pricePoint,
                localValue,
                fx: fx.fx,
                usd: posUsd,
                display: posDisplay,
                stale: priceStale || fx.stale,
                priceRebasedForCorporateAction,
              };
              accountUsdRats.push(posUsdRat);
            }
          }
        }
      }

      const posEntry: PositionValuation = {
        accountId: sel.account.id,
        captureId: lineCapture.id,
        lineNo: line.line_no,
        aliasId: line.alias_id,
        bucket: line.bucket,
        instrumentId: instrument.id,
        instrumentClass: instrument.class,
        symbol: instrument.symbol,
        market: instrument.market,
        currency: instrument.currency,
        rawQty,
        qty: adjustedQty,
        corporateActionAdjustments: adjustments,
        priceRebasedForCorporateAction,
        catchUp,
        captureAsOf: lineCapture.asOf,
        captureRecordedAt: lineCapture.recordedAt,
        sourceAsOf: lineCapture.sourceAsOf,
        carriedForwardFromCaptureId,
        valuationSource,
        valuation,
        usd: posUsd,
        display: posDisplay,
      };
      allPositions.push(posEntry);
      exactRationalsByPos.set(posEntry, { qtyRat: adjustedQtyRat, usdRat: posUsdRat, displayRat: posDisplayRat });
    }

    const accountUsdRat = sumRationals(accountUsdRats);
    const accountUsd = asUsd(rationalToDecimal(accountUsdRat));
    allAccountUsdRats.push(accountUsdRat);
    let accountDisplay: Money | null;
    if (policy.display === USD_CURRENCY) {
      accountDisplay = { amount: accountUsd, currency: USD_CURRENCY };
      allAccountDisplayRats.push(accountUsdRat);
    } else if (!allPricedHaveDisplay || (accountDisplayRats.length === 0 && displayFxRate === null)) {
      accountDisplay = null;
    } else {
      const accountDisplayRat = sumRationals(accountDisplayRats);
      accountDisplay = { amount: rationalToDecimal(accountDisplayRat), currency: policy.display };
      allAccountDisplayRats.push(accountDisplayRat);
    }
    if (policy.display !== USD_CURRENCY && accountDisplay === null) {
      accountIncomplete = true;
      viewIncomplete = true;
    }

    accountSummaries.push({
      accountId: sel.account.id,
      label: resolvedAccountLabels.get(sel.account.id) ?? sel.account.label,
      source: sel.accountSource,
      status: sel.status,
      captureId: sel.dataCapture?.id ?? null,
      latestAttemptCaptureId: sel.latestAttemptCapture?.id ?? null,
      captureAsOf: sel.dataCapture?.asOf ?? null,
      captureRecordedAt: sel.dataCapture?.recordedAt ?? null,
      sourceAsOf: sel.dataCapture?.sourceAsOf ?? null,
      slot: sel.dataCapture?.effectiveSlot ?? null,
      catchUp: sel.catchUp,
      positionCount: items.length,
      usd: accountUsd,
      display: accountDisplay,
      incomplete: accountIncomplete,
    });
  }

  // Deterministic ordering for positions and account summaries
  allPositions.sort((a, b) => {
    if (a.accountId !== b.accountId) return a.accountId - b.accountId;
    if (a.captureId !== b.captureId) return a.captureId - b.captureId;
    return a.lineNo - b.lineNo;
  });
  accountSummaries.sort((a, b) => a.accountId - b.accountId);

  // 13. Aggregate holdings by instrumentId using exact BigInt rationals (never merging instrumentId === null)
  const boundGroups = new Map<InstrumentId, PositionValuation[]>();
  const unboundPositions: PositionValuation[] = [];

  for (const pos of allPositions) {
    if (pos.instrumentId === null) {
      unboundPositions.push(pos);
    } else {
      const list = boundGroups.get(pos.instrumentId);
      if (list) list.push(pos);
      else boundGroups.set(pos.instrumentId, [pos]);
    }
  }

  const holdings: HoldingSummary[] = [];

  for (const instId of Array.from(boundGroups.keys()).sort((a, b) => a - b)) {
    const lines = boundGroups.get(instId) ?? [];
    const inst = instrumentById.get(instId);
    const rawQty = sumDecimals(lines.map((l) => l.rawQty));
    const qty = rationalToDecimal(sumRationals(lines.map((l) => exactRationalsByPos.get(l)?.qtyRat ?? decimalToRational(l.qty))));
    const allPriced = lines.every((l) => l.usd !== null);
    const holdingUsd = allPriced
      ? asUsd(
          rationalToDecimal(
            sumRationals(lines.map((l) => exactRationalsByPos.get(l)?.usdRat ?? decimalToRational(l.usd as Decimal))),
          ),
        )
      : null;
    const allHaveDisplay = allPriced && lines.every((l) => l.display !== null);
    const holdingDisplay: Money | null = allHaveDisplay
      ? {
          amount: rationalToDecimal(
            sumRationals(
              lines.map((l) => exactRationalsByPos.get(l)?.displayRat ?? decimalToRational((l.display as Money).amount)),
            ),
          ),
          currency: policy.display,
        }
      : null;
    const accounts = Array.from(new Set(lines.map((l) => l.accountId))).sort((a, b) => a - b);

    const adjMap = new Map<CorporateActionId, CorporateActionAdjustment>();
    for (const line of lines) {
      for (const adj of line.corporateActionAdjustments) {
        adjMap.set(adj.corporateActionId, adj);
      }
    }
    const corporateActionAdjustments = Array.from(adjMap.values()).sort((a, b) => {
      const dateDiff = compareStrings(a.effectiveDate, b.effectiveDate);
      if (dateDiff !== 0) return dateDiff;
      return a.corporateActionId - b.corporateActionId;
    });

    holdings.push({
      instrumentId: instId,
      instrumentClass: inst?.class ?? null,
      symbol: inst?.symbol ?? null,
      market: inst?.market ?? null,
      currency: inst?.currency ?? null,
      name: resolvedInstrumentNames.get(instId) ?? inst?.name ?? null,
      rawQty,
      qty,
      usd: holdingUsd,
      display: holdingDisplay,
      incomplete: !allPriced || (policy.display !== USD_CURRENCY && holdingDisplay === null),
      accounts,
      corporateActionAdjustments,
      lines,
    });
  }

  for (const pos of unboundPositions) {
    holdings.push({
      instrumentId: null,
      instrumentClass: null,
      symbol: null,
      market: null,
      currency: null,
      name: null,
      rawQty: pos.rawQty,
      qty: pos.qty,
      usd: pos.usd,
      display: pos.display,
      incomplete: pos.usd === null || (policy.display !== USD_CURRENCY && pos.display === null),
      accounts: [pos.accountId],
      corporateActionAdjustments: [],
      lines: [pos],
    });
  }

  // 14. Sort gaps deterministically & compute portfolio totals (V3: any incomplete gap forces total.incomplete = true)
  gaps.sort((a, b) => compareStrings(gapSortKey(a), gapSortKey(b)));

  if (gaps.some((g) => INCOMPLETE_GAP_KINDS.has(g.kind))) {
    viewIncomplete = true;
  }

  const totalUsd = asUsd(rationalToDecimal(sumRationals(allAccountUsdRats)));
  const allAccountsHaveDisplay = accountSummaries.every((a) => a.display !== null);
  const totalDisplay: Money | null =
    policy.display === USD_CURRENCY
      ? { amount: totalUsd, currency: USD_CURRENCY }
      : !allAccountsHaveDisplay || (accountSummaries.length === 0 && displayFxRate === null)
        ? null
        : { amount: rationalToDecimal(sumRationals(allAccountDisplayRats)), currency: policy.display };
  if (policy.display !== USD_CURRENCY && totalDisplay === null) {
    viewIncomplete = true;
  }

  const knownCorporateActions: KnownCorporateAction[] = [];
  for (const instId of Array.from(heldInstrumentIds).sort((a, b) => a - b)) {
    const inst = instrumentById.get(instId);
    if (!inst) continue;
    const viewMarketDate = instantToLocalDate(cutoff, getMarketTimeZone(inst.market));
    const actions = corporateActionsByInstrument.get(instId) ?? [];
    for (const ca of actions) {
      if (ca.effective_date <= viewMarketDate) {
        knownCorporateActions.push({
          corporateActionId: ca.id,
          instrumentId: ca.instrument_id,
          effectiveDate: ca.effective_date,
          kind: ca.kind,
          ratioNum: ca.ratio_num,
          ratioDen: ca.ratio_den,
        });
      }
    }
  }
  knownCorporateActions.sort((a, b) => {
    if (a.instrumentId !== b.instrumentId) return a.instrumentId - b.instrumentId;
    const dateDiff = compareStrings(a.effectiveDate, b.effectiveDate);
    if (dateDiff !== 0) return dateDiff;
    return a.corporateActionId - b.corporateActionId;
  });

  return {
    key,
    accounts: accountSummaries,
    positions: allPositions,
    holdings,
    gaps,
    incomplete: viewIncomplete,
    total: {
      usd: totalUsd,
      display: totalDisplay,
      displayFx: displayFxRecord,
      incomplete: viewIncomplete,
      hasGaps: gaps.length > 0,
    },
    knownCorporateActions,
  };
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort(compareStrings)) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Produces a deterministic canonical JSON representation of a `HoldingsView` (V4 byte-for-byte reproducibility).
 */
export function serializeHoldingsView(view: HoldingsView): string {
  return JSON.stringify(canonicalizeValue(view));
}
