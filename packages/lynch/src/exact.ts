import {
  addDecimal,
  compareDecimal,
  type Decimal,
  divDecimal,
  isZeroDecimal,
  mulDecimal,
  negateDecimal,
  parseDecimal,
} from "@chaosland/kernel";

/**
 * Exact rational score built only from `@chaosland/kernel` BigInt Decimal operations.
 *
 * Lynch sub-scores divide by 6 (A_sub = ΣA/6×10) and by band widths such as 0.6, so plain
 * fixed-scale decimal division would lose precision (55/6). We keep numerator / denominator
 * Decimals (denominator always > 0) and round exactly once, at display or at the formula's
 * own `round(…, 1)`, through `divDecimal(num, den, half-up)`, which rounds on the true remainder.
 */
export type ExactScore = {
  readonly num: Decimal;
  readonly den: Decimal;
};

const ZERO = "0" as Decimal;
const ONE = "1" as Decimal;

export function dec(literal: string): Decimal {
  const parsed = parseDecimal(literal);
  if (!parsed.ok) throw new Error(`invalid decimal literal '${literal}'`);
  return parsed.value;
}

export function exact(value: Decimal): ExactScore {
  return { num: value, den: ONE };
}

function normalizeSign(num: Decimal, den: Decimal): ExactScore {
  if (isZeroDecimal(den)) throw new Error("division by zero in exact score arithmetic");
  return compareDecimal(den, ZERO) < 0 ? { num: negateDecimal(num), den: negateDecimal(den) } : { num, den };
}

export function exAdd(a: ExactScore, b: ExactScore): ExactScore {
  if (compareDecimal(a.den, b.den) === 0) return { num: addDecimal(a.num, b.num), den: a.den };
  return { num: addDecimal(mulDecimal(a.num, b.den), mulDecimal(b.num, a.den)), den: mulDecimal(a.den, b.den) };
}

export function exSub(a: ExactScore, b: ExactScore): ExactScore {
  return exAdd(a, { num: negateDecimal(b.num), den: b.den });
}

export function exMul(a: ExactScore, b: ExactScore): ExactScore {
  return { num: mulDecimal(a.num, b.num), den: mulDecimal(a.den, b.den) };
}

export function exDiv(a: ExactScore, b: ExactScore): ExactScore {
  return normalizeSign(mulDecimal(a.num, b.den), mulDecimal(a.den, b.num));
}

export function exCmp(a: ExactScore, b: ExactScore): -1 | 0 | 1 {
  return compareDecimal(mulDecimal(a.num, b.den), mulDecimal(b.num, a.den));
}

export function exMin(a: ExactScore, b: ExactScore): ExactScore {
  return exCmp(a, b) <= 0 ? a : b;
}

export function exMax(a: ExactScore, b: ExactScore): ExactScore {
  return exCmp(a, b) >= 0 ? a : b;
}

export function exClamp(x: ExactScore, lo: ExactScore, hi: ExactScore): ExactScore {
  return exMin(exMax(x, lo), hi);
}

/** Exact ROUND_HALF_UP at `scale` decimal places (single rounding on the true rational value). */
export function exRound(x: ExactScore, scale: number): Decimal {
  const res = divDecimal(x.num, x.den, { scale, rounding: "half-up" });
  if (!res.ok) throw new Error(res.error.message);
  return res.value;
}

/** True when the rational value has a finite decimal expansion within `maxScale` digits. */
export function exIsTerminating(x: ExactScore, maxScale = 30): boolean {
  const res = divDecimal(x.num, x.den, { scale: maxScale, rounding: "half-up", trapInexact: true });
  return res.ok;
}

/** Formats an already-rounded Decimal with exactly `digits` fraction digits (zero padded). */
export function padDecimal(value: Decimal, digits: number): string {
  if (digits <= 0) return value;
  const negative = value.startsWith("-");
  const unsigned = negative ? value.slice(1) : value;
  const dot = unsigned.indexOf(".");
  const intPart = dot === -1 ? unsigned : unsigned.slice(0, dot);
  const frac = dot === -1 ? "" : unsigned.slice(dot + 1);
  const padded = `${intPart}.${frac.padEnd(digits, "0")}`;
  return negative ? `-${padded}` : padded;
}

/** Display string for an exact score at `digits` places (ROUND_HALF_UP, zero padded). */
export function formatExact(x: ExactScore, digits: number): string {
  return padDecimal(exRound(x, digits), digits);
}

/** A plain Decimal or an exact rational; Decimals are lifted with `exact()`. */
export type ExactLike = Decimal | ExactScore;

export function toExact(value: ExactLike): ExactScore {
  return typeof value === "string" ? exact(value) : value;
}

export function exAbs(x: ExactScore): ExactScore {
  return compareDecimal(x.num, ZERO) < 0 ? { num: negateDecimal(x.num), den: x.den } : x;
}

/** Sign of an exact rational (denominator is always positive). */
export function exSign(x: ExactScore): -1 | 0 | 1 {
  return compareDecimal(x.num, ZERO);
}

/** The exact decimal expansion when it terminates within `maxScale` digits; `null` for repeating fractions such as 55/6. */
export function exToDecimal(x: ExactScore, maxScale = 30): Decimal | null {
  const res = divDecimal(x.num, x.den, { scale: maxScale, rounding: "half-up", trapInexact: true });
  return res.ok ? res.value : null;
}

/**
 * The value to register for a derived fact: the exact expansion when it terminates, otherwise the rational rounded ONCE
 * (ROUND_HALF_UP) to the display precision. Either way, displaying the registered value at `precision` equals rounding the
 * exact rational once — never a double rounding such as 4.99499… → 4.995 → 5.00.
 */
export function exFactValue(x: ExactScore, precision: number): { readonly value: Decimal; readonly exactStored: boolean } {
  const terminating = exToDecimal(x);
  if (terminating !== null) return { value: terminating, exactStored: true };
  return { value: exRound(x, precision), exactStored: false };
}
