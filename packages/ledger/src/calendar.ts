import {
  absDecimal,
  compareDecimal,
  type Decimal,
  type Instant,
  instantFromDate,
  isDecimal,
  mulDecimal,
  parseInstant,
  subDecimal,
} from "@chaosland/kernel";
import type { Market } from "./types.js";

export type MarketSessionStatus = "open" | "closed" | "holiday" | "continuous";

export type ExchangeMarket = "US" | "HK" | "CN";

export type MarketTradingSession = {
  readonly market: ExchangeMarket;
  readonly date: string;
  readonly timeZone: string;
  readonly openAt: Instant;
  readonly closeAt: Instant;
  readonly calendarPackaged: boolean;
};

export type SimpleFractionJumpMatch = {
  readonly ratio: readonly [number, number];
  readonly direction: "split" | "reverse-split";
};

export type SimpleFractionJumpOptions = {
  readonly tolerance?: Decimal;
  readonly ratios?: readonly (readonly [number, number])[];
};

export class CalendarValidationError extends Error {
  readonly code: "invalid-timezone" | "invalid-instant" | "invalid-date" | "invalid-decimal";

  constructor(code: "invalid-timezone" | "invalid-instant" | "invalid-date" | "invalid-decimal", message: string) {
    super(message);
    this.name = "CalendarValidationError";
    this.code = code;
  }
}

export const PACKAGED_CALENDAR_YEAR_RANGE = { min: 2024, max: 2028 } as const;

const CRYPTO_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const OTHER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CALENDAR_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ZERO_DECIMAL = "0" as Decimal;
const DEFAULT_SPLIT_TOLERANCE = "0.05" as Decimal;

/**
 * Common split / reverse-split simple ratios `[num, den]` comparing `prevPrice / nextPrice`.
 * For example, a 10-for-1 split drops unadjusted price by ~10x (`prevPrice / nextPrice ≈ 10 / 1`),
 * while a 1-for-10 reverse split multiplies price by ~10x (`prevPrice / nextPrice ≈ 1 / 10`).
 */
export const DEFAULT_SIMPLE_SPLIT_RATIOS: readonly (readonly [number, number])[] = [
  [2, 1],
  [3, 1],
  [4, 1],
  [5, 1],
  [7, 1],
  [10, 1],
  [20, 1],
  [1, 2],
  [1, 3],
  [1, 4],
  [1, 5],
  [1, 7],
  [1, 10],
  [1, 20],
];

type TradingWindow = {
  readonly startMinute: number;
  readonly endMinute: number;
};

type ExchangeMarketSpec = {
  readonly timeZone: string;
  readonly openMinute: number;
  readonly closeMinute: number;
  readonly sessions: readonly TradingWindow[];
  readonly holidays: ReadonlySet<string>;
};

// NYSE / NASDAQ full-day closures (2024-2028)
const US_HOLIDAYS: ReadonlySet<string> = new Set([
  // 2024
  "2024-01-01", // New Year's Day
  "2024-01-15", // Martin Luther King Jr. Day
  "2024-02-19", // Washington's Birthday
  "2024-03-29", // Good Friday
  "2024-05-27", // Memorial Day
  "2024-06-19", // Juneteenth National Independence Day
  "2024-07-04", // Independence Day
  "2024-09-02", // Labor Day
  "2024-11-28", // Thanksgiving Day
  "2024-12-25", // Christmas Day
  // 2025
  "2025-01-01", // New Year's Day
  "2025-01-09", // National Day of Mourning (President Jimmy Carter)
  "2025-01-20", // Martin Luther King Jr. Day
  "2025-02-17", // Washington's Birthday
  "2025-04-18", // Good Friday
  "2025-05-26", // Memorial Day
  "2025-06-19", // Juneteenth National Independence Day
  "2025-07-04", // Independence Day
  "2025-09-01", // Labor Day
  "2025-11-27", // Thanksgiving Day
  "2025-12-25", // Christmas Day
  // 2026
  "2026-01-01", // New Year's Day
  "2026-01-19", // Martin Luther King Jr. Day
  "2026-02-16", // Washington's Birthday
  "2026-04-03", // Good Friday
  "2026-05-25", // Memorial Day
  "2026-06-19", // Juneteenth National Independence Day
  "2026-07-03", // Independence Day (observed)
  "2026-09-07", // Labor Day
  "2026-11-26", // Thanksgiving Day
  "2026-12-25", // Christmas Day
  // 2027
  "2027-01-01", // New Year's Day
  "2027-01-18", // Martin Luther King Jr. Day
  "2027-02-15", // Washington's Birthday
  "2027-03-26", // Good Friday
  "2027-05-31", // Memorial Day
  "2027-06-18", // Juneteenth (observed)
  "2027-07-05", // Independence Day (observed)
  "2027-09-06", // Labor Day
  "2027-11-25", // Thanksgiving Day
  "2027-12-24", // Christmas Day (observed)
  // 2028
  "2028-01-17", // Martin Luther King Jr. Day
  "2028-02-21", // Washington's Birthday
  "2028-04-14", // Good Friday
  "2028-05-29", // Memorial Day
  "2028-06-19", // Juneteenth National Independence Day
  "2028-07-04", // Independence Day
  "2028-09-04", // Labor Day
  "2028-11-23", // Thanksgiving Day
  "2028-12-25", // Christmas Day
]);

// HKEX full-day public holidays (2024-2028)
const HK_HOLIDAYS: ReadonlySet<string> = new Set([
  // 2024
  "2024-01-01", // New Year's Day
  "2024-02-12", // Lunar New Year
  "2024-02-13", // Lunar New Year
  "2024-03-29", // Good Friday
  "2024-04-01", // Easter Monday
  "2024-04-04", // Ching Ming Festival
  "2024-05-01", // Labour Day
  "2024-05-15", // Birthday of the Buddha
  "2024-06-10", // Tuen Ng Festival
  "2024-07-01", // HKSAR Establishment Day
  "2024-09-18", // Day following Mid-Autumn Festival
  "2024-10-01", // National Day
  "2024-10-11", // Chung Yeung Festival
  "2024-12-25", // Christmas Day
  "2024-12-26", // First weekday after Christmas Day
  // 2025
  "2025-01-01", // New Year's Day
  "2025-01-29", // Lunar New Year
  "2025-01-30", // Lunar New Year
  "2025-01-31", // Lunar New Year
  "2025-04-04", // Ching Ming Festival
  "2025-04-18", // Good Friday
  "2025-04-21", // Easter Monday
  "2025-05-01", // Labour Day
  "2025-05-05", // Birthday of the Buddha
  "2025-07-01", // HKSAR Establishment Day
  "2025-10-01", // National Day
  "2025-10-07", // Day following Mid-Autumn Festival
  "2025-10-29", // Chung Yeung Festival
  "2025-12-25", // Christmas Day
  "2025-12-26", // First weekday after Christmas Day
  // 2026
  "2026-01-01", // New Year's Day
  "2026-02-17", // Lunar New Year
  "2026-02-18", // Lunar New Year
  "2026-02-19", // Lunar New Year
  "2026-04-03", // Good Friday
  "2026-04-06", // Day following Ching Ming / Easter Monday
  "2026-04-07", // Day following Easter Monday
  "2026-05-01", // Labour Day
  "2026-05-25", // Day following Birthday of the Buddha
  "2026-06-19", // Tuen Ng Festival
  "2026-07-01", // HKSAR Establishment Day
  "2026-10-01", // National Day
  "2026-10-19", // Day following Chung Yeung Festival
  "2026-12-25", // Christmas Day
  // 2027
  "2027-01-01", // New Year's Day
  "2027-02-08", // Lunar New Year
  "2027-02-09", // Lunar New Year
  "2027-03-26", // Good Friday
  "2027-03-29", // Easter Monday
  "2027-04-05", // Ching Ming Festival
  "2027-05-13", // Birthday of the Buddha
  "2027-06-09", // Tuen Ng Festival
  "2027-07-01", // HKSAR Establishment Day
  "2027-09-16", // Day following Mid-Autumn Festival
  "2027-10-01", // National Day
  "2027-10-08", // Chung Yeung Festival
  "2027-12-27", // First weekday after Christmas Day
  // 2028
  "2028-01-26", // Lunar New Year
  "2028-01-27", // Lunar New Year
  "2028-01-28", // Lunar New Year
  "2028-04-04", // Ching Ming Festival
  "2028-04-14", // Good Friday
  "2028-04-17", // Easter Monday
  "2028-05-01", // Labour Day
  "2028-05-02", // Birthday of the Buddha
  "2028-05-29", // Day following Tuen Ng Festival
  "2028-10-02", // Day following National Day
  "2028-10-04", // Day following Mid-Autumn Festival
  "2028-10-26", // Chung Yeung Festival
  "2028-12-25", // Christmas Day
  "2028-12-26", // First weekday after Christmas Day
]);

// SSE / SZSE statutory market closures (2024-2028, weekends always closed even on make-up workdays)
const CN_HOLIDAYS: ReadonlySet<string> = new Set([
  // 2024
  "2024-01-01", // New Year's Day
  "2024-02-09", // Spring Festival
  "2024-02-12",
  "2024-02-13",
  "2024-02-14",
  "2024-02-15",
  "2024-02-16",
  "2024-04-04", // Qingming Festival
  "2024-04-05",
  "2024-05-01", // Labour Day
  "2024-05-02",
  "2024-05-03",
  "2024-06-10", // Dragon Boat Festival
  "2024-09-16", // Mid-Autumn Festival
  "2024-09-17",
  "2024-10-01", // National Day Golden Week
  "2024-10-02",
  "2024-10-03",
  "2024-10-04",
  "2024-10-07",
  // 2025
  "2025-01-01", // New Year's Day
  "2025-01-28", // Spring Festival
  "2025-01-29",
  "2025-01-30",
  "2025-01-31",
  "2025-02-03",
  "2025-02-04",
  "2025-04-04", // Qingming Festival
  "2025-05-01", // Labour Day
  "2025-05-02",
  "2025-05-05",
  "2025-06-02", // Dragon Boat Festival
  "2025-10-01", // National Day & Mid-Autumn Golden Week
  "2025-10-02",
  "2025-10-03",
  "2025-10-06",
  "2025-10-07",
  "2025-10-08",
  // 2026
  "2026-01-01", // New Year's Day
  "2026-01-02",
  "2026-02-16", // Spring Festival
  "2026-02-17",
  "2026-02-18",
  "2026-02-19",
  "2026-02-20",
  "2026-02-23",
  "2026-04-06", // Qingming Festival
  "2026-05-01", // Labour Day
  "2026-05-04",
  "2026-05-05",
  "2026-06-19", // Dragon Boat Festival
  "2026-09-25", // Mid-Autumn Festival
  "2026-10-01", // National Day Golden Week
  "2026-10-02",
  "2026-10-05",
  "2026-10-06",
  "2026-10-07",
  // 2027
  "2027-01-01", // New Year's Day
  "2027-02-05", // Spring Festival
  "2027-02-08",
  "2027-02-09",
  "2027-02-10",
  "2027-02-11",
  "2027-02-12",
  "2027-04-05", // Qingming Festival
  "2027-05-03", // Labour Day
  "2027-05-04",
  "2027-05-05",
  "2027-06-09", // Dragon Boat Festival
  "2027-09-15", // Mid-Autumn Festival
  "2027-10-01", // National Day Golden Week
  "2027-10-04",
  "2027-10-05",
  "2027-10-06",
  "2027-10-07",
  // 2028
  "2028-01-03", // New Year's Day
  "2028-01-25", // Spring Festival
  "2028-01-26",
  "2028-01-27",
  "2028-01-28",
  "2028-01-31",
  "2028-02-01",
  "2028-04-04", // Qingming Festival
  "2028-05-01", // Labour Day
  "2028-05-02",
  "2028-05-03",
  "2028-05-29", // Dragon Boat Festival
  "2028-10-02", // National Day & Mid-Autumn Golden Week
  "2028-10-03",
  "2028-10-04",
  "2028-10-05",
  "2028-10-06",
  "2028-10-09",
]);

const EXCHANGE_SPECS: Readonly<Record<ExchangeMarket, ExchangeMarketSpec>> = {
  US: {
    timeZone: "America/New_York",
    openMinute: 9 * 60 + 30,
    closeMinute: 16 * 60,
    sessions: [{ startMinute: 9 * 60 + 30, endMinute: 16 * 60 }],
    holidays: US_HOLIDAYS,
  },
  HK: {
    timeZone: "Asia/Hong_Kong",
    openMinute: 9 * 60 + 30,
    closeMinute: 16 * 60,
    sessions: [
      { startMinute: 9 * 60 + 30, endMinute: 12 * 60 },
      { startMinute: 13 * 60, endMinute: 16 * 60 },
    ],
    holidays: HK_HOLIDAYS,
  },
  CN: {
    timeZone: "Asia/Shanghai",
    openMinute: 9 * 60 + 30,
    closeMinute: 15 * 60,
    sessions: [
      { startMinute: 9 * 60 + 30, endMinute: 11 * 60 + 30 },
      { startMinute: 13 * 60, endMinute: 15 * 60 },
    ],
    holidays: CN_HOLIDAYS,
  },
};

const SUPPORTED_IANA_TIMEZONES: ReadonlySet<string> = new Set([
  "UTC",
  "Etc/UTC",
  ...(typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : []),
]);

const DATE_TIME_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = DATE_TIME_FORMATTER_CACHE.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    DATE_TIME_FORMATTER_CACHE.set(timeZone, formatter);
  }
  return formatter;
}

export function isExchangeMarket(market: Market): market is ExchangeMarket {
  return market === "US" || market === "HK" || market === "CN";
}

export function getMarketTimeZone(market: Market): string {
  if (isExchangeMarket(market)) {
    return EXCHANGE_SPECS[market].timeZone;
  }
  return "UTC";
}

export function isCalendarYearPackaged(market: Market, year: number): boolean {
  if (!isExchangeMarket(market)) return true;
  return Number.isInteger(year) && year >= PACKAGED_CALENDAR_YEAR_RANGE.min && year <= PACKAGED_CALENDAR_YEAR_RANGE.max;
}

/**
 * Validates that `dayTz` is a canonical IANA timezone identifier (e.g. `'Asia/Shanghai'`, `'America/New_York'`, `'UTC'`).
 * Rejects empty strings, raw offsets (`'+08:00'`, `'UTC+8'`), legacy abbreviations (`'EST'`), and unknown zones.
 */
export function assertValidTimeZone(dayTz: string): string {
  if (typeof dayTz !== "string" || dayTz.length === 0 || dayTz.trim() !== dayTz) {
    throw new CalendarValidationError("invalid-timezone", `dayTz must be a non-empty IANA timezone, got '${String(dayTz)}'`);
  }
  if (!SUPPORTED_IANA_TIMEZONES.has(dayTz)) {
    throw new CalendarValidationError("invalid-timezone", `invalid or non-IANA timezone '${dayTz}'`);
  }
  try {
    getFormatter(dayTz);
  } catch {
    throw new CalendarValidationError("invalid-timezone", `invalid timezone '${dayTz}'`);
  }
  return dayTz;
}

function assertValidInstant(instant: Instant, field: string): Instant {
  if (typeof instant !== "string") {
    throw new CalendarValidationError("invalid-instant", `${field} must be a valid Instant`);
  }
  const parsed = parseInstant(instant);
  if (!parsed.ok) {
    throw new CalendarValidationError(
      "invalid-instant",
      `${field} must be a valid Instant (${parsed.error.expected}), got '${instant}'`,
    );
  }
  return parsed.value;
}

export function parseCalendarDate(date: string): { readonly year: number; readonly month: number; readonly day: number } {
  const match = CALENDAR_DATE_PATTERN.exec(date);
  if (!match) {
    throw new CalendarValidationError("invalid-date", `date must match YYYY-MM-DD, got '${date}'`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() + 1 !== month || probe.getUTCDate() !== day) {
    throw new CalendarValidationError("invalid-date", `invalid calendar date '${date}'`);
  }
  return { year, month, day };
}

function formatCalendarDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function shiftCalendarDate(date: string, deltaDays: number): string {
  const { year, month, day } = parseCalendarDate(date);
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return formatCalendarDate(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
}

function dayOfWeekUtc(date: string): number {
  const { year, month, day } = parseCalendarDate(date);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

type LocalDateTimeParts = {
  readonly date: string;
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly minuteOfDay: number;
};

function getLocalDateTimePartsFromMs(utcMs: number, timeZone: string): LocalDateTimeParts {
  const parts = getFormatter(timeZone).formatToParts(new Date(utcMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }

  return {
    date: formatCalendarDate(year, month, day),
    year,
    month,
    day,
    hour,
    minute,
    second,
    minuteOfDay: hour * 60 + minute,
  };
}

function localWallTimeToUtcMs(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let candidate = targetAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const actual = getLocalDateTimePartsFromMs(candidate, timeZone);
    const actualAsUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second, 0);
    const diff = targetAsUtc - actualAsUtc;
    if (diff === 0) break;
    candidate += diff;
  }
  return candidate;
}

/**
 * Converts a UTC `Instant` to a local calendar date `YYYY-MM-DD` in a validated IANA `dayTz`.
 */
export function instantToLocalDate(instant: Instant, dayTz: string): string {
  const validInstant = assertValidInstant(instant, "instant");
  const validTz = assertValidTimeZone(dayTz);
  return getLocalDateTimePartsFromMs(Date.parse(validInstant), validTz).date;
}

export function isMarketHoliday(market: Market, localDate: string): boolean {
  parseCalendarDate(localDate);
  if (!isExchangeMarket(market)) return false;
  return EXCHANGE_SPECS[market].holidays.has(localDate);
}

/**
 * Returns whether `localDate` (`YYYY-MM-DD` in the market's local timezone) is a trading day.
 * Years outside the packaged 2024–2028 holiday tables fall back to the weekday (Mon–Fri) rule.
 */
export function isMarketTradingDay(market: Market, localDate: string): boolean {
  parseCalendarDate(localDate);
  if (!isExchangeMarket(market)) return true;
  const dow = dayOfWeekUtc(localDate);
  if (dow === 0 || dow === 6) return false;
  return !EXCHANGE_SPECS[market].holidays.has(localDate);
}

/**
 * Finds the previous trading day strictly before `localDate` for an exchange market.
 */
export function previousTradingDay(market: ExchangeMarket, localDate: string): string {
  parseCalendarDate(localDate);
  let cursor = shiftCalendarDate(localDate, -1);
  // Bounded guard (longest statutory holiday span is ~10 days; 60 days is far above any real closure).
  for (let i = 0; i < 60; i += 1) {
    if (isMarketTradingDay(market, cursor)) return cursor;
    cursor = shiftCalendarDate(cursor, -1);
  }
  return cursor;
}

/**
 * Returns the trading session `[openAt, closeAt]` for a given exchange market and local trading date.
 */
export function getTradingSessionBounds(market: ExchangeMarket, localDate: string): MarketTradingSession {
  const { year, month, day } = parseCalendarDate(localDate);
  const spec = EXCHANGE_SPECS[market];
  const openMs = localWallTimeToUtcMs(year, month, day, Math.floor(spec.openMinute / 60), spec.openMinute % 60, spec.timeZone);
  const closeMs = localWallTimeToUtcMs(year, month, day, Math.floor(spec.closeMinute / 60), spec.closeMinute % 60, spec.timeZone);
  return {
    market,
    date: localDate,
    timeZone: spec.timeZone,
    openAt: instantFromDate(new Date(openMs)),
    closeAt: instantFromDate(new Date(closeMs)),
    calendarPackaged: isCalendarYearPackaged(market, year),
  };
}

/**
 * Returns the market's session status at `at`:
 * - `CRYPTO` / `OTHER`: `'continuous'`
 * - `US` / `HK` / `CN`: `'holiday'` on statutory market holidays, `'open'` during active trading hours, `'closed'` otherwise.
 */
export function getMarketSessionStatus(market: Market, at: Instant): MarketSessionStatus {
  const validAt = assertValidInstant(at, "at");
  if (!isExchangeMarket(market)) return "continuous";

  const spec = EXCHANGE_SPECS[market];
  const parts = getLocalDateTimePartsFromMs(Date.parse(validAt), spec.timeZone);
  if (spec.holidays.has(parts.date)) return "holiday";

  const dow = dayOfWeekUtc(parts.date);
  if (dow === 0 || dow === 6) return "closed";

  for (const window of spec.sessions) {
    if (parts.minuteOfDay >= window.startMinute && parts.minuteOfDay < window.endMinute) {
      return "open";
    }
  }
  return "closed";
}

/**
 * Returns the most recent **completed** trading session for an exchange market as of `cutoff`.
 * If `cutoff` falls on a trading day at or after market close, returns that day's session;
 * if `cutoff` is pre-open, intraday (including midday break), weekend, or holiday, returns the previous trading day's session.
 */
export function getMostRecentCompletedSession(market: ExchangeMarket, cutoff: Instant): MarketTradingSession {
  const validCutoff = assertValidInstant(cutoff, "cutoff");
  const spec = EXCHANGE_SPECS[market];
  const cutoffMs = Date.parse(validCutoff);
  const parts = getLocalDateTimePartsFromMs(cutoffMs, spec.timeZone);

  if (isMarketTradingDay(market, parts.date)) {
    const todaySession = getTradingSessionBounds(market, parts.date);
    if (cutoffMs >= Date.parse(todaySession.closeAt)) {
      return todaySession;
    }
  }

  const prevDate = previousTradingDay(market, parts.date);
  return getTradingSessionBounds(market, prevDate);
}

/**
 * Determines whether a price observed at `priceAsOf` is stale at `cutoff` (04 §7, §8-J):
 * - `CRYPTO`: stale iff `cutoff - priceAsOf > 24h`
 * - `OTHER`: stale iff `cutoff - priceAsOf > 7d`
 * - `US` / `HK` / `CN`: stale iff `priceAsOf` is earlier than the start (`openAt`) of the most recent completed trading session.
 *   Therefore:
 *   - During intraday trading (before today's close), yesterday's closing/intraday price and today's intraday price are NOT stale.
 *   - Across weekends and statutory holidays (e.g. CN 7-day Golden Week), the pre-holiday last trading day's close is NOT stale.
 *   - Once a new trading day has closed, a price from the previous trading day IS stale.
 */
export function isPriceStale(market: Market, priceAsOf: Instant, cutoff: Instant): boolean {
  const validPriceAsOf = assertValidInstant(priceAsOf, "priceAsOf");
  const validCutoff = assertValidInstant(cutoff, "cutoff");
  const priceMs = Date.parse(validPriceAsOf);
  const cutoffMs = Date.parse(validCutoff);

  if (priceMs >= cutoffMs) return false;

  if (market === "CRYPTO") {
    return cutoffMs - priceMs > CRYPTO_MAX_AGE_MS;
  }
  if (market === "OTHER") {
    return cutoffMs - priceMs > OTHER_MAX_AGE_MS;
  }

  const recentCompleted = getMostRecentCompletedSession(market, validCutoff);
  return priceMs < Date.parse(recentCompleted.openAt);
}

/**
 * Determines whether a capture's `sourceAsOf` is missing or older than 1 market trading session relative to `captureAsOf` (04 §8-L).
 */
export function isSourceAsOfStale(market: Market, sourceAsOf: Instant | null | undefined, captureAsOf: Instant): boolean {
  const validCaptureAsOf = assertValidInstant(captureAsOf, "captureAsOf");
  if (sourceAsOf == null) return true;
  const validSourceAsOf = assertValidInstant(sourceAsOf, "sourceAsOf");
  return isPriceStale(market, validSourceAsOf, validCaptureAsOf);
}

/**
 * Checks whether two consecutive unadjusted prices `(previousPrice, nextPrice)` exhibit a jump
 * matching a simple split / reverse-split ratio (e.g. 2:1, 10:1, 1:10) within relative tolerance (default ±5%),
 * using exact BigInt Decimal arithmetic (04 §8-O).
 */
export function detectSimpleFractionPriceJump(
  previousPrice: Decimal,
  nextPrice: Decimal,
  options?: SimpleFractionJumpOptions,
): SimpleFractionJumpMatch | null {
  if (!isDecimal(previousPrice)) {
    throw new CalendarValidationError(
      "invalid-decimal",
      `previousPrice must be a canonical Decimal, got '${String(previousPrice)}'`,
    );
  }
  if (!isDecimal(nextPrice)) {
    throw new CalendarValidationError("invalid-decimal", `nextPrice must be a canonical Decimal, got '${String(nextPrice)}'`);
  }
  const tolerance = options?.tolerance ?? DEFAULT_SPLIT_TOLERANCE;
  if (!isDecimal(tolerance) || compareDecimal(tolerance, ZERO_DECIMAL) < 0) {
    throw new CalendarValidationError("invalid-decimal", `tolerance must be a non-negative Decimal, got '${String(tolerance)}'`);
  }
  if (compareDecimal(previousPrice, ZERO_DECIMAL) <= 0 || compareDecimal(nextPrice, ZERO_DECIMAL) <= 0) {
    return null;
  }

  const ratios = options?.ratios ?? DEFAULT_SIMPLE_SPLIT_RATIOS;
  let bestMatch: SimpleFractionJumpMatch | null = null;
  // Track best relative error as `errNum / errDen` compared via cross-multiplication:
  // relative error = |prev * den - next * num| / (next * num)
  let bestErrNum: Decimal | null = null;
  let bestErrDen: Decimal | null = null;

  for (const [num, den] of ratios) {
    if (!Number.isInteger(num) || !Number.isInteger(den) || num <= 0 || den <= 0 || num === den) {
      continue;
    }
    const numDec = String(num) as Decimal;
    const denDec = String(den) as Decimal;

    const lhs = mulDecimal(previousPrice, denDec);
    const rhs = mulDecimal(nextPrice, numDec);
    const diff = absDecimal(subDecimal(lhs, rhs));
    const maxDiff = mulDecimal(rhs, tolerance);

    if (compareDecimal(diff, maxDiff) <= 0) {
      const isBetter =
        bestErrNum === null ||
        bestErrDen === null ||
        compareDecimal(mulDecimal(diff, bestErrDen), mulDecimal(bestErrNum, rhs)) < 0;
      if (isBetter) {
        bestErrNum = diff;
        bestErrDen = rhs;
        bestMatch = {
          ratio: [num, den],
          direction: num > den ? "split" : "reverse-split",
        };
      }
    }
  }

  return bestMatch;
}
