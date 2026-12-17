import { describe, expect, it } from "vitest";
import {
  absDecimal,
  addDecimal,
  allocateLargestRemainder,
  compareDecimal,
  type Decimal,
  divDecimal,
  isDecimal,
  isZeroDecimal,
  MAX_DECIMAL_SCALE,
  mulDecimal,
  negateDecimal,
  parseDecimal,
  roundDecimal,
  subDecimal,
  sumDecimals,
} from "../src/index.js";

function d(input: string): Decimal {
  const result = parseDecimal(input);
  if (!result.ok) throw new Error(`invalid test decimal: ${input}`);
  return result.value;
}

function unwrap<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }): T {
  if (!result.ok) throw new Error(`unexpected error result: ${JSON.stringify(result.error)}`);
  return result.value;
}

describe("exact BigInt Decimal arithmetic", () => {
  it("avoids IEEE-754 floating-point errors and preserves arbitrary precision", () => {
    expect(addDecimal(d("0.1"), d("0.2"))).toBe("0.3");
    expect(subDecimal(d("1"), d("0.9"))).toBe("0.1");
    expect(mulDecimal(d("0.1"), d("0.2"))).toBe("0.02");
    expect(addDecimal(d("9007199254740993.000000000000000001"), d("1.000000000000000002"))).toBe(
      "9007199254740994.000000000000000003",
    );
    expect(mulDecimal(d("123456789012345678901234567890"), d("0.0000000001"))).toBe("12345678901234567890.123456789");
  });

  it("handles comparisons, signs, zero, and canonical formatting (never -0)", () => {
    expect(compareDecimal(d("-1.5"), d("-1.49"))).toBe(-1);
    expect(compareDecimal(d("0"), d("0.00"))).toBe(0);
    expect(compareDecimal(d("10.5"), d("10.05"))).toBe(1);
    expect(compareDecimal(d("-0.0001"), d("0"))).toBe(-1);

    expect(negateDecimal(d("0"))).toBe("0");
    expect(negateDecimal(d("12.34"))).toBe("-12.34");
    expect(negateDecimal(d("-12.34"))).toBe("12.34");

    expect(absDecimal(d("-99.95"))).toBe("99.95");
    expect(absDecimal(d("0"))).toBe("0");
    expect(absDecimal(d("42"))).toBe("42");

    expect(isZeroDecimal(d("0"))).toBe(true);
    expect(isZeroDecimal(d("0.0000001"))).toBe(false);
    expect(isZeroDecimal(d("-0.0000001"))).toBe(false);

    expect(addDecimal(d("-1.25"), d("1.25"))).toBe("0");
    expect(subDecimal(d("-1.25"), d("-1.25"))).toBe("0");
    expect(mulDecimal(d("-123.45"), d("0"))).toBe("0");
  });

  it("sums empty and multi-scale sequences exactly", () => {
    expect(sumDecimals([])).toBe("0");
    expect(sumDecimals([d("0.1"), d("0.2"), d("-0.3")])).toBe("0");
    expect(sumDecimals([d("100.125"), d("-50.0005"), d("0.0005"), d("25")])).toBe("75.125");
  });

  it("rounds accurately under half-up, half-even, and trunc modes and returns Result errors for invalid or extreme scales", () => {
    // Ties at .5
    expect(unwrap(roundDecimal(d("2.5"), 0, "half-up"))).toBe("3");
    expect(unwrap(roundDecimal(d("3.5"), 0, "half-up"))).toBe("4");
    expect(unwrap(roundDecimal(d("-2.5"), 0, "half-up"))).toBe("-3");
    expect(unwrap(roundDecimal(d("-3.5"), 0, "half-up"))).toBe("-4");

    expect(unwrap(roundDecimal(d("2.5"), 0, "half-even"))).toBe("2");
    expect(unwrap(roundDecimal(d("3.5"), 0, "half-even"))).toBe("4");
    expect(unwrap(roundDecimal(d("-2.5"), 0, "half-even"))).toBe("-2");
    expect(unwrap(roundDecimal(d("-3.5"), 0, "half-even"))).toBe("-4");

    expect(unwrap(roundDecimal(d("2.99"), 0, "trunc"))).toBe("2");
    expect(unwrap(roundDecimal(d("-2.99"), 0, "trunc"))).toBe("-2");
    expect(unwrap(roundDecimal(d("-0.49"), 0, "trunc"))).toBe("0");
    expect(unwrap(roundDecimal(d("-0.49"), 0, "half-up"))).toBe("0");

    // Fractional scale and already-canonical lower scale
    expect(unwrap(roundDecimal(d("1.235"), 2, "half-even"))).toBe("1.24");
    expect(unwrap(roundDecimal(d("1.225"), 2, "half-even"))).toBe("1.22");
    expect(unwrap(roundDecimal(d("1.225"), 2, "half-up"))).toBe("1.23");
    expect(unwrap(roundDecimal(d("1.2"), 4, "half-even"))).toBe("1.2");
    expect(unwrap(roundDecimal(d("1.999"), 2, "half-up"))).toBe("2");
    expect(unwrap(roundDecimal(d("1.23"), MAX_DECIMAL_SCALE, "half-even"))).toBe("1.23");

    for (const badScale of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_DECIMAL_SCALE + 1, 1e9, Number.MAX_SAFE_INTEGER]) {
      const res = roundDecimal(d("1.23"), badScale, "half-even");
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("invalid-scale");
    }
  });

  it("supports divDecimal with division-by-zero, rounding modes, trapInexact, and extreme scale guards", () => {
    const divZero = divDecimal(d("10"), d("0"), { scale: 2 });
    expect(divZero.ok).toBe(false);
    if (!divZero.ok) expect(divZero.error.code).toBe("division-by-zero");

    for (const badScale of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_DECIMAL_SCALE + 1, 1e9, Number.MAX_SAFE_INTEGER]) {
      const badRes = divDecimal(d("10"), d("2"), { scale: badScale });
      expect(badRes.ok).toBe(false);
      if (!badRes.ok) expect(badRes.error.code).toBe("invalid-scale");
    }

    expect(divDecimal(d("1"), d("4"), { scale: 2, trapInexact: true })).toEqual({ ok: true, value: "0.25" });
    expect(divDecimal(d("10"), d("0.5"), { scale: 0, trapInexact: true })).toEqual({ ok: true, value: "20" });
    expect(divDecimal(d("0"), d("-7"), { scale: 4, trapInexact: true })).toEqual({ ok: true, value: "0" });

    const inexact1 = divDecimal(d("1"), d("3"), { scale: 6, trapInexact: true });
    expect(inexact1.ok).toBe(false);
    if (!inexact1.ok) expect(inexact1.error.code).toBe("inexact");

    const inexact2 = divDecimal(d("1"), d("4"), { scale: 1, trapInexact: true });
    expect(inexact2.ok).toBe(false);
    if (!inexact2.ok) expect(inexact2.error.code).toBe("inexact");

    expect(divDecimal(d("1"), d("3"), { scale: 4, rounding: "half-up" })).toEqual({ ok: true, value: "0.3333" });
    expect(divDecimal(d("2"), d("3"), { scale: 4, rounding: "half-up" })).toEqual({ ok: true, value: "0.6667" });
    expect(divDecimal(d("-5"), d("2"), { scale: 0, rounding: "half-even" })).toEqual({ ok: true, value: "-2" });
    expect(divDecimal(d("-5"), d("2"), { scale: 0, rounding: "half-up" })).toEqual({ ok: true, value: "-3" });
    expect(divDecimal(d("-5"), d("-2"), { scale: 0, rounding: "trunc" })).toEqual({ ok: true, value: "2" });
  });

  it("allocates largest remainders cleanly for positive, negative, mixed, high-scale, and invalid-scale inputs", () => {
    expect(unwrap(allocateLargestRemainder([], 2))).toEqual([]);

    for (const badScale of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_DECIMAL_SCALE + 1, 1e9, Number.MAX_SAFE_INTEGER]) {
      const res = allocateLargestRemainder([d("1.23")], badScale);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("invalid-scale");
    }

    // No-op fast path when all items already have <= scale decimal places (avoids 10^1000 BigInt scaling)
    expect(unwrap(allocateLargestRemainder([d("0.1"), d("0.2"), d("-0.3")], MAX_DECIMAL_SCALE))).toEqual(["0.1", "0.2", "-0.3"]);

    // Classic 3-way split of 1.00
    const thirds = unwrap(allocateLargestRemainder([d("0.3333"), d("0.3333"), d("0.3334")], 2));
    expect(thirds).toEqual(["0.33", "0.33", "0.34"]);
    expect(sumDecimals(thirds)).toBe("1");

    // Negative items
    const negThirds = unwrap(allocateLargestRemainder([d("-0.334"), d("-0.334"), d("-0.334")], 2));
    expect(negThirds).toEqual(["-0.33", "-0.33", "-0.34"]);
    expect(sumDecimals(negThirds)).toBe("-1");

    // Mixed positive/negative canceling to 0 — exact items untouched, nearest rounding chosen
    const mixedZero = unwrap(allocateLargestRemainder([d("-1"), d("0.334"), d("0.334"), d("0.334")], 2));
    expect(mixedZero[0]).toBe("-1");
    expect(sumDecimals(mixedZero)).toBe("0");

    expect(unwrap(allocateLargestRemainder([d("-0.334"), d("0.334")], 2))).toEqual(["-0.33", "0.33"]);
    expect(unwrap(allocateLargestRemainder([d("-0.336"), d("0.336")], 2))).toEqual(["-0.34", "0.34"]);

    // Deterministic pseudo-random property test over 200 cases
    let seed = 0x12345678;
    const nextInt = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };

    for (let trial = 0; trial < 200; trial += 1) {
      const count = 1 + nextInt(12);
      const scale = nextInt(4);
      const ulp = d(scale === 0 ? "1" : `0.${"0".repeat(scale - 1)}1`);
      const items: Decimal[] = [];
      for (let i = 0; i < count; i += 1) {
        const sign = nextInt(2) === 0 ? "" : "-";
        const whole = nextInt(1000);
        const frac = String(nextInt(1_000_000)).padStart(6, "0");
        items.push(d(`${sign}${whole}.${frac}`));
      }

      const allocated = unwrap(allocateLargestRemainder(items, scale));
      expect(allocated.length).toBe(items.length);
      for (const value of allocated) {
        expect(isDecimal(value)).toBe(true);
      }

      const expectedSum = unwrap(roundDecimal(sumDecimals(items), scale, "half-even"));
      expect(sumDecimals(allocated)).toBe(expectedSum);

      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const rounded = allocated[i];
        if (!item || !rounded) throw new Error("unexpected missing item");
        const diff = absDecimal(subDecimal(rounded, item));
        expect(compareDecimal(diff, ulp)).toBe(-1);
      }
    }
  });
});
