import type { Brand, ParseError } from "./brand.js";
import { err, ok, type Result } from "./result.js";

/** Canonical decimal string: `-?(0|[1-9]\d*)(\.\d*[1-9])?`, never `-0`. Never a float. */
export type Decimal = Brand<string, "Decimal">;

const DECIMAL_INPUT = /^(-?)(\d+)(?:\.(\d+))?$/;

function trimLeadingZeros(digits: string): string {
  let start = 0;
  const last = digits.length - 1;
  while (start < last && digits.charCodeAt(start) === 48) {
    start += 1;
  }
  return start === 0 ? digits : digits.slice(start);
}

function trimTrailingZeros(digits: string): string {
  let end = digits.length;
  while (end > 0 && digits.charCodeAt(end - 1) === 48) {
    end -= 1;
  }
  return end === digits.length ? digits : digits.slice(0, end);
}

export function parseDecimal(input: string): Result<Decimal, ParseError> {
  const match = DECIMAL_INPUT.exec(input);
  if (!match) return err({ code: "invalid-format", input, expected: "plain decimal digits, e.g. -12.50" });
  const [, sign = "", whole = "", fraction = ""] = match;
  const intPart = trimLeadingZeros(whole);
  const fracPart = trimTrailingZeros(fraction);
  const magnitude = fracPart ? `${intPart}.${fracPart}` : intPart;
  return ok((magnitude === "0" ? "0" : `${sign}${magnitude}`) as Decimal);
}

const CANONICAL = /^-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/;

export function isDecimal(value: string): value is Decimal {
  return CANONICAL.test(value) && value !== "-0";
}
