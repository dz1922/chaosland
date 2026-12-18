import { type Instant, instantFromDate } from "@chaosland/kernel";
import {
  assertValidTimeZone,
  type ExchangeMarket,
  getMarketSessionStatus,
  getMarketTimeZone,
  getMostRecentCompletedSession,
  getTradingSessionBounds,
  instantToLocalDate,
  isExchangeMarket,
  isMarketTradingDay,
  type Market,
  parseCalendarDate,
} from "@chaosland/ledger";

export type DstTransitionKind = "normal" | "spring-forward-adjusted" | "fall-back-first";

export type ResolvedLocalWallTime = {
  readonly instant: Instant;
  readonly requestedDate: string;
  readonly requestedTime: string;
  readonly effectiveTime: string;
  readonly timeZone: string;
  readonly dstTransition: DstTransitionKind;
};

export type MarketSnapshotLabel = {
  readonly market: Market;
  readonly status: "closed" | "intraday" | "continuous";
  readonly label: string;
};

export type SnapshotTimeRecommendation = {
  readonly time: string;
  readonly timeZone: string;
  readonly allMarketsClosed: boolean;
  readonly marketLabels: readonly MarketSnapshotLabel[];
  readonly reason: string;
};

export type RecommendSnapshotTimeOptions = {
  /** Representative local date (YYYY-MM-DD) to evaluate; when omitted, checks both winter (EST) and summer (EDT). */
  readonly referenceDate?: string;
  /** Optional restricted list of candidate wall-clock times ("HH:MM") in `timeZone`. */
  readonly candidateTimes?: readonly string[];
};

const WINTER_REF_DATE = "2026-01-14"; // Wednesday, standard time
const SUMMER_REF_DATE = "2026-07-15"; // Wednesday, US DST
const HHMM_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

const MARKET_DISPLAY_NAME: Readonly<Record<Market, string>> = {
  US: "美股",
  HK: "港股",
  CN: "A 股",
  CRYPTO: "加密货币",
  OTHER: "其他市场",
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

function getLocalParts(
  utcMs: number,
  timeZone: string,
): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
} {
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
  return { year, month, day, hour, minute, second };
}

function localPartsToUtcMs(p: {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}): number {
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
}

function getTimeZoneOffsetMs(utcMs: number, timeZone: string): number {
  return localPartsToUtcMs(getLocalParts(utcMs, timeZone)) - utcMs;
}

/**
 * Resolves a local wall-clock `(date, time, timeZone)` to an exact UTC Instant with explicit DST handling (§8-J):
 * - Normal wall time: `dstTransition = "normal"`.
 * - Fall-back ambiguous wall time (appears twice): selects the FIRST occurrence (`dstTransition = "fall-back-first"`).
 * - Spring-forward nonexistent wall time (skipped): advances to the next valid local minute (`dstTransition = "spring-forward-adjusted"`).
 */
export function resolveLocalWallTime(date: string, time: string, timeZone: string): ResolvedLocalWallTime {
  assertValidTimeZone(timeZone, "timeZone");
  const { year, month, day } = parseCalendarDate(date, "date");
  const match = HHMM_PATTERN.exec(time);
  if (!match) {
    throw new Error(`Invalid HH:MM time string: '${time}'`);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);

  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);

  // Sample offsets around the target to capture any DST transition in the surrounding 36-hour window.
  const offsets = new Set<number>([
    getTimeZoneOffsetMs(targetAsUtc - 18 * 3_600_000, timeZone),
    getTimeZoneOffsetMs(targetAsUtc - 2 * 3_600_000, timeZone),
    getTimeZoneOffsetMs(targetAsUtc + 2 * 3_600_000, timeZone),
    getTimeZoneOffsetMs(targetAsUtc + 18 * 3_600_000, timeZone),
  ]);

  const exactMatches = new Set<number>();
  for (const offset of offsets) {
    const candidateUtc = targetAsUtc - offset;
    const actual = getLocalParts(candidateUtc, timeZone);
    if (
      actual.year === year &&
      actual.month === month &&
      actual.day === day &&
      actual.hour === hour &&
      actual.minute === minute
    ) {
      exactMatches.add(candidateUtc);
    }
  }

  const sortedMatches = [...exactMatches].sort((a, b) => a - b);

  if (sortedMatches.length >= 2) {
    const firstUtc = sortedMatches[0] as number;
    return {
      instant: instantFromDate(new Date(firstUtc)),
      requestedDate: date,
      requestedTime: time,
      effectiveTime: time,
      timeZone,
      dstTransition: "fall-back-first",
    };
  }

  if (sortedMatches.length === 1) {
    const matchedUtc = sortedMatches[0] as number;
    return {
      instant: instantFromDate(new Date(matchedUtc)),
      requestedDate: date,
      requestedTime: time,
      effectiveTime: time,
      timeZone,
      dstTransition: "normal",
    };
  }

  // Spring-forward skipped wall-clock time: find the earliest valid UTC minute whose local wall-clock >= target.
  const minOffset = Math.min(...offsets);
  const maxOffset = Math.max(...offsets);
  // Start just before the gap (using the larger post-jump offset) and advance minute by minute.
  let scanUtc = Math.floor((targetAsUtc - maxOffset) / 60_000) * 60_000 - 60_000;
  const maxScanUtc = targetAsUtc - minOffset + 4 * 3_600_000;
  while (scanUtc <= maxScanUtc) {
    const actual = getLocalParts(scanUtc, timeZone);
    const actualAsUtc = localPartsToUtcMs(actual);
    if (actualAsUtc >= targetAsUtc) {
      return {
        instant: instantFromDate(new Date(scanUtc)),
        requestedDate: date,
        requestedTime: time,
        effectiveTime: formatMinuteOfDay(actual.hour * 60 + actual.minute),
        timeZone,
        dstTransition: "spring-forward-adjusted",
      };
    }
    scanUtc += 60_000;
  }

  // Defensive fallback (unreachable for real IANA timezones).
  const fallbackUtc = targetAsUtc - minOffset;
  const actual = getLocalParts(fallbackUtc, timeZone);
  return {
    instant: instantFromDate(new Date(fallbackUtc)),
    requestedDate: date,
    requestedTime: time,
    effectiveTime: formatMinuteOfDay(actual.hour * 60 + actual.minute),
    timeZone,
    dstTransition: "spring-forward-adjusted",
  };
}

export function localWallTimeToInstant(date: string, time: string, timeZone: string): Instant {
  return resolveLocalWallTime(date, time, timeZone).instant;
}

function formatMinuteOfDay(minuteOfDay: number): string {
  const normalized = ((minuteOfDay % 1440) + 1440) % 1440;
  const hh = Math.floor(normalized / 60);
  const mm = normalized % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function parseHHMMToMinutes(time: string): number {
  const match = HHMM_PATTERN.exec(time);
  if (!match) {
    throw new Error(`Invalid HH:MM time string: '${time}'`);
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

function circularDistanceMinutes(a: number, b: number): number {
  const diff = Math.abs(a - b) % 1440;
  return Math.min(diff, 1440 - diff);
}

function getCloseMinuteInUserTz(market: ExchangeMarket, refDate: string, userTimeZone: string): number {
  const session = getTradingSessionBounds(market, refDate);
  const local = getLocalParts(Date.parse(session.closeAt), userTimeZone);
  return local.hour * 60 + local.minute;
}

/**
 * Determines whether an exchange market is currently inside its trading day BEFORE final daily close
 * (i.e. actively trading OR in midday lunch break — never mistaking lunch break for daily final close, §8-J).
 */
function inspectMarketDayProgress(
  market: ExchangeMarket,
  snapshotInstant: Instant,
): {
  readonly beforeFinalClose: boolean;
  readonly isMiddayBreak: boolean;
  readonly marketLocalHHMM: string;
} {
  const marketTz = getMarketTimeZone(market);
  const instantMs = Date.parse(snapshotInstant);
  const marketLocal = getLocalParts(instantMs, marketTz);
  const marketLocalHHMM = formatMinuteOfDay(marketLocal.hour * 60 + marketLocal.minute);
  const marketLocalDate = instantToLocalDate(snapshotInstant, marketTz);

  const sessionStatus = getMarketSessionStatus(market, snapshotInstant);
  if (sessionStatus === "open") {
    return { beforeFinalClose: true, isMiddayBreak: false, marketLocalHHMM };
  }

  if (isMarketTradingDay(market, marketLocalDate)) {
    const bounds = getTradingSessionBounds(market, marketLocalDate);
    const openMs = Date.parse(bounds.openAt);
    const closeMs = Date.parse(bounds.closeAt);
    if (instantMs >= openMs && instantMs < closeMs) {
      // Between daily open and final daily close while sessionStatus !== "open" => midday lunch break (HK/CN).
      return { beforeFinalClose: true, isMiddayBreak: true, marketLocalHHMM };
    }
  }

  return { beforeFinalClose: false, isMiddayBreak: false, marketLocalHHMM };
}

/**
 * Generates calendar-driven Chinese status labels for each market at a given local snapshot time (§8-J).
 * Examples:
 * - "美股：D-1 收盘"
 * - "港股：截至 14:00 盘中"
 * - "港股：截至 12:00 午休（盘中）"
 * - "A 股：收盘"
 * - "加密货币：24 小时连续"
 */
export function describeMarketsAtSnapshotTime(
  markets: readonly Market[],
  time: string,
  timeZone: string,
  referenceDate: string = WINTER_REF_DATE,
): readonly MarketSnapshotLabel[] {
  assertValidTimeZone(timeZone, "timeZone");
  const uniqueMarkets = [...new Set(markets)];
  const snapshotInstant = localWallTimeToInstant(referenceDate, time, timeZone);
  const userLocalDate = instantToLocalDate(snapshotInstant, timeZone);

  return uniqueMarkets.map((market): MarketSnapshotLabel => {
    const displayName = MARKET_DISPLAY_NAME[market];
    if (!isExchangeMarket(market)) {
      return {
        market,
        status: "continuous",
        label: market === "CRYPTO" ? `${displayName}：24 小时连续` : `${displayName}：连续报价`,
      };
    }

    const progress = inspectMarketDayProgress(market, snapshotInstant);
    if (progress.beforeFinalClose) {
      return {
        market,
        status: "intraday",
        label: progress.isMiddayBreak
          ? `${displayName}：截至 ${progress.marketLocalHHMM} 午休（盘中）`
          : `${displayName}：截至 ${progress.marketLocalHHMM} 盘中`,
      };
    }

    const latestCompleted = getMostRecentCompletedSession(market, snapshotInstant);
    const dayTag = latestCompleted.date < userLocalDate ? "D-1 收盘" : "收盘";
    return {
      market,
      status: "closed",
      label: `${displayName}：${dayTag}`,
    };
  });
}

function buildDefaultCandidates(): readonly string[] {
  const times: string[] = [];
  for (let m = 0; m < 1440; m += 30) {
    times.push(formatMinuteOfDay(m));
  }
  return times;
}

/**
 * Computes the recommended default daily snapshot time from held markets and user timezone (§8-J).
 * - Uses the packaged trading calendar (`getTradingSessionBounds` final close, never mistaking midday break for daily close).
 * - For `Asia/Shanghai` with `["US", "HK", "CN"]`, recommends `"07:00"` (all markets closed year-round across EST/EDT)
 *   and never misclassifies `12:00` lunch break as all-closed.
 * - When no all-markets-closed window exists among candidates, picks a post-anchor-market-close time and emits per-market labels.
 */
export function recommendSnapshotTime(
  markets: readonly Market[],
  timeZone: string,
  options?: RecommendSnapshotTimeOptions,
): SnapshotTimeRecommendation {
  assertValidTimeZone(timeZone, "timeZone");
  const uniqueMarkets = [...new Set(markets)];
  const exchangeMarkets: ExchangeMarket[] = uniqueMarkets.filter(isExchangeMarket);

  const refDates = options?.referenceDate ? [options.referenceDate] : [WINTER_REF_DATE, SUMMER_REF_DATE];
  const labelRefDate = options?.referenceDate ?? WINTER_REF_DATE;

  if (exchangeMarkets.length === 0) {
    const defaultTime = options?.candidateTimes?.[0] ?? "07:00";
    return {
      time: defaultTime,
      timeZone,
      allMarketsClosed: true,
      marketLabels: describeMarketsAtSnapshotTime(uniqueMarkets, defaultTime, timeZone, labelRefDate),
      reason: `当前未持有固定休市时段交易所市场，默认采用 ${defaultTime} 作为每日快照时间`,
    };
  }

  const candidates =
    options?.candidateTimes && options.candidateTimes.length > 0 ? options.candidateTimes : buildDefaultCandidates();

  const isAllClosedAt = (time: string): boolean => {
    for (const refDate of refDates) {
      const snapshotInstant = localWallTimeToInstant(refDate, time, timeZone);
      for (const market of exchangeMarkets) {
        if (inspectMarketDayProgress(market, snapshotInstant).beforeFinalClose) {
          return false;
        }
      }
    }
    return true;
  };

  // Anchor market: prefer US close when US is held (per §8-J), otherwise the first held exchange market.
  const anchorMarket: ExchangeMarket = exchangeMarkets.includes("US") ? "US" : (exchangeMarkets[0] as ExchangeMarket);
  const anchorMarketName = MARKET_DISPLAY_NAME[anchorMarket];
  const anchorCloseMinutes = refDates.map((d) => getCloseMinuteInUserTz(anchorMarket, d, timeZone));
  // Use the latest close minute across standard/DST so the chosen post-close time is safely after close year-round.
  const latestAnchorClose = Math.max(...anchorCloseMinutes);

  // Ideal target: 1 hour after latest close; if close falls between 00:00 and 06:00 local time, prefer 07:00 morning wake-up.
  const idealTargetMinute = latestAnchorClose < 6 * 60 ? 7 * 60 : (Math.ceil((latestAnchorClose + 60) / 60) * 60) % 1440;

  const closedCandidates = candidates.filter(isAllClosedAt);

  if (closedCandidates.length > 0) {
    const wholeHourClosed = closedCandidates.filter((t) => t.endsWith(":00"));
    const pool = wholeHourClosed.length > 0 ? wholeHourClosed : closedCandidates;

    let bestTime = pool[0] as string;
    let bestScore = Number.POSITIVE_INFINITY;

    for (const candidate of pool) {
      const minute = parseHHMMToMinutes(candidate);
      const dist = circularDistanceMinutes(minute, idealTargetMinute);
      // Slightly prefer times after anchor close over times right before anchor open
      const forwardFromClose = (minute - latestAnchorClose + 1440) % 1440;
      const afterCloseBonus = forwardFromClose >= 60 && forwardFromClose <= 6 * 60 ? 0 : 15;
      const score = dist + afterCloseBonus;
      if (score < bestScore) {
        bestScore = score;
        bestTime = candidate;
      }
    }

    return {
      time: bestTime,
      timeZone,
      allMarketsClosed: true,
      marketLabels: describeMarketsAtSnapshotTime(uniqueMarkets, bestTime, timeZone, labelRefDate),
      reason: `所选时间 ${bestTime}（${timeZone}）在全部持仓市场收盘窗口内`,
    };
  }

  // Fallback when no candidate has all markets closed (§8-J):
  // rank by most markets already past final close first, then closest to the latest still-open market's final close.
  const fallbackTarget = (Math.ceil((latestAnchorClose + 60) / 60) * 60) % 1440;
  let fallbackTime = formatMinuteOfDay(fallbackTarget);

  if (options?.candidateTimes && options.candidateTimes.length > 0) {
    let bestStrictClosedCount = -1;
    let bestTotalClosedPairs = -1;
    let bestMaxRemainingToCloseMs = Number.POSITIVE_INFINITY;
    let bestAnchorForward = Number.POSITIVE_INFINITY;

    for (const candidate of candidates) {
      let strictClosedCount = 0;
      let totalClosedPairs = 0;
      let maxRemainingToCloseMs = 0;

      for (const market of exchangeMarkets) {
        const marketTz = getMarketTimeZone(market);
        let closedOnAllRefs = true;
        for (const refDate of refDates) {
          const snapshotInstant = localWallTimeToInstant(refDate, candidate, timeZone);
          const progress = inspectMarketDayProgress(market, snapshotInstant);
          if (!progress.beforeFinalClose) {
            totalClosedPairs += 1;
          } else {
            closedOnAllRefs = false;
            const marketLocalDate = instantToLocalDate(snapshotInstant, marketTz);
            const bounds = getTradingSessionBounds(market, marketLocalDate);
            const remainingMs = Math.max(0, Date.parse(bounds.closeAt) - Date.parse(snapshotInstant));
            if (remainingMs > maxRemainingToCloseMs) {
              maxRemainingToCloseMs = remainingMs;
            }
          }
        }
        if (closedOnAllRefs) {
          strictClosedCount += 1;
        }
      }

      const anchorForward = (parseHHMMToMinutes(candidate) - latestAnchorClose + 1440) % 1440;
      const isBetter =
        strictClosedCount > bestStrictClosedCount ||
        (strictClosedCount === bestStrictClosedCount && totalClosedPairs > bestTotalClosedPairs) ||
        (strictClosedCount === bestStrictClosedCount &&
          totalClosedPairs === bestTotalClosedPairs &&
          maxRemainingToCloseMs < bestMaxRemainingToCloseMs) ||
        (strictClosedCount === bestStrictClosedCount &&
          totalClosedPairs === bestTotalClosedPairs &&
          maxRemainingToCloseMs === bestMaxRemainingToCloseMs &&
          anchorForward < bestAnchorForward);

      if (isBetter) {
        bestStrictClosedCount = strictClosedCount;
        bestTotalClosedPairs = totalClosedPairs;
        bestMaxRemainingToCloseMs = maxRemainingToCloseMs;
        bestAnchorForward = anchorForward;
        fallbackTime = candidate;
      }
    }
  }

  const anchorIsClosedAtFallback = refDates.every(
    (d) => !inspectMarketDayProgress(anchorMarket, localWallTimeToInstant(d, fallbackTime, timeZone)).beforeFinalClose,
  );
  const anyMiddayBreak = refDates.some((d) =>
    exchangeMarkets.some((m) => inspectMarketDayProgress(m, localWallTimeToInstant(d, fallbackTime, timeZone)).isMiddayBreak),
  );

  const reason = anyMiddayBreak
    ? `当前候选时间仍有市场未最终收盘（如午休），已按最接近收盘窗口选取 ${fallbackTime} 并按市场标注收盘/盘中状态`
    : anchorIsClosedAtFallback
      ? `当前候选时间仍有市场未最终收盘，已按${anchorMarketName}收盘后选取 ${fallbackTime} 并按市场标注收盘/盘中状态`
      : `当前候选时间仍有市场未最终收盘，已按最接近收盘窗口选取 ${fallbackTime} 并按市场标注收盘/盘中状态`;

  return {
    time: fallbackTime,
    timeZone,
    allMarketsClosed: false,
    marketLabels: describeMarketsAtSnapshotTime(uniqueMarkets, fallbackTime, timeZone, labelRefDate),
    reason,
  };
}
