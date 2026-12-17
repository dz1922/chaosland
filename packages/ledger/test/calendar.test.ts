import type { Decimal, Instant } from "@chaosland/kernel";
import { describe, expect, it } from "vitest";
import {
  assertValidTimeZone,
  CalendarValidationError,
  detectSimpleFractionPriceJump,
  getCalendarYearConfidence,
  getMarketSessionStatus,
  getMostRecentCompletedSession,
  instantToLocalDate,
  isCalendarYearPackaged,
  isMarketHoliday,
  isMarketTradingDay,
  isPriceStale,
  isSourceAsOfStale,
  PACKAGED_CALENDAR_YEAR_RANGE,
} from "../src/index.js";

const inst = (s: string) => s as Instant;
const dec = (s: string) => s as Decimal;

describe("trading calendar & timezone utilities", () => {
  it("converts Instant to local YYYY-MM-DD and rejects invalid or non-IANA timezones without silent fallback", () => {
    // 2026-03-10T20:30:00.000Z is 2026-03-10 16:30 in New York (EDT) and 2026-03-11 04:30 in Shanghai
    const ts = inst("2026-03-10T20:30:00.000Z");
    expect(instantToLocalDate(ts, "UTC")).toBe("2026-03-10");
    expect(instantToLocalDate(ts, "America/New_York")).toBe("2026-03-10");
    expect(instantToLocalDate(ts, "Asia/Shanghai")).toBe("2026-03-11");
    expect(instantToLocalDate(ts, "Asia/Hong_Kong")).toBe("2026-03-11");

    // Valid IANA names & canonical links (including non-hour offsets and renamed links) MUST be accepted
    for (const goodTz of ["UTC", "Etc/UTC", "Asia/Kolkata", "Asia/Kathmandu", "America/Nuuk", "Asia/Calcutta"]) {
      expect(() => assertValidTimeZone(goodTz)).not.toThrow();
    }
    expect(instantToLocalDate(inst("2026-03-10T18:45:00.000Z"), "Asia/Kolkata")).toBe("2026-03-11"); // +05:30 -> 00:15 next day
    expect(instantToLocalDate(inst("2026-03-10T18:20:00.000Z"), "Asia/Kathmandu")).toBe("2026-03-11"); // +05:45 -> 00:05 next day

    // Early Gregorian years 0000-0099 must not suffer Date.UTC 1900+ century offset
    expect(instantToLocalDate(inst("0050-03-15T12:00:00.000Z"), "UTC")).toBe("0050-03-15");
    expect(instantToLocalDate(inst("0004-02-29T12:00:00.000Z"), "UTC")).toBe("0004-02-29");
    expect(isMarketTradingDay("US", "0050-03-15")).toBe(true); // 0050-03-15 is Tuesday in proleptic Gregorian

    for (const badTz of [
      "",
      "   ",
      "Invalid/Zone",
      "Mars/Phobos",
      "UTC+8",
      "GMT+8",
      "Etc/GMT+8",
      "+08:00",
      "EST",
      "PST",
      "CST",
      " Asia/Shanghai ",
    ]) {
      expect(() => assertValidTimeZone(badTz)).toThrow(CalendarValidationError);
      try {
        assertValidTimeZone(badTz);
      } catch (err) {
        expect(err).toBeInstanceOf(CalendarValidationError);
        expect((err as CalendarValidationError).code).toBe("invalid-timezone");
        expect((err as CalendarValidationError).field).toBe("dayTz");
      }
      expect(() => instantToLocalDate(ts, badTz)).toThrow(/timezone/i);
    }

    // Structured CalendarValidationError on bad market / date / instant (never raw TypeError)
    expect(() => isMarketHoliday("INVALID" as never, "2026-03-10")).toThrow(CalendarValidationError);
    expect(() => isMarketHoliday("US", "2026-02-29")).toThrow(CalendarValidationError);
    expect(() => getCalendarYearConfidence("CN", 2026.5)).toThrow(CalendarValidationError);
    expect(() => getMarketSessionStatus("US", null as never)).toThrow(CalendarValidationError);
  });

  it("packages 2024-2028 US, HK, and CN statutory holidays, tracks provisional 2028 confidence, and falls back to weekend rules outside packaged years", () => {
    expect(PACKAGED_CALENDAR_YEAR_RANGE).toEqual({ min: 2024, max: 2028 });
    expect(isCalendarYearPackaged("CN", 2024)).toBe(true);
    expect(isCalendarYearPackaged("CN", 2028)).toBe(true);
    expect(isCalendarYearPackaged("CN", 2029)).toBe(false);
    expect(isCalendarYearPackaged("CRYPTO", 2035)).toBe(true);

    expect(getCalendarYearConfidence("US", 2026)).toBe("official");
    expect(getCalendarYearConfidence("US", 2028)).toBe("official");
    expect(getCalendarYearConfidence("HK", 2026)).toBe("official");
    expect(getCalendarYearConfidence("CN", 2026)).toBe("official");
    expect(getCalendarYearConfidence("HK", 2028)).toBe("provisional");
    expect(getCalendarYearConfidence("CN", 2028)).toBe("provisional");
    expect(getCalendarYearConfidence("US", 2029)).toBe("fallback");
    expect(getCalendarYearConfidence("CN", 2023)).toBe("fallback");
    expect(getCalendarYearConfidence("CRYPTO", 2035)).toBe("official");

    // CN Golden Week (2026-10-01..2026-10-07), Spring Festival (2026-02-16..2026-02-23), Labour Day, Dragon Boat, Mid-Autumn
    for (const d of ["2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06", "2026-10-07"]) {
      expect(isMarketHoliday("CN", d)).toBe(true);
      expect(isMarketTradingDay("CN", d)).toBe(false);
    }
    expect(isMarketTradingDay("CN", "2026-09-30")).toBe(true);
    expect(isMarketTradingDay("CN", "2026-10-08")).toBe(true);
    expect(isMarketHoliday("CN", "2026-02-17")).toBe(true); // Spring Festival
    expect(isMarketHoliday("CN", "2026-05-01")).toBe(true); // Labour Day
    expect(isMarketHoliday("CN", "2026-06-19")).toBe(true); // Dragon Boat
    expect(isMarketHoliday("CN", "2026-09-25")).toBe(true); // Mid-Autumn

    // HK public holidays
    expect(isMarketHoliday("HK", "2026-02-18")).toBe(true); // Lunar New Year
    expect(isMarketHoliday("HK", "2026-04-06")).toBe(true); // Easter Monday
    expect(isMarketHoliday("HK", "2026-07-01")).toBe(true); // HKSAR Establishment Day
    expect(isMarketHoliday("HK", "2026-10-01")).toBe(true); // National Day
    expect(isMarketTradingDay("HK", "2026-10-02")).toBe(true); // HK open on Oct 2 unlike CN

    // US holidays across 2024-2028
    expect(isMarketHoliday("US", "2025-01-09")).toBe(true); // National Day of Mourning
    expect(isMarketHoliday("US", "2026-07-03")).toBe(true); // Independence Day observed
    expect(isMarketHoliday("US", "2026-11-26")).toBe(true); // Thanksgiving
    expect(isMarketHoliday("US", "2028-12-25")).toBe(true); // Christmas

    // Fallback outside 2024-2028: weekday trading, weekend closed
    expect(isMarketTradingDay("US", "2029-01-02")).toBe(true); // Tuesday
    expect(isMarketTradingDay("US", "2029-01-06")).toBe(false); // Saturday
    expect(isMarketTradingDay("US", "2029-01-07")).toBe(false); // Sunday
  });

  it("reports accurate market session statuses for US, HK, CN, CRYPTO, and OTHER", () => {
    // CRYPTO and OTHER are continuous
    expect(getMarketSessionStatus("CRYPTO", inst("2026-10-04T03:00:00.000Z"))).toBe("continuous");
    expect(getMarketSessionStatus("OTHER", inst("2026-10-04T03:00:00.000Z"))).toBe("continuous");

    // CN trading day 2026-09-30 (UTC+8)
    expect(getMarketSessionStatus("CN", inst("2026-09-30T01:29:00.000Z"))).toBe("closed"); // 09:29 CST
    expect(getMarketSessionStatus("CN", inst("2026-09-30T02:00:00.000Z"))).toBe("open"); // 10:00 CST morning
    expect(getMarketSessionStatus("CN", inst("2026-09-30T04:00:00.000Z"))).toBe("closed"); // 12:00 CST lunch break
    expect(getMarketSessionStatus("CN", inst("2026-09-30T06:00:00.000Z"))).toBe("open"); // 14:00 CST afternoon
    expect(getMarketSessionStatus("CN", inst("2026-09-30T07:05:00.000Z"))).toBe("closed"); // 15:05 CST after close

    // CN Golden Week holiday (2026-10-05 Mon) vs weekend (2026-10-03 Sat)
    expect(getMarketSessionStatus("CN", inst("2026-10-05T02:30:00.000Z"))).toBe("holiday");
    expect(getMarketSessionStatus("CN", inst("2026-10-03T02:30:00.000Z"))).toBe("closed");

    // HK trading day 2026-10-02 (UTC+8)
    expect(getMarketSessionStatus("HK", inst("2026-10-02T03:00:00.000Z"))).toBe("open"); // 11:00 HKT
    expect(getMarketSessionStatus("HK", inst("2026-10-02T04:30:00.000Z"))).toBe("closed"); // 12:30 HKT lunch
    expect(getMarketSessionStatus("HK", inst("2026-10-02T07:30:00.000Z"))).toBe("open"); // 15:30 HKT
    expect(getMarketSessionStatus("HK", inst("2026-10-01T03:00:00.000Z"))).toBe("holiday"); // National Day

    // US DST transitions: EST (UTC-5) on 2026-03-06 vs EDT (UTC-4) on 2026-03-09
    expect(getMarketSessionStatus("US", inst("2026-03-06T14:29:00.000Z"))).toBe("closed"); // 09:29 EST
    expect(getMarketSessionStatus("US", inst("2026-03-06T14:30:00.000Z"))).toBe("open"); // 09:30 EST
    expect(getMarketSessionStatus("US", inst("2026-03-09T13:30:00.000Z"))).toBe("open"); // 09:30 EDT
    expect(getMarketSessionStatus("US", inst("2026-03-09T20:00:00.000Z"))).toBe("closed"); // 16:00 EDT close
    expect(getMarketSessionStatus("US", inst("2026-11-26T16:00:00.000Z"))).toBe("holiday"); // Thanksgiving

    // Half-day early closes:
    // US Black Friday 2026-11-27 closes at 13:00 EST (18:00 UTC)
    expect(getMarketSessionStatus("US", inst("2026-11-27T17:30:00.000Z"))).toBe("open"); // 12:30 EST
    expect(getMarketSessionStatus("US", inst("2026-11-27T18:00:00.000Z"))).toBe("closed"); // 13:00 EST early close
    expect(getMarketSessionStatus("US", inst("2026-11-27T19:00:00.000Z"))).toBe("closed"); // 14:00 EST
    // US Christmas Eve 2026-12-24 closes at 13:00 EST (18:00 UTC)
    expect(getMarketSessionStatus("US", inst("2026-12-24T17:00:00.000Z"))).toBe("open");
    expect(getMarketSessionStatus("US", inst("2026-12-24T19:00:00.000Z"))).toBe("closed");
    // HK Christmas Eve 2026-12-24 & New Year's Eve 2026-12-31 close at 12:00 HKT (04:00 UTC, no afternoon session)
    expect(getMarketSessionStatus("HK", inst("2026-12-24T03:00:00.000Z"))).toBe("open"); // 11:00 HKT morning
    expect(getMarketSessionStatus("HK", inst("2026-12-24T04:00:00.000Z"))).toBe("closed"); // 12:00 HKT early close
    expect(getMarketSessionStatus("HK", inst("2026-12-24T06:00:00.000Z"))).toBe("closed"); // 14:00 HKT no afternoon session
    expect(getMarketSessionStatus("HK", inst("2026-12-31T06:00:00.000Z"))).toBe("closed"); // 14:00 HKT no afternoon session
  });

  it("evaluates isPriceStale strictly per §8-J across CN Golden Week, Spring Festival, pre-open, intraday sessions, CRYPTO, and OTHER", () => {
    // CN Golden Week 2026: last trading day before holiday is 2026-09-30 (09:30-15:00 CST = 01:30-07:00 UTC)
    const sep29Close = inst("2026-09-29T07:00:00.000Z");
    const sep30Close = inst("2026-09-30T07:00:00.000Z");

    // During Oct 1 - Oct 7 Golden Week, Sep 30 close is NOT stale, while Sep 29 close IS stale
    const oct5NoonCst = inst("2026-10-05T04:00:00.000Z");
    expect(getMostRecentCompletedSession("CN", oct5NoonCst).date).toBe("2026-09-30");
    expect(isPriceStale("CN", sep30Close, oct5NoonCst)).toBe(false);
    expect(isPriceStale("CN", sep29Close, oct5NoonCst)).toBe(true);

    // On Oct 8 BEFORE market open (09:00 CST = 01:00 UTC), reference session is still Sep 30 -> Sep 30 close is NOT stale
    const oct8PreOpen = inst("2026-10-08T01:00:00.000Z");
    expect(isPriceStale("CN", sep30Close, oct8PreOpen)).toBe(false);
    expect(isPriceStale("CN", sep29Close, oct8PreOpen)).toBe(true);

    // Per §8-J: once Oct 8 opens (10:30 CST intraday), the current session IS the reference session:
    // Oct 8 intraday quote is fresh, while Sep 30 close is now older than the active session -> stale!
    const oct8Intraday = inst("2026-10-08T02:30:00.000Z");
    expect(isPriceStale("CN", inst("2026-10-08T02:00:00.000Z"), oct8Intraday)).toBe(false);
    expect(isPriceStale("CN", sep30Close, oct8Intraday)).toBe(true);
    expect(isPriceStale("CN", sep29Close, oct8Intraday)).toBe(true);

    // Once Oct 8 closes (15:05 CST), Sep 30 close remains stale while Oct 8 close is fresh
    const oct8AfterClose = inst("2026-10-08T07:05:00.000Z");
    expect(isPriceStale("CN", sep30Close, oct8AfterClose)).toBe(true);
    expect(isPriceStale("CN", inst("2026-10-08T07:00:00.000Z"), oct8AfterClose)).toBe(false);

    // CN Spring Festival 2026: last trading day before holiday is 2026-02-13 (Fri), reopens 2026-02-24 (Tue)
    const feb13Close = inst("2026-02-13T07:00:00.000Z");
    expect(isPriceStale("CN", feb13Close, inst("2026-02-23T08:00:00.000Z"))).toBe(false);
    expect(isPriceStale("CN", feb13Close, inst("2026-02-24T01:00:00.000Z"))).toBe(false); // pre-open
    expect(isPriceStale("CN", feb13Close, inst("2026-02-24T02:00:00.000Z"))).toBe(true); // reopened intraday
    expect(isPriceStale("CN", feb13Close, inst("2026-02-24T07:05:00.000Z"))).toBe(true);

    // US pre-open vs intraday: Tue 2026-03-10
    const mar6Close = inst("2026-03-06T21:00:00.000Z"); // 16:00 EST
    const mar9Close = inst("2026-03-09T20:00:00.000Z"); // 16:00 EDT
    const mar10PreOpen = inst("2026-03-10T13:00:00.000Z"); // 09:00 EDT pre-open
    const mar10Intraday = inst("2026-03-10T15:00:00.000Z"); // 11:00 EDT intraday
    expect(isPriceStale("US", mar9Close, mar10PreOpen)).toBe(false);
    expect(isPriceStale("US", mar6Close, mar10PreOpen)).toBe(true);
    expect(isPriceStale("US", inst("2026-03-10T14:00:00.000Z"), mar10Intraday)).toBe(false); // intraday price not stale
    expect(isPriceStale("US", mar9Close, mar10Intraday)).toBe(true); // prior day close stale once today opens

    // CRYPTO: 24h boundary
    const cryptoCutoff = inst("2026-05-10T12:00:00.000Z");
    expect(isPriceStale("CRYPTO", inst("2026-05-09T12:00:00.000Z"), cryptoCutoff)).toBe(false);
    expect(isPriceStale("CRYPTO", inst("2026-05-09T11:59:59.999Z"), cryptoCutoff)).toBe(true);

    // OTHER: 7-day boundary
    const otherCutoff = inst("2026-05-10T12:00:00.000Z");
    expect(isPriceStale("OTHER", inst("2026-05-03T12:00:00.000Z"), otherCutoff)).toBe(false);
    expect(isPriceStale("OTHER", inst("2026-05-03T11:59:59.999Z"), otherCutoff)).toBe(true);
  });

  it("evaluates dedicated isSourceAsOfStale (>1 trading session) across pre-open, intraday, post-close, and holidays (04 §8-L)", () => {
    // Tue Mar 10 after close (19:00 EDT = 23:00 UTC): reference = Tue Mar 10, 1 session prior = Mon Mar 9
    const tueAfterClose = inst("2026-03-10T23:00:00.000Z");
    expect(isSourceAsOfStale("US", null, tueAfterClose)).toBe(true);
    expect(isSourceAsOfStale("US", undefined, tueAfterClose)).toBe(true);
    expect(isSourceAsOfStale("US", inst("2026-03-10T20:00:00.000Z"), tueAfterClose)).toBe(false); // Tue close (0 sessions old)
    expect(isSourceAsOfStale("US", inst("2026-03-09T20:00:00.000Z"), tueAfterClose)).toBe(false); // Mon close (1 session old -> fresh!)
    expect(isSourceAsOfStale("US", inst("2026-03-06T21:00:00.000Z"), tueAfterClose)).toBe(true); // Fri close (>1 session old -> stale!)

    // Tue Mar 10 pre-open (09:00 EDT = 13:00 UTC): reference = Mon Mar 9, 1 session prior = Fri Mar 6
    const tuePreOpen = inst("2026-03-10T13:00:00.000Z");
    expect(isSourceAsOfStale("US", inst("2026-03-06T21:00:00.000Z"), tuePreOpen)).toBe(false); // Fri close (1 session prior to Mon)
    expect(isSourceAsOfStale("US", inst("2026-03-05T21:00:00.000Z"), tuePreOpen)).toBe(true); // Thu close (>1 session prior)

    // Tue Mar 10 intraday (11:00 EDT = 15:00 UTC): reference = Tue Mar 10 (active), 1 session prior = Mon Mar 9
    const tueIntraday = inst("2026-03-10T15:00:00.000Z");
    expect(isSourceAsOfStale("US", inst("2026-03-09T20:00:00.000Z"), tueIntraday)).toBe(false); // Mon close (1 session prior)
    expect(isSourceAsOfStale("US", inst("2026-03-06T21:00:00.000Z"), tueIntraday)).toBe(true); // Fri close (>1 session prior)

    // Cross-holiday: CN Golden Week Oct 5 -> reference = Sep 30, 1 session prior = Sep 29
    const cnGoldenWeek = inst("2026-10-05T04:00:00.000Z");
    expect(isSourceAsOfStale("CN", inst("2026-09-30T07:00:00.000Z"), cnGoldenWeek)).toBe(false);
    expect(isSourceAsOfStale("CN", inst("2026-09-29T07:00:00.000Z"), cnGoldenWeek)).toBe(false);
    expect(isSourceAsOfStale("CN", inst("2026-09-28T07:00:00.000Z"), cnGoldenWeek)).toBe(true);
  });

  it("detects integer and common non-integer split / reverse-split jumps with exact Decimal math and avoids normal-volatility false positives (04 §8-O)", () => {
    // 10:1 forward split (1000 -> 100, and with +3% market move 1000 -> 103)
    expect(detectSimpleFractionPriceJump(dec("1000"), dec("100"))).toEqual({ ratio: [10, 1], direction: "split" });
    expect(detectSimpleFractionPriceJump(dec("1000"), dec("103"))).toEqual({ ratio: [10, 1], direction: "split" });
    // 2:1, 3:1, 4:1, 5:1, 20:1 forward splits
    expect(detectSimpleFractionPriceJump(dec("200"), dec("100"))).toEqual({ ratio: [2, 1], direction: "split" });
    expect(detectSimpleFractionPriceJump(dec("300"), dec("98.5"))).toEqual({ ratio: [3, 1], direction: "split" });
    expect(detectSimpleFractionPriceJump(dec("500"), dec("25"))).toEqual({ ratio: [20, 1], direction: "split" });
    // Common non-integer splits & reverse splits: 3:2, 2:3, 4:3, 3:4, 5:4, 4:5, 5:2, 2:5
    expect(detectSimpleFractionPriceJump(dec("150"), dec("100"))).toEqual({ ratio: [3, 2], direction: "split" });
    expect(detectSimpleFractionPriceJump(dec("100"), dec("150"))).toEqual({ ratio: [2, 3], direction: "reverse-split" });
    expect(detectSimpleFractionPriceJump(dec("100"), dec("75"))).toEqual({ ratio: [4, 3], direction: "split" });
    expect(detectSimpleFractionPriceJump(dec("75"), dec("100"))).toEqual({ ratio: [3, 4], direction: "reverse-split" });
    expect(detectSimpleFractionPriceJump(dec("125"), dec("100"))).toEqual({ ratio: [5, 4], direction: "split" });
    expect(detectSimpleFractionPriceJump(dec("100"), dec("125"))).toEqual({ ratio: [4, 5], direction: "reverse-split" });
    expect(detectSimpleFractionPriceJump(dec("250"), dec("100"))).toEqual({ ratio: [5, 2], direction: "split" });
    expect(detectSimpleFractionPriceJump(dec("100"), dec("250"))).toEqual({ ratio: [2, 5], direction: "reverse-split" });
    // Reverse splits: 1:2, 1:10, 1:20
    expect(detectSimpleFractionPriceJump(dec("10"), dec("20"))).toEqual({ ratio: [1, 2], direction: "reverse-split" });
    expect(detectSimpleFractionPriceJump(dec("1.5"), dec("15.2"))).toEqual({ ratio: [1, 10], direction: "reverse-split" });
    expect(detectSimpleFractionPriceJump(dec("0.5"), dec("10"))).toEqual({ ratio: [1, 20], direction: "reverse-split" });

    // Non-splits: 1:1, ±10-14% normal move, non-positive prices
    expect(detectSimpleFractionPriceJump(dec("100"), dec("100"))).toBeNull();
    expect(detectSimpleFractionPriceJump(dec("100"), dec("90"))).toBeNull();
    expect(detectSimpleFractionPriceJump(dec("100"), dec("88"))).toBeNull();
    expect(detectSimpleFractionPriceJump(dec("100"), dec("112"))).toBeNull();
    expect(detectSimpleFractionPriceJump(dec("0"), dec("100"))).toBeNull();
    expect(detectSimpleFractionPriceJump(dec("-10"), dec("100"))).toBeNull();
  });

  it("accepts valid IANA aliases like US/Eastern and Japan, rejects negative local calendar years, and validates options.ratios elements even for zero prices", () => {
    expect(assertValidTimeZone("US/Eastern")).toBe("US/Eastern");
    expect(assertValidTimeZone("Japan")).toBe("Japan");
    expect(instantToLocalDate(inst("2026-03-10T02:00:00.000Z"), "US/Eastern")).toBe("2026-03-09");
    expect(instantToLocalDate(inst("2026-03-10T16:00:00.000Z"), "Japan")).toBe("2026-03-11");

    // 0000-01-01T00:00:00.000Z in America/New_York shifts into year -1 -> must throw CalendarValidationError instead of "00-1-12-31"
    expect(() => instantToLocalDate(inst("0000-01-01T00:00:00.000Z"), "America/New_York")).toThrow(CalendarValidationError);

    // Malformed ratios elements must throw CalendarValidationError (never raw TypeError), even when prices are zero
    expect(() =>
      detectSimpleFractionPriceJump(dec("100"), dec("50"), {
        ratios: [null as unknown as readonly [number, number]],
      }),
    ).toThrow(CalendarValidationError);
    expect(() =>
      detectSimpleFractionPriceJump(dec("0"), dec("50"), {
        ratios: [null as unknown as readonly [number, number]],
      }),
    ).toThrow(CalendarValidationError);
  });
});
