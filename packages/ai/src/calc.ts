import {
  addDecimal,
  type Decimal,
  divDecimal,
  type Instant,
  mulDecimal,
  negateDecimal,
  parseDecimal,
  subDecimal,
} from "@chaosland/kernel";
import type { FactRecord, SessionFactRegistry } from "./fact-registry.js";

export const MAX_CALC_EXPRESSION_LENGTH = 512;
export const MAX_CALC_TOKEN_COUNT = 128;
export const MAX_CALC_PAREN_DEPTH = 16;
export const DEFAULT_CALC_DIVISION_SCALE = 12;

export type CalcErrorCode =
  | "expression_too_long"
  | "empty_expression"
  | "invalid_token"
  | "too_many_tokens"
  | "syntax_error"
  | "paren_depth_exceeded"
  | "undeclared_variable"
  | "unknown_fact"
  | "cross_session_fact"
  | "division_by_zero"
  | "no_fact_referenced"
  | "invalid_precision";

export class CalcError extends Error {
  readonly code: CalcErrorCode;

  constructor(code: CalcErrorCode, message: string) {
    super(message);
    this.name = "CalcError";
    this.code = code;
  }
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

class ExpressionParser {
  private pos = 0;
  private depth = 0;
  readonly usedVariables = new Set<string>();

  constructor(
    private readonly tokens: readonly Token[],
    private readonly variables: ReadonlyMap<string, Decimal>,
    private readonly divisionScale: number,
  ) {}

  parse(): Decimal {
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

  private parseAdditive(): Decimal {
    let left = this.parseMultiplicative();
    while (true) {
      const token = this.peek();
      if (token?.type === "op" && (token.op === "+" || token.op === "-")) {
        this.consume();
        const right = this.parseMultiplicative();
        left = token.op === "+" ? addDecimal(left, right) : subDecimal(left, right);
      } else {
        break;
      }
    }
    return left;
  }

  private parseMultiplicative(): Decimal {
    let left = this.parseUnary();
    while (true) {
      const token = this.peek();
      if (token?.type === "op" && (token.op === "*" || token.op === "/")) {
        this.consume();
        const right = this.parseUnary();
        if (token.op === "*") {
          left = mulDecimal(left, right);
        } else {
          const divided = divDecimal(left, right, { scale: this.divisionScale, rounding: "half-even" });
          if (!divided.ok) {
            if (divided.error.code === "division-by-zero") {
              throw new CalcError("division_by_zero", "Division by zero in calc expression");
            }
            throw new CalcError("syntax_error", divided.error.message);
          }
          left = divided.value;
        }
      } else {
        break;
      }
    }
    return left;
  }

  private parseUnary(): Decimal {
    const token = this.peek();
    if (token?.type === "op" && (token.op === "+" || token.op === "-")) {
      this.consume();
      const operand = this.parseUnary();
      return token.op === "-" ? negateDecimal(operand) : operand;
    }
    return this.parsePrimary();
  }

  private parsePrimary(): Decimal {
    const token = this.peek();
    if (!token) {
      throw new CalcError("syntax_error", "Expected operand before end of expression");
    }

    if (token.type === "number") {
      this.consume();
      return token.value;
    }

    if (token.type === "ident") {
      this.consume();
      // Reject function-call-like syntax `foo(...)` explicitly.
      if (this.peek()?.type === "lparen") {
        throw new CalcError("syntax_error", `Function calls are not permitted: '${token.name}(...)'`);
      }
      const value = this.variables.get(token.name);
      if (value === undefined) {
        throw new CalcError("undeclared_variable", `Variable '${token.name}' is not declared in factIds`);
      }
      this.usedVariables.add(token.name);
      return value;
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

export type EvaluateCalcInput = {
  readonly expression: string;
  readonly factIds: readonly string[];
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly knownAt: Instant | null;
  readonly registry: SessionFactRegistry;
  readonly unit?: string;
  readonly displayPrecision?: number;
  readonly divisionScale?: number;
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

  const variables = new Map<string, Decimal>();
  for (const factId of input.factIds) {
    const existing = input.registry.get(factId);
    if (!existing) {
      throw new CalcError("unknown_fact", `Fact '${factId}' does not exist`);
    }
    if (existing.sessionId !== input.sessionId) {
      throw new CalcError("cross_session_fact", `Fact '${factId}' belongs to another session and cannot be referenced`);
    }
    variables.set(factId, existing.value);
  }

  const tokens = tokenize(input.expression);
  const parser = new ExpressionParser(tokens, variables, divisionScale);
  const value = parser.parse();

  const usedFactIds = Array.from(parser.usedVariables);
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
    },
  });

  return {
    fact,
    expression: input.expression.trim(),
    value,
    unit,
    precision,
    inputFactIds: usedFactIds,
  };
}
