import {
  absDecimal,
  addDecimal,
  allocateLargestRemainder,
  asUsd,
  type Currency,
  compareDecimal,
  type Decimal,
  divDecimal,
  type Instant,
  isDecimal,
  isZeroDecimal,
  MAX_DECIMAL_SCALE,
  type Money,
  mulDecimal,
  negateDecimal,
  parseCurrency,
  parseInstant,
  roundDecimal,
  subDecimal,
  sumDecimals,
  type Usd,
} from "@chaosland/kernel";
import { DEFAULT_SIMPLE_SPLIT_RATIOS } from "./calendar.js";
import type {
  AccountHoldingsStatus,
  AccountHoldingsSummary,
  HoldingsView,
  KnownCorporateAction,
  PositionValuation,
  PositionValuationDetail,
  ResolvedViewKey,
  ValuationSource,
} from "./holdings.js";
import { LedgerValidationError } from "./repository.js";
import type { AccountId, AliasId, CaptureId, InstrumentClass, InstrumentId, Market, PricePointRecord } from "./types.js";

const USD_CURRENCY = "USD" as Currency;
const ZERO_DECIMAL = "0" as Decimal;
const ZERO_USD = asUsd(ZERO_DECIMAL);
const ONE_DECIMAL = "1" as Decimal;
const DEFAULT_DISPLAY_SCALE = 2;
const REPEATING_DECIMAL_SCALE = 28;
const DEFAULT_CA_RATIO_TOLERANCE = "0.01" as Decimal;
const DEFAULT_CA_VALUE_TOLERANCE = "0.1" as Decimal;
const MAX_TOTAL_USD_ROUNDING_TOLERANCE = "0.00000000000000000001" as Decimal; // 1e-20 (covers 28dp repeating rationals)

const VALID_ACCOUNT_STATUSES = new Set<AccountHoldingsStatus>([
  "ok",
  "partial",
  "carried-forward",
  "failed-no-history",
  "never-captured",
]);

export type DiffOptions = {
  /**
   * Defaults to `false`. When `false`, `a.key.knownAt !== b.key.knownAt` throws `LedgerValidationError`
   * (`code: "MISMATCHED_KNOWN_AT"`). Set to `true` only for explicit cross-`knownAt` diagnostic diffs,
   * where instrument re-bindings are surfaced as `reason: "instrument-changed"`.
   */
  readonly allowDifferentKnownAt?: boolean;
  /**
   * Display-layer rounding scale for §8-F largest-remainder allocation.
   * Defaults to `2`; must be a safe integer in `[0, MAX_DECIMAL_SCALE]`.
   */
  readonly displayScale?: number;
  /**
   * Relative tolerance for matching `qty_b / qty_a` against simple split ratios (default `"0.01"`, ±1%).
   */
  readonly corporateActionRatioTolerance?: Decimal;
  /**
   * Relative tolerance for local market-value stability when flagging suspected splits (default `"0.1"`, ±10%).
   */
  readonly corporateActionValueTolerance?: Decimal;
  /**
   * Simple split / reverse-split candidate ratios `[num, den]` (defaults to `DEFAULT_SIMPLE_SPLIT_RATIOS`).
   */
  readonly corporateActionRatios?: readonly (readonly [number, number])[];
};

export type DiffHoldingRef = {
  readonly accountId: AccountId;
  readonly bucket: string;
  readonly aliasId: AliasId;
  readonly occurrenceIndex: number;
  readonly instrumentId: InstrumentId | null;
  readonly instrumentClass: InstrumentClass | null;
  readonly symbol: string | null;
  readonly market: Market | null;
  readonly currency: Currency | null;
  readonly beforeCaptureId: CaptureId | null;
  readonly beforeLineNo: number | null;
  readonly afterCaptureId: CaptureId | null;
  readonly afterLineNo: number | null;
};

export type DecomposedHoldingChange = {
  readonly reason: "price" | "quantity" | "mixed";
  readonly holding: DiffHoldingRef;
  readonly valuationSource: ValuationSource;
  readonly localCurrency: Currency;
  readonly beforeQty: Decimal;
  readonly afterQty: Decimal;
  readonly beforeUnitPrice: Decimal | null;
  readonly afterUnitPrice: Decimal | null;
  readonly beforeLocalValue: Money;
  readonly afterLocalValue: Money;
  readonly beforeFx: Decimal;
  readonly afterFx: Decimal;
  readonly beforeUsd: Usd;
  readonly afterUsd: Usd;
  readonly quantityEffect: Usd;
  readonly priceEffect: Usd;
  readonly fxEffect: Usd;
  readonly usdEffect: Usd;
  readonly displayEffect: Money | null;
  readonly note?: string;
};

export type OpenedHoldingChange = {
  readonly reason: "opened";
  readonly holding: DiffHoldingRef;
  readonly afterQty: Decimal;
  readonly afterUsd: Usd;
  readonly usdEffect: Usd;
  readonly displayEffect: Money | null;
};

export type ClosedHoldingChange = {
  readonly reason: "closed";
  readonly holding: DiffHoldingRef;
  readonly beforeQty: Decimal;
  readonly beforeUsd: Usd;
  readonly usdEffect: Usd;
  readonly displayEffect: Money | null;
};

export type TrackingStartedChange = {
  readonly reason: "tracking-started";
  readonly holding: DiffHoldingRef;
  readonly afterQty: Decimal;
  readonly afterUsd: Usd;
  readonly usdEffect: Usd;
  readonly displayEffect: Money | null;
};

export type SourceMissingChange = {
  readonly reason: "source-missing";
  readonly accountId: AccountId;
  readonly bucket: string | null;
  readonly failureCaptureId: CaptureId | null;
  readonly lostPositionCount: number;
  readonly beforeUsd: Usd;
  readonly afterUsd: Usd;
  readonly usdEffect: Usd;
  readonly displayEffect: Money | null;
};

export type PricedHoldingChange = {
  readonly reason: "priced";
  readonly holding: DiffHoldingRef;
  readonly beforeWhy: "no-price" | "no-fx" | "unbound-alias";
  readonly afterValuationSource: ValuationSource;
  readonly afterQty: Decimal;
  readonly afterUsd: Usd;
  readonly usdEffect: Usd;
  readonly displayEffect: Money | null;
};

export type UnpricedHoldingChange = {
  readonly reason: "unpriced";
  readonly holding: DiffHoldingRef;
  readonly beforeValuationSource: ValuationSource;
  readonly why: "no-price" | "no-fx" | "unbound-alias";
  readonly beforeQty: Decimal;
  readonly beforeUsd: Usd;
  readonly usdEffect: Usd;
  readonly displayEffect: Money | null;
};

export type InstrumentChangedChange = {
  readonly reason: "instrument-changed";
  readonly holding: DiffHoldingRef;
  readonly beforeInstrumentId: InstrumentId | null;
  readonly afterInstrumentId: InstrumentId | null;
  readonly beforeSymbol: string | null;
  readonly afterSymbol: string | null;
  readonly beforeUsd: Usd;
  readonly afterUsd: Usd;
  readonly usdEffect: Usd;
  readonly displayEffect: Money | null;
};

export type ValuationSourceChange = {
  readonly reason: "valuation-source";
  readonly holding: DiffHoldingRef;
  readonly fromSource: ValuationSource;
  readonly toSource: ValuationSource;
  readonly fromCurrency: Currency;
  readonly toCurrency: Currency;
  readonly beforeUsd: Usd;
  readonly afterUsd: Usd;
  readonly usdEffect: Usd;
  readonly displayEffect: Money | null;
  readonly note: string;
};

export type CurrencyChangedChange = {
  readonly reason: "currency-changed";
  readonly holding: DiffHoldingRef;
  readonly valuationSource: ValuationSource;
  readonly fromCurrency: Currency;
  readonly toCurrency: Currency;
  readonly beforeUsd: Usd;
  readonly afterUsd: Usd;
  readonly usdEffect: Usd;
  readonly displayEffect: Money | null;
  readonly note: string;
};

export type SuspectedCorporateActionChange = {
  readonly reason: "suspected-corporate-action";
  readonly holding: DiffHoldingRef;
  readonly ratio: readonly [number, number];
  readonly direction: "split" | "reverse-split";
  readonly beforeQty: Decimal;
  readonly afterQty: Decimal;
  readonly beforeLocalValue: Money;
  readonly afterLocalValue: Money;
  readonly beforeUsd: Usd;
  readonly afterUsd: Usd;
  readonly usdEffect: Usd;
  readonly displayEffect: Money | null;
  readonly note: string;
};

export type DisplayFxChange = {
  readonly reason: "display-fx";
  readonly displayCurrency: Currency;
  readonly beforeTotalUsd: Usd;
  readonly beforeUsdPerDisplay: Decimal;
  readonly afterUsdPerDisplay: Decimal;
  readonly usdEffect: Usd;
  readonly displayEffect: Money;
  readonly exact: boolean;
};

export type VisibilityChange = {
  readonly reason: "visibility-changed";
  readonly direction: "hidden" | "unhidden";
  readonly accountId: AccountId;
  readonly beforeUsd: Usd;
  readonly afterUsd: Usd;
  readonly usdEffect: Usd;
  readonly displayEffect: Money | null;
};

export type RoundingAdjustmentChange = {
  readonly reason: "rounding-adjustment";
  readonly usdEffect: Usd;
  readonly displayEffect: Money | null;
  readonly note: string;
};

export type HoldingChange =
  | DecomposedHoldingChange
  | OpenedHoldingChange
  | ClosedHoldingChange
  | TrackingStartedChange
  | SourceMissingChange
  | VisibilityChange
  | PricedHoldingChange
  | UnpricedHoldingChange
  | InstrumentChangedChange
  | ValuationSourceChange
  | CurrencyChangedChange
  | SuspectedCorporateActionChange
  | DisplayFxChange
  | RoundingAdjustmentChange;

export type RoundedChangesResult = {
  readonly scale: number;
  readonly rows: readonly Decimal[];
  readonly totalDelta: Decimal;
};

export type HoldingsDiffRounded = {
  readonly scale: number;
  readonly usd: {
    readonly rows: readonly Usd[];
    readonly totalDelta: Usd;
  };
  readonly display: {
    readonly currency: Currency;
    readonly rows: readonly Money[];
    readonly totalDelta: Money;
  } | null;
};

export type HoldingsDiffTotal = {
  readonly beforeUsd: Usd;
  readonly afterUsd: Usd;
  readonly usdDelta: Usd;
  readonly displayCurrency: Currency;
  readonly beforeDisplay: Money | null;
  readonly afterDisplay: Money | null;
  readonly displayDelta: Money | null;
  readonly displayFxEffect: Money | null;
  readonly displayExact: boolean;
  readonly displayIncomplete: boolean;
  readonly quantityEffect: Usd;
  readonly priceEffect: Usd;
  readonly fxEffect: Usd;
};

export type HoldingsDiff = {
  readonly from: ResolvedViewKey;
  readonly to: ResolvedViewKey;
  readonly changes: readonly HoldingChange[];
  readonly displayFx: DisplayFxChange | null;
  readonly total: HoldingsDiffTotal;
  readonly rounded: HoldingsDiffRounded;
};

type BigRational = {
  readonly num: bigint;
  readonly den: bigint;
};

const ZERO_RATIONAL: BigRational = { num: 0n, den: 1n };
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
  if (num === 0n) return ZERO_RATIONAL;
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
  const dot = unsigned.indexOf(".");
  if (dot === -1) {
    const num = BigInt(unsigned);
    return { num: negative ? -num : num, den: 1n };
  }
  const intPart = unsigned.slice(0, dot);
  const fracPart = unsigned.slice(dot + 1);
  const digits = BigInt(intPart + fracPart);
  const den = 10n ** BigInt(fracPart.length);
  return normalizeRational(negative ? -digits : digits, den);
}

function addRational(a: BigRational, b: BigRational): BigRational {
  if (a.num === 0n) return b;
  if (b.num === 0n) return a;
  return normalizeRational(a.num * b.den + b.num * a.den, a.den * b.den);
}

function subRational(a: BigRational, b: BigRational): BigRational {
  if (b.num === 0n) return a;
  if (a.num === 0n) return { num: -b.num, den: b.den };
  return normalizeRational(a.num * b.den - b.num * a.den, a.den * b.den);
}

function mulRational(a: BigRational, b: BigRational): BigRational {
  if (a.num === 0n || b.num === 0n) return ZERO_RATIONAL;
  return normalizeRational(a.num * b.num, a.den * b.den);
}

function divRational(a: BigRational, b: BigRational): BigRational {
  if (b.num === 0n) {
    throw new LedgerValidationError("Division by zero in rational computation", "DIVISION_BY_ZERO");
  }
  if (a.num === 0n) return ZERO_RATIONAL;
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

function roundRationalHalfEvenToUnits(value: BigRational, scale: number): bigint {
  const r = normalizeRational(value.num, value.den);
  if (r.num === 0n) return 0n;
  const negative = r.num < 0n;
  const absNum = negative ? -r.num : r.num;
  const scaledDividend = absNum * 10n ** BigInt(scale);
  let q = scaledDividend / r.den;
  const rem = scaledDividend % r.den;
  const twiceRem = rem * 2n;
  if (twiceRem > r.den || (twiceRem === r.den && (q & 1n) === 1n)) {
    q += 1n;
  }
  return negative && q !== 0n ? -q : q;
}

function rationalToDecimal28(value: BigRational): Decimal {
  return formatScaledBigInt(roundRationalHalfEvenToUnits(value, REPEATING_DECIMAL_SCALE), REPEATING_DECIMAL_SCALE);
}

/**
 * Attempts to compute `1 / fx` as an exact finite `Decimal` using `divDecimal(..., { trapInexact: true })`.
 * Returns `null` when `1 / fx` is a repeating decimal (prime factor other than 2 or 5 in the reduced numerator of `fx`)
 * or would exceed `MAX_DECIMAL_SCALE`.
 */
function tryExactReciprocalDecimal(fx: Decimal): Decimal | null {
  const rat = decimalToRational(fx);
  if (rat.num <= 0n) return null;
  let rem = rat.num;
  let pow2 = 0;
  let pow5 = 0;
  while (rem % 2n === 0n) {
    rem /= 2n;
    pow2 += 1;
  }
  while (rem % 5n === 0n) {
    rem /= 5n;
    pow5 += 1;
  }
  if (rem !== 1n) return null;
  const requiredScale = Math.max(pow2, pow5);
  if (requiredScale > MAX_DECIMAL_SCALE) return null;
  const res = divDecimal(ONE_DECIMAL, fx, { scale: requiredScale, trapInexact: true });
  return res.ok ? res.value : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeDescribe(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  const t = typeof value;
  if (t === "string") return value as string;
  if (t === "number" || t === "boolean" || t === "bigint") return String(value);
  if (t === "symbol") return Symbol.prototype.toString.call(value);
  if (t === "function") return "[Function]";
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return "[Object]";
  }
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function assertValidDecimalField(value: unknown, field: string): Decimal {
  if (typeof value !== "string" || !isDecimal(value)) {
    throw new LedgerValidationError(
      `${field} must be a canonical Decimal string, got '${safeDescribe(value)}'`,
      "INVALID_DECIMAL",
      field,
    );
  }
  return value;
}

function assertValidCurrencyField(value: unknown, field: string): Currency {
  if (typeof value !== "string") {
    throw new LedgerValidationError(
      `${field} must be a valid Currency string, got '${safeDescribe(value)}'`,
      "INVALID_CURRENCY",
      field,
    );
  }
  const parsed = parseCurrency(value);
  if (!parsed.ok) {
    throw new LedgerValidationError(`${field} must be a valid Currency, got '${value}'`, "INVALID_CURRENCY", field);
  }
  return parsed.value;
}

function assertValidInstantField(value: unknown, field: string): Instant {
  if (typeof value !== "string") {
    throw new LedgerValidationError(
      `${field} must be a valid Instant string, got '${safeDescribe(value)}'`,
      "INVALID_INSTANT",
      field,
    );
  }
  const parsed = parseInstant(value);
  if (!parsed.ok) {
    throw new LedgerValidationError(`${field} must be a valid Instant, got '${value}'`, "INVALID_INSTANT", field);
  }
  return parsed.value;
}

function assertPositiveSafeInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new LedgerValidationError(
      `${field} must be a positive safe integer, got '${safeDescribe(value)}'`,
      "INVALID_INTEGER",
      field,
    );
  }
  return value;
}

function assertValidMoneyField(value: unknown, field: string): Money {
  if (!isPlainRecord(value)) {
    throw new LedgerValidationError(`${field} must be a valid Money object`, "INVALID_MONEY", field);
  }
  const amount = assertValidDecimalField(value.amount, `${field}.amount`);
  const currency = assertValidCurrencyField(value.currency, `${field}.currency`);
  return { amount, currency };
}

function assertValidFxRecord(value: unknown, field: string): PricePointRecord | "base" {
  if (value === "base") return "base";
  if (!isPlainRecord(value) || !isPlainRecord(value.price)) {
    throw new LedgerValidationError(`${field} must be 'base' or a valid PricePointRecord`, "INVALID_FX", field);
  }
  const amount = assertValidDecimalField(value.price.amount, `${field}.price.amount`);
  if (compareDecimal(amount, ZERO_DECIMAL) <= 0) {
    throw new LedgerValidationError(
      `${field}.price.amount must be positive, got '${amount}'`,
      "INVALID_FX",
      `${field}.price.amount`,
    );
  }
  assertValidCurrencyField(value.price.currency, `${field}.price.currency`);
  return value as PricePointRecord;
}

function validateHoldingsView(view: unknown, label: "a" | "b"): HoldingsView {
  if (!isPlainRecord(view)) {
    throw new LedgerValidationError(`${label} must be a valid HoldingsView object`, "INVALID_HOLDINGS_VIEW", label);
  }
  if (!isPlainRecord(view.key)) {
    throw new LedgerValidationError(
      `${label}.key must be a valid ResolvedViewKey object`,
      "INVALID_HOLDINGS_VIEW",
      `${label}.key`,
    );
  }
  assertValidInstantField(view.key.cutoff, `${label}.key.cutoff`);
  if (view.key.knownAt !== null) {
    assertValidInstantField(view.key.knownAt, `${label}.key.knownAt`);
  }
  if (!isPlainRecord(view.key.policy)) {
    throw new LedgerValidationError(
      `${label}.key.policy must be a valid ViewPolicy object`,
      "INVALID_HOLDINGS_VIEW",
      `${label}.key.policy`,
    );
  }
  const displayCurrency = assertValidCurrencyField(view.key.policy.display, `${label}.key.policy.display`);
  if (!Array.isArray(view.key.policy.hidden)) {
    throw new LedgerValidationError(
      `${label}.key.policy.hidden must be an array of positive safe integer AccountIds`,
      "INVALID_HOLDINGS_VIEW",
      `${label}.key.policy.hidden`,
    );
  }
  for (let i = 0; i < view.key.policy.hidden.length; i += 1) {
    assertPositiveSafeInt(view.key.policy.hidden[i], `${label}.key.policy.hidden[${i}]`);
  }

  if (!Array.isArray(view.accounts)) {
    throw new LedgerValidationError(`${label}.accounts must be an array`, "INVALID_HOLDINGS_VIEW", `${label}.accounts`);
  }
  for (let i = 0; i < view.accounts.length; i += 1) {
    const acct = view.accounts[i];
    if (!isPlainRecord(acct)) {
      throw new LedgerValidationError(
        `${label}.accounts[${i}] must be an object`,
        "INVALID_HOLDINGS_VIEW",
        `${label}.accounts[${i}]`,
      );
    }
    assertPositiveSafeInt(acct.accountId, `${label}.accounts[${i}].accountId`);
    if (typeof acct.status !== "string" || !VALID_ACCOUNT_STATUSES.has(acct.status as AccountHoldingsStatus)) {
      throw new LedgerValidationError(
        `${label}.accounts[${i}].status is invalid: '${safeDescribe(acct.status)}'`,
        "INVALID_HOLDINGS_VIEW",
        `${label}.accounts[${i}].status`,
      );
    }
    assertValidDecimalField(acct.usd, `${label}.accounts[${i}].usd`);
  }

  if (!Array.isArray(view.holdings)) {
    throw new LedgerValidationError(`${label}.holdings must be an array`, "INVALID_HOLDINGS_VIEW", `${label}.holdings`);
  }
  for (let i = 0; i < view.holdings.length; i += 1) {
    if (!isPlainRecord(view.holdings[i])) {
      throw new LedgerValidationError(
        `${label}.holdings[${i}] must be an object`,
        "INVALID_HOLDINGS_VIEW",
        `${label}.holdings[${i}]`,
      );
    }
  }

  if (!Array.isArray(view.positions)) {
    throw new LedgerValidationError(`${label}.positions must be an array`, "INVALID_HOLDINGS_VIEW", `${label}.positions`);
  }
  const pricedPositionUsds: Decimal[] = [];
  for (let i = 0; i < view.positions.length; i += 1) {
    const pos = view.positions[i];
    if (!isPlainRecord(pos)) {
      throw new LedgerValidationError(
        `${label}.positions[${i}] must be an object`,
        "INVALID_HOLDINGS_VIEW",
        `${label}.positions[${i}]`,
      );
    }
    assertPositiveSafeInt(pos.accountId, `${label}.positions[${i}].accountId`);
    assertPositiveSafeInt(pos.captureId, `${label}.positions[${i}].captureId`);
    assertPositiveSafeInt(pos.lineNo, `${label}.positions[${i}].lineNo`);
    assertPositiveSafeInt(pos.aliasId, `${label}.positions[${i}].aliasId`);
    if (pos.instrumentId !== null) {
      assertPositiveSafeInt(pos.instrumentId, `${label}.positions[${i}].instrumentId`);
    }
    if (typeof pos.bucket !== "string") {
      throw new LedgerValidationError(
        `${label}.positions[${i}].bucket must be a string`,
        "INVALID_HOLDINGS_VIEW",
        `${label}.positions[${i}].bucket`,
      );
    }
    assertValidDecimalField(pos.qty, `${label}.positions[${i}].qty`);
    if (!Array.isArray(pos.corporateActionAdjustments)) {
      throw new LedgerValidationError(
        `${label}.positions[${i}].corporateActionAdjustments must be an array`,
        "INVALID_HOLDINGS_VIEW",
        `${label}.positions[${i}].corporateActionAdjustments`,
      );
    }
    for (let j = 0; j < pos.corporateActionAdjustments.length; j += 1) {
      const adj = pos.corporateActionAdjustments[j];
      if (!isPlainRecord(adj)) {
        throw new LedgerValidationError(
          `${label}.positions[${i}].corporateActionAdjustments[${j}] must be an object`,
          "INVALID_HOLDINGS_VIEW",
          `${label}.positions[${i}].corporateActionAdjustments[${j}]`,
        );
      }
      assertPositiveSafeInt(adj.corporateActionId, `${label}.positions[${i}].corporateActionAdjustments[${j}].corporateActionId`);
      if (adj.ratioNum !== undefined) {
        const ratioNum = assertValidDecimalField(
          adj.ratioNum,
          `${label}.positions[${i}].corporateActionAdjustments[${j}].ratioNum`,
        );
        if (compareDecimal(ratioNum, ZERO_DECIMAL) <= 0) {
          throw new LedgerValidationError(
            `${label}.positions[${i}].corporateActionAdjustments[${j}].ratioNum must be positive`,
            "INVALID_HOLDINGS_VIEW",
            `${label}.positions[${i}].corporateActionAdjustments[${j}].ratioNum`,
          );
        }
      }
      if (adj.ratioDen !== undefined) {
        const ratioDen = assertValidDecimalField(
          adj.ratioDen,
          `${label}.positions[${i}].corporateActionAdjustments[${j}].ratioDen`,
        );
        if (compareDecimal(ratioDen, ZERO_DECIMAL) <= 0) {
          throw new LedgerValidationError(
            `${label}.positions[${i}].corporateActionAdjustments[${j}].ratioDen must be positive`,
            "INVALID_HOLDINGS_VIEW",
            `${label}.positions[${i}].corporateActionAdjustments[${j}].ratioDen`,
          );
        }
      }
    }
    if (pos.valuationSource !== null && pos.valuationSource !== "reported" && pos.valuationSource !== "market") {
      throw new LedgerValidationError(
        `${label}.positions[${i}].valuationSource must be 'reported', 'market', or null`,
        "INVALID_HOLDINGS_VIEW",
        `${label}.positions[${i}].valuationSource`,
      );
    }
    if (!isPlainRecord(pos.valuation) || typeof pos.valuation.kind !== "string") {
      throw new LedgerValidationError(
        `${label}.positions[${i}].valuation must be a valid PositionValuationDetail`,
        "INVALID_HOLDINGS_VIEW",
        `${label}.positions[${i}].valuation`,
      );
    }
    const val = pos.valuation;
    if (val.kind === "quoted") {
      assertValidMoneyField(val.localValue, `${label}.positions[${i}].valuation.localValue`);
      if (val.price !== "cash-par") {
        if (!isPlainRecord(val.price) || !isPlainRecord(val.price.price)) {
          throw new LedgerValidationError(
            `${label}.positions[${i}].valuation.price must be 'cash-par' or PricePointRecord`,
            "INVALID_HOLDINGS_VIEW",
            `${label}.positions[${i}].valuation.price`,
          );
        }
        assertValidDecimalField(val.price.price.amount, `${label}.positions[${i}].valuation.price.price.amount`);
        assertValidCurrencyField(val.price.price.currency, `${label}.positions[${i}].valuation.price.price.currency`);
      }
      assertValidFxRecord(val.fx, `${label}.positions[${i}].valuation.fx`);
      const posUsd = assertValidDecimalField(pos.usd, `${label}.positions[${i}].usd`);
      pricedPositionUsds.push(posUsd);
    } else if (val.kind === "reported") {
      assertValidMoneyField(val.localValue, `${label}.positions[${i}].valuation.localValue`);
      assertValidFxRecord(val.fx, `${label}.positions[${i}].valuation.fx`);
      const posUsd = assertValidDecimalField(pos.usd, `${label}.positions[${i}].usd`);
      pricedPositionUsds.push(posUsd);
    } else if (val.kind === "unpriced") {
      if (pos.usd !== null) {
        throw new LedgerValidationError(
          `${label}.positions[${i}].usd must be null when valuation.kind is 'unpriced'`,
          "INVALID_HOLDINGS_VIEW",
          `${label}.positions[${i}].usd`,
        );
      }
      if (val.why !== "no-price" && val.why !== "no-fx" && val.why !== "unbound-alias") {
        throw new LedgerValidationError(
          `${label}.positions[${i}].valuation.why is invalid: '${safeDescribe(val.why)}'`,
          "INVALID_HOLDINGS_VIEW",
          `${label}.positions[${i}].valuation.why`,
        );
      }
    } else {
      throw new LedgerValidationError(
        `${label}.positions[${i}].valuation.kind is invalid: '${safeDescribe(val.kind)}'`,
        "INVALID_HOLDINGS_VIEW",
        `${label}.positions[${i}].valuation.kind`,
      );
    }
  }

  if (!isPlainRecord(view.total)) {
    throw new LedgerValidationError(
      `${label}.total must be a valid HoldingsTotal object`,
      "INVALID_HOLDINGS_VIEW",
      `${label}.total`,
    );
  }
  const totalUsd = assertValidDecimalField(view.total.usd, `${label}.total.usd`);
  const positionsUsdSum = sumDecimals(pricedPositionUsds);
  const totalUsdDiff = absDecimal(subDecimal(totalUsd, positionsUsdSum));
  if (compareDecimal(totalUsdDiff, MAX_TOTAL_USD_ROUNDING_TOLERANCE) > 0) {
    throw new LedgerValidationError(
      `${label}.total.usd (${totalUsd}) is inconsistent with sum of priced positions (${positionsUsdSum})`,
      "INCONSISTENT_TOTAL_USD",
      `${label}.total.usd`,
    );
  }

  if (view.total.display !== null) {
    const dispMoney = assertValidMoneyField(view.total.display, `${label}.total.display`);
    if (dispMoney.currency !== displayCurrency) {
      throw new LedgerValidationError(
        `${label}.total.display.currency (${dispMoney.currency}) must match ${label}.key.policy.display (${displayCurrency})`,
        "INCONSISTENT_DISPLAY_CURRENCY",
        `${label}.total.display.currency`,
      );
    }
    if (displayCurrency === USD_CURRENCY) {
      const usdDispDiff = absDecimal(subDecimal(dispMoney.amount, totalUsd));
      if (compareDecimal(usdDispDiff, MAX_TOTAL_USD_ROUNDING_TOLERANCE) > 0) {
        throw new LedgerValidationError(
          `${label}.total.display.amount (${dispMoney.amount}) must equal ${label}.total.usd (${totalUsd}) when display currency is USD`,
          "INCONSISTENT_DISPLAY_TOTAL",
          `${label}.total.display.amount`,
        );
      }
    } else {
      if (view.total.displayFx === null || view.total.displayFx === "base") {
        throw new LedgerValidationError(
          `${label}.total.displayFx must be a positive PricePointRecord when display currency is ${displayCurrency} and total.display is non-null`,
          "INVALID_DISPLAY_FX",
          `${label}.total.displayFx`,
        );
      }
      const fxRec = assertValidFxRecord(view.total.displayFx, `${label}.total.displayFx`) as PricePointRecord;
      // Compare in USD space so tiny positive FX rates (e.g. 1e-9) do not amplify 28dp rounding tolerance:
      // |actualDisp * fx - totalUsd| <= MAX_TOTAL_USD_ROUNDING_TOLERANCE * (1 + fx)
      const fxRat = decimalToRational(fxRec.price.amount);
      const totalUsdRat = decimalToRational(totalUsd);
      const actualDispRat = decimalToRational(dispMoney.amount);
      const usdErrRat = subRational(mulRational(actualDispRat, fxRat), totalUsdRat);
      const maxErrRat = mulRational(decimalToRational(MAX_TOTAL_USD_ROUNDING_TOLERANCE), addRational(ONE_RATIONAL, fxRat));
      if (absBigInt(usdErrRat.num) * maxErrRat.den > maxErrRat.num * usdErrRat.den) {
        throw new LedgerValidationError(
          `${label}.total.display.amount (${dispMoney.amount}) is inconsistent with ${label}.total.usd (${totalUsd}) / displayFx (${fxRec.price.amount})`,
          "INCONSISTENT_DISPLAY_TOTAL",
          `${label}.total.display.amount`,
        );
      }
    }
  }

  if (!Array.isArray(view.gaps)) {
    throw new LedgerValidationError(`${label}.gaps must be an array`, "INVALID_HOLDINGS_VIEW", `${label}.gaps`);
  }
  for (let i = 0; i < view.gaps.length; i += 1) {
    const gap = view.gaps[i];
    if (!isPlainRecord(gap) || typeof gap.kind !== "string" || gap.kind.length === 0) {
      throw new LedgerValidationError(
        `${label}.gaps[${i}] must be a valid Gap object with a non-empty kind`,
        "INVALID_HOLDINGS_VIEW",
        `${label}.gaps[${i}]`,
      );
    }
    if (gap.kind === "source-partial") {
      assertPositiveSafeInt(gap.accountId, `${label}.gaps[${i}].accountId`);
      assertPositiveSafeInt(gap.captureId, `${label}.gaps[${i}].captureId`);
      if (typeof gap.bucket !== "string") {
        throw new LedgerValidationError(
          `${label}.gaps[${i}].bucket must be a string`,
          "INVALID_HOLDINGS_VIEW",
          `${label}.gaps[${i}].bucket`,
        );
      }
      if (gap.carriedForwardCaptureId !== null) {
        assertPositiveSafeInt(gap.carriedForwardCaptureId, `${label}.gaps[${i}].carriedForwardCaptureId`);
      }
    } else if (gap.kind === "source-failed") {
      assertPositiveSafeInt(gap.accountId, `${label}.gaps[${i}].accountId`);
      assertPositiveSafeInt(gap.captureId, `${label}.gaps[${i}].captureId`);
    }
  }

  if (view.knownCorporateActions !== undefined) {
    if (!Array.isArray(view.knownCorporateActions)) {
      throw new LedgerValidationError(
        `${label}.knownCorporateActions must be an array when provided`,
        "INVALID_HOLDINGS_VIEW",
        `${label}.knownCorporateActions`,
      );
    }
    for (let i = 0; i < view.knownCorporateActions.length; i += 1) {
      const ca = view.knownCorporateActions[i];
      if (!isPlainRecord(ca)) {
        throw new LedgerValidationError(
          `${label}.knownCorporateActions[${i}] must be an object`,
          "INVALID_HOLDINGS_VIEW",
          `${label}.knownCorporateActions[${i}]`,
        );
      }
      assertPositiveSafeInt(ca.corporateActionId, `${label}.knownCorporateActions[${i}].corporateActionId`);
      assertPositiveSafeInt(ca.instrumentId, `${label}.knownCorporateActions[${i}].instrumentId`);
      if (typeof ca.effectiveDate !== "string" || ca.effectiveDate.length === 0) {
        throw new LedgerValidationError(
          `${label}.knownCorporateActions[${i}].effectiveDate must be a non-empty string`,
          "INVALID_HOLDINGS_VIEW",
          `${label}.knownCorporateActions[${i}].effectiveDate`,
        );
      }
      if (typeof ca.kind !== "string" || ca.kind.length === 0) {
        throw new LedgerValidationError(
          `${label}.knownCorporateActions[${i}].kind must be a non-empty string`,
          "INVALID_HOLDINGS_VIEW",
          `${label}.knownCorporateActions[${i}].kind`,
        );
      }
      const ratioNum = assertValidDecimalField(ca.ratioNum, `${label}.knownCorporateActions[${i}].ratioNum`);
      const ratioDen = assertValidDecimalField(ca.ratioDen, `${label}.knownCorporateActions[${i}].ratioDen`);
      if (compareDecimal(ratioNum, ZERO_DECIMAL) <= 0) {
        throw new LedgerValidationError(
          `${label}.knownCorporateActions[${i}].ratioNum must be positive`,
          "INVALID_HOLDINGS_VIEW",
          `${label}.knownCorporateActions[${i}].ratioNum`,
        );
      }
      if (compareDecimal(ratioDen, ZERO_DECIMAL) <= 0) {
        throw new LedgerValidationError(
          `${label}.knownCorporateActions[${i}].ratioDen must be positive`,
          "INVALID_HOLDINGS_VIEW",
          `${label}.knownCorporateActions[${i}].ratioDen`,
        );
      }
    }
  }

  return view as HoldingsView;
}

type ValidatedDiffOptions = {
  readonly allowDifferentKnownAt: boolean;
  readonly displayScale: number;
  readonly caRatioTolerance: Decimal;
  readonly caValueTolerance: Decimal;
  readonly caRatios: readonly (readonly [number, number])[];
};

function validateDisplayScale(scale: unknown, field = "options.displayScale"): number {
  if (typeof scale !== "number" || !Number.isSafeInteger(scale) || scale < 0 || scale > MAX_DECIMAL_SCALE) {
    throw new LedgerValidationError(
      `${field} must be a safe integer in [0, ${MAX_DECIMAL_SCALE}], got '${safeDescribe(scale)}'`,
      "INVALID_DISPLAY_SCALE",
      field,
    );
  }
  return scale;
}

function validateDiffOptions(options: DiffOptions | undefined): ValidatedDiffOptions {
  if (options === undefined) {
    return {
      allowDifferentKnownAt: false,
      displayScale: DEFAULT_DISPLAY_SCALE,
      caRatioTolerance: DEFAULT_CA_RATIO_TOLERANCE,
      caValueTolerance: DEFAULT_CA_VALUE_TOLERANCE,
      caRatios: DEFAULT_SIMPLE_SPLIT_RATIOS,
    };
  }
  if (!isPlainRecord(options)) {
    throw new LedgerValidationError("options must be a plain object when provided", "INVALID_OPTIONS", "options");
  }
  if (options.allowDifferentKnownAt !== undefined && typeof options.allowDifferentKnownAt !== "boolean") {
    throw new LedgerValidationError(
      `options.allowDifferentKnownAt must be a boolean, got '${safeDescribe(options.allowDifferentKnownAt)}'`,
      "INVALID_OPTIONS",
      "options.allowDifferentKnownAt",
    );
  }
  const displayScale =
    options.displayScale === undefined
      ? DEFAULT_DISPLAY_SCALE
      : validateDisplayScale(options.displayScale, "options.displayScale");

  const caRatioTolerance =
    options.corporateActionRatioTolerance === undefined
      ? DEFAULT_CA_RATIO_TOLERANCE
      : assertValidDecimalField(options.corporateActionRatioTolerance, "options.corporateActionRatioTolerance");
  if (compareDecimal(caRatioTolerance, ZERO_DECIMAL) < 0) {
    throw new LedgerValidationError(
      "options.corporateActionRatioTolerance must be non-negative",
      "INVALID_OPTIONS",
      "options.corporateActionRatioTolerance",
    );
  }

  const caValueTolerance =
    options.corporateActionValueTolerance === undefined
      ? DEFAULT_CA_VALUE_TOLERANCE
      : assertValidDecimalField(options.corporateActionValueTolerance, "options.corporateActionValueTolerance");
  if (compareDecimal(caValueTolerance, ZERO_DECIMAL) < 0) {
    throw new LedgerValidationError(
      "options.corporateActionValueTolerance must be non-negative",
      "INVALID_OPTIONS",
      "options.corporateActionValueTolerance",
    );
  }

  let caRatios: readonly (readonly [number, number])[] = DEFAULT_SIMPLE_SPLIT_RATIOS;
  if (options.corporateActionRatios !== undefined) {
    if (!Array.isArray(options.corporateActionRatios)) {
      throw new LedgerValidationError(
        "options.corporateActionRatios must be an array of [num, den] pairs",
        "INVALID_OPTIONS",
        "options.corporateActionRatios",
      );
    }
    for (let i = 0; i < options.corporateActionRatios.length; i += 1) {
      const pair = options.corporateActionRatios[i];
      if (
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        typeof pair[0] !== "number" ||
        typeof pair[1] !== "number" ||
        !Number.isSafeInteger(pair[0]) ||
        !Number.isSafeInteger(pair[1]) ||
        pair[0] <= 0 ||
        pair[1] <= 0
      ) {
        throw new LedgerValidationError(
          `options.corporateActionRatios[${i}] must be a [positiveSafeInt, positiveSafeInt] tuple`,
          "INVALID_OPTIONS",
          `options.corporateActionRatios[${i}]`,
        );
      }
    }
    caRatios = options.corporateActionRatios;
  }

  return {
    allowDifferentKnownAt: options.allowDifferentKnownAt ?? false,
    displayScale,
    caRatioTolerance,
    caValueTolerance,
    caRatios,
  };
}

function hasValidCapture(acct: AccountHoldingsSummary | undefined): boolean {
  return acct !== undefined && (acct.status === "ok" || acct.status === "partial" || acct.status === "carried-forward");
}

function isUntrackedAccount(acct: AccountHoldingsSummary | undefined): boolean {
  return acct === undefined || acct.status === "never-captured" || acct.status === "failed-no-history";
}

function makeHoldingRef(posA: PositionValuation | null, posB: PositionValuation | null, occurrenceIndex: number): DiffHoldingRef {
  const primary = posB ?? (posA as PositionValuation);
  return {
    accountId: primary.accountId,
    bucket: primary.bucket,
    aliasId: primary.aliasId,
    occurrenceIndex,
    instrumentId: primary.instrumentId,
    instrumentClass: primary.instrumentClass,
    symbol: primary.symbol,
    market: primary.market,
    currency: primary.currency,
    beforeCaptureId: posA?.captureId ?? null,
    beforeLineNo: posA?.lineNo ?? null,
    afterCaptureId: posB?.captureId ?? null,
    afterLineNo: posB?.lineNo ?? null,
  };
}

function getValuationSource(pos: PositionValuation): ValuationSource {
  if (pos.valuationSource !== null) return pos.valuationSource;
  if (pos.valuation.kind === "reported") return "reported";
  return "market";
}

function getQuotedUnitPrice(pos: PositionValuation, val: Extract<PositionValuationDetail, { readonly kind: "quoted" }>): Decimal {
  if (val.price === "cash-par" || pos.instrumentClass === "cash") {
    return ONE_DECIMAL;
  }
  return val.price.price.amount;
}

function getFxRate(fx: PricePointRecord | "base"): Decimal {
  return fx === "base" ? ONE_DECIMAL : fx.price.amount;
}

type CorporateActionRatioEntry = {
  readonly corporateActionId: number;
  readonly ratioNum: Decimal;
  readonly ratioDen: Decimal;
};

function corporateActionsExplainQuantityMove(
  listA: readonly CorporateActionRatioEntry[] | undefined,
  listB: readonly CorporateActionRatioEntry[] | undefined,
  qtyA: Decimal,
  qtyB: Decimal,
  qtyCmp: -1 | 0 | 1,
  ratioTolerance: Decimal,
): boolean {
  const mapA = new Map<number, CorporateActionRatioEntry>();
  for (const ca of listA ?? []) {
    mapA.set(ca.corporateActionId, ca);
  }
  const mapB = new Map<number, CorporateActionRatioEntry>();
  for (const ca of listB ?? []) {
    mapB.set(ca.corporateActionId, ca);
  }

  let hasDiff = false;
  let netRatio: BigRational = ONE_RATIONAL;
  for (const [id, ca] of mapB) {
    if (!mapA.has(id)) {
      hasDiff = true;
      netRatio = mulRational(netRatio, divRational(decimalToRational(ca.ratioNum), decimalToRational(ca.ratioDen)));
    }
  }
  for (const [id, ca] of mapA) {
    if (!mapB.has(id)) {
      hasDiff = true;
      netRatio = divRational(netRatio, divRational(decimalToRational(ca.ratioNum), decimalToRational(ca.ratioDen)));
    }
  }
  if (!hasDiff) return false;

  // Direction of cumulative corporate action ratio must agree with observed quantity move
  if (qtyCmp > 0 && netRatio.num <= netRatio.den) return false;
  if (qtyCmp < 0 && netRatio.num >= netRatio.den) return false;

  // Magnitude check: |qtyB / qtyA - netRatio| <= netRatio * ratioTolerance
  const qtyARat = decimalToRational(qtyA);
  const qtyBRat = decimalToRational(qtyB);
  const expectedQtyB = mulRational(qtyARat, netRatio);
  const errRat = subRational(qtyBRat, expectedQtyB);
  const maxErrRat = mulRational(expectedQtyB, decimalToRational(ratioTolerance));
  return absBigInt(errRat.num) * maxErrRat.den <= maxErrRat.num * errRat.den;
}

function detectSuspectedQuantitySplit(
  posA: PositionValuation,
  posB: PositionValuation,
  localValA: Decimal,
  localValB: Decimal,
  knownCaA: readonly KnownCorporateAction[] | undefined,
  knownCaB: readonly KnownCorporateAction[] | undefined,
  opts: ValidatedDiffOptions,
): { readonly ratio: readonly [number, number]; readonly direction: "split" | "reverse-split" } | null {
  if (posA.instrumentClass === "cash" || posB.instrumentClass === "cash") return null;
  if (compareDecimal(posA.qty, ZERO_DECIMAL) <= 0 || compareDecimal(posB.qty, ZERO_DECIMAL) <= 0) return null;
  const qtyCmp = compareDecimal(posB.qty, posA.qty);
  if (qtyCmp === 0) return null;
  if (compareDecimal(localValA, ZERO_DECIMAL) <= 0) return null;

  // Skip only when confirmed corporate_action facts between a and b actually match the direction and cumulative ratio
  if (
    corporateActionsExplainQuantityMove(
      posA.corporateActionAdjustments,
      posB.corporateActionAdjustments,
      posA.qty,
      posB.qty,
      qtyCmp,
      opts.caRatioTolerance,
    ) ||
    corporateActionsExplainQuantityMove(knownCaA, knownCaB, posA.qty, posB.qty, qtyCmp, opts.caRatioTolerance)
  ) {
    return null;
  }

  // Price-quantity inverse direction check when both sides have positive quoted unit prices:
  // a split (qtyB > qtyA) must see pB < pA, and a reverse-split (qtyB < qtyA) must see pB > pA.
  if (posA.valuation.kind === "quoted" && posB.valuation.kind === "quoted") {
    const pA = getQuotedUnitPrice(posA, posA.valuation);
    const pB = getQuotedUnitPrice(posB, posB.valuation);
    if (compareDecimal(pA, ZERO_DECIMAL) > 0 && compareDecimal(pB, ZERO_DECIMAL) > 0) {
      const priceCmp = compareDecimal(pB, pA);
      if (qtyCmp > 0 && priceCmp >= 0) return null;
      if (qtyCmp < 0 && priceCmp <= 0) return null;
    }
  }

  // Value stability check: |valB - valA| <= |valA| * caValueTolerance (default ±10%)
  const valDiff = absDecimal(subDecimal(localValB, localValA));
  const maxValDiff = mulDecimal(absDecimal(localValA), opts.caValueTolerance);
  if (compareDecimal(valDiff, maxValDiff) > 0) return null;

  // Match qty_b / qty_a against simple ratios [num, den] within caRatioTolerance (default ±1%):
  // |qty_b * den - qty_a * num| <= qty_a * num * tolerance
  let bestMatch: { readonly ratio: readonly [number, number]; readonly direction: "split" | "reverse-split" } | null = null;
  let bestErrNum: Decimal | null = null;
  let bestErrDen: Decimal | null = null;

  for (const [num, den] of opts.caRatios) {
    if (num <= 0 || den <= 0 || num === den) continue;
    const numDec = String(num) as Decimal;
    const denDec = String(den) as Decimal;
    const lhs = mulDecimal(posB.qty, denDec);
    const rhs = mulDecimal(posA.qty, numDec);
    const diff = absDecimal(subDecimal(lhs, rhs));
    const maxDiff = mulDecimal(rhs, opts.caRatioTolerance);
    if (compareDecimal(diff, maxDiff) <= 0) {
      const isBetter =
        bestErrNum === null ||
        bestErrDen === null ||
        compareDecimal(mulDecimal(diff, bestErrDen), mulDecimal(bestErrNum, rhs)) < 0;
      if (isBetter) {
        bestErrNum = diff;
        bestErrDen = rhs;
        bestMatch = {
          ratio: [num, den],
          direction: num > den ? "split" : "reverse-split",
        };
      }
    }
  }

  return bestMatch;
}

function sourceLabelZh(source: ValuationSource): string {
  return source === "reported" ? "券商/截图自报估值" : "市场行情估值";
}

function comparePositionRows(a: PositionValuation, b: PositionValuation): number {
  if (a.captureId !== b.captureId) return a.captureId - b.captureId;
  return a.lineNo - b.lineNo;
}

function positionSemanticSource(pos: PositionValuation): string {
  if (pos.valuationSource !== null) return pos.valuationSource;
  if (pos.valuation.kind === "reported") return "reported";
  if (pos.valuation.kind === "quoted") return "market";
  return "unpriced";
}

function positionSemanticCurrency(pos: PositionValuation): string {
  if (pos.valuation.kind === "quoted" || pos.valuation.kind === "reported") {
    return pos.valuation.localValue.currency;
  }
  return pos.currency ?? "";
}

type PairedPositionRow = {
  readonly posA: PositionValuation | null;
  readonly posB: PositionValuation | null;
};

/**
 * Deterministically pairs duplicate `(accountId, bucket, aliasId)` rows by semantic key first
 * (`valuationSource + currency + instrumentId`, then `valuationSource + instrumentId`), before
 * falling back to deterministic `(captureId, lineNo)` order for remaining unpaired rows.
 * Prevents row reordering across captures from fabricating false §8-D valuation-source switches.
 */
function pairGroupRows(aRows: readonly PositionValuation[], bRows: readonly PositionValuation[]): PairedPositionRow[] {
  const sortedA = [...aRows].sort(comparePositionRows);
  const sortedB = [...bRows].sort(comparePositionRows);

  if (sortedA.length <= 1 && sortedB.length <= 1) {
    if (sortedA.length === 0 && sortedB.length === 0) return [];
    return [{ posA: sortedA[0] ?? null, posB: sortedB[0] ?? null }];
  }

  const usedA = new Array<boolean>(sortedA.length).fill(false);
  const usedB = new Array<boolean>(sortedB.length).fill(false);
  const pairs: PairedPositionRow[] = [];

  const matchByKey = (keyFn: (pos: PositionValuation) => string) => {
    const bBuckets = new Map<string, number[]>();
    for (let j = 0; j < sortedB.length; j += 1) {
      if (usedB[j]) continue;
      const k = keyFn(sortedB[j] as PositionValuation);
      const list = bBuckets.get(k);
      if (list) list.push(j);
      else bBuckets.set(k, [j]);
    }
    const bCursor = new Map<string, number>();
    for (let i = 0; i < sortedA.length; i += 1) {
      if (usedA[i]) continue;
      const posA = sortedA[i] as PositionValuation;
      const k = keyFn(posA);
      const candidates = bBuckets.get(k);
      if (!candidates) continue;
      const cursor = bCursor.get(k) ?? 0;
      if (cursor < candidates.length) {
        const j = candidates[cursor] as number;
        bCursor.set(k, cursor + 1);
        usedA[i] = true;
        usedB[j] = true;
        pairs.push({ posA, posB: sortedB[j] as PositionValuation });
      }
    }
  };

  // Pass 1: exact (valuationSource, currency, instrumentId)
  matchByKey((p) => `${positionSemanticSource(p)}\u0000${positionSemanticCurrency(p)}\u0000${String(p.instrumentId)}`);
  // Pass 2: (valuationSource, instrumentId)
  matchByKey((p) => `${positionSemanticSource(p)}\u0000${String(p.instrumentId)}`);

  // Pass 3: pair remaining unmatched rows in deterministic sorted order
  const remA: PositionValuation[] = [];
  const remB: PositionValuation[] = [];
  for (let i = 0; i < sortedA.length; i += 1) {
    if (!usedA[i]) remA.push(sortedA[i] as PositionValuation);
  }
  for (let j = 0; j < sortedB.length; j += 1) {
    if (!usedB[j]) remB.push(sortedB[j] as PositionValuation);
  }
  const remLen = Math.max(remA.length, remB.length);
  for (let k = 0; k < remLen; k += 1) {
    pairs.push({ posA: remA[k] ?? null, posB: remB[k] ?? null });
  }

  // Deterministic final ordering of pairs
  pairs.sort((left, right) => {
    const laCap = left.posA?.captureId ?? Number.POSITIVE_INFINITY;
    const raCap = right.posA?.captureId ?? Number.POSITIVE_INFINITY;
    if (laCap !== raCap) return laCap - raCap;
    const laLine = left.posA?.lineNo ?? Number.POSITIVE_INFINITY;
    const raLine = right.posA?.lineNo ?? Number.POSITIVE_INFINITY;
    if (laLine !== raLine) return laLine - raLine;
    const lbCap = left.posB?.captureId ?? Number.POSITIVE_INFINITY;
    const rbCap = right.posB?.captureId ?? Number.POSITIVE_INFINITY;
    if (lbCap !== rbCap) return lbCap - rbCap;
    const lbLine = left.posB?.lineNo ?? Number.POSITIVE_INFINITY;
    const rbLine = right.posB?.lineNo ?? Number.POSITIVE_INFINITY;
    return lbLine - rbLine;
  });

  return pairs;
}

type PositionKeyGroup = {
  readonly accountId: AccountId;
  readonly bucket: string;
  readonly aliasId: AliasId;
  readonly aRows: PositionValuation[];
  readonly bRows: PositionValuation[];
};

function positionGroupKey(accountId: AccountId, bucket: string, aliasId: AliasId): string {
  return `${accountId}\u0000${bucket}\u0000${aliasId}`;
}

function changeSortKey(change: HoldingChange): string {
  if (change.reason === "rounding-adjustment") {
    return "99|rounding-adjustment";
  }
  if (change.reason === "display-fx") {
    return "98|display-fx";
  }
  if (change.reason === "visibility-changed") {
    const acct = String(change.accountId).padStart(10, "0");
    return `01|${acct}||-2|000000|visibility-changed|${change.direction}`;
  }
  if (change.reason === "source-missing") {
    const acct = String(change.accountId).padStart(10, "0");
    const bucket = change.bucket ?? "";
    return `01|${acct}|${bucket}|-1|000000|source-missing`;
  }
  const h = change.holding;
  const acct = String(h.accountId).padStart(10, "0");
  const alias = String(h.aliasId).padStart(10, "0");
  const occ = String(h.occurrenceIndex).padStart(6, "0");
  return `01|${acct}|${h.bucket}|${alias}|${occ}|${change.reason}`;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

type RawChangeWithoutDisplay = DistributiveOmit<
  Exclude<HoldingChange, DisplayFxChange | RoundingAdjustmentChange>,
  "displayEffect"
>;

/**
 * §8-F display-layer rounding using largest-remainder allocation (`@chaosland/kernel`).
 * Guarantees `sumDecimals(rows) === totalDelta === roundDecimal(sumDecimals(items), scale, "half-even")`,
 * never perturbs exact items, and keeps every row within `< 1` ULP of its exact value.
 */
export function roundChangesForDisplay(items: readonly Decimal[], scale = DEFAULT_DISPLAY_SCALE): RoundedChangesResult {
  if (!Array.isArray(items)) {
    throw new LedgerValidationError("items must be an array of canonical Decimal strings", "INVALID_ITEMS", "items");
  }
  const validScale = validateDisplayScale(scale, "scale");
  const validatedItems: Decimal[] = [];
  for (let i = 0; i < items.length; i += 1) {
    validatedItems.push(assertValidDecimalField(items[i], `items[${i}]`));
  }
  const allocated = allocateLargestRemainder(validatedItems, validScale);
  if (!allocated.ok) {
    throw new LedgerValidationError(allocated.error.message, "ROUNDING_ERROR", "scale");
  }
  return {
    scale: validScale,
    rows: allocated.value,
    totalDelta: sumDecimals(allocated.value),
  };
}

/**
 * Pure daily-change decomposition `diffHoldings(a, b, options)` (04 §7, §8-D/E/F; 05 V2).
 *
 * Invariants guaranteed by construction:
 * - Requires matching `knownAt` by default (`MISMATCHED_KNOWN_AT`) and matching display currency (`MISMATCHED_DISPLAY_CURRENCY`).
 * - `sumDecimals(changes.map(c => c.usdEffect)) === subDecimal(b.total.usd, a.total.usd)` with zero precision loss.
 * - For every decomposed holding row, `quantityEffect + priceEffect + fxEffect === usdEffect` exactly.
 * - When `display !== "USD"` and both sides have `displayFx`, emits `display-fx` (`totalUsd_a * (1/fx_b - 1/fx_a)`)
 *   and converts all other items at `1/fx_b`, preserving exact Decimal equality when `1/fx` terminates and exact
 *   BigRational equality for repeating reciprocals.
 * - Display-layer rounding via largest-remainder guarantees `sum(roundedRows) === roundedTotalDelta` with zero penny drift.
 */
export function diffHoldings(a: HoldingsView, b: HoldingsView, options?: DiffOptions): HoldingsDiff {
  const viewA = validateHoldingsView(a, "a");
  const viewB = validateHoldingsView(b, "b");
  const opts = validateDiffOptions(options);

  // Enforce matching knownAt by default (04 §2)
  if (!opts.allowDifferentKnownAt && viewA.key.knownAt !== viewB.key.knownAt) {
    throw new LedgerValidationError(
      `diffHoldings requires identical knownAt on both views (a.knownAt=${safeDescribe(viewA.key.knownAt)}, b.knownAt=${safeDescribe(viewB.key.knownAt)}); pass { allowDifferentKnownAt: true } to explicitly compare across knownAt`,
      "MISMATCHED_KNOWN_AT",
      "b.key.knownAt",
    );
  }

  // Enforce matching display currency
  if (viewA.key.policy.display !== viewB.key.policy.display) {
    throw new LedgerValidationError(
      `diffHoldings requires identical display currency (a=${viewA.key.policy.display}, b=${viewB.key.policy.display})`,
      "MISMATCHED_DISPLAY_CURRENCY",
      "b.key.policy.display",
    );
  }

  const displayCurrency = viewA.key.policy.display;
  const accountAById = new Map<AccountId, AccountHoldingsSummary>(viewA.accounts.map((acct) => [acct.accountId, acct]));
  const accountBById = new Map<AccountId, AccountHoldingsSummary>(viewB.accounts.map((acct) => [acct.accountId, acct]));
  const hiddenA = new Set<AccountId>(viewA.key.policy.hidden);
  const hiddenB = new Set<AccountId>(viewB.key.policy.hidden);

  // Build per-instrument lists of known corporate_action records for both views
  const knownCaAByInst = new Map<InstrumentId, KnownCorporateAction[]>();
  for (const ca of viewA.knownCorporateActions ?? []) {
    let list = knownCaAByInst.get(ca.instrumentId);
    if (!list) {
      list = [];
      knownCaAByInst.set(ca.instrumentId, list);
    }
    list.push(ca);
  }
  const knownCaBByInst = new Map<InstrumentId, KnownCorporateAction[]>();
  for (const ca of viewB.knownCorporateActions ?? []) {
    let list = knownCaBByInst.get(ca.instrumentId);
    if (!list) {
      list = [];
      knownCaBByInst.set(ca.instrumentId, list);
    }
    list.push(ca);
  }

  // Map partial missing buckets with no carry-forward donor on view B
  const lostPartialBuckets = new Map<string, CaptureId>();
  const sourceFailedCaptureByAccount = new Map<AccountId, CaptureId>();
  for (const gap of viewB.gaps) {
    if (gap.kind === "source-partial" && gap.carriedForwardCaptureId === null) {
      lostPartialBuckets.set(`${gap.accountId}\u0000${gap.bucket}`, gap.captureId);
    } else if (gap.kind === "source-failed") {
      sourceFailedCaptureByAccount.set(gap.accountId, gap.captureId);
    }
  }

  // Identify policy.hidden visibility transitions BEFORE source-missing / tracking-started classification
  const allAccountIds = new Set<AccountId>([...accountAById.keys(), ...accountBById.keys()]);
  for (const pos of viewA.positions) allAccountIds.add(pos.accountId);
  for (const pos of viewB.positions) allAccountIds.add(pos.accountId);

  const visibilityChangedAccountIds = new Set<AccountId>();
  const sourceMissingAccountIds = new Set<AccountId>();
  const rawChanges: RawChangeWithoutDisplay[] = [];

  for (const accountId of Array.from(allAccountIds).sort((x, y) => x - y)) {
    const inHiddenA = hiddenA.has(accountId);
    const inHiddenB = hiddenB.has(accountId);
    const acctA = accountAById.get(accountId);
    const acctB = accountBById.get(accountId);
    const aAcctPositions = viewA.positions.filter((p) => p.accountId === accountId);
    const bAcctPositions = viewB.positions.filter((p) => p.accountId === accountId);

    if (inHiddenA && inHiddenB) {
      // Hidden on both sides: no visibility change (if synthetic positions exist, let regular diff keep USD conserved)
      continue;
    }

    if (!inHiddenA && inHiddenB && (acctA !== undefined || aAcctPositions.length > 0)) {
      visibilityChangedAccountIds.add(accountId);
      const beforeUsd = asUsd(sumDecimals(aAcctPositions.filter((p) => p.usd !== null).map((p) => p.usd as Decimal)));
      const afterUsd = asUsd(sumDecimals(bAcctPositions.filter((p) => p.usd !== null).map((p) => p.usd as Decimal)));
      rawChanges.push({
        reason: "visibility-changed",
        direction: "hidden",
        accountId,
        beforeUsd,
        afterUsd,
        usdEffect: asUsd(subDecimal(afterUsd, beforeUsd)),
      });
      continue;
    }

    if (inHiddenA && !inHiddenB && (acctB !== undefined || bAcctPositions.length > 0)) {
      visibilityChangedAccountIds.add(accountId);
      const beforeUsd = asUsd(sumDecimals(aAcctPositions.filter((p) => p.usd !== null).map((p) => p.usd as Decimal)));
      const afterUsd = asUsd(sumDecimals(bAcctPositions.filter((p) => p.usd !== null).map((p) => p.usd as Decimal)));
      rawChanges.push({
        reason: "visibility-changed",
        direction: "unhidden",
        accountId,
        beforeUsd,
        afterUsd,
        usdEffect: asUsd(subDecimal(afterUsd, beforeUsd)),
      });
      continue;
    }

    if (hasValidCapture(acctA) && isUntrackedAccount(acctB)) {
      sourceMissingAccountIds.add(accountId);
    }
  }

  // 1. Account-level source-missing changes
  for (const accountId of Array.from(sourceMissingAccountIds).sort((x, y) => x - y)) {
    const acctB = accountBById.get(accountId);
    const aAcctPositions = viewA.positions.filter((p) => p.accountId === accountId);
    const bAcctPositions = viewB.positions.filter((p) => p.accountId === accountId);
    const beforeUsd = asUsd(sumDecimals(aAcctPositions.filter((p) => p.usd !== null).map((p) => p.usd as Decimal)));
    const afterUsd = asUsd(sumDecimals(bAcctPositions.filter((p) => p.usd !== null).map((p) => p.usd as Decimal)));
    const failureCaptureId = acctB?.latestAttemptCaptureId ?? sourceFailedCaptureByAccount.get(accountId) ?? null;

    rawChanges.push({
      reason: "source-missing",
      accountId,
      bucket: null,
      failureCaptureId,
      lostPositionCount: aAcctPositions.length,
      beforeUsd,
      afterUsd,
      usdEffect: asUsd(subDecimal(afterUsd, beforeUsd)),
    });
  }

  // 2. Group remaining positions by (accountId, bucket, aliasId)
  const groups = new Map<string, PositionKeyGroup>();
  const getOrCreateGroup = (accountId: AccountId, bucket: string, aliasId: AliasId): PositionKeyGroup => {
    const key = positionGroupKey(accountId, bucket, aliasId);
    let grp = groups.get(key);
    if (!grp) {
      grp = { accountId, bucket, aliasId, aRows: [], bRows: [] };
      groups.set(key, grp);
    }
    return grp;
  };

  for (const pos of viewA.positions) {
    if (sourceMissingAccountIds.has(pos.accountId) || visibilityChangedAccountIds.has(pos.accountId)) continue;
    getOrCreateGroup(pos.accountId, pos.bucket, pos.aliasId).aRows.push(pos);
  }
  for (const pos of viewB.positions) {
    if (sourceMissingAccountIds.has(pos.accountId) || visibilityChangedAccountIds.has(pos.accountId)) continue;
    getOrCreateGroup(pos.accountId, pos.bucket, pos.aliasId).bRows.push(pos);
  }

  // Collect partial-bucket source-missing positions (when B has source-partial with carriedForwardCaptureId === null)
  type PartialBucketLoss = {
    readonly accountId: AccountId;
    readonly bucket: string;
    readonly failureCaptureId: CaptureId;
    readonly positions: PositionValuation[];
  };
  const partialLosses = new Map<string, PartialBucketLoss>();

  // 3. Process each (accountId, bucket, aliasId) group deterministically
  for (const grp of groups.values()) {
    const pairs = pairGroupRows(grp.aRows, grp.bRows);

    const acctA = accountAById.get(grp.accountId);
    const acctB = accountBById.get(grp.accountId);
    const isNewlyTrackedAccount = isUntrackedAccount(acctA) && hasValidCapture(acctB);
    const lostBucketCaptureId = lostPartialBuckets.get(`${grp.accountId}\u0000${grp.bucket}`) ?? null;

    for (let idx = 0; idx < pairs.length; idx += 1) {
      const pair = pairs[idx] as PairedPositionRow;
      const posA = pair.posA;
      const posB = pair.posB;

      // Only on B side
      if (posA === null && posB !== null) {
        if (posB.usd === null) continue; // unpriced new position contributes 0 USD
        const holding = makeHoldingRef(null, posB, idx);
        if (isNewlyTrackedAccount) {
          rawChanges.push({
            reason: "tracking-started",
            holding,
            afterQty: posB.qty,
            afterUsd: posB.usd,
            usdEffect: posB.usd,
          });
        } else {
          rawChanges.push({
            reason: "opened",
            holding,
            afterQty: posB.qty,
            afterUsd: posB.usd,
            usdEffect: posB.usd,
          });
        }
        continue;
      }

      // Only on A side
      if (posA !== null && posB === null) {
        if (lostBucketCaptureId !== null) {
          const lossKey = `${grp.accountId}\u0000${grp.bucket}`;
          let entry = partialLosses.get(lossKey);
          if (!entry) {
            entry = {
              accountId: grp.accountId,
              bucket: grp.bucket,
              failureCaptureId: lostBucketCaptureId,
              positions: [],
            };
            partialLosses.set(lossKey, entry);
          }
          entry.positions.push(posA);
          continue;
        }
        if (posA.usd === null) continue; // unpriced closed position contributes 0 USD
        const holding = makeHoldingRef(posA, null, idx);
        rawChanges.push({
          reason: "closed",
          holding,
          beforeQty: posA.qty,
          beforeUsd: posA.usd,
          usdEffect: asUsd(negateDecimal(posA.usd)),
        });
        continue;
      }

      // Paired position on both A and B
      if (posA === null || posB === null) continue;
      const holding = makeHoldingRef(posA, posB, idx);

      // Priority 0: Instrument binding changed (MUST run BEFORE unpriced/priced checks)
      if (posA.instrumentId !== posB.instrumentId) {
        if (viewA.key.knownAt === viewB.key.knownAt || !opts.allowDifferentKnownAt) {
          throw new LedgerValidationError(
            `Alias ${posA.aliasId} in account ${posA.accountId} resolved to different instruments (${safeDescribe(posA.instrumentId)} vs ${safeDescribe(posB.instrumentId)}) under identical knownAt`,
            "INCONSISTENT_INSTRUMENT_BINDING",
            "positions",
          );
        }
        const beforeUsd = posA.usd ?? ZERO_USD;
        const afterUsd = posB.usd ?? ZERO_USD;
        rawChanges.push({
          reason: "instrument-changed",
          holding,
          beforeInstrumentId: posA.instrumentId,
          afterInstrumentId: posB.instrumentId,
          beforeSymbol: posA.symbol,
          afterSymbol: posB.symbol,
          beforeUsd,
          afterUsd,
          usdEffect: asUsd(subDecimal(afterUsd, beforeUsd)),
        });
        continue;
      }

      // Explicit zero-position open/close transitions take precedence over priced/unpriced/valuation-source
      const isZeroA = isZeroDecimal(posA.qty) && (posA.usd === null || isZeroDecimal(posA.usd));
      const isZeroB = isZeroDecimal(posB.qty) && (posB.usd === null || isZeroDecimal(posB.usd));
      if (isZeroA && isZeroB) {
        continue;
      }
      if (isZeroA && !isZeroDecimal(posB.qty) && posB.usd !== null) {
        if (isNewlyTrackedAccount) {
          rawChanges.push({
            reason: "tracking-started",
            holding,
            afterQty: posB.qty,
            afterUsd: posB.usd,
            usdEffect: posB.usd,
          });
        } else {
          rawChanges.push({
            reason: "opened",
            holding,
            afterQty: posB.qty,
            afterUsd: posB.usd,
            usdEffect: posB.usd,
          });
        }
        continue;
      }
      if (!isZeroDecimal(posA.qty) && posA.usd !== null && isZeroB) {
        rawChanges.push({
          reason: "closed",
          holding,
          beforeQty: posA.qty,
          beforeUsd: posA.usd,
          usdEffect: asUsd(negateDecimal(posA.usd)),
        });
        continue;
      }

      // Both unpriced -> 0 USD effect
      if (posA.usd === null && posB.usd === null) {
        continue;
      }

      // Unpriced -> priced
      if (posA.usd === null && posB.usd !== null) {
        rawChanges.push({
          reason: "priced",
          holding,
          beforeWhy: posA.valuation.kind === "unpriced" ? posA.valuation.why : "no-price",
          afterValuationSource: getValuationSource(posB),
          afterQty: posB.qty,
          afterUsd: posB.usd,
          usdEffect: posB.usd,
        });
        continue;
      }

      // Priced -> unpriced
      if (posA.usd !== null && posB.usd === null) {
        rawChanges.push({
          reason: "unpriced",
          holding,
          beforeValuationSource: getValuationSource(posA),
          why: posB.valuation.kind === "unpriced" ? posB.valuation.why : "no-price",
          beforeQty: posA.qty,
          beforeUsd: posA.usd,
          usdEffect: asUsd(negateDecimal(posA.usd)),
        });
        continue;
      }

      // Both priced (same instrumentId)
      const usdA = posA.usd as Usd;
      const usdB = posB.usd as Usd;
      const usdDelta = asUsd(subDecimal(usdB, usdA));

      const valA = posA.valuation;
      const valB = posB.valuation;
      if (valA.kind === "unpriced" || valB.kind === "unpriced") {
        // Already ruled out by validation & null checks above
        continue;
      }

      const sourceA = getValuationSource(posA);
      const sourceB = getValuationSource(posB);

      // Priority 2: §8-D Valuation source switch (reported <-> market)
      if (sourceA !== sourceB || valA.kind !== valB.kind) {
        rawChanges.push({
          reason: "valuation-source",
          holding,
          fromSource: sourceA,
          toSource: sourceB,
          fromCurrency: valA.localValue.currency,
          toCurrency: valB.localValue.currency,
          beforeUsd: usdA,
          afterUsd: usdB,
          usdEffect: usdDelta,
          note: `估值来源由${sourceLabelZh(sourceA)}切换为${sourceLabelZh(sourceB)}，不计入价格变动`,
        });
        continue;
      }

      // Priority 3: Local valuation currency switch
      if (valA.localValue.currency !== valB.localValue.currency) {
        rawChanges.push({
          reason: "currency-changed",
          holding,
          valuationSource: sourceB,
          fromCurrency: valA.localValue.currency,
          toCurrency: valB.localValue.currency,
          beforeUsd: usdA,
          afterUsd: usdB,
          usdEffect: usdDelta,
          note: `计价币种由 ${valA.localValue.currency} 变更为 ${valB.localValue.currency}`,
        });
        continue;
      }

      // Priority 4: Suspected corporate action (simple split ratio + inverse price move + local value within ±10%)
      const knownCaA = posA.instrumentId !== null ? knownCaAByInst.get(posA.instrumentId) : undefined;
      const knownCaB = posB.instrumentId !== null ? knownCaBByInst.get(posB.instrumentId) : undefined;
      const suspectedSplit = detectSuspectedQuantitySplit(
        posA,
        posB,
        valA.localValue.amount,
        valB.localValue.amount,
        knownCaA,
        knownCaB,
        opts,
      );
      if (suspectedSplit !== null) {
        const [rNum, rDen] = suspectedSplit.ratio;
        rawChanges.push({
          reason: "suspected-corporate-action",
          holding,
          ratio: suspectedSplit.ratio,
          direction: suspectedSplit.direction,
          beforeQty: posA.qty,
          afterQty: posB.qty,
          beforeLocalValue: valA.localValue,
          afterLocalValue: valB.localValue,
          beforeUsd: usdA,
          afterUsd: usdB,
          usdEffect: usdDelta,
          note: `疑似 ${rNum}:${rDen} ${suspectedSplit.direction === "split" ? "拆股" : "合股"}，待确认`,
        });
        continue;
      }

      // Priority 5: Exact decomposition (same valuation source & same local currency)
      const fxA = getFxRate(valA.fx);
      const fxB = getFxRate(valB.fx);

      if (valA.kind === "reported" && valB.kind === "reported") {
        // Reported-only (no unit price): local value delta -> quantityEffect, priceEffect = 0, fx -> fxEffect
        const localA = valA.localValue.amount;
        const localB = valB.localValue.amount;

        let quantityEffect: Decimal;
        let fxEffect: Decimal;
        const exactReported =
          compareDecimal(mulDecimal(localA, fxA), usdA) === 0 && compareDecimal(mulDecimal(localB, fxB), usdB) === 0;
        if (exactReported) {
          quantityEffect = mulDecimal(subDecimal(localB, localA), fxA);
          fxEffect = mulDecimal(localB, subDecimal(fxB, fxA));
        } else {
          fxEffect = compareDecimal(fxA, fxB) === 0 ? ZERO_DECIMAL : subDecimal(usdB, mulDecimal(localB, fxA));
          quantityEffect = subDecimal(usdDelta, fxEffect);
        }

        if (
          isZeroDecimal(quantityEffect) &&
          isZeroDecimal(fxEffect) &&
          isZeroDecimal(usdDelta) &&
          compareDecimal(posA.qty, posB.qty) === 0
        ) {
          continue;
        }

        rawChanges.push({
          reason: "quantity",
          holding,
          valuationSource: "reported",
          localCurrency: valB.localValue.currency,
          beforeQty: posA.qty,
          afterQty: posB.qty,
          beforeUnitPrice: null,
          afterUnitPrice: null,
          beforeLocalValue: valA.localValue,
          afterLocalValue: valB.localValue,
          beforeFx: fxA,
          afterFx: fxB,
          beforeUsd: usdA,
          afterUsd: usdB,
          quantityEffect: asUsd(quantityEffect),
          priceEffect: ZERO_USD,
          fxEffect: asUsd(fxEffect),
          usdEffect: usdDelta,
          note: "无单价，无法拆分",
        });
        continue;
      }

      if (valA.kind === "quoted" && valB.kind === "quoted") {
        const pA = getQuotedUnitPrice(posA, valA);
        const pB = getQuotedUnitPrice(posB, valB);
        const qA = posA.qty;
        const qB = posB.qty;
        const localA = valA.localValue.amount;
        const localB = valB.localValue.amount;

        let quantityEffect: Decimal;
        let priceEffect: Decimal;
        let fxEffect: Decimal;

        const exactDirect =
          compareDecimal(mulDecimal(mulDecimal(qA, pA), fxA), usdA) === 0 &&
          compareDecimal(mulDecimal(mulDecimal(qB, pB), fxB), usdB) === 0;

        if (exactDirect) {
          quantityEffect = mulDecimal(mulDecimal(subDecimal(qB, qA), pA), fxA);
          priceEffect = mulDecimal(mulDecimal(qB, subDecimal(pB, pA)), fxA);
          fxEffect = mulDecimal(mulDecimal(qB, pB), subDecimal(fxB, fxA));
        } else {
          // Handle priceRebasedForCorporateAction (where valuationQty != display qty)
          const hasPriceRebase = posA.priceRebasedForCorporateAction || posB.priceRebasedForCorporateAction;
          const effQtyARes =
            hasPriceRebase && compareDecimal(pA, ZERO_DECIMAL) > 0
              ? divDecimal(localA, pA, { scale: REPEATING_DECIMAL_SCALE, trapInexact: true })
              : null;
          const effQtyBRes =
            hasPriceRebase && compareDecimal(pB, ZERO_DECIMAL) > 0
              ? divDecimal(localB, pB, { scale: REPEATING_DECIMAL_SCALE, trapInexact: true })
              : null;

          if (
            effQtyARes?.ok &&
            effQtyBRes?.ok &&
            compareDecimal(mulDecimal(mulDecimal(effQtyARes.value, pA), fxA), usdA) === 0 &&
            compareDecimal(mulDecimal(mulDecimal(effQtyBRes.value, pB), fxB), usdB) === 0
          ) {
            const eqA = effQtyARes.value;
            const eqB = effQtyBRes.value;
            quantityEffect = mulDecimal(mulDecimal(subDecimal(eqB, eqA), pA), fxA);
            priceEffect = mulDecimal(mulDecimal(eqB, subDecimal(pB, pA)), fxA);
            fxEffect = mulDecimal(mulDecimal(eqB, pB), subDecimal(fxB, fxA));
          } else if (compareDecimal(pA, pB) === 0) {
            priceEffect = ZERO_DECIMAL;
            fxEffect = compareDecimal(fxA, fxB) === 0 ? ZERO_DECIMAL : subDecimal(usdB, mulDecimal(localB, fxA));
            quantityEffect = subDecimal(usdDelta, fxEffect);
          } else {
            quantityEffect = compareDecimal(qA, qB) === 0 ? ZERO_DECIMAL : mulDecimal(mulDecimal(subDecimal(qB, qA), pA), fxA);
            fxEffect = compareDecimal(fxA, fxB) === 0 ? ZERO_DECIMAL : subDecimal(usdB, mulDecimal(localB, fxA));
            priceEffect = subDecimal(subDecimal(usdDelta, quantityEffect), fxEffect);
          }
        }

        if (
          isZeroDecimal(quantityEffect) &&
          isZeroDecimal(priceEffect) &&
          isZeroDecimal(fxEffect) &&
          isZeroDecimal(usdDelta) &&
          compareDecimal(qA, qB) === 0
        ) {
          continue;
        }

        const hasQty = !isZeroDecimal(quantityEffect);
        const hasPriceOrFx = !isZeroDecimal(priceEffect) || !isZeroDecimal(fxEffect);
        const reason: "price" | "quantity" | "mixed" =
          hasQty && hasPriceOrFx ? "mixed" : hasQty || !hasPriceOrFx ? "quantity" : "price";

        rawChanges.push({
          reason,
          holding,
          valuationSource: "market",
          localCurrency: valB.localValue.currency,
          beforeQty: qA,
          afterQty: qB,
          beforeUnitPrice: pA,
          afterUnitPrice: pB,
          beforeLocalValue: valA.localValue,
          afterLocalValue: valB.localValue,
          beforeFx: fxA,
          afterFx: fxB,
          beforeUsd: usdA,
          afterUsd: usdB,
          quantityEffect: asUsd(quantityEffect),
          priceEffect: asUsd(priceEffect),
          fxEffect: asUsd(fxEffect),
          usdEffect: usdDelta,
        });
      }
    }
  }

  // Emit partial-bucket source-missing entries
  for (const loss of partialLosses.values()) {
    const beforeUsd = asUsd(sumDecimals(loss.positions.filter((p) => p.usd !== null).map((p) => p.usd as Decimal)));
    rawChanges.push({
      reason: "source-missing",
      accountId: loss.accountId,
      bucket: loss.bucket,
      failureCaptureId: loss.failureCaptureId,
      lostPositionCount: loss.positions.length,
      beforeUsd,
      afterUsd: ZERO_USD,
      usdEffect: asUsd(negateDecimal(beforeUsd)),
    });
  }

  // Sort non-display-fx changes deterministically
  rawChanges.sort((left, right) => compareStrings(changeSortKey(left as HoldingChange), changeSortKey(right as HoldingChange)));

  // Compute exact USD residual without mutating any individual holding row (preserves per-row afterUsd - beforeUsd)
  const usdDelta = asUsd(subDecimal(viewB.total.usd, viewA.total.usd));
  const rawUsdSum = sumDecimals(rawChanges.map((c) => c.usdEffect));
  const usdResidual = asUsd(subDecimal(usdDelta, rawUsdSum));
  const hasUsdResidual = !isZeroDecimal(usdResidual);

  // Aggregate decomposed effects for summary
  let totalQuantityEffect = ZERO_DECIMAL;
  let totalPriceEffect = ZERO_DECIMAL;
  let totalFxEffect = ZERO_DECIMAL;
  for (const c of rawChanges) {
    if (c.reason === "price" || c.reason === "quantity" || c.reason === "mixed") {
      totalQuantityEffect = addDecimal(totalQuantityEffect, c.quantityEffect);
      totalPriceEffect = addDecimal(totalPriceEffect, c.priceEffect);
      totalFxEffect = addDecimal(totalFxEffect, c.fxEffect);
    }
  }

  // 4. §8-E Display currency conversion, display-fx item & honest rounding-adjustment
  const changes: HoldingChange[] = [];
  let displayFxChange: DisplayFxChange | null = null;
  let displayDelta: Money | null = null;
  let displayExact = false;
  let displayIncomplete = false;

  if (displayCurrency === USD_CURRENCY) {
    displayExact = true;
    displayIncomplete = false;
    displayDelta = { amount: usdDelta, currency: USD_CURRENCY };
    for (const c of rawChanges) {
      changes.push({
        ...c,
        displayEffect: { amount: c.usdEffect, currency: USD_CURRENCY },
      } as HoldingChange);
    }
    if (hasUsdResidual) {
      changes.push({
        reason: "rounding-adjustment",
        usdEffect: usdResidual,
        displayEffect: { amount: usdResidual, currency: USD_CURRENCY },
        note: "高精度有理数汇总 28 位舍入尾差调整",
      });
    }
  } else if (
    viewA.total.display === null ||
    viewB.total.display === null ||
    viewA.total.displayFx === null ||
    viewB.total.displayFx === null ||
    viewA.total.displayFx === "base" ||
    viewB.total.displayFx === "base"
  ) {
    displayExact = false;
    displayIncomplete = true;
    displayDelta = null;
    for (const c of rawChanges) {
      changes.push({
        ...c,
        displayEffect: null,
      } as HoldingChange);
    }
    if (hasUsdResidual) {
      changes.push({
        reason: "rounding-adjustment",
        usdEffect: usdResidual,
        displayEffect: null,
        note: "高精度有理数汇总 28 位舍入尾差调整",
      });
    }
  } else {
    displayIncomplete = false;
    const fxA = viewA.total.displayFx.price.amount;
    const fxB = viewB.total.displayFx.price.amount;
    displayDelta = {
      amount: subDecimal(viewB.total.display.amount, viewA.total.display.amount),
      currency: displayCurrency,
    };

    const exactRateA = tryExactReciprocalDecimal(fxA);
    const exactRateB = tryExactReciprocalDecimal(fxB);
    const rateARat = exactRateA === null ? divRational(ONE_RATIONAL, decimalToRational(fxA)) : null;
    const rateBRat = exactRateB === null ? divRational(ONE_RATIONAL, decimalToRational(fxB)) : null;
    const totalUsdARat = exactRateA === null || exactRateB === null ? decimalToRational(viewA.total.usd) : null;

    // Preserve exact finite Decimal conversion on every row whenever 1/fxB terminates,
    // even when unrelated rows introduced a 28dp portfolio USD/display residual.
    const itemDisplays: Decimal[] = [];
    for (const c of rawChanges) {
      const amount =
        exactRateB !== null
          ? mulDecimal(c.usdEffect, exactRateB)
          : rationalToDecimal28(mulRational(decimalToRational(c.usdEffect), rateBRat as BigRational));
      itemDisplays.push(amount);
    }

    const displayFxExact = exactRateA !== null && exactRateB !== null;
    const displayFxAmount = displayFxExact
      ? mulDecimal(viewA.total.usd, subDecimal(exactRateB, exactRateA))
      : rationalToDecimal28(
          mulRational(
            totalUsdARat as BigRational,
            subRational(
              exactRateB !== null ? decimalToRational(exactRateB) : (rateBRat as BigRational),
              exactRateA !== null ? decimalToRational(exactRateA) : (rateARat as BigRational),
            ),
          ),
        );

    const sumAllSoFar = addDecimal(displayFxAmount, sumDecimals(itemDisplays));
    const displayResidual = subDecimal(displayDelta.amount, sumAllSoFar);
    displayExact = !hasUsdResidual && displayFxExact && isZeroDecimal(displayResidual);

    for (let i = 0; i < rawChanges.length; i += 1) {
      const c = rawChanges[i] as RawChangeWithoutDisplay;
      const amount = itemDisplays[i] as Decimal;
      changes.push({
        ...c,
        displayEffect: { amount, currency: displayCurrency },
      } as HoldingChange);
    }

    displayFxChange = {
      reason: "display-fx",
      displayCurrency,
      beforeTotalUsd: viewA.total.usd,
      beforeUsdPerDisplay: fxA,
      afterUsdPerDisplay: fxB,
      usdEffect: ZERO_USD,
      displayEffect: { amount: displayFxAmount, currency: displayCurrency },
      exact: displayFxExact,
    };
    changes.push(displayFxChange);

    if (hasUsdResidual || !isZeroDecimal(displayResidual)) {
      changes.push({
        reason: "rounding-adjustment",
        usdEffect: usdResidual,
        displayEffect: { amount: displayResidual, currency: displayCurrency },
        note: hasUsdResidual ? "高精度有理数汇总及显示币种 28 位舍入尾差调整" : "显示币种 28 位有理数折算舍入尾差调整",
      });
    }
  }

  // 5. §8-F Display-layer largest-remainder rounding (always rounds the exact changes[] series so sum === round(totalDelta))
  const usdRounded = roundChangesForDisplay(
    changes.map((c) => c.usdEffect),
    opts.displayScale,
  );
  const roundedUsdTotal = asUsd(
    changes.length === 0
      ? (() => {
          const r = roundDecimal(usdDelta, opts.displayScale, "half-even");
          return r.ok ? r.value : ZERO_DECIMAL;
        })()
      : usdRounded.totalDelta,
  );

  let roundedDisplay: HoldingsDiffRounded["display"] = null;
  if (!displayIncomplete && displayDelta !== null) {
    const dispRounded = roundChangesForDisplay(
      changes.map((c) => (c.displayEffect as Money).amount),
      opts.displayScale,
    );
    const totalRounded =
      changes.length === 0
        ? (() => {
            const r = roundDecimal(displayDelta.amount, opts.displayScale, "half-even");
            return r.ok ? r.value : ZERO_DECIMAL;
          })()
        : dispRounded.totalDelta;
    roundedDisplay = {
      currency: displayCurrency,
      rows: dispRounded.rows.map((amount) => ({ amount, currency: displayCurrency })),
      totalDelta: { amount: totalRounded, currency: displayCurrency },
    };
  }

  return {
    from: viewA.key,
    to: viewB.key,
    changes,
    displayFx: displayFxChange,
    total: {
      beforeUsd: viewA.total.usd,
      afterUsd: viewB.total.usd,
      usdDelta,
      displayCurrency,
      beforeDisplay: viewA.total.display,
      afterDisplay: viewB.total.display,
      displayDelta,
      displayFxEffect: displayFxChange?.displayEffect ?? null,
      displayExact,
      displayIncomplete,
      quantityEffect: asUsd(totalQuantityEffect),
      priceEffect: asUsd(totalPriceEffect),
      fxEffect: asUsd(totalFxEffect),
    },
    rounded: {
      scale: opts.displayScale,
      usd: {
        rows: usdRounded.rows.map((d) => asUsd(d)),
        totalDelta: roundedUsdTotal,
      },
      display: roundedDisplay,
    },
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
 * Produces a deterministic canonical JSON representation of a `HoldingsDiff`.
 */
export function serializeHoldingsDiff(diff: HoldingsDiff): string {
  return JSON.stringify(canonicalizeValue(diff));
}
