import type { Brand, ParseError } from "./brand.js";
import { err, ok, type Result } from "./result.js";
import type { Decimal } from "./decimal.js";

/** Upper-case currency or asset code: ISO 4217 (`USD`) and crypto (`USDT`, `1INCH`). */
export type Currency = Brand<string, "Currency">;

export type Money = { readonly amount: Decimal; readonly currency: Currency };

const CURRENCY = /^[A-Z0-9]{2,10}$/;

export function parseCurrency(input: string): Result<Currency, ParseError> {
  return CURRENCY.test(input)
    ? ok(input as Currency)
    : err({ code: "invalid-format", input, expected: "2-10 upper-case letters or digits" });
}
