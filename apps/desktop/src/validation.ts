import { HostCommandError } from "@chaosland/host/protocol";
import {
  LEDGER_MODES,
  type LedgerMode,
  PORTFOLIO_GROUP_BY_VALUES,
  type PortfolioGroupBy,
  type PortfolioLineageParams,
  type PortfolioOverviewParams,
  type SettingsUpdateParams,
  SUPPORTED_CURRENCY_CODES,
  type SupportedDisplayCurrency,
} from "./desktop-protocol.js";

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function assertPlainObjectOrUndefined(params: unknown): Record<string, unknown> {
  if (params === undefined) return {};
  if (
    typeof params !== "object" ||
    params === null ||
    Array.isArray(params) ||
    Object.getPrototypeOf(params) !== Object.prototype
  ) {
    throw new HostCommandError("bad-request", "请求参数必须是对象");
  }
  return params as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new HostCommandError("unknown-field", `不支持的参数字段：${key}`);
    }
  }
}

/** Strict calendar date validation: rejects non-strings, malformed strings, and impossible dates like 2026-02-30. */
export function parseStrictCalendarDate(value: unknown): string {
  if (typeof value !== "string") {
    throw new HostCommandError("invalid-date", "日期必须为 YYYY-MM-DD 格式字符串");
  }
  const match = DATE_RE.exec(value);
  if (!match) {
    throw new HostCommandError("invalid-date", "日期格式应为 YYYY-MM-DD");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    throw new HostCommandError("invalid-date", "日期超出有效范围");
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new HostCommandError("invalid-date", "所选日期不是真实存在的日历日期");
  }
  return value;
}

export function parseStrictLedgerMode(value: unknown): LedgerMode {
  if (value === undefined) return "live";
  if (typeof value !== "string" || !LEDGER_MODES.includes(value as LedgerMode)) {
    throw new HostCommandError("invalid-mode", "账本模式只能是 live 或 demo");
  }
  return value as LedgerMode;
}

export function parseStrictCurrency(value: unknown): SupportedDisplayCurrency {
  if (typeof value !== "string") {
    throw new HostCommandError("invalid-currency", "显示币种必须为字符串");
  }
  const normalized = value.trim().toUpperCase();
  if (!SUPPORTED_CURRENCY_CODES.includes(normalized as SupportedDisplayCurrency)) {
    throw new HostCommandError("invalid-currency", "不支持所选显示币种");
  }
  return normalized as SupportedDisplayCurrency;
}

export function parseStrictGroupBy(value: unknown): PortfolioGroupBy {
  if (typeof value !== "string" || !PORTFOLIO_GROUP_BY_VALUES.includes(value as PortfolioGroupBy)) {
    throw new HostCommandError("invalid-group", "分组方式无效");
  }
  return value as PortfolioGroupBy;
}

export function parseStrictSnapshotTime(value: unknown): string {
  if (typeof value !== "string" || !HHMM_RE.test(value.trim())) {
    throw new HostCommandError("invalid-time", "每日快照时间请填写 00:00 至 23:59（例如 21:00）");
  }
  return value.trim();
}

export function parseStrictTimeZone(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 80) {
    throw new HostCommandError("invalid-timezone", "时区格式无效");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date(0));
    return value;
  } catch {
    throw new HostCommandError("invalid-timezone", "时区标识无效");
  }
}

export function parseStrictLineageKey(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    throw new HostCommandError("invalid-lineage-key", "数据出处标识无效");
  }
  return value;
}

const OVERVIEW_ALLOWED_KEYS = new Set(["mode", "date", "prevDate", "displayCurrency", "groupBy", "timeZone"]);
const LINEAGE_ALLOWED_KEYS = new Set(["mode", "lineageKey", "date", "prevDate", "displayCurrency", "groupBy", "timeZone"]);
const SETTINGS_UPDATE_ALLOWED_KEYS = new Set(["mode", "displayCurrency", "dailySnapshotTime"]);
const MODE_ONLY_ALLOWED_KEYS = new Set(["mode"]);
const NO_KEYS = new Set<string>();

export function validatePortfolioOverviewParams(raw: unknown): PortfolioOverviewParams {
  const obj = assertPlainObjectOrUndefined(raw);
  assertAllowedKeys(obj, OVERVIEW_ALLOWED_KEYS);

  const mode = parseStrictLedgerMode(obj.mode);
  const date = obj.date === undefined || obj.date === null ? null : parseStrictCalendarDate(obj.date);
  const prevDate = obj.prevDate === undefined || obj.prevDate === null ? null : parseStrictCalendarDate(obj.prevDate);
  const displayCurrency = obj.displayCurrency !== undefined ? parseStrictCurrency(obj.displayCurrency) : undefined;
  const groupBy = obj.groupBy !== undefined ? parseStrictGroupBy(obj.groupBy) : undefined;
  const timeZone = obj.timeZone !== undefined ? parseStrictTimeZone(obj.timeZone) : undefined;

  return {
    mode,
    date,
    prevDate,
    ...(displayCurrency !== undefined ? { displayCurrency } : {}),
    ...(groupBy !== undefined ? { groupBy } : {}),
    ...(timeZone !== undefined ? { timeZone } : {}),
  };
}

export function validatePortfolioLineageParams(raw: unknown): PortfolioLineageParams {
  const obj = assertPlainObjectOrUndefined(raw);
  assertAllowedKeys(obj, LINEAGE_ALLOWED_KEYS);

  const mode = parseStrictLedgerMode(obj.mode);
  const lineageKey = parseStrictLineageKey(obj.lineageKey);
  const date = obj.date === undefined || obj.date === null ? null : parseStrictCalendarDate(obj.date);
  const prevDate = obj.prevDate === undefined || obj.prevDate === null ? null : parseStrictCalendarDate(obj.prevDate);
  const displayCurrency = obj.displayCurrency !== undefined ? parseStrictCurrency(obj.displayCurrency) : undefined;
  const groupBy = obj.groupBy !== undefined ? parseStrictGroupBy(obj.groupBy) : undefined;
  const timeZone = obj.timeZone !== undefined ? parseStrictTimeZone(obj.timeZone) : undefined;

  return {
    mode,
    lineageKey,
    date,
    prevDate,
    ...(displayCurrency !== undefined ? { displayCurrency } : {}),
    ...(groupBy !== undefined ? { groupBy } : {}),
    ...(timeZone !== undefined ? { timeZone } : {}),
  };
}

export function validateSettingsUpdateParams(raw: unknown): SettingsUpdateParams {
  const obj = assertPlainObjectOrUndefined(raw);
  assertAllowedKeys(obj, SETTINGS_UPDATE_ALLOWED_KEYS);

  const mode = parseStrictLedgerMode(obj.mode);
  const displayCurrency = obj.displayCurrency !== undefined ? parseStrictCurrency(obj.displayCurrency) : undefined;
  const dailySnapshotTime = obj.dailySnapshotTime !== undefined ? parseStrictSnapshotTime(obj.dailySnapshotTime) : undefined;

  if (displayCurrency === undefined && dailySnapshotTime === undefined) {
    throw new HostCommandError("bad-request", "请至少指定一项需要修改的设置");
  }

  return {
    mode,
    ...(displayCurrency !== undefined ? { displayCurrency } : {}),
    ...(dailySnapshotTime !== undefined ? { dailySnapshotTime } : {}),
  };
}

export function validateModeOnlyParams(raw: unknown): { readonly mode: LedgerMode } {
  const obj = assertPlainObjectOrUndefined(raw);
  assertAllowedKeys(obj, MODE_ONLY_ALLOWED_KEYS);
  return { mode: parseStrictLedgerMode(obj.mode) };
}

export function validateEmptyParams(raw: unknown): void {
  const obj = assertPlainObjectOrUndefined(raw);
  assertAllowedKeys(obj, NO_KEYS);
}
