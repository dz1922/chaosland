import type { Decimal } from "./decimal.js";
import { err, ok, type Result } from "./result.js";

export const MAX_DECIMAL_SCALE = 1000;

export type RoundingMode = "half-up" | "half-even" | "trunc";

export type DivDecimalOptions = {
  readonly scale: number;
  readonly rounding?: RoundingMode;
  readonly trapInexact?: boolean;
};

export type DecimalMathError = {
  readonly code: "division-by-zero" | "inexact" | "invalid-scale";
  readonly message: string;
};

type BigDecimal = {
  readonly unscaled: bigint;
  readonly scale: number;
};

function validateScale(scale: number): DecimalMathError | null {
  if (!Number.isSafeInteger(scale) || scale < 0 || scale > MAX_DECIMAL_SCALE) {
    return {
      code: "invalid-scale",
      message: `scale must be a safe integer in [0, ${MAX_DECIMAL_SCALE}], got ${String(scale)}`,
    };
  }
  return null;
}

function pow10(exponent: number): bigint {
  return 10n ** BigInt(exponent);
}

function toBigDecimal(value: Decimal): BigDecimal {
  const negative = value.startsWith("-");
  const unsigned = negative ? value.slice(1) : value;
  const dot = unsigned.indexOf(".");
  if (dot === -1) {
    const magnitude = BigInt(unsigned);
    return { unscaled: negative && magnitude !== 0n ? -magnitude : magnitude, scale: 0 };
  }
  const intPart = unsigned.slice(0, dot);
  const fracPart = unsigned.slice(dot + 1);
  const magnitude = BigInt(intPart + fracPart);
  return {
    unscaled: negative && magnitude !== 0n ? -magnitude : magnitude,
    scale: fracPart.length,
  };
}

function trimTrailingZeros(digits: string): string {
  let end = digits.length;
  while (end > 0 && digits.charCodeAt(end - 1) === 48) {
    end -= 1;
  }
  return end === digits.length ? digits : digits.slice(0, end);
}

function fromBigDecimal(unscaled: bigint, scale: number): Decimal {
  if (unscaled === 0n) return "0" as Decimal;
  const negative = unscaled < 0n;
  const absStr = (negative ? -unscaled : unscaled).toString();
  if (scale === 0) {
    return (negative ? `-${absStr}` : absStr) as Decimal;
  }
  const padded = absStr.padStart(scale + 1, "0");
  const splitAt = padded.length - scale;
  const intPart = padded.slice(0, splitAt);
  const fracPart = trimTrailingZeros(padded.slice(splitAt));
  const magnitude = fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
  return (negative ? `-${magnitude}` : magnitude) as Decimal;
}

function divideAndRound(
  numerator: bigint,
  denominator: bigint,
  mode: RoundingMode,
): { readonly quotient: bigint; readonly remainder: bigint } {
  const negative = numerator < 0n;
  const absNum = negative ? -numerator : numerator;
  let quotient = absNum / denominator;
  const remainder = absNum % denominator;

  if (remainder !== 0n) {
    if (mode === "half-up") {
      if (remainder * 2n >= denominator) {
        quotient += 1n;
      }
    } else if (mode === "half-even") {
      const twiceRemainder = remainder * 2n;
      if (twiceRemainder > denominator || (twiceRemainder === denominator && (quotient & 1n) === 1n)) {
        quotient += 1n;
      }
    }
  }

  return {
    quotient: negative && quotient !== 0n ? -quotient : quotient,
    remainder,
  };
}

export function compareDecimal(a: Decimal, b: Decimal): -1 | 0 | 1 {
  const da = toBigDecimal(a);
  const db = toBigDecimal(b);
  const commonScale = Math.max(da.scale, db.scale);
  const left = da.scale === commonScale ? da.unscaled : da.unscaled * pow10(commonScale - da.scale);
  const right = db.scale === commonScale ? db.unscaled : db.unscaled * pow10(commonScale - db.scale);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function negateDecimal(a: Decimal): Decimal {
  const da = toBigDecimal(a);
  return fromBigDecimal(-da.unscaled, da.scale);
}

export function absDecimal(a: Decimal): Decimal {
  const da = toBigDecimal(a);
  return fromBigDecimal(da.unscaled < 0n ? -da.unscaled : da.unscaled, da.scale);
}

export function isZeroDecimal(a: Decimal): boolean {
  return toBigDecimal(a).unscaled === 0n;
}

export function addDecimal(a: Decimal, b: Decimal): Decimal {
  const da = toBigDecimal(a);
  const db = toBigDecimal(b);
  const commonScale = Math.max(da.scale, db.scale);
  const left = da.scale === commonScale ? da.unscaled : da.unscaled * pow10(commonScale - da.scale);
  const right = db.scale === commonScale ? db.unscaled : db.unscaled * pow10(commonScale - db.scale);
  return fromBigDecimal(left + right, commonScale);
}

export function subDecimal(a: Decimal, b: Decimal): Decimal {
  const da = toBigDecimal(a);
  const db = toBigDecimal(b);
  const commonScale = Math.max(da.scale, db.scale);
  const left = da.scale === commonScale ? da.unscaled : da.unscaled * pow10(commonScale - da.scale);
  const right = db.scale === commonScale ? db.unscaled : db.unscaled * pow10(commonScale - db.scale);
  return fromBigDecimal(left - right, commonScale);
}

export function mulDecimal(a: Decimal, b: Decimal): Decimal {
  const da = toBigDecimal(a);
  const db = toBigDecimal(b);
  return fromBigDecimal(da.unscaled * db.unscaled, da.scale + db.scale);
}

export function sumDecimals(values: Iterable<Decimal>): Decimal {
  const parsed: BigDecimal[] = [];
  let maxScale = 0;
  for (const value of values) {
    const bd = toBigDecimal(value);
    parsed.push(bd);
    if (bd.scale > maxScale) maxScale = bd.scale;
  }
  if (parsed.length === 0) return "0" as Decimal;
  let total = 0n;
  for (const bd of parsed) {
    total += bd.scale === maxScale ? bd.unscaled : bd.unscaled * pow10(maxScale - bd.scale);
  }
  return fromBigDecimal(total, maxScale);
}

export function roundDecimal(a: Decimal, scale: number, mode: RoundingMode): Result<Decimal, DecimalMathError> {
  const scaleError = validateScale(scale);
  if (scaleError) return err(scaleError);
  const da = toBigDecimal(a);
  if (da.scale <= scale || da.unscaled === 0n) {
    return ok(fromBigDecimal(da.unscaled, da.scale));
  }
  const divisor = pow10(da.scale - scale);
  const { quotient } = divideAndRound(da.unscaled, divisor, mode);
  return ok(fromBigDecimal(quotient, scale));
}

export function divDecimal(a: Decimal, b: Decimal, options: DivDecimalOptions): Result<Decimal, DecimalMathError> {
  const { scale, rounding = "half-even", trapInexact = false } = options;
  const scaleError = validateScale(scale);
  if (scaleError) return err(scaleError);
  const da = toBigDecimal(a);
  const db = toBigDecimal(b);
  if (db.unscaled === 0n) {
    return err({ code: "division-by-zero", message: "cannot divide by zero" });
  }

  const shift = scale + db.scale - da.scale;
  let numerator = shift >= 0 ? da.unscaled * pow10(shift) : da.unscaled;
  let denominator = shift >= 0 ? db.unscaled : db.unscaled * pow10(-shift);
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }

  const { quotient, remainder } = divideAndRound(numerator, denominator, rounding);
  if (trapInexact && remainder !== 0n) {
    return err({ code: "inexact", message: `division ${a} / ${b} is inexact at scale ${scale}` });
  }
  return ok(fromBigDecimal(quotient, scale));
}

/**
 * Largest-remainder rounding (04 §8-F): rounds each item to `scale` decimal places and
 * distributes residual units so the sum of rounded items equals
 * `roundDecimal(sumDecimals(items), scale, "half-even")` exactly.
 *
 * Uses exact floor + non-negative remainder `[0, unitStep)` so positive, zero, and negative
 * items are handled uniformly, exact items are never perturbed, and every item stays within
 * `< 1` ULP of its exact value.
 */
export function allocateLargestRemainder(items: readonly Decimal[], scale: number): Result<Decimal[], DecimalMathError> {
  const scaleError = validateScale(scale);
  if (scaleError) return err(scaleError);
  if (items.length === 0) return ok([]);

  const parsed = items.map(toBigDecimal);
  let maxItemScale = 0;
  for (const bd of parsed) {
    if (bd.scale > maxItemScale) maxItemScale = bd.scale;
  }

  // Every item is already exact at `scale` decimal places; skip unnecessary pow10 scaling.
  if (maxItemScale <= scale) {
    return ok(parsed.map((bd) => fromBigDecimal(bd.unscaled, bd.scale)));
  }

  const unitStep = pow10(maxItemScale - scale);
  let exactTotalRaw = 0n;
  let floorSum = 0n;

  const entries = parsed.map((bd, index) => {
    const raw = bd.scale === maxItemScale ? bd.unscaled : bd.unscaled * pow10(maxItemScale - bd.scale);
    exactTotalRaw += raw;
    let floored = raw / unitStep;
    let remainder = raw % unitStep;
    if (remainder < 0n) {
      floored -= 1n;
      remainder += unitStep;
    }
    floorSum += floored;
    return { index, floored, remainder };
  });

  const { quotient: targetUnits } = divideAndRound(exactTotalRaw, unitStep, "half-even");
  let remainingUnits = targetUnits - floorSum;

  const ranked = entries
    .filter((entry) => entry.remainder > 0n)
    .sort((left, right) => {
      if (left.remainder > right.remainder) return -1;
      if (left.remainder < right.remainder) return 1;
      return left.index - right.index;
    });

  const units = entries.map((entry) => entry.floored);
  for (let i = 0; remainingUnits > 0n && i < ranked.length; i += 1, remainingUnits -= 1n) {
    const chosen = ranked[i];
    if (chosen) {
      units[chosen.index] = (units[chosen.index] ?? 0n) + 1n;
    }
  }

  return ok(units.map((value) => fromBigDecimal(value, scale)));
}
