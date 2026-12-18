import { type Decimal, type Instant, parseDecimal, type RoundingMode } from "@chaosland/kernel";
import {
  type DerivedConstantRef,
  type FactDimension,
  type FactRecord,
  MAX_LINEAGE_DEPTH,
  type SessionFactRegistry,
} from "./fact-registry.js";
import { parseMonetaryUnit } from "./metrics.js";
import { type MethodConstantDeclaration, normalizeMethodUri } from "./provenance-verifier.js";

export const MAX_CALC_EXPRESSION_LENGTH = 512;
export const MAX_CALC_TOKEN_COUNT = 128;
export const MAX_CALC_PAREN_DEPTH = 16;
export const DEFAULT_CALC_DIVISION_SCALE = 12;
export const MAX_CALC_INPUT_DIGITS = 64;
export const MAX_CALC_RATIONAL_BITS = 2048;
export const MAX_CALC_DERIVATION_DEPTH = MAX_LINEAGE_DEPTH;
export const MAX_CALC_LITERALS = 2;

export const ALLOWED_CALC_LITERALS: ReadonlySet<string> = new Set([
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  "10",
  "12",
  "24",
  "52",
  "100",
  "252",
  "365",
  "1000",
]);

export type CalcErrorCode =
  | "expression_too_long"
  | "empty_expression"
  | "invalid_token"
  | "too_many_tokens"
  | "syntax_error"
  | "paren_depth_exceeded"
  | "undeclared_variable"
  | "unknown_fact"
  | "future_fact"
  | "division_by_zero"
  | "no_fact_referenced"
  | "invalid_precision"
  | "unprovenanced_literal"
  | "zero_elimination"
  | "dimension_mismatch"
  | "undeclared_method_constant"
  | "bit_width_exceeded"
  | "derivation_depth_exceeded";

export class CalcError extends Error {
  readonly code: CalcErrorCode;

  constructor(code: CalcErrorCode, message: string) {
    super(message);
    this.name = "CalcError";
    this.code = code;
  }
}

type Rational = {
  readonly num: bigint;
  readonly den: bigint;
};

function absBigInt(n: bigint): bigint {
  return n < 0n ? -n : n;
}

function bitLength(n: bigint): number {
  const abs = absBigInt(n);
  return abs === 0n ? 0 : abs.toString(2).length;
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

function assertRationalBitWidth(num: bigint, den: bigint): void {
  if (bitLength(num) > MAX_CALC_RATIONAL_BITS || bitLength(den) > MAX_CALC_RATIONAL_BITS) {
    throw new CalcError(
      "bit_width_exceeded",
      `Intermediate rational bit width exceeded maximum allowed ${MAX_CALC_RATIONAL_BITS} bits`,
    );
  }
}

function makeRational(num: bigint, den: bigint): Rational {
  if (den === 0n) {
    throw new CalcError("division_by_zero", "Division by zero in calc expression");
  }
  if (num === 0n) {
    return { num: 0n, den: 1n };
  }
  const signedNum = den < 0n ? -num : num;
  const posDen = den < 0n ? -den : den;
  const g = gcdBigInt(signedNum, posDen);
  const reducedNum = signedNum / g;
  const reducedDen = posDen / g;
  assertRationalBitWidth(reducedNum, reducedDen);
  return { num: reducedNum, den: reducedDen };
}

function assertDecimalInputWidth(value: Decimal, label: string): void {
  const digitsOnly = value.replace(/[^0-9]/g, "");
  if (digitsOnly.length > MAX_CALC_INPUT_DIGITS) {
    throw new CalcError(
      "bit_width_exceeded",
      `Input '${label}' digit count ${digitsOnly.length} exceeds maximum allowed ${MAX_CALC_INPUT_DIGITS}`,
    );
  }
}

function decimalToRational(value: Decimal, label: string): Rational {
  assertDecimalInputWidth(value, label);
  const negative = value.startsWith("-");
  const unsigned = negative ? value.slice(1) : value;
  const dot = unsigned.indexOf(".");
  if (dot === -1) {
    const mag = BigInt(unsigned);
    return makeRational(negative ? -mag : mag, 1n);
  }
  const intPart = unsigned.slice(0, dot);
  const fracPart = unsigned.slice(dot + 1);
  const mag = BigInt(intPart + fracPart);
  const den = 10n ** BigInt(fracPart.length);
  return makeRational(negative ? -mag : mag, den);
}

function guardPreProductBits(a: bigint, b: bigint): void {
  if (bitLength(a) + bitLength(b) > MAX_CALC_RATIONAL_BITS * 2) {
    throw new CalcError(
      "bit_width_exceeded",
      `Operation would exceed maximum allowed rational bit width (${MAX_CALC_RATIONAL_BITS} bits)`,
    );
  }
}

function addRational(a: Rational, b: Rational): Rational {
  guardPreProductBits(a.num, b.den);
  guardPreProductBits(b.num, a.den);
  guardPreProductBits(a.den, b.den);
  return makeRational(a.num * b.den + b.num * a.den, a.den * b.den);
}

function subRational(a: Rational, b: Rational): Rational {
  guardPreProductBits(a.num, b.den);
  guardPreProductBits(b.num, a.den);
  guardPreProductBits(a.den, b.den);
  return makeRational(a.num * b.den - b.num * a.den, a.den * b.den);
}

function mulRational(a: Rational, b: Rational): Rational {
  // Cross-cancel before multiplying to prevent unnecessary intermediate growth
  const g1 = gcdBigInt(a.num, b.den);
  const g2 = gcdBigInt(b.num, a.den);
  const an = a.num / g1;
  const bd = b.den / g1;
  const bn = b.num / g2;
  const ad = a.den / g2;
  guardPreProductBits(an, bn);
  guardPreProductBits(ad, bd);
  return makeRational(an * bn, ad * bd);
}

function divRational(a: Rational, b: Rational): Rational {
  if (b.num === 0n) {
    throw new CalcError("division_by_zero", "Division by zero in calc expression");
  }
  return mulRational(a, { num: b.den, den: b.num });
}

function negateRational(a: Rational): Rational {
  return { num: -a.num, den: a.den };
}

function trimTrailingZeros(digits: string): string {
  let end = digits.length;
  while (end > 0 && digits.charCodeAt(end - 1) === 48) {
    end -= 1;
  }
  return end === digits.length ? digits : digits.slice(0, end);
}

function formatScaledBigInt(unscaled: bigint, scale: number): Decimal {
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

function exactDecimalScaleIfTerminating(den: bigint, maxScale: number): number | null {
  let rem = den;
  let twos = 0;
  let fives = 0;
  while (rem % 2n === 0n) {
    rem /= 2n;
    twos += 1;
    if (twos > maxScale) return null;
  }
  while (rem % 5n === 0n) {
    rem /= 5n;
    fives += 1;
    if (fives > maxScale) return null;
  }
  if (rem !== 1n) return null;
  return Math.max(twos, fives);
}

function rationalToDecimal(r: Rational, maxScale: number, rounding: RoundingMode): Decimal {
  if (r.num === 0n) return "0" as Decimal;
  const exactScale = exactDecimalScaleIfTerminating(r.den, maxScale);
  const targetScale = exactScale !== null ? exactScale : maxScale;
  const factor = 10n ** BigInt(targetScale);
  const negative = r.num < 0n;
  const absNum = negative ? -r.num : r.num;
  const scaledNum = absNum * factor;
  let quotient = scaledNum / r.den;
  const remainder = scaledNum % r.den;

  if (remainder !== 0n) {
    if (rounding === "half-up") {
      if (remainder * 2n >= r.den) quotient += 1n;
    } else if (rounding === "half-even") {
      const twice = remainder * 2n;
      if (twice > r.den || (twice === r.den && (quotient & 1n) === 1n)) {
        quotient += 1n;
      }
    }
  }
  return formatScaledBigInt(negative && quotient !== 0n ? -quotient : quotient, targetScale);
}

type Token =
  | { readonly type: "number"; readonly value: Decimal; readonly raw: string }
  | { readonly type: "ident"; readonly name: string }
  | { readonly type: "op"; readonly op: "+" | "-" | "*" | "/" }
  | { readonly type: "lparen" }
  | { readonly type: "rparen" };

function isAsciiDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || isAsciiDigit(ch);
}

function tokenize(expression: string): readonly Token[] {
  if (expression.length > MAX_CALC_EXPRESSION_LENGTH) {
    throw new CalcError(
      "expression_too_long",
      `Expression length ${expression.length} exceeds maximum allowed ${MAX_CALC_EXPRESSION_LENGTH}`,
    );
  }
  const tokens: Token[] = [];
  let i = 0;

  while (i < expression.length) {
    const ch = expression[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }

    if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      tokens.push({ type: "op", op: ch });
      i += 1;
    } else if (ch === "(") {
      tokens.push({ type: "lparen" });
      i += 1;
    } else if (ch === ")") {
      tokens.push({ type: "rparen" });
      i += 1;
    } else if (isAsciiDigit(ch)) {
      const start = i;
      let seenDot = false;
      while (i < expression.length) {
        const cur = expression[i] ?? "";
        if (isAsciiDigit(cur)) {
          i += 1;
        } else if (cur === "." && !seenDot) {
          seenDot = true;
          i += 1;
        } else {
          break;
        }
      }
      const raw = expression.slice(start, i);
      const parsed = parseDecimal(raw);
      if (!parsed.ok) {
        throw new CalcError("invalid_token", `Invalid numeric literal '${raw}'`);
      }
      tokens.push({ type: "number", value: parsed.value, raw });
    } else if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < expression.length && isIdentPart(expression[i] ?? "")) {
        i += 1;
      }
      tokens.push({ type: "ident", name: expression.slice(start, i) });
    } else {
      throw new CalcError("invalid_token", `Unsupported character '${ch}' at position ${i}`);
    }

    if (tokens.length > MAX_CALC_TOKEN_COUNT) {
      throw new CalcError("too_many_tokens", `Expression exceeds maximum token count of ${MAX_CALC_TOKEN_COUNT}`);
    }
  }

  if (tokens.length === 0) {
    throw new CalcError("empty_expression", "Expression must not be empty");
  }
  return tokens;
}

type DimensionVector = Readonly<Record<string, number>>;

type CalcDimension = {
  readonly exponents: DimensionVector;
  readonly semantic: "ratio" | "percent" | "quantity";
};

type EvalNode = {
  readonly rational: Rational;
  readonly dimension: CalcDimension;
  readonly hasSource: boolean;
  readonly isLiteralZero: boolean;
  readonly literalValue?: Decimal;
  readonly scaledByHundred?: boolean;
  readonly dividedByHundred?: boolean;
};

const DIMENSIONLESS_RATIO: CalcDimension = Object.freeze({ exponents: Object.freeze({}), semantic: "ratio" });
const DIMENSIONLESS_PERCENT: CalcDimension = Object.freeze({ exponents: Object.freeze({}), semantic: "percent" });

function isDimensionless(dim: CalcDimension): boolean {
  return Object.keys(dim.exponents).length === 0;
}

function formatDimensionVector(dim: CalcDimension): string {
  const keys = Object.keys(dim.exponents).sort();
  if (keys.length === 0) {
    return dim.semantic === "percent" ? "percent" : "dimensionless";
  }
  const numParts: string[] = [];
  const denParts: string[] = [];
  for (const key of keys) {
    const exp = dim.exponents[key] ?? 0;
    const label = key.startsWith("currency:")
      ? key.slice("currency:".length)
      : key.startsWith("other:")
        ? key.slice("other:".length)
        : key;
    if (exp > 0) {
      numParts.push(exp === 1 ? label : `${label}^${exp}`);
    } else if (exp < 0) {
      const absExp = -exp;
      denParts.push(absExp === 1 ? label : `${label}^${absExp}`);
    }
  }
  const numStr = numParts.length > 0 ? numParts.join("*") : "1";
  return denParts.length > 0 ? `${numStr}/${denParts.join("*")}` : numStr;
}

function dimensionsEqual(a: CalcDimension, b: CalcDimension): boolean {
  const aKeys = Object.keys(a.exponents);
  const bKeys = Object.keys(b.exponents);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (a.exponents[k] !== b.exponents[k]) return false;
  }
  return true;
}

function combineDimensions(a: CalcDimension, b: CalcDimension, op: "*" | "/"): CalcDimension {
  const sign = op === "*" ? 1 : -1;
  const next: Record<string, number> = { ...a.exponents };
  for (const [k, exp] of Object.entries(b.exponents)) {
    const sum = (next[k] ?? 0) + sign * exp;
    if (sum === 0) {
      delete next[k];
    } else {
      next[k] = sum;
    }
  }
  const nextKeys = Object.keys(next);
  if (nextKeys.length > 0) {
    return { exponents: Object.freeze(next), semantic: "quantity" };
  }
  if (isDimensionless(a) && isDimensionless(b)) {
    if (a.semantic === "percent" && b.semantic === "ratio") return DIMENSIONLESS_PERCENT;
    if (a.semantic === "ratio" && b.semantic === "percent" && op === "*") return DIMENSIONLESS_PERCENT;
  }
  return DIMENSIONLESS_RATIO;
}

function parseCompoundDimensionFactorKey(label: string): string {
  const trimmed = label.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "shares" || lower === "share") return "shares";
  if (lower === "count") return "count";
  const monetary = parseMonetaryUnit(trimmed);
  if (monetary && !monetary.isPerShare && monetary.multiplier === "1") {
    return `currency:${monetary.currency}`;
  }
  return `other:${trimmed}`;
}

function parseCompoundDimensionUnit(rawUnit: string): DimensionVector | null {
  const trimmed = rawUnit.trim();
  if (!trimmed || (!trimmed.includes("^") && !trimmed.includes("*") && !trimmed.includes("/"))) {
    return null;
  }
  const slashParts = trimmed.split("/");
  if (slashParts.length > 2) return null;

  const exponents: Record<string, number> = {};
  const processPart = (part: string, sign: 1 | -1): boolean => {
    const cleanPart = part.trim();
    if (!cleanPart) return false;
    if (cleanPart === "1") return true;
    const factors = cleanPart.split("*");
    for (const factor of factors) {
      const m = /^([A-Za-z][A-Za-z0-9_.-]*)(?:\^(\d+))?$/.exec(factor.trim());
      if (!m?.[1]) return false;
      const exp = m[2] !== undefined ? Number.parseInt(m[2], 10) : 1;
      if (!Number.isSafeInteger(exp) || exp <= 0 || exp > 16) return false;
      const key = parseCompoundDimensionFactorKey(m[1]);
      const next = (exponents[key] ?? 0) + sign * exp;
      if (next === 0) {
        delete exponents[key];
      } else {
        exponents[key] = next;
      }
    }
    return true;
  };

  if (!processPart(slashParts[0] ?? "", 1)) return null;
  if (slashParts.length === 2 && !processPart(slashParts[1] ?? "", -1)) return null;
  return Object.keys(exponents).length > 0 ? Object.freeze(exponents) : null;
}

function factToCalcDimension(fact: FactRecord): CalcDimension {
  if (fact.dimensionExponents !== undefined && Object.keys(fact.dimensionExponents).length > 0) {
    return {
      exponents: Object.freeze({ ...fact.dimensionExponents }),
      semantic: "quantity",
    };
  }
  const monetary = parseMonetaryUnit(fact.unit);
  if (monetary) {
    if (monetary.isPerShare) {
      return {
        exponents: Object.freeze({ [`currency:${monetary.currency}`]: 1, shares: -1 }),
        semantic: "quantity",
      };
    }
    if (monetary.multiplier === "1") {
      return {
        exponents: Object.freeze({ [`currency:${monetary.currency}`]: 1 }),
        semantic: "quantity",
      };
    }
    return {
      exponents: Object.freeze({ [`other:${fact.unit.trim()}`]: 1 }),
      semantic: "quantity",
    };
  }
  switch (fact.dimension.kind) {
    case "currency":
      return {
        exponents: Object.freeze({ [`currency:${fact.dimension.currency}`]: 1 }),
        semantic: "quantity",
      };
    case "shares":
      return { exponents: Object.freeze({ shares: 1 }), semantic: "quantity" };
    case "count":
      return { exponents: Object.freeze({ count: 1 }), semantic: "quantity" };
    case "percent":
      return DIMENSIONLESS_PERCENT;
    case "ratio":
    case "method_threshold":
      return DIMENSIONLESS_RATIO;
    case "other": {
      const lower = fact.dimension.unit.trim().toLowerCase();
      if (lower === "index" || lower === "bps") {
        return DIMENSIONLESS_RATIO;
      }
      const compound = parseCompoundDimensionUnit(fact.dimension.unit) ?? parseCompoundDimensionUnit(fact.unit);
      if (compound) {
        return { exponents: compound, semantic: "quantity" };
      }
      return { exponents: Object.freeze({ [`other:${fact.dimension.unit.trim()}`]: 1 }), semantic: "quantity" };
    }
  }
}

function methodConstantToCalcDimension(decl: MethodConstantDeclaration): CalcDimension {
  if (decl.dimension?.kind === "percent") return DIMENSIONLESS_PERCENT;
  return DIMENSIONLESS_RATIO;
}

function deriveCanonicalUnitAndDimension(dim: CalcDimension): { readonly unit: string; readonly dimension: FactDimension } {
  const entries = Object.entries(dim.exponents);
  if (entries.length === 0) {
    if (dim.semantic === "percent") {
      return { unit: "percent", dimension: { kind: "percent" } };
    }
    return { unit: "ratio", dimension: { kind: "ratio" } };
  }
  if (entries.length === 1 && entries[0]) {
    const [key, exp] = entries[0];
    if (exp === 1) {
      if (key.startsWith("currency:")) {
        const ccy = key.slice("currency:".length);
        return { unit: ccy, dimension: { kind: "currency", currency: ccy } };
      }
      if (key === "shares") {
        return { unit: "shares", dimension: { kind: "shares" } };
      }
      if (key === "count") {
        return { unit: "count", dimension: { kind: "count" } };
      }
      if (key.startsWith("other:")) {
        const raw = key.slice("other:".length);
        return { unit: raw, dimension: { kind: "other", unit: raw } };
      }
    }
  }
  if (entries.length === 2) {
    const ccyEntry = entries.find(([k, exp]) => k.startsWith("currency:") && exp === 1);
    const sharesEntry = entries.find(([k, exp]) => k === "shares" && exp === -1);
    if (ccyEntry && sharesEntry) {
      const ccy = ccyEntry[0].slice("currency:".length);
      return {
        unit: `${ccy}/share`,
        dimension: { kind: "other", unit: `currency_per_share:${ccy}` },
      };
    }
  }
  const canonical = formatDimensionVector(dim);
  return { unit: canonical, dimension: { kind: "other", unit: canonical } };
}

function resolveRequestedUnit(
  dim: CalcDimension,
  requestedUnit: string | undefined,
  options?: { readonly scaledByHundred?: boolean; readonly dividedByHundred?: boolean },
): { readonly unit: string; readonly dimension: FactDimension } {
  const derived = deriveCanonicalUnitAndDimension(dim);
  if (requestedUnit === undefined) {
    return derived;
  }
  const trimmed = requestedUnit.trim();
  if (trimmed.length === 0) {
    throw new CalcError("dimension_mismatch", "Requested unit must not be empty");
  }
  const lower = trimmed.toLowerCase();

  // Dimensionless result: strictly prevent relabeling unscaled ratio as percent (e.g. 0.125 ratio -> 0.125 percent)
  if (isDimensionless(dim)) {
    if (lower === "percent" || trimmed === "%" || lower === "pct") {
      if (dim.semantic === "percent" || options?.scaledByHundred === true) {
        return { unit: "percent", dimension: { kind: "percent" } };
      }
      throw new CalcError(
        "dimension_mismatch",
        `Cannot relabel dimensionless ratio calc result (${derived.unit}) as '${trimmed}' without explicit * 100 conversion`,
      );
    }
    if (lower === "ratio" || lower === "multiple" || lower === "decimal") {
      if (dim.semantic === "percent" && options?.dividedByHundred !== true) {
        throw new CalcError(
          "dimension_mismatch",
          `Cannot relabel percent calc result (${derived.unit}) as '${trimmed}' without explicit / 100 conversion`,
        );
      }
      return { unit: trimmed, dimension: { kind: "ratio" } };
    }
    if (lower === "index" || lower === "bps") {
      return { unit: trimmed, dimension: { kind: "ratio" } };
    }
    throw new CalcError("dimension_mismatch", `Cannot relabel dimensionless calc result (${derived.unit}) as '${trimmed}'`);
  }

  // Single currency result: must match exact currency (non-per-share, multiplier 1)
  const entries = Object.entries(dim.exponents);
  if (entries.length === 1 && entries[0]) {
    const [key, exp] = entries[0];
    if (exp === 1 && key.startsWith("currency:")) {
      const ccy = key.slice("currency:".length);
      const parsedReq = parseMonetaryUnit(trimmed);
      if (parsedReq && !parsedReq.isPerShare && parsedReq.multiplier === "1" && parsedReq.currency === ccy) {
        return { unit: ccy, dimension: { kind: "currency", currency: ccy } };
      }
      throw new CalcError("dimension_mismatch", `Cannot relabel currency calc result (${ccy}) as '${trimmed}'`);
    }
    if (exp === 1 && key === "shares") {
      if (lower === "shares" || lower === "share" || trimmed === "股") {
        return { unit: "shares", dimension: { kind: "shares" } };
      }
      throw new CalcError("dimension_mismatch", `Cannot relabel shares calc result (shares) as '${trimmed}'`);
    }
    if (exp === 1 && key === "count") {
      if (lower === "count") {
        return { unit: "count", dimension: { kind: "count" } };
      }
      throw new CalcError("dimension_mismatch", `Cannot relabel count calc result (count) as '${trimmed}'`);
    }
  }

  // currency_per_share:CCC
  if (entries.length === 2) {
    const ccyEntry = entries.find(([k, exp]) => k.startsWith("currency:") && exp === 1);
    const sharesEntry = entries.find(([k, exp]) => k === "shares" && exp === -1);
    if (ccyEntry && sharesEntry) {
      const ccy = ccyEntry[0].slice("currency:".length);
      const parsedReq = parseMonetaryUnit(trimmed);
      if ((parsedReq?.isPerShare && parsedReq.currency === ccy) || lower === `currency_per_share:${ccy.toLowerCase()}`) {
        return { unit: `${ccy}/share`, dimension: { kind: "other", unit: `currency_per_share:${ccy}` } };
      }
      throw new CalcError("dimension_mismatch", `Cannot relabel per-share calc result (${ccy}/share) as '${trimmed}'`);
    }
  }

  if (lower === derived.unit.toLowerCase()) {
    return derived;
  }
  throw new CalcError("dimension_mismatch", `Cannot relabel calc result of dimension '${derived.unit}' as '${trimmed}'`);
}

class RationalExpressionParser {
  private pos = 0;
  private depth = 0;
  private literalCount = 0;
  readonly usedFactIds = new Set<string>();
  readonly usedConstants = new Map<string, DerivedConstantRef>();

  constructor(
    private readonly tokens: readonly Token[],
    private readonly factValues: ReadonlyMap<string, { readonly rational: Rational; readonly dimension: CalcDimension }>,
    private readonly constantValues: ReadonlyMap<
      string,
      { readonly rational: Rational; readonly dimension: CalcDimension; readonly ref: DerivedConstantRef }
    >,
  ) {}

  parse(): EvalNode {
    const result = this.parseAdditive();
    if (this.pos < this.tokens.length) {
      throw new CalcError("syntax_error", `Unexpected token at position ${this.pos}`);
    }
    return result;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private consume(): Token {
    const token = this.tokens[this.pos];
    if (!token) {
      throw new CalcError("syntax_error", "Unexpected end of expression");
    }
    this.pos += 1;
    return token;
  }

  private parseAdditive(): EvalNode {
    let left = this.parseMultiplicative();
    while (true) {
      const token = this.peek();
      if (token?.type === "op" && (token.op === "+" || token.op === "-")) {
        this.consume();
        const right = this.parseMultiplicative();
        // Forbid pure-literal addition/subtraction (blocks synthesizing arbitrary constants like 2+2+2+2+2 or 100-1)
        if (!left.hasSource && !right.hasSource) {
          throw new CalcError(
            "unprovenanced_literal",
            "Pure numeric literal addition/subtraction is forbidden to prevent synthesizing arbitrary constants",
          );
        }
        // Strict dimensional equality for + / -
        if (!dimensionsEqual(left.dimension, right.dimension)) {
          throw new CalcError(
            "dimension_mismatch",
            `Incompatible dimensions for '${token.op}': '${formatDimensionVector(left.dimension)}' and '${formatDimensionVector(right.dimension)}'`,
          );
        }
        // Even on dimensionless values, forbid adding/subtracting arbitrary numeric literals other than unit offset 1
        if ((!left.hasSource && left.literalValue !== "1") || (!right.hasSource && right.literalValue !== "1")) {
          throw new CalcError(
            "unprovenanced_literal",
            "Numeric literals other than 1 cannot be added or subtracted; use literals only as dimensionless scaling factors",
          );
        }
        const rational =
          token.op === "+" ? addRational(left.rational, right.rational) : subRational(left.rational, right.rational);
        const semantic =
          left.dimension.semantic === "percent" || right.dimension.semantic === "percent" ? "percent" : left.dimension.semantic;
        const scaledByHundred =
          (left.scaledByHundred === true && (right.scaledByHundred === true || right.dimension.semantic === "percent")) ||
          (right.scaledByHundred === true && (left.scaledByHundred === true || left.dimension.semantic === "percent"));
        const dividedByHundred =
          (left.dividedByHundred === true && (right.dividedByHundred === true || right.dimension.semantic === "ratio")) ||
          (right.dividedByHundred === true && (left.dividedByHundred === true || left.dimension.semantic === "ratio"));
        left = {
          rational,
          dimension: { exponents: left.dimension.exponents, semantic },
          hasSource: left.hasSource || right.hasSource,
          isLiteralZero: false,
          ...(scaledByHundred ? { scaledByHundred: true } : {}),
          ...(dividedByHundred ? { dividedByHundred: true } : {}),
        };
      } else {
        break;
      }
    }
    return left;
  }

  private parseMultiplicative(): EvalNode {
    let left = this.parseUnary();
    while (true) {
      const token = this.peek();
      if (token?.type === "op" && (token.op === "*" || token.op === "/")) {
        this.consume();
        const right = this.parseUnary();
        if (token.op === "/") {
          if (right.rational.num === 0n) {
            throw new CalcError("division_by_zero", "Division by zero in calc expression");
          }
          if (!left.hasSource && !right.hasSource) {
            throw new CalcError(
              "unprovenanced_literal",
              "Pure numeric literal division is forbidden to prevent synthesizing arbitrary constants",
            );
          }
          if (left.isLiteralZero) {
            throw new CalcError("zero_elimination", "Dividing literal 0 by a fact eliminates provenance and is forbidden");
          }
          const combined = combineDimensions(left.dimension, right.dimension, "/");
          const dividingByHundred = !right.hasSource && right.literalValue === "100";
          const scaledByHundred = isDimensionless(combined) && left.scaledByHundred === true && !dividingByHundred;
          const dividedByHundred =
            isDimensionless(combined) &&
            ((left.dimension.semantic === "percent" && dividingByHundred) ||
              (left.dividedByHundred === true && !dividingByHundred));
          left = {
            rational: divRational(left.rational, right.rational),
            dimension: combined,
            hasSource: left.hasSource || right.hasSource,
            isLiteralZero: false,
            ...(scaledByHundred ? { scaledByHundred: true } : {}),
            ...(dividedByHundred ? { dividedByHundred: true } : {}),
          };
        } else {
          if (left.isLiteralZero || right.isLiteralZero) {
            throw new CalcError("zero_elimination", "Multiplying by literal 0 eliminates fact provenance and is forbidden");
          }
          if (!left.hasSource && !right.hasSource) {
            throw new CalcError(
              "unprovenanced_literal",
              "Pure numeric literal multiplication is forbidden to prevent synthesizing arbitrary constants",
            );
          }
          const combined = combineDimensions(left.dimension, right.dimension, "*");
          const leftIsLiteral100 = !left.hasSource && left.literalValue === "100";
          const rightIsLiteral100 = !right.hasSource && right.literalValue === "100";
          const scaledByHundred =
            isDimensionless(combined) &&
            ((left.dimension.semantic === "ratio" && rightIsLiteral100) ||
              (right.dimension.semantic === "ratio" && leftIsLiteral100) ||
              left.scaledByHundred === true ||
              right.scaledByHundred === true);
          const dividedByHundred =
            isDimensionless(combined) &&
            !leftIsLiteral100 &&
            !rightIsLiteral100 &&
            (left.dividedByHundred === true || right.dividedByHundred === true);
          left = {
            rational: mulRational(left.rational, right.rational),
            dimension: combined,
            hasSource: left.hasSource || right.hasSource,
            isLiteralZero: false,
            ...(scaledByHundred ? { scaledByHundred: true } : {}),
            ...(dividedByHundred ? { dividedByHundred: true } : {}),
          };
        }
      } else {
        break;
      }
    }
    return left;
  }

  private parseUnary(): EvalNode {
    const token = this.peek();
    if (token?.type === "op" && (token.op === "+" || token.op === "-")) {
      this.consume();
      const operand = this.parseUnary();
      return {
        ...operand,
        rational: token.op === "-" ? negateRational(operand.rational) : operand.rational,
      };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): EvalNode {
    const token = this.peek();
    if (!token) {
      throw new CalcError("syntax_error", "Expected operand before end of expression");
    }

    if (token.type === "number") {
      this.consume();
      this.literalCount += 1;
      if (this.literalCount > MAX_CALC_LITERALS) {
        throw new CalcError(
          "unprovenanced_literal",
          `Expression contains more than ${MAX_CALC_LITERALS} numeric literals; bind domain constants via method:// declarations`,
        );
      }
      if (token.value === "0") {
        return {
          rational: { num: 0n, den: 1n },
          dimension: DIMENSIONLESS_RATIO,
          hasSource: false,
          isLiteralZero: true,
          literalValue: token.value,
        };
      }
      if (!ALLOWED_CALC_LITERALS.has(token.value)) {
        throw new CalcError(
          "unprovenanced_literal",
          `Numeric literal '${token.raw}' is not in the allowlisted dimensionless constants (${Array.from(ALLOWED_CALC_LITERALS).join(", ")}); bind method:// constants explicitly via constants`,
        );
      }
      this.usedConstants.set(`literal:${token.value}`, { name: token.raw, value: token.value });
      return {
        rational: decimalToRational(token.value, token.raw),
        dimension: DIMENSIONLESS_RATIO,
        hasSource: false,
        isLiteralZero: false,
        literalValue: token.value,
      };
    }

    if (token.type === "ident") {
      this.consume();
      if (this.peek()?.type === "lparen") {
        throw new CalcError("syntax_error", `Function calls are not permitted: '${token.name}(...)'`);
      }
      const factEntry = this.factValues.get(token.name);
      if (factEntry !== undefined) {
        this.usedFactIds.add(token.name);
        return {
          rational: factEntry.rational,
          dimension: factEntry.dimension,
          hasSource: true,
          isLiteralZero: false,
        };
      }
      const constEntry = this.constantValues.get(token.name);
      if (constEntry !== undefined) {
        this.usedConstants.set(`const:${token.name}`, constEntry.ref);
        return {
          rational: constEntry.rational,
          dimension: constEntry.dimension,
          hasSource: true,
          isLiteralZero: false,
        };
      }
      throw new CalcError("undeclared_variable", `Variable '${token.name}' is not declared in factIds or constants`);
    }

    if (token.type === "lparen") {
      this.consume();
      this.depth += 1;
      if (this.depth > MAX_CALC_PAREN_DEPTH) {
        throw new CalcError("paren_depth_exceeded", `Parenthesis nesting exceeds maximum depth ${MAX_CALC_PAREN_DEPTH}`);
      }
      const value = this.parseAdditive();
      const closing = this.peek();
      if (closing?.type !== "rparen") {
        throw new CalcError("syntax_error", "Missing closing parenthesis ')'");
      }
      this.consume();
      this.depth -= 1;
      return value;
    }

    throw new CalcError("syntax_error", `Unexpected token '${token.type}'`);
  }
}

function buildMethodConstantMap(
  input?: ReadonlyMap<string, MethodConstantDeclaration> | readonly MethodConstantDeclaration[],
): Map<string, MethodConstantDeclaration> {
  const map = new Map<string, MethodConstantDeclaration>();
  if (!input) return map;
  if (input instanceof Map) {
    for (const [k, v] of input.entries()) {
      const normalized = normalizeMethodUri(k);
      map.set(normalized, { ...v, uri: normalized });
    }
  } else {
    for (const item of input as readonly MethodConstantDeclaration[]) {
      const normalized = normalizeMethodUri(item.uri);
      map.set(normalized, { ...item, uri: normalized });
    }
  }
  return map;
}

export type EvaluateCalcInput = {
  readonly expression: string;
  readonly factIds: readonly string[];
  readonly constants?: Readonly<Record<string, string>>;
  readonly declaredMethodConstants?: ReadonlyMap<string, MethodConstantDeclaration> | readonly MethodConstantDeclaration[];
  readonly sessionId: string;
  readonly turnId?: string | null;
  readonly turnIndex?: number | null;
  readonly turnSeq?: number | null;
  readonly toolCallId: string;
  readonly knownAt: Instant | null;
  readonly registry: SessionFactRegistry;
  readonly unit?: string;
  readonly displayPrecision?: number;
  readonly divisionScale?: number;
  readonly rounding?: RoundingMode;
  readonly label?: string;
  readonly requireFactReference?: boolean;
};

export type EvaluateCalcOutput = {
  readonly fact: FactRecord;
  readonly expression: string;
  readonly value: Decimal;
  readonly unit: string;
  readonly precision: number;
  readonly inputFactIds: readonly string[];
  readonly constants: readonly DerivedConstantRef[];
};

export function evaluateSafeCalc(input: EvaluateCalcInput): EvaluateCalcOutput {
  const precision = input.displayPrecision ?? 4;
  if (!Number.isSafeInteger(precision) || precision < 0 || precision > 12) {
    throw new CalcError("invalid_precision", `displayPrecision must be an integer in [0, 12], got ${String(precision)}`);
  }
  const divisionScale = input.divisionScale ?? DEFAULT_CALC_DIVISION_SCALE;
  if (!Number.isSafeInteger(divisionScale) || divisionScale < 0 || divisionScale > 28) {
    throw new CalcError("invalid_precision", `divisionScale must be an integer in [0, 28], got ${String(divisionScale)}`);
  }
  const rounding: RoundingMode = input.rounding ?? "half-up";

  const factValues = new Map<string, { readonly rational: Rational; readonly dimension: CalcDimension }>();
  for (const factId of input.factIds) {
    // Use session-scoped lookup so nonexistent and cross-session factIds return identical errors (zero info leak).
    const existing = input.registry.getForSession(input.sessionId, factId);
    if (!existing) {
      throw new CalcError("unknown_fact", `Fact '${factId}' does not exist or is not visible in this session`);
    }
    if (input.knownAt !== null && (existing.knownAt === null || existing.knownAt > input.knownAt)) {
      throw new CalcError("future_fact", `Fact '${factId}' is not visible at current turn knownAt`);
    }
    if (
      input.turnIndex !== undefined &&
      input.turnIndex !== null &&
      existing.turnIndex !== undefined &&
      existing.turnIndex !== null &&
      existing.turnIndex > input.turnIndex
    ) {
      throw new CalcError("future_fact", `Fact '${factId}' belongs to a later turn and is not visible`);
    }
    if (
      input.turnSeq !== undefined &&
      input.turnSeq !== null &&
      existing.turnSeq !== undefined &&
      existing.turnSeq !== null &&
      existing.turnSeq > input.turnSeq
    ) {
      throw new CalcError("future_fact", `Fact '${factId}' belongs to a later turn and is not visible`);
    }
    if (
      input.turnId !== undefined &&
      input.turnId !== null &&
      existing.turnId !== undefined &&
      existing.turnId !== null &&
      existing.turnId !== input.turnId
    ) {
      const provenEarlierBySeq =
        typeof existing.turnSeq === "number" && typeof input.turnSeq === "number" && existing.turnSeq < input.turnSeq;
      const provenEarlierByIndex =
        (existing.turnSeq === undefined || existing.turnSeq === null) &&
        (input.turnSeq === undefined || input.turnSeq === null) &&
        typeof existing.turnIndex === "number" &&
        typeof input.turnIndex === "number" &&
        existing.turnIndex < input.turnIndex;
      if (!provenEarlierBySeq && !provenEarlierByIndex) {
        throw new CalcError("future_fact", `Fact '${factId}' belongs to a different or later turn and is not visible`);
      }
    }
    const existingDepth = input.registry.getDerivationDepth(factId, input.sessionId, MAX_CALC_DERIVATION_DEPTH);
    if (existingDepth + 1 > MAX_CALC_DERIVATION_DEPTH) {
      throw new CalcError(
        "derivation_depth_exceeded",
        `Derivation lineage depth for '${factId}' exceeds maximum allowed ${MAX_CALC_DERIVATION_DEPTH}`,
      );
    }
    factValues.set(factId, {
      rational: decimalToRational(existing.value, factId),
      dimension: factToCalcDimension(existing),
    });
  }

  const constantValues = new Map<
    string,
    { readonly rational: Rational; readonly dimension: CalcDimension; readonly ref: DerivedConstantRef }
  >();
  if (input.constants) {
    const methodMap = buildMethodConstantMap(input.declaredMethodConstants);
    for (const [alias, rawUri] of Object.entries(input.constants)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) {
        throw new CalcError("invalid_token", `Invalid constant identifier '${alias}'`);
      }
      if (factValues.has(alias)) {
        throw new CalcError("invalid_token", `Constant identifier '${alias}' conflicts with a declared factId`);
      }
      const normalizedUri = normalizeMethodUri(rawUri);
      const decl = methodMap.get(normalizedUri);
      if (!decl) {
        throw new CalcError(
          "undeclared_method_constant",
          `Method constant '${normalizedUri}' referenced by '${alias}' is not declared`,
        );
      }
      constantValues.set(alias, {
        rational: decimalToRational(decl.value, normalizedUri),
        dimension: methodConstantToCalcDimension(decl),
        ref: { name: alias, uri: normalizedUri, value: decl.value },
      });
    }
  }

  const tokens = tokenize(input.expression);
  const parser = new RationalExpressionParser(tokens, factValues, constantValues);
  const evalResult = parser.parse();
  const value = rationalToDecimal(evalResult.rational, divisionScale, rounding);

  const usedFactIds = Array.from(parser.usedFactIds);
  const usedConstants = Array.from(parser.usedConstants.values());
  if ((input.requireFactReference ?? true) && usedFactIds.length === 0) {
    throw new CalcError("no_fact_referenced", "calc expression must reference at least one declared factId");
  }

  const resolvedUnit = resolveRequestedUnit(evalResult.dimension, input.unit, {
    ...(evalResult.scaledByHundred === true ? { scaledByHundred: true } : {}),
    ...(evalResult.dividedByHundred === true ? { dividedByHundred: true } : {}),
  });
  const hasStructuredExponents = Object.keys(evalResult.dimension.exponents).length > 0;
  const fact = input.registry.register({
    value,
    unit: resolvedUnit.unit,
    dimension: resolvedUnit.dimension,
    ...(hasStructuredExponents ? { dimensionExponents: evalResult.dimension.exponents } : {}),
    precision,
    sessionId: input.sessionId,
    ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
    ...(input.turnIndex !== undefined ? { turnIndex: input.turnIndex } : {}),
    ...(input.turnSeq !== undefined ? { turnSeq: input.turnSeq } : {}),
    toolCallId: input.toolCallId,
    toolName: "calc",
    knownAt: input.knownAt,
    ...(input.label !== undefined ? { label: input.label } : {}),
    lineage: {
      kind: "derived",
      formula: input.expression.trim(),
      inputFactIds: usedFactIds,
      ...(usedConstants.length > 0 ? { constants: usedConstants } : {}),
    },
  });

  return {
    fact,
    expression: input.expression.trim(),
    value,
    unit: resolvedUnit.unit,
    precision,
    inputFactIds: usedFactIds,
    constants: usedConstants,
  };
}
