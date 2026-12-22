import type { DatabaseSync } from "node:sqlite";
import { HostCommandError } from "@chaosland/host/protocol";
import {
  absDecimal,
  addDecimal,
  allocateLargestRemainder,
  asUntrusted,
  type Currency,
  compareDecimal,
  type Decimal,
  divDecimal,
  type Instant,
  instantFromDate,
  isZeroDecimal,
  mulDecimal,
  parseCurrency,
  parseDecimal,
  parseInstant,
  roundDecimal,
  subDecimal,
  sumDecimals,
} from "@chaosland/kernel";
import {
  createLedgerRepository,
  diffHoldings,
  type ExchangeMarket,
  type Gap,
  getMarketTimeZone,
  getTradingSessionBounds,
  type HoldingChange,
  type HoldingSummary,
  type HoldingsDiff,
  type HoldingsView,
  holdingsAt,
  isMarketTradingDay,
  instantToLocalDate as ledgerInstantToLocalDate,
  type PositionValuation,
  resolveHiddenAccountsAt,
  type ViewKey,
  type ViewPolicy,
} from "@chaosland/ledger";
import {
  type DailyChangeRowView,
  type DailyComparisonStatus,
  type GapView,
  type HoldingGroupView,
  type HoldingRowView,
  type LedgerMode,
  type LineageAccountEntry,
  type LineageBreakdownItem,
  type LineageBucketEntry,
  type LineageDetail,
  type PortfolioAccountStatusView,
  type PortfolioGroupBy,
  type PortfolioLineageParams,
  type PortfolioOverviewParams,
  type PortfolioOverviewResult,
  type SettingsResult,
  type SettingsUpdateParams,
  SUPPORTED_CURRENCIES,
  type SupportedDisplayCurrency,
  type SyncHistoryResult,
  type SyncRunView,
  type SyncSourceItemView,
  type SyncTriggerResult,
} from "./desktop-protocol.js";
import {
  parseStrictCurrency,
  parseStrictSnapshotTime,
  validatePortfolioLineageParams,
  validatePortfolioOverviewParams,
  validateSettingsUpdateParams,
} from "./validation.js";

function mustDec(value: string): Decimal {
  const r = parseDecimal(value);
  if (!r.ok) throw new Error(`invalid decimal literal: ${value}`);
  return r.value;
}

function mustCcy(value: string): Currency {
  const r = parseCurrency(value);
  if (!r.ok) throw new Error(`invalid currency literal: ${value}`);
  return r.value;
}

function mustInstant(value: string): Instant {
  const r = parseInstant(value);
  if (!r.ok) throw new Error(`invalid instant literal: ${value}`);
  return r.value;
}

function mustRound(value: Decimal, scale: number): Decimal {
  const r = roundDecimal(value, scale, "half-even");
  if (!r.ok) throw new Error(`round failed: ${r.error.message}`);
  return r.value;
}

function mustDiv(a: Decimal, b: Decimal, scale: number): Decimal {
  const r = divDecimal(a, b, { scale, rounding: "half-even" });
  if (!r.ok) throw new Error(`div failed: ${r.error.message}`);
  return r.value;
}

const ZERO = mustDec("0");
const ONE = mustDec("1");
const HUNDRED = mustDec("100");
const SETTING_DISPLAY_CURRENCY = "ui.display_currency";
const SETTING_SNAPSHOT_TIME = "ui.daily_snapshot_time";
const DEMO_SEED_MARKER_KEY = "demo.seed_version";
const DEMO_SEED_VERSION = "v1-isolated-demo";

const DEMO_CONNECTOR_BROKER = 9001;
const DEMO_CONNECTOR_EXCHANGE = 9002;
const DEMO_CONNECTOR_MARKET = 9003;

const CURRENCY_META: Readonly<Record<SupportedDisplayCurrency, { symbol: string; scale: number; label: string }>> = {
  USD: { symbol: "$", scale: 2, label: "美元 (USD)" },
  CNY: { symbol: "¥", scale: 2, label: "人民币 (CNY)" },
  HKD: { symbol: "HK$", scale: 2, label: "港币 (HKD)" },
  EUR: { symbol: "€", scale: 2, label: "欧元 (EUR)" },
  JPY: { symbol: "JP¥", scale: 0, label: "日元 (JPY)" },
};

const MARKET_LABELS: Readonly<Record<string, string>> = {
  US: "美股市场",
  HK: "港股市场",
  CN: "A股市场",
  CRYPTO: "数字资产",
  OTHER: "其他市场",
};

const ASSET_CLASS_LABELS: Readonly<Record<string, string>> = {
  equity: "股票",
  etf: "指数基金",
  fund: "基金",
  crypto: "数字资产",
  cash: "现金",
  other: "其他资产",
};

const REASON_LABELS: Readonly<Record<string, string>> = {
  price: "行情涨跌",
  quantity: "持仓变动",
  mixed: "仓位与价格共同影响",
  opened: "新增持仓",
  closed: "清仓退出",
  "tracking-started": "首次记录",
  "source-missing": "数据源缺失",
  "visibility-changed": "账户显隐调整",
  priced: "恢复报价",
  unpriced: "暂时缺价",
  "instrument-changed": "标的归类调整",
  "valuation-source-changed": "估值口径切换",
  "currency-changed": "计价币种变更",
  "suspected-corporate-action": "疑似拆合股",
  "display-fx": "折算汇率波动",
  "rounding-adjustment": "显示舍入尾差",
};

const EXCHANGE_MARKETS: readonly ExchangeMarket[] = ["US", "HK", "CN"];

/** Terms forbidden anywhere in user-facing desktop UI copy (checked by automated tests). */
export const FORBIDDEN_UI_TERMS: readonly string[] = [
  "SQLite",
  "WAL",
  "JSON-RPC",
  "Unix socket",
  "utilityProcess",
  "MCP",
  "capture_id",
  "ViewKey",
  "ViewPolicy",
  "source_as_of",
  "recorded_at",
  "slot",
  "git",
  "GitHub",
  "Markdown",
  "CLI",
  "stdout",
  "stderr",
  "IPC",
  "持久化",
  "套接字",
  "句柄",
];

export type SyncExecutionOutcome = {
  readonly runId: number;
  readonly state: "ok" | "partial" | "failed";
  readonly succeededCount: number;
  readonly failedCount: number;
  readonly startedAt: Instant;
  readonly endedAt: Instant;
  readonly summary: string;
};

export type SyncExecutor = (db: DatabaseSync, now: Instant) => Promise<SyncExecutionOutcome> | SyncExecutionOutcome;

export type PortfolioReaderOptions = {
  readonly ledgerMode?: LedgerMode;
  readonly defaultTimeZone?: string;
  readonly now?: () => Instant;
};

export type PortfolioWriterOptions = {
  readonly ledgerMode?: LedgerMode;
  readonly defaultTimeZone?: string;
  readonly now?: () => Instant;
  readonly syncExecutor?: SyncExecutor;
};

export type PortfolioReaderService = {
  readonly getPortfolioOverview: (rawParams?: unknown) => PortfolioOverviewResult;
  readonly getPortfolioLineage: (rawParams: unknown) => LineageDetail;
  readonly getSyncHistory: () => SyncHistoryResult;
  readonly getSettings: (timeZone?: string) => SettingsResult;
};

export type PortfolioWriterService = {
  readonly updateSettings: (rawParams: unknown, timeZone?: string) => SettingsResult;
  readonly triggerSync: () => Promise<SyncTriggerResult>;
  readonly getActiveRunId: () => number | null;
};

function defaultSystemTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === "string" && tz.length > 0) return tz;
  } catch {
    // Fallback below.
  }
  return "UTC";
}

function nowInstant(): Instant {
  return instantFromDate(new Date());
}

function toSupportedCurrency(value: string | null | undefined): SupportedDisplayCurrency {
  if (!value) return "USD";
  const upper = value.trim().toUpperCase();
  if (upper in CURRENCY_META) return upper as SupportedDisplayCurrency;
  return "USD";
}

function currencyScale(code: SupportedDisplayCurrency): number {
  return CURRENCY_META[code].scale;
}

function addGroupingCommas(intPart: string): string {
  if (intPart.length <= 3) return intPart;
  let out = "";
  let first = intPart.length % 3;
  if (first === 0) first = 3;
  out = intPart.slice(0, first);
  for (let i = first; i < intPart.length; i += 3) {
    out += `,${intPart.slice(i, i + 3)}`;
  }
  return out;
}

export function formatMoney(amount: Decimal, currencyCode: string, signed = false, alreadyRounded = false): string {
  const upper = currencyCode.toUpperCase() as SupportedDisplayCurrency;
  const meta = upper in CURRENCY_META ? CURRENCY_META[upper] : null;
  const scale = meta ? meta.scale : 2;
  const symbol = meta ? meta.symbol : `${upper} `;
  const rounded = alreadyRounded ? amount : mustRound(amount, scale);
  const raw = String(rounded);
  const negative = raw.startsWith("-");
  const unsigned = negative ? raw.slice(1) : raw;
  const dot = unsigned.indexOf(".");
  const intPart = dot === -1 ? unsigned : unsigned.slice(0, dot);
  const fracPart = dot === -1 ? "" : unsigned.slice(dot + 1);
  const paddedFrac = scale > 0 ? `.${fracPart.padEnd(scale, "0").slice(0, scale)}` : "";
  const formattedAbs = `${symbol}${addGroupingCommas(intPart)}${paddedFrac}`;
  if (negative) return `-${formattedAbs}`;
  if (signed && compareDecimal(rounded, ZERO) > 0) return `+${formattedAbs}`;
  return formattedAbs;
}

function formatQty(amount: Decimal): string {
  const raw = String(amount);
  const negative = raw.startsWith("-");
  const unsigned = negative ? raw.slice(1) : raw;
  const [intPart = "0", fracPart] = unsigned.split(".");
  const cleanFrac = fracPart ? fracPart.replace(/0+$/, "") : "";
  const joined = cleanFrac ? `${addGroupingCommas(intPart)}.${cleanFrac}` : addGroupingCommas(intPart);
  return negative ? `-${joined}` : joined;
}

function formatPercent(ratio: Decimal): string {
  const pct = mustRound(mulDecimal(ratio, HUNDRED), 1);
  return `${String(pct)}%`;
}

function formatSignedPercent(delta: Decimal, base: Decimal): string | null {
  if (compareDecimal(base, ZERO) <= 0) return null;
  const ratio = mustDiv(delta, base, 6);
  const pct = mustRound(mulDecimal(ratio, HUNDRED), 2);
  const cmp = compareDecimal(pct, ZERO);
  if (cmp > 0) return `+${String(pct)}%`;
  return `${String(pct)}%`;
}

const dateTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();
const hhmmFormatterCache = new Map<string, Intl.DateTimeFormat>();
const wallClockFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getDateTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = dateTimeFormatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    dateTimeFormatterCache.set(timeZone, fmt);
  }
  return fmt;
}

function getHhmmFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = hhmmFormatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    hhmmFormatterCache.set(timeZone, fmt);
  }
  return fmt;
}

function getWallClockFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = wallClockFormatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    wallClockFormatterCache.set(timeZone, fmt);
  }
  return fmt;
}

const localDateTimeFormatCache = new Map<string, string>();

function formatLocalDateTime(instant: string | null | undefined, timeZone: string): string {
  if (!instant) return "暂无记录";
  const cacheKey = `${timeZone}|${instant}`;
  const cached = localDateTimeFormatCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) return "暂无记录";
  const parts = getDateTimeFormatter(timeZone).formatToParts(date);
  let year = "0000";
  let month = "00";
  let day = "00";
  let hour = "00";
  let minute = "00";
  for (const p of parts) {
    if (p.type === "year") year = p.value;
    else if (p.type === "month") month = p.value;
    else if (p.type === "day") day = p.value;
    else if (p.type === "hour") hour = p.value;
    else if (p.type === "minute") minute = p.value;
  }
  const formatted = `${year}-${month}-${day} ${hour}:${minute}`;
  if (localDateTimeFormatCache.size >= 2048) localDateTimeFormatCache.clear();
  localDateTimeFormatCache.set(cacheKey, formatted);
  return formatted;
}

export function instantToLocalDate(instant: Instant, timeZone: string): string {
  return ledgerInstantToLocalDate(instant, timeZone);
}

function instantToLocalHHMM(instant: string, timeZone: string, addMinutes = 0): string {
  const ms = Date.parse(instant) + addMinutes * 60_000;
  const parts = getHhmmFormatter(timeZone).formatToParts(new Date(ms));
  let hour = "00";
  let minute = "00";
  for (const p of parts) {
    if (p.type === "hour") hour = p.value;
    else if (p.type === "minute") minute = p.value;
  }
  return `${hour}:${minute}`;
}

export function localDateTimeToInstant(date: string, hhmm: string, timeZone: string, seconds = 59, ms = 999): Instant {
  const [yStr, mStr, dStr] = date.split("-");
  const [hStr, minStr] = hhmm.split(":");
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  const hour = Number(hStr);
  const minute = Number(minStr);
  const desiredWallMs = Date.UTC(year, month - 1, day, hour, minute, seconds, ms);

  const fmt = getWallClockFormatter(timeZone);

  const wallMsAt = (utcMs: number): number => {
    const parts = fmt.formatToParts(new Date(utcMs));
    let y = 0;
    let m = 1;
    let d = 1;
    let h = 0;
    let min = 0;
    let sec = 0;
    for (const p of parts) {
      if (p.type === "year") y = Number(p.value);
      else if (p.type === "month") m = Number(p.value);
      else if (p.type === "day") d = Number(p.value);
      else if (p.type === "hour") h = Number(p.value);
      else if (p.type === "minute") min = Number(p.value);
      else if (p.type === "second") sec = Number(p.value);
    }
    return Date.UTC(y, m - 1, d, h, min, sec, utcMs % 1000);
  };

  let utcMs = desiredWallMs;
  for (let i = 0; i < 2; i += 1) {
    const actualWall = wallMsAt(utcMs);
    utcMs += desiredWallMs - actualWall;
  }
  return instantFromDate(new Date(utcMs));
}

function addDaysCalendar(date: string, deltaDays: number): string {
  const [yStr, mStr, dStr] = date.split("-");
  const d = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + deltaDays));
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function unitStepDecimal(scale: number): Decimal {
  if (scale <= 0) return ONE;
  return mustDec(`0.${"0".repeat(scale - 1)}1`);
}

/**
 * Largest-remainder allocation that guarantees sum(result) === target (exact zero residual),
 * even when target is computed independently as round(curr) - round(prev).
 */
export function allocateLargestRemainderToTarget(items: readonly Decimal[], target: Decimal, scale: number): Decimal[] {
  if (items.length === 0) return [];
  const roundedTarget = mustRound(target, scale);
  const allocRes = allocateLargestRemainder(items, scale);
  if (!allocRes.ok) throw new Error(`allocateLargestRemainder failed: ${allocRes.error.message}`);
  const allocated = [...allocRes.value];
  let currentSum = mustRound(sumDecimals(allocated), scale);
  let residual = subDecimal(roundedTarget, currentSum);
  if (isZeroDecimal(residual)) return allocated;

  const step = unitStepDecimal(scale);
  const direction = compareDecimal(residual, ZERO) > 0 ? 1 : -1;
  const signedStep = direction > 0 ? step : subDecimal(ZERO, step);

  let guard = 0;
  while (!isZeroDecimal(residual) && guard < 10_000) {
    guard += 1;
    let bestIndex = 0;
    let bestGap: Decimal | null = null;
    for (let i = 0; i < allocated.length; i += 1) {
      const exact = items[i] ?? ZERO;
      const cur = allocated[i] ?? ZERO;
      const gap = direction > 0 ? subDecimal(exact, cur) : subDecimal(cur, exact);
      if (bestGap === null || compareDecimal(gap, bestGap) > 0) {
        bestGap = gap;
        bestIndex = i;
      }
    }
    const existing = allocated[bestIndex] ?? ZERO;
    allocated[bestIndex] = mustRound(addDecimal(existing, signedStep), scale);
    currentSum = mustRound(addDecimal(currentSum, signedStep), scale);
    residual = subDecimal(roundedTarget, currentSum);
  }
  return allocated;
}

function getSetting(db: DatabaseSync, key: string): string | null {
  const row = db.prepare("SELECT value FROM setting WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

function setSettingRaw(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT INTO setting (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    key,
    value,
  );
}

function readDisplayCurrency(db: DatabaseSync): SupportedDisplayCurrency {
  return toSupportedCurrency(getSetting(db, SETTING_DISPLAY_CURRENCY));
}

function readDailySnapshotTime(db: DatabaseSync, fallback: string): string {
  const saved = getSetting(db, SETTING_SNAPSHOT_TIME);
  if (saved && /^([01]\d|2[0-3]):[0-5]\d$/.test(saved)) return saved;
  return fallback;
}

/** Collects dates that have at least one actual position snapshot capture (ok/partial). */
export function collectCaptureDates(db: DatabaseSync, timeZone: string): string[] {
  const dates = new Set<string>();
  const capRows = db.prepare("SELECT DISTINCT slot, as_of FROM capture WHERE status IN ('ok', 'partial')").all() as Array<{
    slot: string | null;
    as_of: string;
  }>;
  for (const row of capRows) {
    if (row.slot && /^\d{4}-\d{2}-\d{2}$/.test(row.slot)) {
      dates.add(row.slot);
    } else if (row.as_of) {
      dates.add(ledgerInstantToLocalDate(mustInstant(row.as_of), timeZone));
    }
  }
  return Array.from(dates).sort();
}

/** Collects all meaningful historical dates in local timezone (slots + manual/unslotted captures + price points). */
export function collectAvailableDates(db: DatabaseSync, timeZone: string, maxPriceDate?: string): string[] {
  const dates = new Set<string>();

  const runSlots = db.prepare("SELECT DISTINCT slot FROM run WHERE slot IS NOT NULL").all() as Array<{ slot: string }>;
  for (const row of runSlots) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(row.slot)) dates.add(row.slot);
  }

  const capRows = db.prepare("SELECT DISTINCT slot, as_of FROM capture").all() as Array<{
    slot: string | null;
    as_of: string;
  }>;
  for (const row of capRows) {
    if (row.slot && /^\d{4}-\d{2}-\d{2}$/.test(row.slot)) {
      dates.add(row.slot);
    } else if (row.as_of) {
      dates.add(ledgerInstantToLocalDate(mustInstant(row.as_of), timeZone));
    }
  }

  const priceRows = db.prepare("SELECT DISTINCT as_of FROM price_point").all() as Array<{ as_of: string }>;
  for (const row of priceRows) {
    if (row.as_of) {
      const localDate = ledgerInstantToLocalDate(mustInstant(row.as_of), timeZone);
      // Do not introduce isolated future calendar dates solely from quote timestamps ahead of local wall clock
      if (!maxPriceDate || localDate <= maxPriceDate) {
        dates.add(localDate);
      }
    }
  }

  return Array.from(dates).sort();
}

/**
 * Resolves the ViewKey cutoff for a local calendar date `date` in `timeZone`.
 * Honors the configured daily snapshot time while also covering captures/prices explicitly recorded
 * on that local calendar date (including manual snapshots or slot-tagged runs) without leaking later dates.
 */
function resolveCutoffForDate(db: DatabaseSync, date: string, timeZone: string, snapshotTime: string): Instant {
  const scheduled = localDateTimeToInstant(date, snapshotTime, timeZone, 59, 999);
  const startOfLocalDay = localDateTimeToInstant(date, "00:00", timeZone, 0, 0);
  const endOfLocalDay = localDateTimeToInstant(date, "23:59", timeZone, 59, 999);

  let latestMs = Date.parse(scheduled);

  const slotCapture = db.prepare("SELECT MAX(as_of) AS max_as_of FROM capture WHERE slot = ?").get(date) as
    | { max_as_of: string | null }
    | undefined;
  if (slotCapture?.max_as_of) {
    const ms = Date.parse(slotCapture.max_as_of);
    if (!Number.isNaN(ms) && ms > latestMs && ms <= Date.parse(endOfLocalDay)) latestMs = ms;
  }

  const sameDayCapture = db
    .prepare("SELECT MAX(as_of) AS max_as_of FROM capture WHERE as_of >= ? AND as_of <= ?")
    .get(startOfLocalDay, endOfLocalDay) as { max_as_of: string | null } | undefined;
  if (sameDayCapture?.max_as_of) {
    const ms = Date.parse(sameDayCapture.max_as_of);
    if (!Number.isNaN(ms) && ms > latestMs) latestMs = ms;
  }

  const sameDayCapturedAccount = db
    .prepare(
      `SELECT MAX(a.created_at) AS max_created_at
       FROM account a
       JOIN capture c ON c.account_id = a.id
       WHERE c.as_of >= ? AND c.as_of <= ? AND a.created_at <= ?`,
    )
    .get(startOfLocalDay, endOfLocalDay, endOfLocalDay) as { max_created_at: string | null } | undefined;
  if (sameDayCapturedAccount?.max_created_at) {
    const ms = Date.parse(sameDayCapturedAccount.max_created_at);
    if (!Number.isNaN(ms) && ms > latestMs) latestMs = ms;
  }

  const sameDayPrice = db
    .prepare("SELECT MAX(as_of) AS max_as_of FROM price_point WHERE as_of >= ? AND as_of <= ?")
    .get(startOfLocalDay, endOfLocalDay) as { max_as_of: string | null } | undefined;
  if (sameDayPrice?.max_as_of) {
    const ms = Date.parse(sameDayPrice.max_as_of);
    if (!Number.isNaN(ms) && ms > latestMs) latestMs = ms;
  }

  return instantFromDate(new Date(latestMs));
}

function buildViewPolicy(
  db: DatabaseSync,
  displayCurrency: SupportedDisplayCurrency,
  timeZone: string,
  knownAt: Instant | null,
  hiddenOverride?: ViewPolicy["hidden"],
): ViewPolicy {
  return {
    staleRule: "market-calendar",
    manualMaxAgeDays: 7,
    captureMaxAgeHours: 36,
    hidden: hiddenOverride ?? resolveHiddenAccountsAt(db, knownAt),
    display: mustCcy(displayCurrency),
    dayTz: timeZone,
  };
}

function findMaxIngestedAt(db: DatabaseSync): Instant | null {
  const row = db
    .prepare(
      `SELECT MAX(ts) AS ts FROM (
        SELECT MAX(recorded_at) AS ts FROM capture
        UNION ALL SELECT MAX(recorded_at) FROM price_point
        UNION ALL SELECT MAX(recorded_at) FROM corporate_action
        UNION ALL SELECT MAX(recorded_at) FROM alias_binding
        UNION ALL SELECT MAX(recorded_at) FROM account_flag
        UNION ALL SELECT MAX(created_at) FROM account
        UNION ALL SELECT MAX(started_at) FROM run
        UNION ALL SELECT MAX(ended_at) FROM run
        UNION ALL SELECT MAX(recorded_at) FROM price_fetch
        UNION ALL SELECT MAX(recorded_at) FROM account_label_history
        UNION ALL SELECT MAX(recorded_at) FROM instrument_name_history
      )`,
    )
    .get() as { ts: string | null } | undefined;
  return row?.ts ? mustInstant(row.ts) : null;
}

function detectCurrentlyHeldMarkets(db: DatabaseSync, timeZone: string, now: Instant): string[] {
  const accountCount = Number((db.prepare("SELECT COUNT(*) AS c FROM account").get() as { c: number } | undefined)?.c ?? 0);
  if (accountCount === 0) return [];

  const todayLocalDate = ledgerInstantToLocalDate(now, timeZone);
  const dates = collectAvailableDates(db, timeZone, todayLocalDate);
  const latestDate = dates[dates.length - 1];
  if (!latestDate) return [];

  const snapshotTime = readDailySnapshotTime(db, "21:00");
  const cutoff = resolveCutoffForDate(db, latestDate, timeZone, snapshotTime);
  const view = holdingsAt(db, {
    cutoff,
    knownAt: null,
    mode: "day",
    policy: buildViewPolicy(db, "USD", timeZone, null),
  });

  const markets = new Set<string>();
  for (const holding of view.holdings) {
    if (holding.instrumentClass === "cash") continue;
    if (compareDecimal(holding.qty, ZERO) <= 0) continue;
    if (holding.market) markets.add(holding.market);
  }
  return Array.from(markets).sort();
}

function nearestTradingDay(market: ExchangeMarket, refDate: string): string {
  for (let offset = 0; offset < 10; offset += 1) {
    const candidate = addDaysCalendar(refDate, -offset);
    if (isMarketTradingDay(market, candidate)) return candidate;
  }
  return refDate;
}

function nextMarketOpenAfter(market: ExchangeMarket, afterInstant: Instant): Instant | null {
  const afterMs = Date.parse(afterInstant);
  const marketTz = getMarketTimeZone(market);
  const startDate = ledgerInstantToLocalDate(afterInstant, marketTz);
  for (let offset = 0; offset <= 10; offset += 1) {
    const candidate = addDaysCalendar(startDate, offset);
    if (!isMarketTradingDay(market, candidate)) continue;
    const bounds = getTradingSessionBounds(market, candidate);
    if (Date.parse(bounds.openAt) > afterMs) return bounds.openAt;
  }
  return null;
}

/** §8-J + 03-spec-v1.md §177: Recommend local daily snapshot time from currently held markets using the ledger trading calendar. */
export function recommendSnapshotSchedule(
  db: DatabaseSync,
  timeZone: string,
  refDate?: string,
  now: Instant = nowInstant(),
): {
  readonly recommendedTime: string;
  readonly reason: string;
  readonly detectedMarketsLabel: string;
  readonly markets: readonly string[];
} {
  const markets = detectCurrentlyHeldMarkets(db, timeZone, now);
  const todayLocalDate = ledgerInstantToLocalDate(now, timeZone);
  const effectiveRefDate = refDate ?? collectAvailableDates(db, timeZone, todayLocalDate).at(-1) ?? todayLocalDate;

  if (markets.length === 0) {
    return {
      recommendedTime: "21:00",
      reason: "暂无持仓，默认 21:00",
      detectedMarketsLabel: "暂无持仓市场",
      markets: [],
    };
  }

  const labelList = markets.map((m) => MARKET_LABELS[m] ?? m);
  const detectedMarketsLabel = labelList.join("、");

  const heldExchangeMarkets = EXCHANGE_MARKETS.filter((m) => markets.includes(m));
  if (heldExchangeMarkets.length === 0) {
    return {
      recommendedTime: "21:00",
      reason: `${detectedMarketsLabel}全天交易，默认 21:00`,
      detectedMarketsLabel,
      markets,
    };
  }

  const firstMarket = heldExchangeMarkets[0];
  if (!firstMarket) {
    return {
      recommendedTime: "21:00",
      reason: "默认 21:00",
      detectedMarketsLabel,
      markets,
    };
  }
  let latestMarket: ExchangeMarket = firstMarket;
  let latestRelCloseMs = -1;
  let latestCloseInstant: Instant | null = null;

  for (const market of heldExchangeMarkets) {
    const tradingDay = nearestTradingDay(market, effectiveRefDate);
    const bounds = getTradingSessionBounds(market, tradingDay);
    const dayAnchorMs = Date.parse(`${tradingDay}T00:00:00.000Z`);
    const relativeCloseMs = Date.parse(bounds.closeAt) - dayAnchorMs;
    if (relativeCloseMs > latestRelCloseMs) {
      latestRelCloseMs = relativeCloseMs;
      latestMarket = market;
      latestCloseInstant = bounds.closeAt;
    }
  }

  const closeAt = latestCloseInstant ?? getTradingSessionBounds(latestMarket, effectiveRefDate).closeAt;
  const localClose = instantToLocalHHMM(closeAt, timeZone, 0);
  const localCloseHour = Number(localClose.split(":")[0] ?? "0");
  const latestLabel = MARKET_LABELS[latestMarket] ?? latestMarket;
  const marketTz = getMarketTimeZone(latestMarket);
  const closeInMarketTz = instantToLocalHHMM(closeAt, marketTz, 0);

  // Per docs/product/03-spec-v1.md line 177: when latest close falls in local overnight sleep hours (00:00–06:59)
  // and the earliest next market open is after 07:00 (e.g. Asia/Shanghai with US close at 04:00/05:00 and HK/CN open at 09:30),
  // recommend 07:00 to fit the user's morning routine while staying ahead of the next trading session.
  if (localCloseHour >= 0 && localCloseHour < 7) {
    const localCloseDate = ledgerInstantToLocalDate(closeAt, timeZone);
    const morningSevenMs = Date.parse(localDateTimeToInstant(localCloseDate, "07:00", timeZone, 0, 0));
    let earliestNextOpenMs: number | null = null;
    for (const market of heldExchangeMarkets) {
      const nextOpen = nextMarketOpenAfter(market, closeAt);
      if (nextOpen) {
        const ms = Date.parse(nextOpen);
        if (earliestNextOpenMs === null || ms < earliestNextOpenMs) earliestNextOpenMs = ms;
      }
    }
    if (earliestNextOpenMs === null || earliestNextOpenMs > morningSevenMs) {
      return {
        recommendedTime: "07:00",
        reason: `${latestLabel}凌晨 ${localClose} 收盘（当地 ${closeInMarketTz}），改为早上 07:00`,
        detectedMarketsLabel,
        markets,
      };
    }
  }

  const recommendedTime = instantToLocalHHMM(closeAt, timeZone, 30);
  return {
    recommendedTime,
    reason: `${latestLabel} ${localClose} 收盘（当地 ${closeInMarketTz}），收盘后 30 分钟记录`,
    detectedMarketsLabel,
    markets,
  };
}

function connectorLabel(connectorId: number | null, fallbackName?: string | null): string {
  if (connectorId === null) return "手动记账";
  if (connectorId === DEMO_CONNECTOR_BROKER) return "演示券商数据";
  if (connectorId === DEMO_CONNECTOR_EXCHANGE) return "演示数字资产数据";
  if (connectorId === DEMO_CONNECTOR_MARKET) return "演示行情数据";
  const clean = fallbackName?.trim();
  return clean || "已连接来源";
}

function translateGap(
  gap: Gap,
  accountLabels: ReadonlyMap<number, string>,
  instNames: ReadonlyMap<number, string>,
  timeZone: string,
): GapView {
  const accName = (id: number) => accountLabels.get(id) ?? `账户 #${id}`;
  const instName = (id: number | null) => (id !== null ? (instNames.get(id) ?? "相关标的") : "部分标的");

  switch (gap.kind) {
    case "missing-price":
      return {
        id: `gap-missing-price-${gap.accountId}-${gap.instrumentId}-${gap.lineNo}`,
        severity: "error",
        tag: "缺少行情",
        title: `${instName(gap.instrumentId)} 无报价`,
        reason: `${accName(gap.accountId)} · 未计入总额`,
        suggestion: "稍后刷新",
      };
    case "stale-price":
      return {
        id: `gap-stale-price-${gap.instrumentId}`,
        severity: "warning",
        tag: "行情偏旧",
        title: `${instName(gap.instrumentId)} 报价偏旧`,
        reason: `最新报价 ${formatLocalDateTime(gap.lastAsOf, timeZone)}`,
        suggestion: "同步一次",
      };
    case "missing-fx":
      return {
        id: `gap-missing-fx-${gap.currency}-${gap.reason}`,
        severity: "error",
        tag: "缺少汇率",
        title: `缺少 ${gap.currency} 汇率`,
        reason: "当日无法折算",
        suggestion: "先用美元查看",
      };
    case "source-failed":
      return {
        id: `gap-source-failed-${gap.accountId}-${gap.captureId}`,
        severity: "error",
        tag: "同步失败",
        title: `${accName(gap.accountId)} 同步失败`,
        reason: gap.carriedForwardCaptureId !== null ? "沿用上次记录" : "无历史记录，总额不完整",
        suggestion: "到同步页查看",
      };
    case "source-partial":
      return {
        id: `gap-source-partial-${gap.accountId}-${gap.captureId}-${gap.bucket}`,
        severity: "warning",
        tag: "部分同步",
        title: `${accName(gap.accountId)} 部分同步`,
        reason: "缺失部分沿用上次记录",
        suggestion: "稍后再同步",
      };
    case "never-captured":
      return {
        id: `gap-never-captured-${gap.accountId}`,
        severity: "info",
        tag: "尚未同步",
        title: `${accName(gap.accountId)} 尚未同步`,
        reason: "还没有持仓记录",
        suggestion: "同步或补录",
      };
    case "capture-old":
      return {
        id: `gap-capture-old-${gap.accountId}-${gap.captureId}`,
        severity: "warning",
        tag: "持仓偏旧",
        title: `${accName(gap.accountId)} 持仓偏旧`,
        reason: `最近记录 ${formatLocalDateTime(gap.lastAsOf, timeZone)}`,
        suggestion: "更新或补录",
      };
    case "source-old":
      return {
        id: `gap-source-old-${gap.accountId}-${gap.captureId}-${gap.lineNo}`,
        severity: "warning",
        tag: "数据源偏旧",
        title: `${accName(gap.accountId)} · ${instName(gap.instrumentId)} 估值偏旧`,
        reason: `估值时间 ${formatLocalDateTime(gap.sourceAsOf ?? gap.captureAsOf, timeZone)}`,
        suggestion: "稍后再同步",
      };
    case "missed-slot":
      return {
        id: `gap-missed-slot-${gap.accountId}-${gap.slot}`,
        severity: "warning",
        tag: "当日漏跑",
        title: `${accName(gap.accountId)} ${gap.slot} 未同步`,
        reason: "沿用上次记录",
        suggestion: "手动同步",
      };
    case "unbound-alias":
      return {
        id: `gap-unbound-alias-${gap.accountId}-${gap.aliasId}`,
        severity: "warning",
        tag: "待识别标的",
        title: `${accName(gap.accountId)} 有未识别标的`,
        reason: "未计入总额",
        suggestion: "补充名称与归类",
      };
    case "price-fetch-failed":
      return {
        id: `gap-price-fetch-${gap.instrumentId}-${gap.priceFetchId}`,
        severity: "warning",
        tag: "行情拉取失败",
        title: `${instName(gap.instrumentId)} 行情更新失败`,
        reason: `${formatLocalDateTime(gap.at, timeZone)} · 保留旧报价`,
        suggestion: "稍后重试",
      };
    case "suspected-corporate-action":
      return {
        id: `gap-suspected-ca-${gap.instrumentId}`,
        severity: "warning",
        tag: "疑似拆合股",
        title: `${instName(gap.instrumentId)} 价格 ${gap.suspectedRatio[0]}:${gap.suspectedRatio[1]} 跳变`,
        reason: "可能拆股或合股",
        suggestion: "核对公告",
      };
  }
}

function summarizeMissingFxReasons(reasons: ReadonlySet<string>): string {
  const hasPos = reasons.has("position-to-usd");
  const hasCash = reasons.has("cash-to-usd");
  const hasDisplay = reasons.has("usd-to-display");
  if (hasPos && hasCash) return "当日持仓与现金无法折算";
  if (hasPos) return "当日持仓无法折算";
  if (hasCash) return "当日现金无法折算";
  if (hasDisplay) return "无法折算为当前显示币种";
  return "当日无法折算";
}

function translateGapsWithDeduplication(
  gaps: readonly Gap[],
  accountLabels: ReadonlyMap<number, string>,
  instNames: ReadonlyMap<number, string>,
  timeZone: string,
): GapView[] {
  const missingFxReasonsByCcy = new Map<string, Set<string>>();
  for (const gap of gaps) {
    if (gap.kind !== "missing-fx") continue;
    let set = missingFxReasonsByCcy.get(gap.currency);
    if (!set) {
      set = new Set<string>();
      missingFxReasonsByCcy.set(gap.currency, set);
    }
    set.add(gap.reason);
  }

  const emittedMissingFx = new Set<string>();
  const views: GapView[] = [];
  for (const gap of gaps) {
    if (gap.kind === "missing-fx") {
      if (emittedMissingFx.has(gap.currency)) continue;
      emittedMissingFx.add(gap.currency);
      const reasons = missingFxReasonsByCcy.get(gap.currency) ?? new Set([gap.reason]);
      views.push({
        id: `gap-missing-fx-${gap.currency}`,
        severity: "error",
        tag: "缺少汇率",
        title: `缺少 ${gap.currency} 汇率`,
        reason: summarizeMissingFxReasons(reasons),
        suggestion: "先用美元查看",
      });
      continue;
    }
    views.push(translateGap(gap, accountLabels, instNames, timeZone));
  }
  return views;
}

type AccountMeta = {
  readonly id: number;
  readonly label: string;
  readonly sourceKind: "connector" | "manual";
  readonly connectorId: number | null;
  readonly institution: string | null;
};

type InstrumentMeta = {
  readonly id: number;
  readonly name: string;
  readonly symbol: string;
  readonly market: string;
  readonly instrumentClass: string;
  readonly currency: string;
};

type CaptureMeta = {
  readonly id: number;
  readonly accountId: number;
  readonly originKind: "run" | "import" | "correction";
  readonly runId: number | null;
  readonly draftId: string | null;
  readonly asOf: string;
  readonly recordedAt: string;
  readonly status: "ok" | "partial" | "failed";
};

type OverviewMetadata = {
  readonly accounts: Map<number, AccountMeta>;
  readonly accountLabels: Map<number, string>;
  readonly instruments: Map<number, InstrumentMeta>;
  readonly instrumentNames: Map<number, string>;
};

function loadOverviewMetadata(db: DatabaseSync): OverviewMetadata {
  const accountRows = db
    .prepare("SELECT id, label, source_kind AS sourceKind, connector_id AS connectorId, institution FROM account ORDER BY id ASC")
    .all() as AccountMeta[];
  const accounts = new Map<number, AccountMeta>();
  const accountLabels = new Map<number, string>();
  for (const row of accountRows) {
    accounts.set(row.id, row);
    accountLabels.set(row.id, row.label);
  }

  const instRows = db
    .prepare("SELECT id, name, symbol, market, class AS instrumentClass, currency FROM instrument ORDER BY id ASC")
    .all() as InstrumentMeta[];
  const instruments = new Map<number, InstrumentMeta>();
  const instrumentNames = new Map<number, string>();
  for (const row of instRows) {
    instruments.set(row.id, row);
    instrumentNames.set(row.id, `${row.name} (${row.symbol})`);
  }

  return { accounts, accountLabels, instruments, instrumentNames };
}

function loadCapturesByIds(db: DatabaseSync, captureIds: readonly number[]): Map<number, CaptureMeta> {
  const captures = new Map<number, CaptureMeta>();
  const uniqueIds = Array.from(new Set(captureIds));
  if (uniqueIds.length === 0) return captures;
  const placeholders = uniqueIds.map(() => "?").join(", ");
  const capRows = db
    .prepare(
      `SELECT id, account_id AS accountId, origin_kind AS originKind, run_id AS runId, draft_id AS draftId, as_of AS asOf, recorded_at AS recordedAt, status FROM capture WHERE id IN (${placeholders})`,
    )
    .all(...uniqueIds) as CaptureMeta[];
  for (const row of capRows) captures.set(row.id, row);
  return captures;
}

type ReaderQueryCache = {
  revision: string | null;
  metadata: OverviewMetadata | null;
  displayCurrency: SupportedDisplayCurrency | null;
  snapshotTimeByTz: Map<string, string>;
  availableDatesByTz: Map<string, string[]>;
  captureDatesByTz: Map<string, string[]>;
  cutoffByKey: Map<string, Instant>;
  hiddenByTag: Map<string, ViewPolicy["hidden"]>;
  holdingsByKey: Map<string, HoldingsView>;
  diffByKey: Map<string, HoldingsDiff>;
  overviewByKey: Map<string, PortfolioOverviewResult>;
  maxIngestedAtLoaded: boolean;
  maxIngestedAt: Instant | null;
};

function createReaderQueryCache(): ReaderQueryCache {
  return {
    revision: null,
    metadata: null,
    displayCurrency: null,
    snapshotTimeByTz: new Map(),
    availableDatesByTz: new Map(),
    captureDatesByTz: new Map(),
    cutoffByKey: new Map(),
    hiddenByTag: new Map(),
    holdingsByKey: new Map(),
    diffByKey: new Map(),
    overviewByKey: new Map(),
    maxIngestedAtLoaded: false,
    maxIngestedAt: null,
  };
}

function readDbRevision(db: DatabaseSync): string {
  const verRow = db.prepare("PRAGMA data_version").get() as { data_version?: number } | undefined;
  const chgRow = db.prepare("SELECT total_changes() AS c").get() as { c?: number } | undefined;
  return `${verRow?.data_version ?? 0}:${chgRow?.c ?? 0}`;
}

function syncCacheRevision(db: DatabaseSync, cache: ReaderQueryCache): void {
  const rev = readDbRevision(db);
  if (cache.revision !== rev) {
    cache.revision = rev;
    cache.metadata = null;
    cache.displayCurrency = null;
    cache.snapshotTimeByTz.clear();
    cache.availableDatesByTz.clear();
    cache.captureDatesByTz.clear();
    cache.cutoffByKey.clear();
    cache.hiddenByTag.clear();
    cache.holdingsByKey.clear();
    cache.diffByKey.clear();
    cache.overviewByKey.clear();
    cache.maxIngestedAtLoaded = false;
    cache.maxIngestedAt = null;
  }
}

function getCachedMetadata(db: DatabaseSync, cache?: ReaderQueryCache): OverviewMetadata {
  if (!cache) return loadOverviewMetadata(db);
  if (!cache.metadata) cache.metadata = loadOverviewMetadata(db);
  return cache.metadata;
}

function getCachedDisplayCurrency(db: DatabaseSync, cache?: ReaderQueryCache): SupportedDisplayCurrency {
  if (!cache) return readDisplayCurrency(db);
  if (!cache.displayCurrency) cache.displayCurrency = readDisplayCurrency(db);
  return cache.displayCurrency;
}

function resolveEffectiveSnapshotTime(db: DatabaseSync, timeZone: string, now: Instant): string {
  const saved = getSetting(db, SETTING_SNAPSHOT_TIME);
  if (saved && /^([01]\d|2[0-3]):[0-5]\d$/.test(saved)) return saved;
  return recommendSnapshotSchedule(db, timeZone, undefined, now).recommendedTime;
}

function getCachedSnapshotTime(db: DatabaseSync, timeZone: string, now: Instant, cache?: ReaderQueryCache): string {
  if (!cache) return resolveEffectiveSnapshotTime(db, timeZone, now);
  let snapshotTime = cache.snapshotTimeByTz.get(timeZone);
  if (!snapshotTime) {
    snapshotTime = resolveEffectiveSnapshotTime(db, timeZone, now);
    cache.snapshotTimeByTz.set(timeZone, snapshotTime);
  }
  return snapshotTime;
}

function getCachedAvailableDates(db: DatabaseSync, timeZone: string, cache?: ReaderQueryCache, maxPriceDate?: string): string[] {
  const key = maxPriceDate ? `${timeZone}|${maxPriceDate}` : timeZone;
  if (!cache) return collectAvailableDates(db, timeZone, maxPriceDate);
  let dates = cache.availableDatesByTz.get(key);
  if (!dates) {
    dates = collectAvailableDates(db, timeZone, maxPriceDate);
    cache.availableDatesByTz.set(key, dates);
  }
  return dates;
}

function getCachedCaptureDates(db: DatabaseSync, timeZone: string, cache?: ReaderQueryCache): string[] {
  if (!cache) return collectCaptureDates(db, timeZone);
  let dates = cache.captureDatesByTz.get(timeZone);
  if (!dates) {
    dates = collectCaptureDates(db, timeZone);
    cache.captureDatesByTz.set(timeZone, dates);
  }
  return dates;
}

function getCachedCutoffForDate(
  db: DatabaseSync,
  date: string,
  timeZone: string,
  snapshotTime: string,
  cache?: ReaderQueryCache,
): Instant {
  if (!cache) return resolveCutoffForDate(db, date, timeZone, snapshotTime);
  const key = `${date}|${timeZone}|${snapshotTime}`;
  let cutoff = cache.cutoffByKey.get(key);
  if (!cutoff) {
    cutoff = resolveCutoffForDate(db, date, timeZone, snapshotTime);
    cache.cutoffByKey.set(key, cutoff);
  }
  return cutoff;
}

function getCachedMaxIngestedAt(db: DatabaseSync, cache?: ReaderQueryCache): Instant | null {
  if (!cache) return findMaxIngestedAt(db);
  if (!cache.maxIngestedAtLoaded) {
    cache.maxIngestedAt = findMaxIngestedAt(db);
    cache.maxIngestedAtLoaded = true;
  }
  return cache.maxIngestedAt;
}

type ResolvedQueryKnownAt = {
  readonly knownAt: Instant | null;
  readonly cacheTag: string;
  readonly displayRecordedAt: Instant;
};

/**
 * Important I2: For default latest views (no explicit historical knownAt), avoid embedding millisecond-varying
 * wall-clock `now` into the cache key. Within the same DB revision (`PRAGMA data_version` + `total_changes()`),
 * any `now >= max(ingested_at)` reads the exact same snapshot; only distinguish by exact knownAt when an explicit
 * historical knownAt < max(ingested_at) is requested or future-dated ingested rows exist beyond `now`.
 */
function resolveQueryKnownAt(
  db: DatabaseSync,
  now: Instant,
  cache?: ReaderQueryCache,
  explicitKnownAt?: Instant | null,
): ResolvedQueryKnownAt {
  const maxIngestedAt = getCachedMaxIngestedAt(db, cache);
  if (explicitKnownAt !== undefined && explicitKnownAt !== null) {
    if (maxIngestedAt === null || explicitKnownAt >= maxIngestedAt) {
      return { knownAt: null, cacheTag: "latest", displayRecordedAt: maxIngestedAt ?? explicitKnownAt };
    }
    return { knownAt: explicitKnownAt, cacheTag: explicitKnownAt, displayRecordedAt: explicitKnownAt };
  }
  if (maxIngestedAt === null || now >= maxIngestedAt) {
    return { knownAt: null, cacheTag: "latest", displayRecordedAt: maxIngestedAt ?? now };
  }
  return { knownAt: maxIngestedAt, cacheTag: maxIngestedAt, displayRecordedAt: maxIngestedAt };
}

function getCachedHiddenAccounts(
  db: DatabaseSync,
  knownAt: Instant | null,
  cacheTag: string,
  cache?: ReaderQueryCache,
): ViewPolicy["hidden"] {
  if (!cache) return resolveHiddenAccountsAt(db, knownAt);
  let hidden = cache.hiddenByTag.get(cacheTag);
  if (!hidden) {
    hidden = resolveHiddenAccountsAt(db, knownAt);
    cache.hiddenByTag.set(cacheTag, hidden);
  }
  return hidden;
}

function getCachedHoldingsAt(db: DatabaseSync, key: ViewKey, cacheTag: string, cache?: ReaderQueryCache): HoldingsView {
  if (!cache) return holdingsAt(db, key);
  const cacheKey = `${cache.revision ?? ""}|${key.cutoff}|${cacheTag}|${key.mode}|${String(key.policy.display)}|${key.policy.dayTz}`;
  const hit = cache.holdingsByKey.get(cacheKey);
  if (hit) {
    // Refresh LRU order.
    cache.holdingsByKey.delete(cacheKey);
    cache.holdingsByKey.set(cacheKey, hit);
    return hit;
  }
  const view = holdingsAt(db, key);
  if (cache.holdingsByKey.size >= 64) {
    const oldest = cache.holdingsByKey.keys().next().value;
    if (oldest !== undefined) cache.holdingsByKey.delete(oldest);
  }
  cache.holdingsByKey.set(cacheKey, view);
  return view;
}

function getCachedDiffHoldings(
  prevView: HoldingsView,
  currView: HoldingsView,
  cacheTag: string,
  requestedCurrency: SupportedDisplayCurrency,
  timeZone: string,
  cache?: ReaderQueryCache,
): HoldingsDiff {
  if (!cache) return diffHoldings(prevView, currView, { displayScale: currencyScale(requestedCurrency) });
  const cacheKey = `${cache.revision ?? ""}|${prevView.key.cutoff}|${currView.key.cutoff}|${cacheTag}|${requestedCurrency}|${timeZone}`;
  const hit = cache.diffByKey.get(cacheKey);
  if (hit) {
    cache.diffByKey.delete(cacheKey);
    cache.diffByKey.set(cacheKey, hit);
    return hit;
  }
  const diff = diffHoldings(prevView, currView, { displayScale: currencyScale(requestedCurrency) });
  if (cache.diffByKey.size >= 32) {
    const oldest = cache.diffByKey.keys().next().value;
    if (oldest !== undefined) cache.diffByKey.delete(oldest);
  }
  cache.diffByKey.set(cacheKey, diff);
  return diff;
}

function accountKindLabel(meta: AccountMeta | undefined): string {
  if (!meta) return "账户";
  if (meta.sourceKind === "manual") return "手动记账";
  if (meta.connectorId === DEMO_CONNECTOR_EXCHANGE) return "数字资产平台";
  return "券商账户";
}

function formatFxLabel(
  holdingCurrency: string,
  line: PositionValuation,
  displayCurrency: SupportedDisplayCurrency,
  displayFx: HoldingsView["total"]["displayFx"],
  timeZone: string,
): string {
  const parts: string[] = [];
  if (line.valuation.kind !== "unpriced" && line.valuation.fx !== "base" && holdingCurrency !== "USD") {
    const rate = mustRound(line.valuation.fx.price.amount, 5);
    parts.push(`1 ${holdingCurrency} = ${String(rate)} USD（${formatLocalDateTime(line.valuation.fx.asOf, timeZone)}）`);
  }
  if (displayCurrency !== "USD" && displayFx && displayFx !== "base") {
    const perUsd = mustDiv(ONE, displayFx.price.amount, 4);
    parts.push(`1 USD = ${String(perUsd)} ${displayCurrency}（${formatLocalDateTime(displayFx.asOf, timeZone)}）`);
  }
  return parts.length > 0 ? parts.join("；") : "基准美元，无需换算";
}

function buildAccountLineageEntry(
  line: PositionValuation,
  holdingCurrency: string,
  displayCurrency: SupportedDisplayCurrency,
  displayFx: HoldingsView["total"]["displayFx"],
  accounts: ReadonlyMap<number, AccountMeta>,
  captures: ReadonlyMap<number, CaptureMeta>,
  timeZone: string,
): LineageAccountEntry {
  const accMeta = accounts.get(line.accountId);
  const accName = accMeta?.label ?? `账户 #${line.accountId}`;
  const cap = captures.get(line.captureId);
  const snapshotRef =
    cap?.originKind === "run" && cap.runId !== null
      ? `快照 #${line.captureId}（第 ${cap.runId} 次同步）`
      : cap?.originKind === "import"
        ? `补录快照 #${line.captureId}`
        : cap?.originKind === "correction"
          ? `更正快照 #${line.captureId}`
          : `快照 #${line.captureId}`;
  const srcLabel = connectorLabel(accMeta?.connectorId ?? null, accMeta?.institution);
  const recordedTime = formatLocalDateTime(line.captureRecordedAt, timeZone);

  const hasSplit = line.corporateActionAdjustments.length > 0;
  const splitNote = hasSplit
    ? line.corporateActionAdjustments
        .map(
          (a) =>
            `${a.effectiveDate} 按 ${a.ratioNum}:${a.ratioDen} 拆股调整（券商原始 ${formatQty(line.rawQty)} → 调整后 ${formatQty(line.qty)}）`,
        )
        .join("；")
    : null;

  let rawUnitPriceLabel: string | null = null;
  let rawUnitPrice: string | null = null;
  let adjustedUnitPriceLabel: string | null = null;
  let adjustedUnitPrice: string | null = null;
  let pricingLabel: string;
  let actualDataTime = formatLocalDateTime(line.sourceAsOf ?? line.captureAsOf, timeZone);

  if (line.valuation.kind === "unpriced" || line.usd === null) {
    pricingLabel =
      line.valuation.kind === "unpriced" && line.valuation.why === "no-fx"
        ? "缺少有效汇率（未计入总资产）"
        : line.valuation.kind === "unpriced" && line.valuation.why === "unbound-alias"
          ? "标的尚未归类（未计入总资产）"
          : "缺少有效价格（未计入总资产）";
  } else if (line.valuation.kind === "quoted") {
    if (line.valuation.price === "cash-par") {
      pricingLabel = "现金按面值 1:1 估值";
      rawUnitPriceLabel = "现金面值";
      rawUnitPrice = formatMoney(ONE, holdingCurrency);
      actualDataTime = formatLocalDateTime(line.captureAsOf, timeZone);
    } else {
      actualDataTime = formatLocalDateTime(line.valuation.price.asOf, timeZone);
      const quoteSrc = connectorLabel(line.valuation.price.connectorId);
      pricingLabel = `行情报价（${quoteSrc}，报价时间 ${actualDataTime}）`;
      if (hasSplit && line.valuation.priceRebasedForCorporateAction) {
        rawUnitPriceLabel = "拆股前行情原价";
        rawUnitPrice = formatMoney(line.valuation.price.price.amount, line.valuation.price.price.currency);
        if (compareDecimal(line.qty, ZERO) > 0) {
          adjustedUnitPriceLabel = "按拆股比例折算后单价";
          adjustedUnitPrice = formatMoney(
            mustDiv(line.valuation.localValue.amount, line.qty, 4),
            line.valuation.localValue.currency,
          );
        }
      } else {
        rawUnitPriceLabel = hasSplit ? "拆股后行情单价" : "行情单价";
        rawUnitPrice = formatMoney(line.valuation.price.price.amount, line.valuation.price.price.currency);
      }
    }
  } else {
    // Reported valuation: explicitly distinguish raw broker unit price vs split-adjusted unit price!
    actualDataTime = formatLocalDateTime(line.valuation.sourceAsOf, timeZone);
    pricingLabel = `沿用券商上报市值（估值时间 ${actualDataTime}）`;
    if (compareDecimal(line.rawQty, ZERO) > 0) {
      rawUnitPriceLabel = "券商原始单价（按原始数量）";
      rawUnitPrice = formatMoney(mustDiv(line.valuation.localValue.amount, line.rawQty, 4), line.valuation.localValue.currency);
    }
    if (hasSplit && compareDecimal(line.qty, ZERO) > 0) {
      adjustedUnitPriceLabel = "拆股折算单价（按拆股后数量）";
      adjustedUnitPrice = formatMoney(mustDiv(line.valuation.localValue.amount, line.qty, 4), line.valuation.localValue.currency);
    }
  }

  const fxLabel = formatFxLabel(holdingCurrency, line, displayCurrency, displayFx, timeZone);
  const valuedDisplay =
    line.usd === null
      ? "暂无估值（未计入总额）"
      : displayCurrency === "USD" || line.display === null
        ? formatMoney(line.usd, "USD")
        : formatMoney(line.display.amount, displayCurrency);

  return {
    accountId: line.accountId,
    accountName: accName,
    snapshotRef,
    sourceLabel: srcLabel,
    recordedTime,
    dataTime: actualDataTime,
    rawQty: formatQty(line.rawQty),
    adjustedQty: formatQty(line.qty),
    splitNote,
    rawUnitPriceLabel,
    rawUnitPrice,
    adjustedUnitPriceLabel,
    adjustedUnitPrice,
    pricingLabel,
    fxLabel,
    valuedDisplay,
    unpriced: line.usd === null,
  };
}

function formatLineValuedDisplay(line: PositionValuation, displayCurrency: SupportedDisplayCurrency): string {
  if (line.usd === null) return "暂无估值（未计入总额）";
  if (displayCurrency === "USD" || line.display === null) return formatMoney(line.usd, "USD");
  return formatMoney(line.display.amount, displayCurrency);
}

function buildMergedAccountLineageEntry(
  accountLines: readonly PositionValuation[],
  holdingCurrency: string,
  displayCurrency: SupportedDisplayCurrency,
  displayFx: HoldingsView["total"]["displayFx"],
  accounts: ReadonlyMap<number, AccountMeta>,
  captures: ReadonlyMap<number, CaptureMeta>,
  timeZone: string,
): LineageAccountEntry {
  const primary = accountLines[0];
  if (!primary) {
    throw new Error("buildMergedAccountLineageEntry requires at least one position line");
  }
  if (accountLines.length === 1) {
    return buildAccountLineageEntry(primary, holdingCurrency, displayCurrency, displayFx, accounts, captures, timeZone);
  }

  const perLineEntries = accountLines.map((line) =>
    buildAccountLineageEntry(line, holdingCurrency, displayCurrency, displayFx, accounts, captures, timeZone),
  );
  const firstEntry = perLineEntries[0];
  if (!firstEntry) {
    return buildAccountLineageEntry(primary, holdingCurrency, displayCurrency, displayFx, accounts, captures, timeZone);
  }
  const pricedLines = accountLines.filter((l) => l.usd !== null);
  const pricedPrimaryIndex = accountLines.findIndex((l) => l.usd !== null);
  const representativeEntry = pricedPrimaryIndex >= 0 ? (perLineEntries[pricedPrimaryIndex] ?? firstEntry) : firstEntry;

  const totalRawQty = sumDecimals(accountLines.map((l) => l.rawQty));
  const totalAdjQty = sumDecimals(accountLines.map((l) => l.qty));
  const unpricedBucketCount = accountLines.length - pricedLines.length;

  const uniqueRefs = Array.from(new Set(perLineEntries.map((e) => e.snapshotRef)));
  const uniqueSplitNotes = Array.from(new Set(perLineEntries.map((e) => e.splitNote).filter((v): v is string => v !== null)));
  const latestRecorded =
    accountLines
      .map((l) => l.captureRecordedAt)
      .sort()
      .at(-1) ?? primary.captureRecordedAt;

  let valuedDisplay: string;
  const pricedUsds = pricedLines.map((l) => l.usd).filter((v): v is NonNullable<typeof v> => v !== null);
  if (pricedUsds.length === 0) {
    valuedDisplay = "暂无估值（未计入总额）";
  } else {
    const usdSum = sumDecimals(pricedUsds);
    const displayVals = pricedLines.map((l) => l.display?.amount).filter((v): v is Decimal => v !== undefined);
    const baseStr =
      displayCurrency === "USD" || displayVals.length !== pricedLines.length
        ? formatMoney(usdSum, "USD")
        : formatMoney(sumDecimals(displayVals), displayCurrency);
    valuedDisplay = unpricedBucketCount > 0 ? `${baseStr}（另有 ${unpricedBucketCount} 个分桶暂无估值）` : baseStr;
  }

  const buckets: LineageBucketEntry[] = accountLines.map((line) => ({
    bucket: line.bucket,
    rawQty: formatQty(line.rawQty),
    adjustedQty: formatQty(line.qty),
    valuedDisplay: formatLineValuedDisplay(line, displayCurrency),
    unpriced: line.usd === null,
  }));

  return {
    accountId: primary.accountId,
    accountName: firstEntry.accountName,
    snapshotRef: uniqueRefs.join("；"),
    sourceLabel: firstEntry.sourceLabel,
    recordedTime: formatLocalDateTime(latestRecorded, timeZone),
    dataTime: representativeEntry.dataTime,
    rawQty: formatQty(totalRawQty),
    adjustedQty: formatQty(totalAdjQty),
    splitNote: uniqueSplitNotes.length > 0 ? uniqueSplitNotes.join("；") : null,
    rawUnitPriceLabel: representativeEntry.rawUnitPriceLabel,
    rawUnitPrice: representativeEntry.rawUnitPrice,
    adjustedUnitPriceLabel: representativeEntry.adjustedUnitPriceLabel,
    adjustedUnitPrice: representativeEntry.adjustedUnitPrice,
    pricingLabel: `${representativeEntry.pricingLabel}（合并 ${accountLines.length} 个持仓分桶）`,
    fxLabel: representativeEntry.fxLabel,
    valuedDisplay,
    unpriced: pricedLines.length === 0,
    buckets,
  };
}

function buildHoldingLineageDetail(
  lineageKey: string,
  kind: "qty" | "value",
  holding: HoldingSummary,
  lines: readonly PositionValuation[],
  displayCurrency: SupportedDisplayCurrency,
  displayFx: HoldingsView["total"]["displayFx"],
  rowValueDisplay: string,
  rowValueUsd: string,
  accounts: ReadonlyMap<number, AccountMeta>,
  captures: ReadonlyMap<number, CaptureMeta>,
  timeZone: string,
): LineageDetail {
  const currency = holding.currency ?? "USD";
  const name = holding.name ?? holding.symbol ?? "未归类标的";
  const symbol = holding.symbol ?? "—";

  // Important I5: Deduplicate by real accountId and merge multiple buckets (e.g. spot + funding) under the same account!
  const linesByAccount = new Map<number, PositionValuation[]>();
  for (const line of lines) {
    let bucketLines = linesByAccount.get(line.accountId);
    if (!bucketLines) {
      bucketLines = [];
      linesByAccount.set(line.accountId, bucketLines);
    }
    bucketLines.push(line);
  }

  const accountEntries: LineageAccountEntry[] = [];
  for (const accountLines of linesByAccount.values()) {
    accountEntries.push(
      buildMergedAccountLineageEntry(accountLines, currency, displayCurrency, displayFx, accounts, captures, timeZone),
    );
  }

  const firstEntry = accountEntries[0];
  const unpricedEntries = accountEntries.filter((e) => e.unpriced);
  const totalRawQty = sumDecimals(lines.map((l) => l.rawQty));
  const totalAdjQty = sumDecimals(lines.map((l) => l.qty));
  const hasAnySplit = lines.some((l) => l.corporateActionAdjustments.length > 0);
  const mergedBucketAccounts = accountEntries.filter((e) => e.buckets && e.buckets.length > 1);

  const breakdown: LineageBreakdownItem[] = [
    { label: "标的名称", value: `${name} (${symbol})` },
    { label: "涉及账户数", value: `${accountEntries.length} 个账户` },
    { label: "券商原始数量合计", value: formatQty(totalRawQty) },
    ...(hasAnySplit ? [{ label: "拆股调整后数量合计", value: formatQty(totalAdjQty) }] : []),
    { label: "已估值金额（基准美元）", value: rowValueUsd },
    { label: `已估值金额（${displayCurrency}）`, value: rowValueDisplay },
  ];

  if (unpricedEntries.length > 0) {
    breakdown.push({
      label: "缺价提醒",
      value: `${unpricedEntries.length} 个账户无估值，未计入`,
    });
  }

  const noteParts: string[] = [];
  if (mergedBucketAccounts.length > 0) {
    noteParts.push("同账户多笔已合并");
  }
  if (hasAnySplit) {
    noteParts.push("已按拆股调整数量");
  }
  if (unpricedEntries.length > 0) {
    noteParts.push("无报价的账户不计为 0");
  }

  const accountSummaryLabel =
    accountEntries.length === 1 ? (firstEntry?.accountName ?? "未知账户") : `${accountEntries.length} 个账户合并`;
  const refSummary =
    accountEntries.length === 1
      ? (firstEntry?.snapshotRef ?? "暂无快照")
      : accountEntries.map((e) => `${e.accountName}：${e.snapshotRef}`).join("；");

  return {
    id: lineageKey,
    title: kind === "qty" ? `${name} · 持仓数量出处` : `${name} · 持仓估值出处`,
    summary:
      kind === "qty"
        ? `当前展示数量 ${formatQty(totalAdjQty)}（涉及 ${accountEntries.length} 个账户）`
        : `当前已估值金额 ${rowValueDisplay}（涉及 ${accountEntries.length} 个账户${unpricedEntries.length > 0 ? `，其中 ${unpricedEntries.length} 个账户暂无估值` : ""}）`,
    refLabel: refSummary,
    sourceLabel: accountEntries.length === 1 ? (firstEntry?.sourceLabel ?? "账户记录") : "多账户汇总",
    accountName: accountSummaryLabel,
    recordedTime: firstEntry?.recordedTime ?? "暂无记录",
    dataTime: firstEntry?.dataTime ?? "暂无记录",
    pricingLabel: accountEntries.length === 1 ? (firstEntry?.pricingLabel ?? "暂无估值") : "见各账户明细",
    fxLabel: firstEntry?.fxLabel ?? null,
    breakdown,
    accounts: accountEntries,
    note: noteParts.length > 0 ? noteParts.join(" ") : null,
  };
}

function computeRowUnitPriceDisplay(
  lines: readonly PositionValuation[],
  holdingCurrency: string,
  timeZone: string,
): { unitPrice: string | null; priceSourceLabel: string; dataTime: string } {
  const pricedLines = lines.filter((l) => l.usd !== null && l.valuation.kind !== "unpriced");
  const firstPriced = pricedLines[0];

  const candidateInstants: string[] = [];
  for (const l of lines) {
    if (l.valuation.kind === "quoted" && l.valuation.price !== "cash-par") {
      candidateInstants.push(l.valuation.price.asOf);
    } else if (l.valuation.kind === "reported") {
      candidateInstants.push(l.valuation.sourceAsOf);
    } else {
      candidateInstants.push(l.sourceAsOf ?? l.captureAsOf);
    }
  }
  const latestInstant = candidateInstants.sort().at(-1) ?? null;
  const formattedTime = latestInstant ? formatLocalDateTime(latestInstant, timeZone) : "暂无记录";

  if (!firstPriced || firstPriced.valuation.kind === "unpriced") {
    const missingFxLine = lines.find((l) => l.valuation.kind === "unpriced" && l.valuation.why === "no-fx");
    if (missingFxLine && missingFxLine.valuation.kind === "unpriced") {
      if (missingFxLine.valuation.localUnitPrice) {
        return {
          unitPrice: formatMoney(missingFxLine.valuation.localUnitPrice.amount, missingFxLine.valuation.localUnitPrice.currency),
          priceSourceLabel: "缺汇率（未折算）",
          dataTime: formattedTime,
        };
      }
      if (missingFxLine.valuation.localValue && compareDecimal(missingFxLine.rawQty, ZERO) > 0) {
        return {
          unitPrice: formatMoney(
            mustDiv(missingFxLine.valuation.localValue.amount, missingFxLine.rawQty, 4),
            missingFxLine.valuation.localValue.currency,
          ),
          priceSourceLabel: "缺汇率（未折算）",
          dataTime: formattedTime,
        };
      }
      return { unitPrice: "缺汇率", priceSourceLabel: "缺少汇率（未折算）", dataTime: formattedTime };
    }
    return { unitPrice: null, priceSourceLabel: "暂无估值", dataTime: formattedTime };
  }
  if (firstPriced.valuation.kind === "quoted") {
    if (firstPriced.valuation.price === "cash-par") {
      return { unitPrice: formatMoney(ONE, holdingCurrency), priceSourceLabel: "现金面值", dataTime: formattedTime };
    }
    const hasSplit = firstPriced.corporateActionAdjustments.length > 0;
    if (hasSplit && firstPriced.valuation.priceRebasedForCorporateAction && compareDecimal(firstPriced.qty, ZERO) > 0) {
      return {
        unitPrice: formatMoney(
          mustDiv(firstPriced.valuation.localValue.amount, firstPriced.qty, 4),
          firstPriced.valuation.localValue.currency,
        ),
        priceSourceLabel: "拆股折算单价",
        dataTime: formattedTime,
      };
    }
    return {
      unitPrice: formatMoney(firstPriced.valuation.price.price.amount, firstPriced.valuation.price.price.currency),
      priceSourceLabel: connectorLabel(firstPriced.valuation.price.connectorId),
      dataTime: formattedTime,
    };
  }
  // Reported valuation: distinguish raw broker price vs split-adjusted price explicitly!
  const hasSplit = firstPriced.corporateActionAdjustments.length > 0;
  if (hasSplit && compareDecimal(firstPriced.qty, ZERO) > 0) {
    return {
      unitPrice: formatMoney(
        mustDiv(firstPriced.valuation.localValue.amount, firstPriced.qty, 4),
        firstPriced.valuation.localValue.currency,
      ),
      priceSourceLabel: "拆股折算单价（按上报市值）",
      dataTime: formattedTime,
    };
  }
  if (compareDecimal(firstPriced.rawQty, ZERO) > 0) {
    return {
      unitPrice: formatMoney(
        mustDiv(firstPriced.valuation.localValue.amount, firstPriced.rawQty, 4),
        firstPriced.valuation.localValue.currency,
      ),
      priceSourceLabel: "券商原始单价",
      dataTime: formattedTime,
    };
  }
  return { unitPrice: null, priceSourceLabel: "券商上报市值", dataTime: formattedTime };
}

function buildEmptyOverview(
  ledgerMode: LedgerMode,
  displayCurrency: SupportedDisplayCurrency,
  groupBy: PortfolioGroupBy,
  timeZone: string,
  now: Instant,
): PortfolioOverviewResult {
  const today = ledgerInstantToLocalDate(now, timeZone);
  const zeroDisplay = formatMoney(ZERO, displayCurrency);
  const zeroUsd = formatMoney(ZERO, "USD");
  return {
    ledgerMode,
    isEmpty: true,
    selectedDate: today,
    prevDate: null,
    availableDates: [],
    displayCurrency,
    supportedCurrencies: SUPPORTED_CURRENCIES,
    groupBy,
    timeZone,
    summary: {
      totalDisplay: zeroDisplay,
      totalDisplayDecimal: "0",
      totalUsd: zeroUsd,
      totalUsdDecimal: "0",
      dailyChangeDisplay: null,
      dailyChangeDisplayDecimal: null,
      dailyChangeCurrency: displayCurrency,
      dailyChangeCurrencyNote: null,
      dailyChangeUsd: null,
      dailyChangePct: null,
      dailyChangeDirection: "flat",
      incomplete: false,
      completenessLabel: "尚未连接任何账户",
      accountCount: 0,
      holdingCount: 0,
      unpricedPositionCount: 0,
      displayFxNote: null,
    },
    gaps: [],
    groups: [],
    dailyChanges: {
      comparisonStatus: "not_applicable",
      comparisonCurrency: displayCurrency,
      comparisonWarning: null,
      prevDate: null,
      currDate: today,
      prevTotalDisplay: null,
      prevTotalDecimal: null,
      currTotalDisplay: zeroDisplay,
      currTotalDecimal: "0",
      rows: [],
      sumDisplay: null,
      sumDisplayDecimal: null,
      totalDeltaDisplay: null,
      totalDeltaDisplayDecimal: null,
      sumMatchesTotal: false,
      usdSumMatchesTotal: false,
      sumUsdDecimal: null,
      totalDeltaUsdDecimal: null,
      verificationBadge: "不适用",
      roundingNote: "至少两天记录后显示",
    },
    accounts: [],
  };
}

function describeChangeItem(
  change: HoldingChange,
  meta: OverviewMetadata,
  comparisonCurrency: SupportedDisplayCurrency,
  prevDate: string,
  currDate: string,
): { title: string; accountLabel: string; detail: string } {
  const accName = (id: number) => meta.accountLabels.get(id) ?? `账户 #${id}`;
  const instName = (id: number | null, fallbackSymbol: string | null) => {
    if (id !== null) {
      const m = meta.instruments.get(id);
      if (m) return `${m.name} (${m.symbol})`;
    }
    return fallbackSymbol ?? "未归类标的";
  };

  switch (change.reason) {
    case "display-fx":
      return {
        title: `${comparisonCurrency} 折算汇率波动`,
        accountLabel: "全部账户",
        detail: `两日折算汇率变化影响（${prevDate} → ${currDate}）`,
      };
    case "rounding-adjustment":
      return {
        title: "显示舍入尾差调整",
        accountLabel: "全部账户",
        detail: "两日展示金额按位数四舍五入产生的尾差",
      };
    case "source-missing":
      return {
        title: `${accName(change.accountId)} 数据源缺失`,
        accountLabel: accName(change.accountId),
        detail: `未能获取到 ${change.lostPositionCount} 笔持仓的新记录`,
      };
    case "visibility-changed":
      return {
        title: `${accName(change.accountId)} ${change.direction === "hidden" ? "已隐藏" : "恢复显示"}`,
        accountLabel: accName(change.accountId),
        detail: change.direction === "hidden" ? "该账户移出当前统计口径" : "该账户重新纳入当前统计口径",
      };
    case "price":
    case "quantity":
    case "mixed":
      return {
        title: instName(change.holding.instrumentId, change.holding.symbol),
        accountLabel: accName(change.holding.accountId),
        detail:
          compareDecimal(change.beforeQty, change.afterQty) !== 0
            ? `数量 ${formatQty(change.beforeQty)} → ${formatQty(change.afterQty)}`
            : change.beforeUnitPrice !== null && change.afterUnitPrice !== null
              ? `单价 ${formatMoney(change.beforeUnitPrice, change.localCurrency)} → ${formatMoney(change.afterUnitPrice, change.localCurrency)}`
              : `${prevDate} → ${currDate} 估值变化`,
      };
    case "opened":
    case "tracking-started":
      return {
        title: instName(change.holding.instrumentId, change.holding.symbol),
        accountLabel: accName(change.holding.accountId),
        detail: `新增数量 ${formatQty(change.afterQty)}`,
      };
    case "closed":
      return {
        title: instName(change.holding.instrumentId, change.holding.symbol),
        accountLabel: accName(change.holding.accountId),
        detail: `原持仓数量 ${formatQty(change.beforeQty)} 已清空`,
      };
    default:
      return {
        title: instName(change.holding.instrumentId, change.holding.symbol),
        accountLabel: accName(change.holding.accountId),
        detail: `${prevDate} → ${currDate} ${REASON_LABELS[change.reason] ?? "状态变化"}`,
      };
  }
}

function hasValidPositionSnapshot(view: HoldingsView): boolean {
  for (const acc of view.accounts) {
    if (acc.status === "ok" || acc.status === "partial" || acc.status === "carried-forward") {
      return true;
    }
  }
  return false;
}

type DraftHoldingRow = {
  readonly groupKey: string;
  readonly groupTitle: string;
  readonly groupSubtitle: string;
  readonly rowId: string;
  readonly holding: HoldingSummary;
  readonly lines: readonly PositionValuation[];
  readonly accountNames: readonly string[];
  readonly accountLabel: string;
  readonly qty: Decimal;
  readonly rawQty: Decimal;
  readonly splitBadge: string | null;
  readonly usdExact: Decimal | null;
  readonly displayExact: Decimal | null;
  readonly stale: boolean;
  readonly unpriced: boolean;
  readonly hasUnpricedPositions: boolean;
  readonly unpricedCount: number;
};

function lineIsStale(line: PositionValuation): boolean {
  return line.valuation.kind !== "unpriced" && line.valuation.stale;
}

function sumLinesUsd(lines: readonly PositionValuation[]): Decimal | null {
  const usdVals: Decimal[] = [];
  for (const line of lines) {
    if (line.usd !== null) usdVals.push(line.usd);
  }
  return usdVals.length > 0 ? sumDecimals(usdVals) : null;
}

function sumLinesDisplay(lines: readonly PositionValuation[], effectiveCurrency: SupportedDisplayCurrency): Decimal | null {
  const usdVals: Decimal[] = [];
  const displayVals: Decimal[] = [];
  for (const line of lines) {
    if (line.usd !== null) {
      usdVals.push(line.usd);
      if (line.display !== null) displayVals.push(line.display.amount);
    }
  }
  if (usdVals.length === 0) return null;
  if (effectiveCurrency === "USD" || displayVals.length !== usdVals.length) return sumDecimals(usdVals);
  return sumDecimals(displayVals);
}

function encodeHoldingEntityKey(instrumentId: number | null, aliasId: number): string {
  return instrumentId !== null ? `inst:${instrumentId}` : `alias:${aliasId}`;
}

type ParsedHoldingRowId = {
  readonly accountId: number | null;
  readonly entityKind: "inst" | "alias";
  readonly entityId: number;
};

function parseHoldingRowId(rowId: string, groupBy: PortfolioGroupBy): ParsedHoldingRowId | null {
  if (groupBy === "account") {
    const match = /^acc:(\d+):(inst|alias):(\d+)$/.exec(rowId);
    if (!match) return null;
    return {
      accountId: Number(match[1]),
      entityKind: match[2] as "inst" | "alias",
      entityId: Number(match[3]),
    };
  }
  const match = /^(inst|alias):(\d+)$/.exec(rowId);
  if (!match) return null;
  return {
    accountId: null,
    entityKind: match[1] as "inst" | "alias",
    entityId: Number(match[2]),
  };
}

function buildDraftRows(
  currView: HoldingsView,
  groupBy: PortfolioGroupBy,
  effectiveCurrency: SupportedDisplayCurrency,
  meta: OverviewMetadata,
): DraftHoldingRow[] {
  const draftRows: DraftHoldingRow[] = [];

  if (groupBy === "account") {
    // Single-pass O(P) grouping by accountId instead of O(A * H * L) nested filter scans.
    const accountRowsMap = new Map<number, Array<{ holding: HoldingSummary; lines: PositionValuation[] }>>();
    for (const acc of currView.accounts) {
      accountRowsMap.set(acc.accountId, []);
    }
    for (const holding of currView.holdings) {
      const byAcc = new Map<number, PositionValuation[]>();
      for (const line of holding.lines) {
        let arr = byAcc.get(line.accountId);
        if (!arr) {
          arr = [];
          byAcc.set(line.accountId, arr);
        }
        arr.push(line);
      }
      for (const [accountId, lines] of byAcc) {
        let target = accountRowsMap.get(accountId);
        if (!target) {
          target = [];
          accountRowsMap.set(accountId, target);
        }
        target.push({ holding, lines });
      }
    }

    for (const acc of currView.accounts) {
      const accMeta = meta.accounts.get(acc.accountId);
      const accLabel = accMeta?.label ?? acc.label;
      const kindLabel = accountKindLabel(accMeta);
      const entries = accountRowsMap.get(acc.accountId) ?? [];
      for (const { holding, lines: accLines } of entries) {
        const firstAccLine = accLines[0];
        if (!firstAccLine) continue;
        let pricedCount: number;
        let stale: boolean;
        let lastSplit: PositionValuation["corporateActionAdjustments"][number] | undefined;
        let usdExact: Decimal | null;
        let displayExact: Decimal | null;
        let qty: Decimal;
        let rawQty: Decimal;
        if (accLines.length === 1) {
          pricedCount = firstAccLine.usd !== null ? 1 : 0;
          stale = lineIsStale(firstAccLine);
          if (firstAccLine.corporateActionAdjustments.length > 0) {
            lastSplit = firstAccLine.corporateActionAdjustments[firstAccLine.corporateActionAdjustments.length - 1];
          }
          usdExact = firstAccLine.usd;
          displayExact =
            firstAccLine.usd === null
              ? null
              : effectiveCurrency === "USD" || firstAccLine.display === null
                ? firstAccLine.usd
                : firstAccLine.display.amount;
          qty = firstAccLine.qty;
          rawQty = firstAccLine.rawQty;
        } else {
          pricedCount = 0;
          stale = false;
          for (const l of accLines) {
            if (l.usd !== null) pricedCount += 1;
            if (!stale && lineIsStale(l)) stale = true;
            if (l.corporateActionAdjustments.length > 0) {
              lastSplit = l.corporateActionAdjustments[l.corporateActionAdjustments.length - 1];
            }
          }
          usdExact = sumLinesUsd(accLines);
          displayExact = sumLinesDisplay(accLines, effectiveCurrency);
          qty = sumDecimals(accLines.map((l) => l.qty));
          rawQty = sumDecimals(accLines.map((l) => l.rawQty));
        }
        const unpricedCount = accLines.length - pricedCount;
        const splitBadge = lastSplit ? `拆股 ${lastSplit.ratioNum}:${lastSplit.ratioDen}` : null;
        draftRows.push({
          groupKey: `account-${acc.accountId}`,
          groupTitle: accLabel,
          groupSubtitle: kindLabel,
          rowId: `acc:${acc.accountId}:${encodeHoldingEntityKey(holding.instrumentId, firstAccLine.aliasId)}`,
          holding,
          lines: accLines,
          accountNames: [accLabel],
          accountLabel: accLabel,
          qty,
          rawQty,
          splitBadge,
          usdExact,
          displayExact,
          stale,
          unpriced: pricedCount === 0,
          hasUnpricedPositions: unpricedCount > 0,
          unpricedCount,
        });
      }
    }
  } else {
    for (const holding of currView.holdings) {
      const lines = holding.lines;
      const firstLine = lines[0];
      if (!firstLine) continue;
      let pricedCount = 0;
      let stale = false;
      let lastSplit: PositionValuation["corporateActionAdjustments"][number] | undefined;
      const uniqueAccNames = new Set<string>();
      for (const l of lines) {
        if (l.usd !== null) pricedCount += 1;
        if (!stale && lineIsStale(l)) stale = true;
        if (l.corporateActionAdjustments.length > 0) {
          lastSplit = l.corporateActionAdjustments[l.corporateActionAdjustments.length - 1];
        }
        uniqueAccNames.add(meta.accountLabels.get(l.accountId) ?? `账户 #${l.accountId}`);
      }
      const unpricedCount = lines.length - pricedCount;
      const usdExact = sumLinesUsd(lines);
      const displayExact = sumLinesDisplay(lines, effectiveCurrency);
      const accNames = Array.from(uniqueAccNames);
      const splitBadge = lastSplit ? `拆股 ${lastSplit.ratioNum}:${lastSplit.ratioDen}` : null;

      const mkt = holding.market ?? "OTHER";
      const cls = holding.instrumentClass ?? "other";
      let groupKey: string;
      let groupTitle: string;
      let groupSubtitle: string;
      if (groupBy === "market") {
        groupKey = `market-${mkt}`;
        groupTitle = MARKET_LABELS[mkt] ?? mkt;
        groupSubtitle = "";
      } else if (groupBy === "assetClass") {
        groupKey = `class-${cls}`;
        groupTitle = ASSET_CLASS_LABELS[cls] ?? cls;
        groupSubtitle = "资产类别";
      } else {
        groupKey = "all-instruments";
        groupTitle = "全部持仓";
        groupSubtitle = "按标的合并展示";
      }

      const firstAccName = accNames[0] ?? "未知账户";
      draftRows.push({
        groupKey,
        groupTitle,
        groupSubtitle,
        rowId: encodeHoldingEntityKey(holding.instrumentId, firstLine.aliasId),
        holding,
        lines,
        accountNames: accNames,
        accountLabel: accNames.length === 1 ? firstAccName : `${accNames.length} 个账户`,
        qty: holding.qty,
        rawQty: holding.rawQty,
        splitBadge,
        usdExact,
        displayExact,
        stale,
        unpriced: pricedCount === 0,
        hasUnpricedPositions: unpricedCount > 0,
        unpricedCount,
      });
    }
  }

  return draftRows;
}

function allocateDraftRowValues(
  draftRows: readonly DraftHoldingRow[],
  displayedCurrTotal: Decimal,
  displayedCurrUsd: Decimal,
  effectiveScale: number,
): { rowDisplayMap: Map<number, Decimal>; rowUsdMap: Map<number, Decimal> } {
  const valuedRowIndices: number[] = [];
  const valuedRowDisplayExacts: Decimal[] = [];
  const valuedRowUsdExacts: Decimal[] = [];
  for (let i = 0; i < draftRows.length; i += 1) {
    const row = draftRows[i];
    if (row && row.displayExact !== null && row.usdExact !== null) {
      valuedRowIndices.push(i);
      valuedRowDisplayExacts.push(row.displayExact);
      valuedRowUsdExacts.push(row.usdExact);
    }
  }

  const allocatedRowDisplays = allocateLargestRemainderToTarget(valuedRowDisplayExacts, displayedCurrTotal, effectiveScale);
  const allocatedRowUsds = allocateLargestRemainderToTarget(valuedRowUsdExacts, displayedCurrUsd, 2);
  const rowDisplayMap = new Map<number, Decimal>();
  const rowUsdMap = new Map<number, Decimal>();
  for (let k = 0; k < valuedRowIndices.length; k += 1) {
    const idx = valuedRowIndices[k];
    if (idx === undefined) continue;
    rowDisplayMap.set(idx, allocatedRowDisplays[k] ?? ZERO);
    rowUsdMap.set(idx, allocatedRowUsds[k] ?? ZERO);
  }
  return { rowDisplayMap, rowUsdMap };
}

function resolveDisplayFxNote(
  requestedCurrency: SupportedDisplayCurrency,
  currDisplayAvailable: boolean,
  currView: HoldingsView,
  timeZone: string,
): string | null {
  if (requestedCurrency === "USD") return null;
  if (currDisplayAvailable && currView.total.displayFx && currView.total.displayFx !== "base") {
    const perUsd = mustDiv(ONE, currView.total.displayFx.price.amount, 4);
    return `1 USD = ${String(perUsd)} ${requestedCurrency}（${formatLocalDateTime(currView.total.displayFx.asOf, timeZone)}）`;
  }
  return `缺 ${requestedCurrency} 汇率，按美元显示`;
}

function buildOverviewInternal(
  db: DatabaseSync,
  ledgerMode: LedgerMode,
  params: PortfolioOverviewParams,
  defaultTimeZone: string,
  now: Instant,
  cache?: ReaderQueryCache,
): PortfolioOverviewResult {
  const timeZone = params.timeZone ?? defaultTimeZone;
  const requestedCurrency = params.displayCurrency ?? getCachedDisplayCurrency(db, cache);
  const groupBy: PortfolioGroupBy = params.groupBy ?? "instrument";

  const meta = getCachedMetadata(db, cache);
  const todayLocalDate = ledgerInstantToLocalDate(now, timeZone);
  const availableDates = getCachedAvailableDates(db, timeZone, cache, todayLocalDate);
  const captureDates = getCachedCaptureDates(db, timeZone, cache);

  const latestDate = availableDates[availableDates.length - 1];
  if (meta.accounts.size === 0 || !latestDate) {
    return buildEmptyOverview(ledgerMode, requestedCurrency, groupBy, timeZone, now);
  }

  const selectedDate = params.date ?? latestDate;
  // Important I1: Only pick a default previous comparison date from dates with actual position snapshots (capture).
  let autoPrevDate: string | null = null;
  for (let i = captureDates.length - 1; i >= 0; i -= 1) {
    const d = captureDates[i];
    if (d !== undefined && d < selectedDate) {
      autoPrevDate = d;
      break;
    }
  }
  const candidatePrevDate = params.prevDate !== undefined && params.prevDate !== null ? params.prevDate : autoPrevDate;

  const snapshotTime = getCachedSnapshotTime(db, timeZone, now, cache);
  const resolvedKnownAt = resolveQueryKnownAt(db, now, cache);

  const overviewCacheKey = cache
    ? `${cache.revision ?? ""}|${ledgerMode}|${timeZone}|${requestedCurrency}|${groupBy}|${selectedDate}|${candidatePrevDate ?? ""}|${resolvedKnownAt.cacheTag}`
    : null;
  if (cache && overviewCacheKey) {
    const cachedOverview = cache.overviewByKey.get(overviewCacheKey);
    if (cachedOverview) {
      cache.overviewByKey.delete(overviewCacheKey);
      cache.overviewByKey.set(overviewCacheKey, cachedOverview);
      return cachedOverview;
    }
  }

  const hidden = getCachedHiddenAccounts(db, resolvedKnownAt.knownAt, resolvedKnownAt.cacheTag, cache);
  const policy = buildViewPolicy(db, requestedCurrency, timeZone, resolvedKnownAt.knownAt, hidden);

  const currKey: ViewKey = {
    cutoff: getCachedCutoffForDate(db, selectedDate, timeZone, snapshotTime, cache),
    knownAt: resolvedKnownAt.knownAt,
    mode: "day",
    policy,
  };
  const currView: HoldingsView = getCachedHoldingsAt(db, currKey, resolvedKnownAt.cacheTag, cache);

  let effectivePrevDate: string | null = null;
  let prevView: HoldingsView | null = null;
  let diffView: HoldingsDiff | null = null;
  if (candidatePrevDate && candidatePrevDate < selectedDate) {
    const prevKey: ViewKey = {
      cutoff: getCachedCutoffForDate(db, candidatePrevDate, timeZone, snapshotTime, cache),
      knownAt: resolvedKnownAt.knownAt,
      mode: "day",
      policy,
    };
    const candidatePrevView = getCachedHoldingsAt(db, prevKey, resolvedKnownAt.cacheTag, cache);
    // Important I1: If the comparison date has no valid position snapshot (e.g. only unrelated price_point),
    // treat comparison as not_applicable instead of reporting "核对通过".
    if (hasValidPositionSnapshot(candidatePrevView)) {
      effectivePrevDate = candidatePrevDate;
      prevView = candidatePrevView;
      diffView = getCachedDiffHoldings(prevView, currView, resolvedKnownAt.cacheTag, requestedCurrency, timeZone, cache);
    }
  }

  // Never mislabel USD as CNY/HKD when current date lacks FX!
  const currDisplayAvailable = requestedCurrency === "USD" || currView.total.display !== null;
  const effectiveCurrency: SupportedDisplayCurrency = currDisplayAvailable ? requestedCurrency : "USD";
  const effectiveScale = currencyScale(effectiveCurrency);

  const totalUsdExact = currView.total.usd;
  const totalDisplayExact = effectiveCurrency === "USD" ? totalUsdExact : (currView.total.display?.amount ?? totalUsdExact);
  const displayedCurrTotal = mustRound(totalDisplayExact, effectiveScale);
  const displayedCurrUsd = mustRound(totalUsdExact, 2);

  const displayFxNote = resolveDisplayFxNote(requestedCurrency, currDisplayAvailable, currView, timeZone);

  // Important I2: Never build full LineageDetail objects during portfolio.overview; emit only compact lineageKeys!
  const draftRows = buildDraftRows(currView, groupBy, effectiveCurrency, meta);
  const { rowDisplayMap, rowUsdMap } = allocateDraftRowValues(draftRows, displayedCurrTotal, displayedCurrUsd, effectiveScale);

  const groupBuckets = new Map<
    string,
    {
      groupKey: string;
      groupTitle: string;
      groupSubtitle: string;
      rows: Array<{ view: HoldingRowView; sortUsd: Decimal | null }>;
      valuedDisplays: Decimal[];
      valuedUsds: Decimal[];
      unpricedCount: number;
    }
  >();

  let totalUnpricedPositions = 0;

  for (let i = 0; i < draftRows.length; i += 1) {
    const d = draftRows[i];
    if (!d) continue;
    totalUnpricedPositions += d.unpricedCount;
    const allocDisp = rowDisplayMap.get(i) ?? null;
    const allocUsd = rowUsdMap.get(i) ?? null;

    const valueDisplayStr =
      allocDisp === null ? "暂无估值（未计入总额）" : formatMoney(allocDisp, effectiveCurrency, false, true);
    const valueUsdStr = allocUsd === null ? "暂无估值（未计入总额）" : formatMoney(allocUsd, "USD", false, true);
    const weightPct =
      allocUsd !== null && compareDecimal(totalUsdExact, ZERO) > 0
        ? formatPercent(mustDiv(allocUsd, totalUsdExact, 6))
        : d.unpriced
          ? "—"
          : "0.0%";

    const holdingCurrency = d.holding.currency ?? "USD";
    const priceMeta = computeRowUnitPriceDisplay(d.lines, holdingCurrency, timeZone);
    const qtyLineageKey = `qty:${groupBy}:${d.rowId}`;
    const valueLineageKey = `val:${groupBy}:${d.rowId}`;

    const unpricedNote = d.unpriced ? "暂无估值（未计入总额）" : d.unpricedCount > 0 ? `${d.unpricedCount} 个账户无估值` : null;

    const mkt = d.holding.market ?? "OTHER";
    const cls = d.holding.instrumentClass ?? "other";

    const rowView: HoldingRowView = {
      rowId: d.rowId,
      name: d.holding.name ?? d.holding.symbol ?? "未归类标的",
      symbol: d.holding.symbol ?? "—",
      market: mkt,
      marketLabel: MARKET_LABELS[mkt] ?? mkt,
      assetClass: cls,
      assetClassLabel: ASSET_CLASS_LABELS[cls] ?? cls,
      accountNames: d.accountNames,
      accountLabel: d.accountLabel,
      qty: formatQty(d.qty),
      rawQty: formatQty(d.rawQty),
      splitBadge: d.splitBadge,
      unitPrice: priceMeta.unitPrice,
      priceSourceLabel: priceMeta.priceSourceLabel,
      dataTime: priceMeta.dataTime,
      valueDisplay: valueDisplayStr,
      valueDisplayDecimal: allocDisp === null ? null : String(allocDisp),
      valueUsd: valueUsdStr,
      valueUsdDecimal: allocUsd === null ? null : String(allocUsd),
      weightPct,
      stale: d.stale,
      unpriced: d.unpriced,
      hasUnpricedPositions: d.hasUnpricedPositions,
      unpricedCount: d.unpricedCount,
      unpricedNote,
      qtyLineageKey,
      valueLineageKey,
    };

    let bucket = groupBuckets.get(d.groupKey);
    if (!bucket) {
      bucket = {
        groupKey: d.groupKey,
        groupTitle: d.groupTitle,
        groupSubtitle: d.groupSubtitle,
        rows: [],
        valuedDisplays: [],
        valuedUsds: [],
        unpricedCount: 0,
      };
      groupBuckets.set(d.groupKey, bucket);
    }
    bucket.rows.push({ view: rowView, sortUsd: allocUsd });
    if (allocDisp !== null) bucket.valuedDisplays.push(allocDisp);
    if (allocUsd !== null) bucket.valuedUsds.push(allocUsd);
    bucket.unpricedCount += d.unpricedCount;
  }

  const groupsWithSort = Array.from(groupBuckets.values()).map((bucket) => {
    bucket.rows.sort((a, b) => {
      if (a.sortUsd === null && b.sortUsd === null) return a.view.symbol.localeCompare(b.view.symbol);
      if (a.sortUsd === null) return 1;
      if (b.sortUsd === null) return -1;
      return compareDecimal(b.sortUsd, a.sortUsd);
    });
    const hasValued = bucket.valuedDisplays.length > 0;
    const gDisp = hasValued ? mustRound(sumDecimals(bucket.valuedDisplays), effectiveScale) : null;
    const gUsd = hasValued ? mustRound(sumDecimals(bucket.valuedUsds), 2) : null;
    const weightPct =
      gUsd !== null && compareDecimal(totalUsdExact, ZERO) > 0
        ? formatPercent(mustDiv(gUsd, totalUsdExact, 6))
        : hasValued
          ? "0.0%"
          : "—";
    return {
      sortUsd: gUsd,
      view: {
        groupKey: bucket.groupKey,
        groupTitle: bucket.groupTitle,
        subtitle: bucket.groupSubtitle,
        itemCount: bucket.rows.length,
        totalDisplay: gDisp === null ? "暂无估值（未计入总额）" : formatMoney(gDisp, effectiveCurrency, false, true),
        totalDisplayDecimal: gDisp === null ? null : String(gDisp),
        totalUsd: gUsd === null ? "暂无估值（未计入总额）" : formatMoney(gUsd, "USD", false, true),
        totalUsdDecimal: gUsd === null ? null : String(gUsd),
        weightPct,
        hasUnpricedPositions: bucket.unpricedCount > 0,
        unpricedCount: bucket.unpricedCount,
        unpricedNote: bucket.unpricedCount > 0 ? `${bucket.unpricedCount} 笔无估值` : null,
        rows: bucket.rows.map((r) => r.view),
      } satisfies HoldingGroupView,
    };
  });
  groupsWithSort.sort((a, b) => {
    if (a.sortUsd === null && b.sortUsd === null) return a.view.groupTitle.localeCompare(b.view.groupTitle);
    if (a.sortUsd === null) return 1;
    if (b.sortUsd === null) return -1;
    return compareDecimal(b.sortUsd, a.sortUsd);
  });
  const groups: HoldingGroupView[] = groupsWithSort.map((g) => g.view);

  // Daily changes: Important I1 (not_applicable when no prior capture) + V2 independent 4-figure closure.
  let comparisonStatus: DailyComparisonStatus = "not_applicable";
  let comparisonCurrency: SupportedDisplayCurrency = effectiveCurrency;
  let comparisonWarning: string | null = null;
  let prevTotalDisplay: string | null = null;
  let prevTotalDecimal: string | null = null;
  let currCompTotalDisplay = formatMoney(displayedCurrTotal, effectiveCurrency);
  let currCompTotalDecimal = String(displayedCurrTotal);
  let totalDeltaDisplay: string | null = null;
  let totalDeltaDisplayDecimal: string | null = null;
  let sumDisplay: string | null = null;
  let sumDisplayDecimal: string | null = null;
  let sumUsdDecimal: string | null = null;
  let totalDeltaUsdDecimal: string | null = null;
  let sumMatchesTotal = false;
  let usdSumMatchesTotal = false;
  let verificationBadge = "不适用";
  let roundingNote = "之前没有记录";
  const dailyChangeRows: DailyChangeRowView[] = [];

  let summaryChangeDisplay: string | null = null;
  let summaryChangeDecimal: string | null = null;
  let summaryChangeUsd: string | null = null;
  let summaryChangePct: string | null = null;
  let summaryChangeDirection: "up" | "down" | "flat" = "flat";
  let summaryChangeCurrency: SupportedDisplayCurrency = effectiveCurrency;
  let summaryChangeCurrencyNote: string | null = null;

  if (diffView && prevView && effectivePrevDate) {
    const canUseDisplayCurrency = requestedCurrency === "USD" || diffView.total.displayDelta !== null;
    if (canUseDisplayCurrency) {
      comparisonStatus = "ok";
      comparisonCurrency = requestedCurrency;
    } else {
      comparisonStatus = "fx_unavailable";
      comparisonCurrency = "USD";
      comparisonWarning = `缺 ${requestedCurrency} 汇率，每日变化按美元显示`;
      summaryChangeCurrencyNote = `缺汇率，按美元显示`;
    }
    summaryChangeCurrency = comparisonCurrency;

    const compScale = currencyScale(comparisonCurrency);
    const prevExactComp =
      comparisonCurrency === "USD" ? prevView.total.usd : (prevView.total.display?.amount ?? prevView.total.usd);
    const currExactComp =
      comparisonCurrency === "USD" ? currView.total.usd : (currView.total.display?.amount ?? currView.total.usd);

    const displayedPrevComp = mustRound(prevExactComp, compScale);
    const displayedCurrComp = mustRound(currExactComp, compScale);
    const displayedTotalDeltaComp = mustRound(subDecimal(displayedCurrComp, displayedPrevComp), compScale);

    const displayedPrevUsd = mustRound(prevView.total.usd, 2);
    const displayedCurrUsdComp = mustRound(currView.total.usd, 2);
    const displayedTotalDeltaUsd = mustRound(subDecimal(displayedCurrUsdComp, displayedPrevUsd), 2);

    prevTotalDisplay = formatMoney(displayedPrevComp, comparisonCurrency);
    prevTotalDecimal = String(displayedPrevComp);
    currCompTotalDisplay = formatMoney(displayedCurrComp, comparisonCurrency);
    currCompTotalDecimal = String(displayedCurrComp);
    totalDeltaDisplay = formatMoney(displayedTotalDeltaComp, comparisonCurrency, true);
    totalDeltaDisplayDecimal = String(displayedTotalDeltaComp);
    totalDeltaUsdDecimal = String(displayedTotalDeltaUsd);

    const rawChanges = diffView.changes.filter((c) => !(comparisonCurrency === "USD" && c.reason === "display-fx"));
    const exactCompDeltas: Decimal[] = rawChanges.map((item) =>
      comparisonCurrency === "USD" ? item.usdEffect : (item.displayEffect?.amount ?? item.usdEffect),
    );
    const exactUsdDeltas: Decimal[] = rawChanges.map((item) => item.usdEffect);

    const allocCompDeltas = allocateLargestRemainderToTarget(exactCompDeltas, displayedTotalDeltaComp, compScale);
    const allocUsdDeltas = allocateLargestRemainderToTarget(exactUsdDeltas, displayedTotalDeltaUsd, 2);

    const changeRowsWithSort: Array<{ row: DailyChangeRowView; compDelta: Decimal; usdDelta: Decimal; absComp: Decimal }> = [];
    for (let i = 0; i < rawChanges.length; i += 1) {
      const change = rawChanges[i];
      if (!change) continue;
      const compDelta = allocCompDeltas[i] ?? ZERO;
      const usdDelta = allocUsdDeltas[i] ?? ZERO;
      const desc = describeChangeItem(change, meta, comparisonCurrency, effectivePrevDate, selectedDate);
      const reasonLabel = REASON_LABELS[change.reason] ?? "资产变动";
      const cmp = compareDecimal(compDelta, ZERO);
      const direction: "up" | "down" | "flat" = cmp > 0 ? "up" : cmp < 0 ? "down" : "flat";
      const rowId = `chg-${i}-${change.reason}`;
      const lineageKey = `chg:${rowId}`;
      const deltaDispFormatted = formatMoney(compDelta, comparisonCurrency, true, true);
      const deltaUsdFormatted = formatMoney(usdDelta, "USD", true, true);

      changeRowsWithSort.push({
        compDelta,
        usdDelta,
        absComp: absDecimal(compDelta),
        row: {
          rowId,
          title: desc.title,
          accountLabel: desc.accountLabel,
          reasonCode: change.reason,
          reasonLabel,
          detail: desc.detail,
          deltaDisplay: deltaDispFormatted,
          deltaDisplayDecimal: String(compDelta),
          deltaUsd: deltaUsdFormatted,
          deltaUsdDecimal: String(usdDelta),
          direction,
          lineageKey,
        },
      });
    }

    if (changeRowsWithSort.length === 0 && !isZeroDecimal(displayedTotalDeltaComp)) {
      const lineageKey = `chg:rounding-adjustment-${effectivePrevDate}-${selectedDate}`;
      const deltaDispFormatted = formatMoney(displayedTotalDeltaComp, comparisonCurrency, true, true);
      const deltaUsdFormatted = formatMoney(displayedTotalDeltaUsd, "USD", true, true);
      const cmp = compareDecimal(displayedTotalDeltaComp, ZERO);
      changeRowsWithSort.push({
        compDelta: displayedTotalDeltaComp,
        usdDelta: displayedTotalDeltaUsd,
        absComp: absDecimal(displayedTotalDeltaComp),
        row: {
          rowId: "chg-rounding-adjustment",
          title: "显示舍入尾差调整",
          accountLabel: "全部账户",
          reasonCode: "rounding-adjustment",
          reasonLabel: "显示舍入尾差",
          detail: "两日展示金额按位数四舍五入产生的尾差",
          deltaDisplay: deltaDispFormatted,
          deltaDisplayDecimal: String(displayedTotalDeltaComp),
          deltaUsd: deltaUsdFormatted,
          deltaUsdDecimal: String(displayedTotalDeltaUsd),
          direction: cmp > 0 ? "up" : cmp < 0 ? "down" : "flat",
          lineageKey,
        },
      });
    }

    // Independently sum displayed row decimals — never copy displayedTotalDeltaComp into sumDisplay!
    const independentSumComp = mustRound(sumDecimals(changeRowsWithSort.map((r) => r.compDelta)), compScale);
    const independentSumUsd = mustRound(sumDecimals(changeRowsWithSort.map((r) => r.usdDelta)), 2);

    sumDisplay = formatMoney(independentSumComp, comparisonCurrency, true, true);
    sumDisplayDecimal = String(independentSumComp);
    sumUsdDecimal = String(independentSumUsd);

    const compClosed = compareDecimal(independentSumComp, displayedTotalDeltaComp) === 0;
    usdSumMatchesTotal = compareDecimal(independentSumUsd, displayedTotalDeltaUsd) === 0;
    sumMatchesTotal = comparisonStatus === "ok" && compClosed;

    if (comparisonStatus === "fx_unavailable") {
      verificationBadge = compClosed ? `按美元核对通过（缺 ${requestedCurrency} 汇率）` : "按美元待复核";
      roundingNote = `缺 ${requestedCurrency} 汇率，改按美元核对`;
    } else if (sumMatchesTotal) {
      verificationBadge = "核对通过";
      roundingNote = "前日 + 逐项变化 = 当日";
    } else {
      verificationBadge = "有差异，看数据缺口";
      roundingNote = "对照数据缺口核对";
    }

    summaryChangeDisplay = totalDeltaDisplay;
    summaryChangeDecimal = totalDeltaDisplayDecimal;
    summaryChangeUsd = formatMoney(displayedTotalDeltaUsd, "USD", true, true);
    summaryChangePct = formatSignedPercent(displayedTotalDeltaComp, displayedPrevComp);
    const cmpTotal = compareDecimal(displayedTotalDeltaComp, ZERO);
    summaryChangeDirection = cmpTotal > 0 ? "up" : cmpTotal < 0 ? "down" : "flat";

    changeRowsWithSort.sort((a, b) => {
      const cmp = compareDecimal(b.absComp, a.absComp);
      if (cmp !== 0) return cmp;
      return a.row.title.localeCompare(b.row.title);
    });
    for (const item of changeRowsWithSort) {
      dailyChangeRows.push(item.row);
    }
  }

  // Single-pass account position stats instead of O(A * P) nested filter.
  const accountStats = new Map<number, { count: number; unpricedCount: number }>();
  for (const pos of currView.positions) {
    let stat = accountStats.get(pos.accountId);
    if (!stat) {
      stat = { count: 0, unpricedCount: 0 };
      accountStats.set(pos.accountId, stat);
    }
    stat.count += 1;
    if (pos.usd === null) stat.unpricedCount += 1;
  }

  const accountViews: PortfolioAccountStatusView[] = currView.accounts.map((acc) => {
    const accMeta = meta.accounts.get(acc.accountId);
    const accLabel = accMeta?.label ?? acc.label;
    const stat = accountStats.get(acc.accountId) ?? { count: 0, unpricedCount: 0 };
    const hasUnpriced = stat.unpricedCount > 0;
    const allUnpriced = stat.count > 0 && stat.unpricedCount === stat.count;
    const accDisp = allUnpriced
      ? "暂无估值（未计入总额）"
      : effectiveCurrency === "USD" || acc.display === null
        ? formatMoney(acc.usd, "USD")
        : formatMoney(acc.display.amount, effectiveCurrency);

    const statusMap: Readonly<Record<string, { kind: PortfolioAccountStatusView["statusKind"]; label: string }>> = {
      ok: { kind: "ok", label: "正常" },
      partial: { kind: "partial", label: "部分同步" },
      "carried-forward": { kind: "carried-forward", label: "沿用历史" },
      "failed-no-history": { kind: "failed", label: "同步失败" },
      "never-captured": { kind: "never", label: "尚未同步" },
    };
    const st = statusMap[acc.status] ?? { kind: "ok", label: "正常" };

    return {
      accountId: acc.accountId,
      label: accLabel,
      sourceKindLabel: accountKindLabel(accMeta),
      statusKind: st.kind,
      statusLabel: st.label,
      positionCount: acc.positionCount,
      totalDisplay: accDisp,
      hasUnpricedPositions: hasUnpriced,
      lastUpdated: formatLocalDateTime(acc.captureAsOf, timeZone),
    };
  });

  const gaps = translateGapsWithDeduplication(currView.gaps, meta.accountLabels, meta.instrumentNames, timeZone);
  const incomplete = currView.incomplete || gaps.some((g) => g.severity === "error");
  const completenessLabel = incomplete ? "不完整" : gaps.length > 0 ? "完整 · 有偏旧数据" : "完整";

  const result: PortfolioOverviewResult = {
    ledgerMode,
    isEmpty: false,
    selectedDate,
    prevDate: effectivePrevDate,
    availableDates,
    displayCurrency: effectiveCurrency,
    supportedCurrencies: SUPPORTED_CURRENCIES,
    groupBy,
    timeZone,
    summary: {
      totalDisplay: formatMoney(displayedCurrTotal, effectiveCurrency, false, true),
      totalDisplayDecimal: String(displayedCurrTotal),
      totalUsd: formatMoney(displayedCurrUsd, "USD", false, true),
      totalUsdDecimal: String(displayedCurrUsd),
      dailyChangeDisplay: summaryChangeDisplay,
      dailyChangeDisplayDecimal: summaryChangeDecimal,
      dailyChangeCurrency: summaryChangeCurrency,
      dailyChangeCurrencyNote: summaryChangeCurrencyNote,
      dailyChangeUsd: summaryChangeUsd,
      dailyChangePct: summaryChangePct,
      dailyChangeDirection: summaryChangeDirection,
      incomplete,
      completenessLabel,
      accountCount: currView.accounts.length,
      holdingCount: currView.holdings.length,
      unpricedPositionCount: totalUnpricedPositions,
      displayFxNote,
    },
    gaps,
    groups,
    dailyChanges: {
      comparisonStatus,
      comparisonCurrency,
      comparisonWarning,
      prevDate: effectivePrevDate,
      currDate: selectedDate,
      prevTotalDisplay,
      prevTotalDecimal,
      currTotalDisplay: currCompTotalDisplay,
      currTotalDecimal: currCompTotalDecimal,
      rows: dailyChangeRows,
      sumDisplay,
      sumDisplayDecimal,
      totalDeltaDisplay,
      totalDeltaDisplayDecimal,
      sumMatchesTotal,
      usdSumMatchesTotal,
      sumUsdDecimal,
      totalDeltaUsdDecimal,
      verificationBadge,
      roundingNote,
    },
    accounts: accountViews,
  };

  if (cache && overviewCacheKey) {
    if (cache.overviewByKey.size >= 64) {
      const oldest = cache.overviewByKey.keys().next().value;
      if (oldest !== undefined) cache.overviewByKey.delete(oldest);
    }
    cache.overviewByKey.set(overviewCacheKey, result);
  }
  return result;
}

/**
 * Important I2: True targeted single-item lineage lookup — NEVER rebuilds the entire portfolio overview.
 * - `qty:` / `val:` keys query only `currView`, resolve the single target holding/account lines,
 *   and load only those lines' capture rows by ID.
 * - `chg:` keys query only `prevView`/`currView` diff and resolve the single target change item.
 */
function buildTargetedLineageInternal(
  db: DatabaseSync,
  params: PortfolioLineageParams,
  defaultTimeZone: string,
  now: Instant,
  cache?: ReaderQueryCache,
): LineageDetail {
  const timeZone = params.timeZone ?? defaultTimeZone;
  const requestedCurrency = params.displayCurrency ?? getCachedDisplayCurrency(db, cache);
  const meta = getCachedMetadata(db, cache);
  const todayLocalDate = ledgerInstantToLocalDate(now, timeZone);
  const availableDates = getCachedAvailableDates(db, timeZone, cache, todayLocalDate);
  const latestDate = availableDates[availableDates.length - 1];
  if (meta.accounts.size === 0 || !latestDate) {
    throw new HostCommandError("lineage-not-found", "未找到该数字对应的明细记录");
  }

  const selectedDate = params.date ?? latestDate;
  const snapshotTime = getCachedSnapshotTime(db, timeZone, now, cache);
  const resolvedKnownAt = resolveQueryKnownAt(db, now, cache);
  const hidden = getCachedHiddenAccounts(db, resolvedKnownAt.knownAt, resolvedKnownAt.cacheTag, cache);
  const policy = buildViewPolicy(db, requestedCurrency, timeZone, resolvedKnownAt.knownAt, hidden);
  const currKey: ViewKey = {
    cutoff: getCachedCutoffForDate(db, selectedDate, timeZone, snapshotTime, cache),
    knownAt: resolvedKnownAt.knownAt,
    mode: "day",
    policy,
  };
  const currView = getCachedHoldingsAt(db, currKey, resolvedKnownAt.cacheTag, cache);
  const currDisplayAvailable = requestedCurrency === "USD" || currView.total.display !== null;
  const effectiveCurrency: SupportedDisplayCurrency = currDisplayAvailable ? requestedCurrency : "USD";
  const effectiveScale = currencyScale(effectiveCurrency);
  const displayFxNote = resolveDisplayFxNote(requestedCurrency, currDisplayAvailable, currView, timeZone);

  const key = params.lineageKey;

  if (key.startsWith("qty:") || key.startsWith("val:")) {
    const firstColon = key.indexOf(":");
    const secondColon = key.indexOf(":", firstColon + 1);
    if (secondColon <= firstColon + 1) {
      throw new HostCommandError("lineage-not-found", "未找到该数字对应的明细记录");
    }
    const kind: "qty" | "value" = key.startsWith("qty:") ? "qty" : "value";
    const keyGroupBy = key.slice(firstColon + 1, secondColon) as PortfolioGroupBy;
    const targetRowId = key.slice(secondColon + 1);
    const effectiveGroupBy: PortfolioGroupBy =
      keyGroupBy === "instrument" || keyGroupBy === "account" || keyGroupBy === "market" || keyGroupBy === "assetClass"
        ? keyGroupBy
        : (params.groupBy ?? "instrument");
    const parsedTarget = parseHoldingRowId(targetRowId, effectiveGroupBy);
    if (!parsedTarget) {
      throw new HostCommandError("lineage-not-found", "未找到该数字对应的明细记录");
    }

    const draftRows = buildDraftRows(currView, effectiveGroupBy, effectiveCurrency, meta);
    const targetIndex = draftRows.findIndex((r) => {
      if (r.rowId !== targetRowId) return false;
      if (parsedTarget.entityKind === "inst") {
        return r.holding.instrumentId === parsedTarget.entityId;
      }
      return r.holding.instrumentId === null && r.lines[0]?.aliasId === parsedTarget.entityId;
    });
    const targetRow = targetIndex >= 0 ? draftRows[targetIndex] : undefined;
    if (!targetRow) {
      throw new HostCommandError("lineage-not-found", "未找到该数字对应的明细记录");
    }
    const totalUsdExact = currView.total.usd;
    const totalDisplayExact = effectiveCurrency === "USD" ? totalUsdExact : (currView.total.display?.amount ?? totalUsdExact);
    const displayedCurrTotal = mustRound(totalDisplayExact, effectiveScale);
    const displayedCurrUsd = mustRound(totalUsdExact, 2);
    const { rowDisplayMap, rowUsdMap } = allocateDraftRowValues(draftRows, displayedCurrTotal, displayedCurrUsd, effectiveScale);

    const allocDisp = rowDisplayMap.get(targetIndex) ?? null;
    const allocUsd = rowUsdMap.get(targetIndex) ?? null;
    const valueDisplayStr = allocDisp === null ? "暂无估值（未计入总额）" : formatMoney(allocDisp, effectiveCurrency);
    const valueUsdStr = allocUsd === null ? "暂无估值（未计入总额）" : formatMoney(allocUsd, "USD");

    const captures = loadCapturesByIds(
      db,
      targetRow.lines.map((l) => l.captureId),
    );

    return buildHoldingLineageDetail(
      key,
      kind,
      targetRow.holding,
      targetRow.lines,
      effectiveCurrency,
      currView.total.displayFx,
      valueDisplayStr,
      valueUsdStr,
      meta.accounts,
      captures,
      timeZone,
    );
  }

  if (key.startsWith("chg:")) {
    const captureDates = getCachedCaptureDates(db, timeZone, cache);
    const autoPrevDate = captureDates.filter((d) => d < selectedDate).at(-1) ?? null;
    const candidatePrevDate = params.prevDate !== undefined && params.prevDate !== null ? params.prevDate : autoPrevDate;
    if (!candidatePrevDate || candidatePrevDate >= selectedDate) {
      throw new HostCommandError("lineage-not-found", "未找到该数字对应的明细记录");
    }

    const prevKey: ViewKey = {
      cutoff: getCachedCutoffForDate(db, candidatePrevDate, timeZone, snapshotTime, cache),
      knownAt: resolvedKnownAt.knownAt,
      mode: "day",
      policy,
    };
    const prevView = getCachedHoldingsAt(db, prevKey, resolvedKnownAt.cacheTag, cache);
    if (!hasValidPositionSnapshot(prevView)) {
      throw new HostCommandError("lineage-not-found", "未找到该数字对应的明细记录");
    }

    const diffView = getCachedDiffHoldings(prevView, currView, resolvedKnownAt.cacheTag, requestedCurrency, timeZone, cache);
    const canUseDisplayCurrency = requestedCurrency === "USD" || diffView.total.displayDelta !== null;
    const comparisonStatus: DailyComparisonStatus = canUseDisplayCurrency ? "ok" : "fx_unavailable";
    const comparisonCurrency: SupportedDisplayCurrency = canUseDisplayCurrency ? requestedCurrency : "USD";
    const compScale = currencyScale(comparisonCurrency);

    const prevExactComp =
      comparisonCurrency === "USD" ? prevView.total.usd : (prevView.total.display?.amount ?? prevView.total.usd);
    const currExactComp =
      comparisonCurrency === "USD" ? currView.total.usd : (currView.total.display?.amount ?? currView.total.usd);
    const displayedPrevComp = mustRound(prevExactComp, compScale);
    const displayedCurrComp = mustRound(currExactComp, compScale);
    const displayedTotalDeltaComp = mustRound(subDecimal(displayedCurrComp, displayedPrevComp), compScale);

    const displayedPrevUsd = mustRound(prevView.total.usd, 2);
    const displayedCurrUsdComp = mustRound(currView.total.usd, 2);
    const displayedTotalDeltaUsd = mustRound(subDecimal(displayedCurrUsdComp, displayedPrevUsd), 2);

    const roundingKey = `chg:rounding-adjustment-${candidatePrevDate}-${selectedDate}`;
    if (key === roundingKey) {
      const deltaDispFormatted = formatMoney(displayedTotalDeltaComp, comparisonCurrency, true);
      return {
        id: key,
        title: "显示舍入尾差 · 出处说明",
        summary: `两日总额按位数四舍五入后产生 ${deltaDispFormatted} 的显示尾差`,
        refLabel: `${candidatePrevDate} / ${selectedDate} 显示层舍入对齐`,
        sourceLabel: "显示层舍入核对",
        accountName: "全部账户",
        recordedTime: formatLocalDateTime(resolvedKnownAt.displayRecordedAt, timeZone),
        dataTime: `${candidatePrevDate} → ${selectedDate}`,
        pricingLabel: "最大余数法舍入对齐",
        fxLabel: displayFxNote,
        breakdown: [
          { label: "前日显示总额", value: formatMoney(displayedPrevComp, comparisonCurrency) },
          { label: "当日显示总额", value: formatMoney(displayedCurrComp, comparisonCurrency) },
          { label: "显示净变化", value: deltaDispFormatted },
        ],
        accounts: [],
        note: "舍入尾差单独列出",
      };
    }

    const rawChanges = diffView.changes.filter((c) => !(comparisonCurrency === "USD" && c.reason === "display-fx"));
    const match = /^chg:chg-(\d+)-(.+)$/.exec(key);
    if (!match) {
      throw new HostCommandError("lineage-not-found", "未找到该数字对应的明细记录");
    }
    const changeIndex = Number(match[1]);
    const expectedReason = match[2];
    const change = rawChanges[changeIndex];
    if (!change || change.reason !== expectedReason) {
      throw new HostCommandError("lineage-not-found", "未找到该数字对应的明细记录");
    }

    const exactCompDeltas = rawChanges.map((item) =>
      comparisonCurrency === "USD" ? item.usdEffect : (item.displayEffect?.amount ?? item.usdEffect),
    );
    const exactUsdDeltas = rawChanges.map((item) => item.usdEffect);
    const allocCompDeltas = allocateLargestRemainderToTarget(exactCompDeltas, displayedTotalDeltaComp, compScale);
    const allocUsdDeltas = allocateLargestRemainderToTarget(exactUsdDeltas, displayedTotalDeltaUsd, 2);

    const compDelta = allocCompDeltas[changeIndex] ?? ZERO;
    const usdDelta = allocUsdDeltas[changeIndex] ?? ZERO;
    const desc = describeChangeItem(change, meta, comparisonCurrency, candidatePrevDate, selectedDate);
    const reasonLabel = REASON_LABELS[change.reason] ?? "资产变动";
    const deltaDispFormatted = formatMoney(compDelta, comparisonCurrency, true);
    const deltaUsdFormatted = formatMoney(usdDelta, "USD", true);

    return {
      id: key,
      title: `${desc.title} · 每日变化出处`,
      summary: `${candidatePrevDate} 至 ${selectedDate} 因「${reasonLabel}」产生变化 ${deltaDispFormatted}`,
      refLabel: `${candidatePrevDate} / ${selectedDate} 两日账本对比`,
      sourceLabel: "双日资产变动分解",
      accountName: desc.accountLabel,
      recordedTime: formatLocalDateTime(resolvedKnownAt.displayRecordedAt, timeZone),
      dataTime: `${candidatePrevDate} → ${selectedDate}`,
      pricingLabel: reasonLabel,
      fxLabel: comparisonStatus === "fx_unavailable" ? `缺少对比日 ${requestedCurrency} 汇率，按基准美元核对` : displayFxNote,
      breakdown: [
        { label: "对比区间", value: `${candidatePrevDate} → ${selectedDate}` },
        { label: "变化归因", value: reasonLabel },
        { label: "归属账户", value: desc.accountLabel },
        { label: `变化金额（${comparisonCurrency}）`, value: deltaDispFormatted },
        { label: "变化金额（基准美元）", value: deltaUsdFormatted },
        { label: "变动说明", value: desc.detail },
      ],
      accounts: [],
      note: "逐项合计等于两日差额",
    };
  }

  throw new HostCommandError("lineage-not-found", "未找到该数字对应的明细记录");
}

/**
 * Nit N1: Structured error translator for sync history (run summary + per-account failure reasons).
 * NEVER passes through raw upstream error text verbatim so technical jargon (e.g. "持久化", "SQLite", "ECONNRESET") never leaks into UI.
 * Distinguishes accounts with prior valid (`ok`/`partial`) captures from brand-new accounts whose first sync failed.
 */
function translateSyncError(errorJson: string | null, scope: "run" | "source", hasPriorValidCapture = true): string | null {
  if (!errorJson) return null;
  const retentionPhrase = hasPriorValidCapture ? "已保留上次记录" : "无历史记录";
  let code = "";
  let rawMessage = "";
  try {
    const parsed = JSON.parse(errorJson) as { code?: unknown; message?: unknown };
    if (typeof parsed.code === "string") code = parsed.code.trim().toLowerCase();
    if (typeof parsed.message === "string") rawMessage = parsed.message.trim();
  } catch {
    return scope === "source" ? `同步出错，${retentionPhrase}，稍后重试。` : "同步未完成，稍后重试。";
  }

  // Known internal interruption marker written by reconcileStaleRunningRuns().
  if (code === "run-interrupted" || code === "interrupted" || rawMessage === "上次同步因应用退出而中断") {
    return "上次同步因应用退出而中断";
  }

  switch (code) {
    case "timeout":
    case "connector-timeout":
    case "http-408":
    case "connector-http-408":
    case "http-504":
    case "connector-http-504":
    case "etimedout":
    case "abort_err":
      return scope === "source" ? `连接超时，${retentionPhrase}，稍后重试。` : "同步超时，稍后重试。";
    case "auth-error":
    case "auth-expired":
    case "auth-failed":
    case "connector-auth-failed":
    case "permission-denied":
    case "http-401":
    case "http-403":
    case "connector-http-401":
    case "connector-http-403":
    case "unauthorized":
    case "forbidden":
    case "401":
    case "403":
      return scope === "source" ? `授权失效，${retentionPhrase}，请重新授权。` : "部分来源授权失效，检查后重试。";
    case "rate-limited":
    case "connector-rate-limited":
    case "http-429":
    case "connector-http-429":
    case "rate-limit":
    case "429":
      return scope === "source" ? `请求太频繁，${retentionPhrase}，稍后再试。` : "请求太频繁，稍后再试。";
    case "network-error":
    case "http-502":
    case "http-503":
    case "connector-http-502":
    case "connector-http-503":
    case "network":
    case "econnreset":
    case "econnrefused":
    case "enotfound":
      return scope === "source" ? `网络不稳定，${retentionPhrase}，检查网络后重试。` : "网络不稳定，检查网络后重试。";
    case "partial":
    case "sync-partial-failure":
      return scope === "source"
        ? hasPriorValidCapture
          ? "仅部分持仓，缺失部分沿用上次记录。"
          : "仅部分持仓，无历史记录。"
        : hasPriorValidCapture
          ? "部分账户已同步，其余沿用上次记录。"
          : "部分账户已同步，部分无历史记录。";
    case "invalid-response":
    case "parse-error":
      return scope === "source" ? `返回内容无法识别，${retentionPhrase}，稍后重试。` : "来源返回异常，稍后重试。";
    default:
      return scope === "source" ? `同步出错，${retentionPhrase}，稍后重试。` : "同步未完成，稍后重试。";
  }
}

function buildSyncHistoryInternal(db: DatabaseSync, ledgerMode: LedgerMode, timeZone: string): SyncHistoryResult {
  const isDemo = ledgerMode === "demo";
  const accountMap = new Map<number, AccountMeta>();
  for (const row of db
    .prepare("SELECT id, label, source_kind AS sourceKind, connector_id AS connectorId, institution FROM account")
    .all() as AccountMeta[]) {
    accountMap.set(row.id, row);
  }

  const runRows = db
    .prepare("SELECT id, trigger_kind, slot, state, started_at, ended_at, error_json FROM run ORDER BY id DESC LIMIT 20")
    .all() as Array<{
    id: number;
    trigger_kind: string;
    slot: string | null;
    state: string;
    started_at: string;
    ended_at: string | null;
    error_json: string | null;
  }>;

  const captureStmt = db.prepare(
    "SELECT id, account_id, status, line_count, recorded_at, error_json FROM capture WHERE run_id = ? ORDER BY id ASC",
  );
  const priorValidCaptureStmt = db.prepare(
    `SELECT 1 AS found FROM capture
     WHERE account_id = ?
       AND status IN ('ok', 'partial')
       AND (recorded_at < ? OR (recorded_at = ? AND id < ?))
     LIMIT 1`,
  );
  const missingFxForRunStmt = db.prepare(
    `SELECT DISTINCT i.currency AS currency
     FROM capture c
     JOIN position_line pl ON pl.capture_id = c.id
     JOIN alias_binding ab ON ab.alias_id = pl.alias_id
     JOIN instrument i ON i.id = ab.instrument_id
     WHERE c.run_id = ?
       AND i.currency != 'USD'
       AND NOT EXISTS (
         SELECT 1
         FROM instrument fx
         JOIN price_point pp ON pp.instrument_id = fx.id
         WHERE fx.class = 'cash'
           AND fx.currency = i.currency
           AND pp.price_ccy = 'USD'
       )
     ORDER BY i.currency ASC`,
  );

  const runs: SyncRunView[] = runRows.map((run) => {
    const capRows = captureStmt.all(run.id) as Array<{
      id: number;
      account_id: number;
      status: string;
      line_count: number;
      recorded_at: string;
      error_json: string | null;
    }>;

    let succeededCount = 0;
    let partialCount = 0;
    let failedCount = 0;
    let anyUnhealthyHasPriorValid = false;
    const sources: SyncSourceItemView[] = capRows.map((cap) => {
      let status: SyncSourceItemView["status"] = "ok";
      let statusLabel = "成功";
      if (cap.status === "partial") {
        status = "partial";
        statusLabel = "部分成功";
        partialCount += 1;
      } else if (cap.status === "failed") {
        status = "failed";
        statusLabel = "失败";
        failedCount += 1;
      } else {
        succeededCount += 1;
      }
      const hasPriorValidCapture =
        status === "ok"
          ? true
          : priorValidCaptureStmt.get(cap.account_id, cap.recorded_at, cap.recorded_at, cap.id) !== undefined;
      if (status !== "ok" && hasPriorValidCapture) {
        anyUnhealthyHasPriorValid = true;
      }
      const reason = translateSyncError(cap.error_json, "source", hasPriorValidCapture);
      const acc = accountMap.get(cap.account_id);
      return {
        id: `run-${run.id}-cap-${cap.id}`,
        sourceName: acc?.label ?? `账户 #${cap.account_id}`,
        kindLabel: connectorLabel(acc?.connectorId ?? null, acc?.institution),
        status,
        statusLabel,
        itemSummary: status === "failed" ? "未获取到持仓" : `已记录 ${cap.line_count} 笔持仓`,
        recordedTime: formatLocalDateTime(cap.recorded_at, timeZone),
        reason,
        suggestion:
          status === "failed"
            ? "检查连接或授权后重试"
            : status === "partial"
              ? hasPriorValidCapture
                ? "缺失部分沿用上次记录，稍后再同步"
                : "无历史记录，稍后再同步"
              : null,
      };
    });

    let runErrorCode = "";
    let runErrorMessage = "";
    if (run.error_json) {
      try {
        const parsed = JSON.parse(run.error_json) as { code?: unknown; message?: unknown };
        if (typeof parsed.code === "string") runErrorCode = parsed.code.trim().toLowerCase();
        if (typeof parsed.message === "string") runErrorMessage = parsed.message.trim();
      } catch {
        // Malformed error_json falls through to generic failed status.
      }
    }
    const isSyncPartialFailure =
      run.state === "failed" &&
      (runErrorCode === "sync-partial-failure" ||
        (runErrorCode === "internal-error" && runErrorMessage.startsWith("本次同步部分数据源失败或部分成功")));
    const allAccountsSucceededMissingQuote =
      isSyncPartialFailure && succeededCount > 0 && failedCount === 0 && partialCount === 0;

    let status: SyncRunView["status"];
    if (run.state === "running") {
      status = "running";
    } else if (run.state === "succeeded") {
      status = failedCount > 0 || partialCount > 0 ? "partial" : "ok";
    } else if (isSyncPartialFailure && (succeededCount > 0 || partialCount > 0)) {
      status = "partial";
    } else {
      status = "failed";
    }

    const statusLabelMap: Readonly<Record<SyncRunView["status"], string>> = {
      waiting: "等待中",
      running: isDemo ? "演示同步中" : "同步中",
      ok: isDemo ? "演示同步完成" : "已完成",
      partial: isDemo ? "演示部分完成" : "部分完成",
      failed: "未完成",
    };
    const triggerLabelMap: Readonly<Record<string, string>> = {
      manual: isDemo ? "手动触发（演示）" : "手动同步",
      scheduled: isDemo ? "每日计划（演示）" : "每日定时同步",
      "catch-up": isDemo ? "补录同步（演示）" : "补跑同步",
    };

    const runErrorMsg = translateSyncError(run.error_json, "run", anyUnhealthyHasPriorValid);

    let summary: string;
    if (allAccountsSucceededMissingQuote) {
      const missingFxRows = missingFxForRunStmt.all(run.id) as Array<{ currency: string }>;
      const missingFxCurrencies = missingFxRows.map((r) => r.currency);
      summary =
        missingFxCurrencies.length > 0
          ? `账户已同步（${succeededCount} 项成功），但缺少 ${missingFxCurrencies.join("、")} 汇率，部分持仓暂按原币种展示。`
          : `账户已同步（${succeededCount} 项成功），但缺少部分汇率或行情，未折算持仓暂按原币种展示。`;
    } else if (runErrorMsg !== null) {
      summary = runErrorMsg;
    } else if (status === "running") {
      summary = isDemo ? "演示同步中…" : "同步中…";
    } else {
      summary = `成功 ${succeededCount} 项${partialCount > 0 ? `，部分成功 ${partialCount} 项` : ""}${failedCount > 0 ? `，失败 ${failedCount} 项` : ""}`;
    }

    return {
      runId: run.id,
      isDemo,
      triggerLabel: triggerLabelMap[run.trigger_kind] ?? "同步任务",
      slotLabel: run.slot ?? "即时记录",
      status,
      statusLabel: statusLabelMap[status],
      startedTime: formatLocalDateTime(run.started_at, timeZone),
      endedTime: run.ended_at ? formatLocalDateTime(run.ended_at, timeZone) : null,
      summary,
      succeededCount,
      partialCount,
      failedCount,
      sources,
    };
  });

  const activeRun = runs.find((r) => r.status === "running") ?? null;
  const lastCompleted = runs.find((r) => r.status !== "running") ?? null;
  const lastCompletedSummary = lastCompleted
    ? `${lastCompleted.startedTime} · ${lastCompleted.statusLabel}（${lastCompleted.summary}）`
    : ledgerMode === "live"
      ? "还没有同步记录"
      : "还没有演示同步记录";

  return {
    ledgerMode,
    isSyncing: activeRun !== null,
    activeRunId: activeRun?.runId ?? null,
    lastCompletedSummary,
    runs,
  };
}

function buildSettingsInternal(db: DatabaseSync, ledgerMode: LedgerMode, timeZone: string, now: Instant): SettingsResult {
  const rec = recommendSnapshotSchedule(db, timeZone, undefined, now);
  const displayCurrency = readDisplayCurrency(db);
  const savedSnapshotTime = getSetting(db, SETTING_SNAPSHOT_TIME);
  const snapshotTimeSaved = savedSnapshotTime !== null && /^([01]\d|2[0-3]):[0-5]\d$/.test(savedSnapshotTime);
  const dailySnapshotTime = snapshotTimeSaved && savedSnapshotTime ? savedSnapshotTime : rec.recommendedTime;

  return {
    ledgerMode,
    displayCurrency,
    dailySnapshotTime,
    snapshotTimeSaved,
    recommendedSnapshotTime: rec.recommendedTime,
    recommendationReason: rec.reason,
    detectedMarketsLabel: rec.detectedMarketsLabel,
    scheduleNotice: snapshotTimeSaved ? "已保存 · 错过时唤醒后补同步" : "使用推荐时间",
    backupTitle: "本地备份",
    backupNotice: "数据只在这台 Mac 上，升级前自动备份",
    purgeNotice: "移除账户时可彻底清除相关记录",
    supportedCurrencies: SUPPORTED_CURRENCIES,
  };
}

/** Reconciles leftover state='running' runs from an unclean prior shutdown so sync UI never stays wedged. */
export function reconcileStaleRunningRuns(db: DatabaseSync, now: Instant = nowInstant()): number {
  const repo = createLedgerRepository(db);
  const staleRuns = db.prepare("SELECT id FROM run WHERE state = 'running'").all() as Array<{ id: number }>;
  for (const row of staleRuns) {
    repo.finishRun({
      id: row.id,
      state: "failed",
      endedAt: now,
      error: { code: "internal-error", message: "上次同步因应用退出而中断" },
    });
  }
  return staleRuns.length;
}

/** Seeds the isolated demo ledger ONLY (`demo-ledger.db`). Caller must pass a migrated writer DB. Never called on real `chaosland.db`! */
export function ensureDemoLedgerSeeded(db: DatabaseSync): void {
  if (getSetting(db, DEMO_SEED_MARKER_KEY) === DEMO_SEED_VERSION) return;
  const accountCount = Number((db.prepare("SELECT COUNT(*) AS c FROM account").get() as { c: number } | undefined)?.c ?? 0);
  if (accountCount > 0) return;

  const repo = createLedgerRepository(db);

  // Use 13:35:00.000Z each day (09:35 EDT, after US open and CN/HK close) so prices are fresh
  // under market-calendar staleness across timezones while keeping the same local calendar date from UTC-13 through UTC+10.
  const d1 = mustInstant("2026-06-15T13:35:00.000Z");
  const d2 = mustInstant("2026-06-16T13:35:00.000Z");
  const d3 = mustInstant("2026-06-17T13:35:00.000Z");
  const d4 = mustInstant("2026-06-18T13:35:00.000Z");

  const usBroker = repo.insertAccount({
    source: { kind: "connector", connectorId: DEMO_CONNECTOR_BROKER, externalKey: "demo-us-01" },
    label: "演示美股账户（嘉信模拟）",
    institution: "演示美股券商",
    maskedNumber: "****1024",
    createdAt: d1,
  });
  const hkBroker = repo.insertAccount({
    source: { kind: "connector", connectorId: DEMO_CONNECTOR_BROKER, externalKey: "demo-hk-01" },
    label: "演示港股账户（富途模拟）",
    institution: "演示港股券商",
    maskedNumber: "****8801",
    createdAt: d1,
  });
  const cryptoEx = repo.insertAccount({
    source: { kind: "connector", connectorId: DEMO_CONNECTOR_EXCHANGE, externalKey: "demo-crypto-01" },
    label: "演示数字资产（OKX 模拟）",
    institution: "演示数字资产平台",
    maskedNumber: "****4096",
    createdAt: d1,
  });
  const cnBroker = repo.insertAccount({
    source: { kind: "connector", connectorId: DEMO_CONNECTOR_BROKER, externalKey: "demo-cn-01" },
    label: "演示 A 股账户（华泰模拟）",
    institution: "演示 A 股券商",
    maskedNumber: "****3088",
    createdAt: d1,
  });

  const aapl = repo.insertInstrument(
    { class: "equity", symbol: "AAPL", venue: "NASDAQ", market: "US", currency: mustCcy("USD"), name: "苹果公司" },
    d1,
  );
  const msft = repo.insertInstrument(
    { class: "equity", symbol: "MSFT", venue: "NASDAQ", market: "US", currency: mustCcy("USD"), name: "微软" },
    d1,
  );
  const tencent = repo.insertInstrument(
    { class: "equity", symbol: "0700.HK", venue: "HKEX", market: "HK", currency: mustCcy("HKD"), name: "腾讯控股" },
    d1,
  );
  const moutai = repo.insertInstrument(
    { class: "equity", symbol: "600519.SH", venue: "SSE", market: "CN", currency: mustCcy("CNY"), name: "贵州茅台" },
    d1,
  );
  const btc = repo.insertInstrument(
    { class: "crypto", symbol: "BTC", venue: "SPOT", market: "CRYPTO", currency: mustCcy("USD"), name: "比特币" },
    d1,
  );
  const usdCash = repo.insertInstrument(
    { class: "cash", symbol: "USD", market: "US", currency: mustCcy("USD"), name: "美元现金" },
    d1,
  );

  // Cash instruments for FX conversion (USD per 1 unit of currency)
  const cnyCash = repo.insertInstrument(
    { class: "cash", symbol: "CNY", market: "CN", currency: mustCcy("CNY"), name: "人民币" },
    d1,
  );
  const hkdCash = repo.insertInstrument(
    { class: "cash", symbol: "HKD", market: "HK", currency: mustCcy("HKD"), name: "港币" },
    d1,
  );
  const eurCash = repo.insertInstrument(
    { class: "cash", symbol: "EUR", market: "OTHER", currency: mustCcy("EUR"), name: "欧元" },
    d1,
  );
  const jpyCash = repo.insertInstrument(
    { class: "cash", symbol: "JPY", market: "OTHER", currency: mustCcy("JPY"), name: "日元" },
    d1,
  );

  const bindAlias = (connectorId: number, rawKey: string, rawName: string, instrumentId: number) => {
    const alias = repo.insertAlias({
      scope: { kind: "connector", ref: String(connectorId) },
      rawKey,
      rawName: asUntrusted(rawName),
    });
    repo.insertAliasBinding({
      aliasId: alias.id,
      recordedAt: d1,
      instrumentId,
      by: { kind: "connector", connectorId },
    });
    return alias.id;
  };

  const aliasAapl = bindAlias(DEMO_CONNECTOR_BROKER, "AAPL", "Apple Inc.", aapl.id);
  const aliasMsft = bindAlias(DEMO_CONNECTOR_BROKER, "MSFT", "Microsoft Corp.", msft.id);
  const aliasTencent = bindAlias(DEMO_CONNECTOR_BROKER, "0700.HK", "Tencent Holdings", tencent.id);
  const aliasMoutai = bindAlias(DEMO_CONNECTOR_BROKER, "600519.SH", "Kweichow Moutai", moutai.id);
  const aliasUsd = bindAlias(DEMO_CONNECTOR_BROKER, "USD", "US Dollar Cash", usdCash.id);
  const aliasBtc = bindAlias(DEMO_CONNECTOR_EXCHANGE, "BTC", "Bitcoin", btc.id);

  // 2:1 split on AAPL effective 2026-06-17
  repo.insertCorporateAction({
    instrumentId: aapl.id,
    effectiveDate: "2026-06-17",
    recordedAt: d3,
    kind: "split",
    ratioNum: mustDec("2"),
    ratioDen: mustDec("1"),
    connectorId: DEMO_CONNECTOR_MARKET,
    note: "演示 2:1 拆股",
  });

  // FX rates as USD per 1 unit of foreign currency
  const fxSchedule: Array<{ at: Instant; cnyUsd: string; hkdUsd: string; eurUsd: string; jpyUsd: string }> = [
    { at: d1, cnyUsd: "0.138696", hkdUsd: "0.128041", eurUsd: "1.0846", jpyUsd: "0.006402" },
    { at: d2, cnyUsd: "0.138217", hkdUsd: "0.127959", eurUsd: "1.0822", jpyUsd: "0.006378" },
    { at: d3, cnyUsd: "0.137969", hkdUsd: "0.128074", eurUsd: "1.0858", jpyUsd: "0.006365" },
    { at: d4, cnyUsd: "0.137703", hkdUsd: "0.128123", eurUsd: "1.0875", jpyUsd: "0.006353" },
  ];

  for (const fx of fxSchedule) {
    repo.insertPricePoint({
      instrumentId: cnyCash.id,
      asOf: fx.at,
      recordedAt: fx.at,
      connectorId: DEMO_CONNECTOR_MARKET,
      price: { amount: mustDec(fx.cnyUsd), currency: mustCcy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: hkdCash.id,
      asOf: fx.at,
      recordedAt: fx.at,
      connectorId: DEMO_CONNECTOR_MARKET,
      price: { amount: mustDec(fx.hkdUsd), currency: mustCcy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: eurCash.id,
      asOf: fx.at,
      recordedAt: fx.at,
      connectorId: DEMO_CONNECTOR_MARKET,
      price: { amount: mustDec(fx.eurUsd), currency: mustCcy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: jpyCash.id,
      asOf: fx.at,
      recordedAt: fx.at,
      connectorId: DEMO_CONNECTOR_MARKET,
      price: { amount: mustDec(fx.jpyUsd), currency: mustCcy("USD") },
    });
  }

  const priceSchedule: Array<{ at: Instant; aapl: string; msft: string; tencent: string; moutai: string; btc: string }> = [
    { at: d1, aapl: "200", msft: "430", tencent: "382", moutai: "1520", btc: "66200" },
    { at: d2, aapl: "204", msft: "436.5", tencent: "388.5", moutai: "1536", btc: "67400" },
    { at: d3, aapl: "104.5", msft: "441.2", tencent: "392", moutai: "1548", btc: "68150" },
    { at: d4, aapl: "106.8", msft: "445.6", tencent: "397.4", moutai: "1560", btc: "69300" },
  ];

  for (const p of priceSchedule) {
    repo.insertPricePoint({
      instrumentId: aapl.id,
      asOf: p.at,
      recordedAt: p.at,
      connectorId: DEMO_CONNECTOR_MARKET,
      price: { amount: mustDec(p.aapl), currency: mustCcy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: msft.id,
      asOf: p.at,
      recordedAt: p.at,
      connectorId: DEMO_CONNECTOR_MARKET,
      price: { amount: mustDec(p.msft), currency: mustCcy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: tencent.id,
      asOf: p.at,
      recordedAt: p.at,
      connectorId: DEMO_CONNECTOR_MARKET,
      price: { amount: mustDec(p.tencent), currency: mustCcy("HKD") },
    });
    repo.insertPricePoint({
      instrumentId: moutai.id,
      asOf: p.at,
      recordedAt: p.at,
      connectorId: DEMO_CONNECTOR_MARKET,
      price: { amount: mustDec(p.moutai), currency: mustCcy("CNY") },
    });
    repo.insertPricePoint({
      instrumentId: btc.id,
      asOf: p.at,
      recordedAt: p.at,
      connectorId: DEMO_CONNECTOR_MARKET,
      price: { amount: mustDec(p.btc), currency: mustCcy("USD") },
    });
  }

  const days = [
    {
      slot: "2026-06-15",
      at: d1,
      aaplUs: "50",
      aaplHk: "10",
      msftQty: "20",
      tencentQty: "200",
      moutaiQty: "100",
      btcQty: "0.45",
      cashUsd: "8500",
      cnFailed: false,
    },
    {
      slot: "2026-06-16",
      at: d2,
      aaplUs: "50",
      aaplHk: "10",
      msftQty: "20",
      tencentQty: "200",
      moutaiQty: "100",
      btcQty: "0.45",
      cashUsd: "8500",
      cnFailed: false,
    },
    {
      slot: "2026-06-17",
      at: d3,
      aaplUs: "100",
      aaplHk: "20",
      msftQty: "22",
      tencentQty: "200",
      moutaiQty: "100",
      btcQty: "0.48",
      cashUsd: "6400",
      cnFailed: false,
    },
    {
      slot: "2026-06-18",
      at: d4,
      aaplUs: "100",
      aaplHk: "20",
      msftQty: "22",
      tencentQty: "200",
      moutaiQty: "100",
      btcQty: "0.5",
      cashUsd: "5014",
      cnFailed: true,
    },
  ];

  for (const day of days) {
    const run = repo.insertRun({
      scheduleId: "demo-daily",
      slot: day.slot,
      triggerKind: "scheduled",
      state: "running",
      startedAt: day.at,
    });

    repo.insertCapture({
      accountId: usBroker.id,
      asOf: day.at,
      sourceAsOf: day.at,
      recordedAt: day.at,
      slot: day.slot,
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: [
          { aliasId: aliasAapl, bucket: "main", qty: mustDec(day.aaplUs) },
          { aliasId: aliasMsft, bucket: "main", qty: mustDec(day.msftQty) },
          { aliasId: aliasUsd, bucket: "cash", qty: mustDec(day.cashUsd) },
        ],
      },
    });

    repo.insertCapture({
      accountId: hkBroker.id,
      asOf: day.at,
      sourceAsOf: day.at,
      recordedAt: day.at,
      slot: day.slot,
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: [
          { aliasId: aliasTencent, bucket: "main", qty: mustDec(day.tencentQty) },
          { aliasId: aliasAapl, bucket: "us-margin", qty: mustDec(day.aaplHk) },
        ],
      },
    });

    repo.insertCapture({
      accountId: cryptoEx.id,
      asOf: day.at,
      sourceAsOf: day.at,
      recordedAt: day.at,
      slot: day.slot,
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: [{ aliasId: aliasBtc, bucket: "spot", qty: mustDec(day.btcQty) }],
      },
    });

    repo.insertCapture({
      accountId: cnBroker.id,
      asOf: day.at,
      sourceAsOf: day.at,
      recordedAt: day.at,
      slot: day.slot,
      origin: { kind: "run", runId: run.id },
      outcome: day.cnFailed
        ? { status: "failed", error: { code: "timeout", message: "演示券商连接超时，已沿用上一交易日记录" } }
        : {
            status: "ok",
            lines: [{ aliasId: aliasMoutai, bucket: "main", qty: mustDec(day.moutaiQty) }],
          },
    });

    repo.finishRun({ id: run.id, state: "succeeded", endedAt: day.at });
  }

  setSettingRaw(db, SETTING_DISPLAY_CURRENCY, "USD");
  setSettingRaw(db, DEMO_SEED_MARKER_KEY, DEMO_SEED_VERSION);
}

async function executeDefaultDemoSync(
  db: DatabaseSync,
  now: Instant,
  onRunStarted?: (runId: number) => void,
): Promise<SyncExecutionOutcome> {
  const repo = createLedgerRepository(db);
  const run = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: now });
  onRunStarted?.(run.id);

  // Yield briefly so simultaneous Unix-socket `sync.trigger` requests coalesce onto the same active runId.
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 25);
  });

  const accounts = db.prepare("SELECT id FROM account ORDER BY id ASC").all() as Array<{ id: number }>;
  let succeededCount = 0;

  for (const acc of accounts) {
    const latestCap = db
      .prepare("SELECT id FROM capture WHERE account_id = ? AND status IN ('ok', 'partial') ORDER BY as_of DESC, id DESC LIMIT 1")
      .get(acc.id) as { id: number } | undefined;

    const lines = latestCap
      ? (db
          .prepare(
            "SELECT alias_id, bucket, qty, rep_value_amount, rep_value_ccy FROM position_line WHERE capture_id = ? ORDER BY line_no ASC",
          )
          .all(latestCap.id) as Array<{
          alias_id: number;
          bucket: string;
          qty: string;
          rep_value_amount: string | null;
          rep_value_ccy: string | null;
        }>)
      : [];

    repo.insertCapture({
      accountId: acc.id,
      asOf: now,
      sourceAsOf: now,
      recordedAt: now,
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: lines.map((l) => ({
          aliasId: l.alias_id,
          bucket: l.bucket,
          qty: mustDec(l.qty),
          ...(l.rep_value_amount !== null && l.rep_value_ccy !== null
            ? { reportedValue: { amount: mustDec(l.rep_value_amount), currency: mustCcy(l.rep_value_ccy) } }
            : {}),
        })),
      },
    });
    succeededCount += 1;
  }

  // Refresh demo price_point rows at `now` so Demo Sync produces a consistent, up-to-date snapshot
  // instead of marking every demo instrument/currency as "行情偏旧".
  const latestPrices = db
    .prepare(
      `SELECT instrument_id, connector_id, as_of, recorded_at, price_amount, price_ccy
       FROM (
         SELECT instrument_id, connector_id, as_of, recorded_at, price_amount, price_ccy,
                ROW_NUMBER() OVER (
                  PARTITION BY instrument_id
                  ORDER BY as_of DESC, recorded_at DESC, connector_id DESC
                ) AS rn
         FROM price_point
       )
       WHERE rn = 1
       ORDER BY instrument_id ASC`,
    )
    .all() as Array<{
    instrument_id: number;
    connector_id: number;
    as_of: string;
    recorded_at: string;
    price_amount: string;
    price_ccy: string;
  }>;
  for (const pp of latestPrices) {
    if (pp.as_of === now && pp.recorded_at === now) continue;
    repo.insertPricePoint({
      instrumentId: pp.instrument_id,
      asOf: now,
      connectorId: pp.connector_id,
      recordedAt: now,
      price: { amount: mustDec(pp.price_amount), currency: mustCcy(pp.price_ccy) },
    });
  }

  const endedAt = instantFromDate(new Date(Date.parse(now) + 1000));
  repo.finishRun({ id: run.id, state: "succeeded", endedAt });

  return {
    runId: run.id,
    state: "ok",
    succeededCount,
    failedCount: 0,
    startedAt: now,
    endedAt,
    summary: `演示同步完成，更新 ${succeededCount} 个账户。`,
  };
}

/** Pure read-only query service (runs inside dedicated `chaosland-reader` utilityProcess). */
export function createPortfolioReaderService(
  readerDb: DatabaseSync,
  options: PortfolioReaderOptions = {},
): PortfolioReaderService {
  const ledgerMode: LedgerMode = options.ledgerMode ?? "live";
  const defaultTz = options.defaultTimeZone ?? defaultSystemTimeZone();
  const getNow = options.now ?? nowInstant;
  const cache = createReaderQueryCache();

  return {
    getPortfolioOverview(rawParams?: unknown): PortfolioOverviewResult {
      const params = validatePortfolioOverviewParams(rawParams);
      syncCacheRevision(readerDb, cache);
      return buildOverviewInternal(readerDb, ledgerMode, params, defaultTz, getNow(), cache);
    },

    getPortfolioLineage(rawParams: unknown): LineageDetail {
      const params: PortfolioLineageParams = validatePortfolioLineageParams(rawParams);
      syncCacheRevision(readerDb, cache);
      return buildTargetedLineageInternal(readerDb, params, defaultTz, getNow(), cache);
    },

    getSyncHistory(): SyncHistoryResult {
      return buildSyncHistoryInternal(readerDb, ledgerMode, defaultTz);
    },

    getSettings(timeZone?: string): SettingsResult {
      return buildSettingsInternal(readerDb, ledgerMode, timeZone ?? defaultTz, getNow());
    },
  };
}

/**
 * The effective daily snapshot time (HH:MM, local) used after the Mac wakes from sleep: the saved setting, or the
 * recommended time for the markets held. Read-only.
 */
export function readEffectiveSnapshotTime(db: DatabaseSync, timeZone: string, now: Instant = nowInstant()): string {
  return resolveEffectiveSnapshotTime(db, timeZone, now);
}

/** Sole writer service (runs inside `chaosland-host` utilityProcess). */
export function createPortfolioWriterService(
  writerDb: DatabaseSync,
  options: PortfolioWriterOptions = {},
): PortfolioWriterService {
  const ledgerMode: LedgerMode = options.ledgerMode ?? "live";
  const defaultTz = options.defaultTimeZone ?? defaultSystemTimeZone();
  const getNow = options.now ?? nowInstant;
  const syncExecutor = options.syncExecutor;

  // Important #6: Settle leftover state='running' runs on startup.
  reconcileStaleRunningRuns(writerDb, getNow());

  let activeSync: Promise<SyncTriggerResult> | null = null;
  let activeRunId: number | null = null;

  return {
    updateSettings(rawParams: unknown, timeZone?: string): SettingsResult {
      // Important #3: Strictly validate ALL fields first, then commit atomically in one transaction.
      const params: SettingsUpdateParams = validateSettingsUpdateParams(rawParams);
      const validatedCurrency = params.displayCurrency !== undefined ? parseStrictCurrency(params.displayCurrency) : undefined;
      const validatedTime =
        params.dailySnapshotTime !== undefined ? parseStrictSnapshotTime(params.dailySnapshotTime) : undefined;

      writerDb.exec("BEGIN IMMEDIATE");
      try {
        if (validatedCurrency !== undefined) {
          setSettingRaw(writerDb, SETTING_DISPLAY_CURRENCY, validatedCurrency);
        }
        if (validatedTime !== undefined) {
          setSettingRaw(writerDb, SETTING_SNAPSHOT_TIME, validatedTime);
        }
        writerDb.exec("COMMIT");
      } catch (error) {
        writerDb.exec("ROLLBACK");
        throw error;
      }

      return buildSettingsInternal(writerDb, ledgerMode, timeZone ?? defaultTz, getNow());
    },

    async triggerSync(): Promise<SyncTriggerResult> {
      // Blocker 1: In live mode with no real connectors configured, NEVER fabricate fake snapshots or runs!
      if (ledgerMode === "live" && !syncExecutor) {
        const ts = formatLocalDateTime(getNow(), defaultTz);
        return {
          ledgerMode: "live",
          isDemo: false,
          reused: false,
          runId: null,
          status: "unconfigured",
          statusLabel: "未连接来源",
          summary: "未连接来源，未同步。",
          succeededCount: 0,
          failedCount: 0,
          startedTime: ts,
          endedTime: ts,
        };
      }

      if (activeSync !== null) {
        const result = await activeSync;
        return { ...result, reused: true };
      }

      // Important I6: Register active in-flight slot synchronously before any `await` so concurrent
      // Unix-socket `sync.trigger` calls coalesce onto the exact same runId.
      const started = getNow();
      let resolveSlot!: (value: SyncTriggerResult) => void;
      let rejectSlot!: (reason: unknown) => void;
      const slotPromise = new Promise<SyncTriggerResult>((resolve, reject) => {
        resolveSlot = resolve;
        rejectSlot = reject;
      });
      // Prevent unhandled rejection if no concurrent waiter awaits slotPromise when the primary run rejects.
      slotPromise.catch(() => {});
      activeSync = slotPromise;

      const runPromise = (async (): Promise<SyncTriggerResult> => {
        try {
          const outcome = syncExecutor
            ? await syncExecutor(writerDb, started)
            : await executeDefaultDemoSync(writerDb, started, (id) => {
                activeRunId = id;
              });
          activeRunId = outcome.runId;
          const isDemo = ledgerMode === "demo";
          const res: SyncTriggerResult = {
            ledgerMode,
            isDemo,
            reused: false,
            runId: outcome.runId,
            status: outcome.state,
            statusLabel:
              outcome.state === "ok"
                ? isDemo
                  ? "演示同步完成"
                  : "同步完成"
                : outcome.state === "partial"
                  ? isDemo
                    ? "演示部分完成"
                    : "部分完成"
                  : "同步失败",
            summary: outcome.summary,
            succeededCount: outcome.succeededCount,
            failedCount: outcome.failedCount,
            startedTime: formatLocalDateTime(outcome.startedAt, defaultTz),
            endedTime: formatLocalDateTime(outcome.endedAt, defaultTz),
          };
          resolveSlot(res);
          return res;
        } catch (error) {
          rejectSlot(error);
          throw error;
        } finally {
          activeSync = null;
          activeRunId = null;
        }
      })();

      return runPromise;
    },

    getActiveRunId(): number | null {
      return activeRunId;
    },
  };
}

/** Scans user-facing text for forbidden developer/infrastructure terms. */
export function findForbiddenTechnicalTerms(text: string): string[] {
  const hits: string[] = [];
  for (const term of FORBIDDEN_UI_TERMS) {
    const isAscii = /^[\x20-\x7e]+$/.test(term);
    if (isAscii) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, "i");
      if (re.test(text)) hits.push(term);
    } else if (text.includes(term)) {
      hits.push(term);
    }
  }
  return hits;
}
