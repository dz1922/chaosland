import { describe, expect, it } from "vitest";
import { err, ok, parseCurrency } from "../src/index.js";

describe("parseCurrency", () => {
  it.each(["USD", "HKD", "CNY", "USDT", "1INCH"])("accepts %s", (code) => {
    expect(parseCurrency(code)).toEqual(ok(code));
  });

  it.each(["usd", "U", "US D", "TOOLONGCODE1", ""])("rejects %j", (code) => {
    expect(parseCurrency(code)).toEqual(
      err({ code: "invalid-format", input: code, expected: "2-10 upper-case letters or digits" }),
    );
  });
});
