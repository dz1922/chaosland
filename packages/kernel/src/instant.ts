import type { Brand, ParseError } from "./brand.js";
import { err, ok, type Result } from "./result.js";

/** UTC instant, always `YYYY-MM-DDTHH:MM:SS.sssZ`, so string order is time order. */
export type Instant = Brand<string, "Instant">;

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const EXPECTED = "YYYY-MM-DDTHH:MM:SS.sssZ";

export function parseInstant(input: string): Result<Instant, ParseError> {
  if (!INSTANT.test(input)) return err({ code: "invalid-format", input, expected: EXPECTED });
  const time = Date.parse(input);
  if (Number.isNaN(time) || new Date(time).toISOString() !== input) {
    return err({ code: "invalid-format", input, expected: `a real calendar time as ${EXPECTED}` });
  }
  return ok(input as Instant);
}

export function instantFromDate(date: Date): Instant {
  const year = date.getUTCFullYear();
  if (Number.isNaN(date.getTime()) || year < 0 || year > 9999) {
    throw new RangeError(`date outside ${EXPECTED} range`);
  }
  return date.toISOString() as Instant;
}
