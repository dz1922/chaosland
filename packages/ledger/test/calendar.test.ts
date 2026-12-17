import type { Decimal, Instant } from "@chaosland/kernel";
import { describe, expect, it } from "vitest";
import {
  assertValidTimeZone,
  CalendarValidationError,
  detectSimpleFractionPriceJump,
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

    for (const badTz of ["", "   ", "Invalid/Zone", "Mars/Phobos", "UTC+8", "GMT+8", "+08:00", "EST", " Asia/Shanghai "]) {
      expect(() => assertValidTimeZone(badTz)).toThrow(CalendarValidationError);
      expect(() => instantToLocalDate(ts, badTz)).toThrow(/timezone/i);
    }
  });

  it("packages 2024-2028 US, HK, and CN statutory holidays and falls back to weekend rules outside packaged years", () => {
    expect(PACKAGED_CALENDAR_YEAR_RANGE).toEqual({ min: 2024, max: 2028 });
    expect(isCalendarYearPackaged("CN", 2024)).toBe(true);
    expect(isCalendarYearPackaged("CN", 2028)).toBe(true);
    expect(isCalendarYearPackaged("CN", 2029)).toBe(false);
    expect(isCalendarYearPackaged("CRYPTO", 2035)).toBe(true);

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
  });

  it("evaluates isPriceStale accurately across CN Golden Week, Spring Festival, intraday sessions, CRYPTO, and OTHER", () => {
    // CN Golden Week 2026: last trading day before holiday is 2026-09-30 (09:30-15:00 CST = 01:30-07:00 UTC)
    const sep29Close = inst("2026-09-29T07:00:00.000Z");
    const sep30Close = inst("2026-09-30T07:00:00.000Z");

    // During Oct 1 - Oct 7 Golden Week, Sep 30 close is NOT stale, while Sep 29 close IS stale
    const oct5NoonCst = inst("2026-10-05T04:00:00.000Z");
    expect(getMostRecentCompletedSession("CN", oct5NoonCst).date).toBe("2026-09-30");
    expect(isPriceStale("CN", sep30Close, oct5NoonCst)).toBe(false);
    expect(isPriceStale("CN", sep29Close, oct5NoonCst)).toBe(true);

    // On Oct 8 (first trading day after Golden Week) DURING intraday (10:30 CST), Sep 30 close is STILL not stale
    const oct8Intraday = inst("2026-10-08T02:30:00.000Z");
    expect(isPriceStale("CN", sep30Close, oct8Intraday)).toBe(false);
    expect(isPriceStale("CN", inst("2026-10-08T02:00:00.000Z"), oct8Intraday)).toBe(false);
    expect(isPriceStale("CN", sep29Close, oct8Intraday)).toBe(true);

    // Once Oct 8 closes (15:05 CST), Sep 30 close BECOMES stale while Oct 8 close is fresh
    const oct8AfterClose = inst("2026-10-08T07:05:00.000Z");
    expect(isPriceStale("CN", sep30Close, oct8AfterClose)).toBe(true);
    expect(isPriceStale("CN", inst("2026-10-08T07:00:00.000Z"), oct8AfterClose)).toBe(false);

    // CN Spring Festival 2026: last trading day before holiday is 2026-02-13 (Fri), reopens 2026-02-24 (Tue)
    const feb13Close = inst("2026-02-13T07:00:00.000Z");
    expect(isPriceStale("CN", feb13Close, inst("2026-02-23T08:00:00.000Z"))).toBe(false);
    expect(isPriceStale("CN", feb13Close, inst("2026-02-24T07:05:00.000Z"))).toBe(true);

    // US intraday: Tue 2026-03-10 11:00 EDT (15:00 UTC) -> Mon Mar 9 close is NOT stale, Fri Mar 6 close IS stale
    const mar6Close = inst("2026-03-06T21:00:00.000Z"); // 16:00 EST
    const mar9Close = inst("2026-03-09T20:00:00.000Z"); // 16:00 EDT
    const mar10Intraday = inst("2026-03-10T15:00:00.000Z"); // 11:00 EDT
    expect(isPriceStale("US", mar9Close, mar10Intraday)).toBe(false);
    expect(isPriceStale("US", mar6Close, mar10Intraday)).toBe(true);

    // CRYPTO: 24h boundary
    const cryptoCutoff = inst("2026-05-10T12:00:00.000Z");
    expect(isPriceStale("CRYPTO", inst("2026-05-09T12:00:00.000Z"), cryptoCutoff)).toBe(false);
    expect(isPriceStale("CRYPTO", inst("2026-05-09T11:59:59.999Z"), cryptoCutoff)).toBe(true);

    // OTHER: 7-day boundary
    const otherCutoff = inst("2026-05-10T12:00:00.000Z");
    expect(isPriceStale("OTHER", inst("2026-05-03T12:00:00.000Z"), otherCutoff)).toBe(false);
    expect(isPriceStale("OTHER", inst("2026-05-03T11:59:59.999Z"), otherCutoff)).toBe(true);
  });

  it("evaluates isSourceAsOfStale for missing and stale source timestamps (04 §8-L)", () => {
    const captureAt = inst("2026-03-10T23:00:00.000Z"); // Tue Mar 10 19:00 EDT (after Tue close)
    expect(isSourceAsOfStale("US", null, captureAt)).toBe(true);
    expect(isSourceAsOfStale("US", undefined, captureAt)).toBe(true);
    // Fresh: Tue Mar 10 16:00 EDT close
    expect(isSourceAsOfStale("US", inst("2026-03-10T20:00:00.000Z"), captureAt)).toBe(false);
    // Stale: Mon Mar 9 16:00 EDT close (older than Tue completed session)
    expect(isSourceAsOfStale("US", inst("2026-03-09T20:00:00.000Z"), captureAt)).toBe(true);
  });

  it("detects simple-fraction split / reverse-split jumps with exact Decimal math and avoids normal-volatility false positives (04 §8-O)", () => {
    // 10:1 forward split (1000 -> 100, and with +3% market move 1000 -> 103)
    expect(detectSimpleFractionPriceJump(dec("1000"), dec("100"))).toEqual({ ratio: [10, 1], direction: "split" });
    expect(detectSimpleFractionPriceJump(dec("1000"), dec("103"))).toEqual({ ratio: [10, 1], direction: "split" });
    // 2:1, 3:1, 4:1, 5:1, 20:1 forward splits
    expect(detectSimpleFractionPriceJump(dec("200"), dec("100"))).toEqual({ ratio: [2, 1], direction: "split" });
    expect(detectSimpleFractionPriceJump(dec("300"), dec("98.5"))).toEqual({ ratio: [3, 1], direction: "split" });
    expect(detectSimpleFractionPriceJump(dec("500"), dec("25"))).toEqual({ ratio: [20, 1], direction: "split" });
    // Reverse splits: 1:2, 1:10, 1:20
    expect(detectSimpleFractionPriceJump(dec("10"), dec("20"))).toEqual({ ratio: [1, 2], direction: "reverse-split" });
    expect(detectSimpleFractionPriceJump(dec("1.5"), dec("15.2"))).toEqual({ ratio: [1, 10], direction: "reverse-split" });
    expect(detectSimpleFractionPriceJump(dec("0.5"), dec("10"))).toEqual({ ratio: [1, 20], direction: "reverse-split" });

    // Non-splits: 1:1, ±10% move, -35% crash, non-positive prices
    expect(detectSimpleFractionPriceJump(dec("100"), dec("100"))).toBeNull();
    expect(detectSimpleFractionPriceJump(dec("100"), dec("90"))).toBeNull();
    expect(detectSimpleFractionPriceJump(dec("100"), dec("65"))).toBeNull();
    expect(detectSimpleFractionPriceJump(dec("100"), dec("130"))).toBeNull();
    expect(detectSimpleFractionPriceJump(dec("0"), dec("100"))).toBeNull();
    expect(detectSimpleFractionPriceJump(dec("-10"), dec("100"))).toBeNull();
  });
});
