import { type Decimal, type Instant, parseDecimal, type RoundingMode } from "@chaosland/kernel";
import { type DerivedConstantRef, type FactRecord, MAX_LINEAGE_DEPTH, type SessionFactRegistry } from "./fact-registry.js";
import { type MethodConstantDeclaration, normalizeMethodUri } from "./provenance-verifier.js";

export const MAX_CALC_EXPRESSION_LENGTH = 512;
export const MAX_CALC_TOKEN_COUNT = 128;
export const MAX_CALC_PAREN_DEPTH = 16;
export const DEFAULT_CALC_DIVISION_SCALE = 12;
export const MAX_CALC_INPUT_DIGITS = 64;
export const MAX_CALC_RATIONAL_BITS = 2048;
export const MAX_CALC_DERIVATION_DEPTH = MAX_LINEAGE_DEPTH;

export const ALLOWED_CALC_LITERALS: ReadonlySet<string> = new Set(["0", "1", "2", "100"]);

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

class RationalExpressionParser {
  private pos = 0;
  private depth = 0;
  readonly usedFactIds = new Set<string>();
  readonly usedConstants = new Map<string, DerivedConstantRef>();

  constructor(
    private readonly tokens: readonly Token[],
    private readonly factValues: ReadonlyMap<string, Rational>,
    private readonly constantValues: ReadonlyMap<string, { readonly rational: Rational; readonly ref: DerivedConstantRef }>,
  ) {}

  parse(): Rational {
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

  private parseAdditive(): Rational {
    let left = this.parseMultiplicative();
    while (true) {
      const token = this.peek();
      if (token?.type === "op" && (token.op === "+" || token.op === "-")) {
        this.consume();
        const right = this.parseMultiplicative();
        left = token.op === "+" ? addRational(left, right) : subRational(left, right);
      } else {
        break;
      }
    }
    return left;
  }

  private parseMultiplicative(): Rational {
    let left = this.parseUnary();
    while (true) {
      const token = this.peek();
      if (token?.type === "op" && (token.op === "*" || token.op === "/")) {
        this.consume();
        const right = this.parseUnary();
        left = token.op === "*" ? mulRational(left, right) : divRational(left, right);
      } else {
        break;
      }
    }
    return left;
  }

  private parseUnary(): Rational {
    const token = this.peek();
    if (token?.type === "op" && (token.op === "+" || token.op === "-")) {
      this.consume();
      const operand = this.parseUnary();
      return token.op === "-" ? negateRational(operand) : operand;
    }
    return this.parsePrimary();
  }

  private parsePrimary(): Rational {
    const token = this.peek();
    if (!token) {
      throw new CalcError("syntax_error", "Expected operand before end of expression");
    }

    if (token.type === "number") {
      this.consume();
      if (!ALLOWED_CALC_LITERALS.has(token.value)) {
        throw new CalcError(
          "unprovenanced_literal",
          `Numeric literal '${token.raw}' is not in the allowlisted dimensionless constants (${Array.from(ALLOWED_CALC_LITERALS).join(", ")}); bind method:// constants explicitly via constants`,
        );
      }
      this.usedConstants.set(`literal:${token.value}`, { name: token.raw, value: token.value });
      return decimalToRational(token.value, token.raw);
    }

    if (token.type === "ident") {
      this.consume();
      if (this.peek()?.type === "lparen") {
        throw new CalcError("syntax_error", `Function calls are not permitted: '${token.name}(...)'`);
      }
      const factVal = this.factValues.get(token.name);
      if (factVal !== undefined) {
        this.usedFactIds.add(token.name);
        return factVal;
      }
      const constEntry = this.constantValues.get(token.name);
      if (constEntry !== undefined) {
        this.usedConstants.set(`const:${token.name}`, constEntry.ref);
        return constEntry.rational;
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

  const factValues = new Map<string, Rational>();
  for (const factId of input.factIds) {
    // Use session-scoped lookup so nonexistent and cross-session factIds return identical errors (zero info leak).
    const existing = input.registry.getForSession(input.sessionId, factId);
    if (!existing) {
      throw new CalcError("unknown_fact", `Fact '${factId}' does not exist or is not visible in this session`);
    }
    if (input.knownAt !== null && (existing.knownAt === null || existing.knownAt > input.knownAt)) {
      throw new CalcError("future_fact", `Fact '${factId}' is not visible at current turn knownAt`);
    }
    const existingDepth = input.registry.getDerivationDepth(factId, input.sessionId, MAX_CALC_DERIVATION_DEPTH);
    if (existingDepth + 1 > MAX_CALC_DERIVATION_DEPTH) {
      throw new CalcError(
        "derivation_depth_exceeded",
        `Derivation lineage depth for '${factId}' exceeds maximum allowed ${MAX_CALC_DERIVATION_DEPTH}`,
      );
    }
    factValues.set(factId, decimalToRational(existing.value, factId));
  }

  const constantValues = new Map<string, { readonly rational: Rational; readonly ref: DerivedConstantRef }>();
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
        ref: { name: alias, uri: normalizedUri, value: decl.value },
      });
    }
  }

  const tokens = tokenize(input.expression);
  const parser = new RationalExpressionParser(tokens, factValues, constantValues);
  const rationalResult = parser.parse();
  const value = rationalToDecimal(rationalResult, divisionScale, rounding);

  const usedFactIds = Array.from(parser.usedFactIds);
  const usedConstants = Array.from(parser.usedConstants.values());
  if ((input.requireFactReference ?? true) && usedFactIds.length === 0) {
    throw new CalcError("no_fact_referenced", "calc expression must reference at least one declared factId");
  }

  const unit = input.unit ?? "ratio";
  const fact = input.registry.register({
    value,
    unit,
    precision,
    sessionId: input.sessionId,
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
    unit,
    precision,
    inputFactIds: usedFactIds,
    constants: usedConstants,
  };
}
