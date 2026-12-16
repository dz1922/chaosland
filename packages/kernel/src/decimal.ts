import type { Brand, ParseError } from "./brand.js";
import { err, ok, type Result } from "./result.js";

/** Canonical decimal string: `-?(0|[1-9]\d*)(\.\d*[1-9])?`, never `-0`. Never a float. */
export type Decimal = Brand<string, "Decimal">;

const DECIMAL_INPUT = /^(-?)(\d+)(?:\.(\d+))?$/;

export function parseDecimal(input: string): Result<Decimal, ParseError> {
  const match = DECIMAL_INPUT.exec(input);
  if (!match) return err({ code: "invalid-format", input, expected: "plain decimal digits, e.g. -12.50" });
  const [, sign = "", whole = "", fraction = ""] = match;
  const intPart = whole.replace(/^0+(?=\d)/, "");
  const fracPart = fraction.replace(/0+$/, "");
  const magnitude = fracPart ? `${intPart}.${fracPart}` : intPart;
  return ok((magnitude === "0" ? "0" : `${sign}${magnitude}`) as Decimal);
}

const CANONICAL = /^-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/;

export function isDecimal(value: string): value is Decimal {
  return CANONICAL.test(value) && value !== "-0";
}
