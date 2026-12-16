import { describe, expect, it } from "vitest";
import { isDecimal, parseDecimal } from "../src/index.js";

const parsed = (input: string) => {
  const result = parseDecimal(input);
  return result.ok ? result.value : `error:${result.error.code}`;
};

describe("parseDecimal", () => {
  it.each([
    ["0", "0"],
    ["12", "12"],
    ["007", "7"],
    ["12.50", "12.5"],
    ["0.000", "0"],
    ["-0.00", "0"],
    ["-00.10", "-0.1"],
    ["123456789012345678901234567890.000000000000000000001", "123456789012345678901234567890.000000000000000000001"],
  ])("canonicalises %s to %s", (input, expected) => {
    expect(parsed(input)).toBe(expected);
  });

  it.each(["", "-", ".5", "5.", "+1", "1e3", "1,000", " 1", "NaN", "Infinity", "0x10", "1.2.3"])("rejects %j", (input) => {
    expect(parsed(input)).toBe("error:invalid-format");
  });

  it("only accepts canonical strings as Decimal", () => {
    expect(["0", "-1.5", "10"].every(isDecimal)).toBe(true);
    expect(["-0", "01", "1.50", "1.", ".1"].some(isDecimal)).toBe(false);
  });

  it("handles long decimals with tens of thousands of zeros without quadratic backtracking", () => {
    const start = performance.now();
    const thirtyThousandZeros = "0".repeat(30_000);
    expect(parsed(`1.${thirtyThousandZeros}`)).toBe("1");
    expect(parsed(`0.${thirtyThousandZeros}`)).toBe("0");
    expect(parsed(`-0.${thirtyThousandZeros}`)).toBe("0");
    expect(parsed(`123.456${thirtyThousandZeros}`)).toBe("123.456");
    expect(parsed(`${thirtyThousandZeros}7.89${thirtyThousandZeros}`)).toBe("7.89");
    // Inputs with a long run of fractional zeros followed by a non-zero digit would trigger
    // quadratic backtracking under a naive unanchored /0+$/ regex.
    expect(parsed(`1.${thirtyThousandZeros}1`)).toBe(`1.${thirtyThousandZeros}1`);
    expect(parsed(`1.${thirtyThousandZeros}1${"0".repeat(500)}`)).toBe(`1.${thirtyThousandZeros}1`);
    expect(parsed(`-0.${thirtyThousandZeros}5${"0".repeat(500)}`)).toBe(`-0.${thirtyThousandZeros}5`);
    expect(isDecimal(`1.${thirtyThousandZeros}1`)).toBe(true);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
