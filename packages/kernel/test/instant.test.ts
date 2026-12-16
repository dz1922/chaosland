import { describe, expect, it } from "vitest";
import { instantFromDate, parseInstant } from "../src/index.js";

describe("Instant", () => {
  it("accepts the fixed millisecond UTC form", () => {
    const result = parseInstant("2026-12-16T07:00:00.000Z");
    expect(result).toEqual({ ok: true, value: "2026-12-16T07:00:00.000Z" });
  });

  it.each([
    "2026-12-16T07:00:00Z",
    "2026-12-16T07:00:00.0Z",
    "2026-12-16T07:00:00.000+08:00",
    "2026-12-16 07:00:00.000Z",
    "2026-02-30T00:00:00.000Z",
    "2026-12-16T24:00:00.000Z",
  ])("rejects %s", (input) => {
    expect(parseInstant(input).ok).toBe(false);
  });

  it("orders as strings in time order", () => {
    const dates = [new Date(Date.UTC(2026, 0, 2)), new Date(Date.UTC(2025, 11, 31, 23, 59, 59, 999)), new Date(0)];
    const instants = dates.map(instantFromDate);
    expect([...instants].sort()).toEqual([...dates].sort((a, b) => a.getTime() - b.getTime()).map(instantFromDate));
  });

  it("refuses dates the fixed form cannot hold", () => {
    expect(() => instantFromDate(new Date(Number.NaN))).toThrow(RangeError);
    expect(() => instantFromDate(new Date(Date.UTC(10000, 0, 1)))).toThrow(RangeError);
  });
});
