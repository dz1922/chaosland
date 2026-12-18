import { HostCommandError } from "@chaosland/host/protocol";
import type { LedgerMode } from "./desktop-protocol.js";
import { parseStrictCalendarDate, parseStrictLedgerMode } from "./validation.js";

// Strict allow-list validation for every P7 socket command (same style as `validation.ts`):
// unknown keys are rejected, every value is type/length checked, nothing is coerced silently.

export type Obj = Record<string, unknown>;

export function paramsObject(raw: unknown, allowed: readonly string[]): Obj {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype) {
    throw new HostCommandError("bad-request", "请求参数必须是对象");
  }
  const obj = raw as Obj;
  const allowSet = new Set([...allowed, "mode"]);
  for (const key of Object.keys(obj)) {
    if (!allowSet.has(key)) throw new HostCommandError("unknown-field", `不支持的参数字段：${key}`);
  }
  return obj;
}

export function modeOf(obj: Obj): LedgerMode {
  return parseStrictLedgerMode(obj.mode);
}

function hasControlChars(value: string, allowNewlines: boolean): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0) return true;
    if (allowNewlines && (code === 0x0a || code === 0x0d || code === 0x09)) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function str(
  obj: Obj,
  key: string,
  options: { readonly max: number; readonly min?: number; readonly multiline?: boolean; readonly label?: string },
): string {
  const value = obj[key];
  const label = options.label ?? "填写内容";
  if (typeof value !== "string") throw new HostCommandError("bad-request", `${label}格式不正确`);
  if (value.length > options.max) throw new HostCommandError("bad-request", `${label}太长了`);
  if (value.trim().length < (options.min ?? 1)) throw new HostCommandError("bad-request", `${label}不能为空`);
  if (hasControlChars(value, options.multiline === true)) throw new HostCommandError("bad-request", `${label}包含不支持的字符`);
  return value;
}

export function optStr(
  obj: Obj,
  key: string,
  options: { readonly max: number; readonly multiline?: boolean; readonly label?: string },
): string | undefined {
  if (obj[key] === undefined || obj[key] === null) return undefined;
  const value = obj[key];
  if (typeof value === "string" && value.length === 0) return "";
  return str(obj, key, { ...options, min: 0 });
}

export function int(
  obj: Obj,
  key: string,
  options: { readonly min?: number; readonly max?: number; readonly label?: string } = {},
): number {
  const value = obj[key];
  const min = options.min ?? 0;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new HostCommandError("bad-request", `${options.label ?? "编号"}不正确`);
  }
  return value;
}

export function optInt(
  obj: Obj,
  key: string,
  options: { readonly min?: number; readonly max?: number; readonly label?: string } = {},
): number | undefined {
  if (obj[key] === undefined || obj[key] === null) return undefined;
  return int(obj, key, options);
}

export function bool(obj: Obj, key: string, fallback: boolean): boolean {
  const value = obj[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new HostCommandError("bad-request", "开关选项格式不正确");
  return value;
}

export function oneOf<T extends string>(obj: Obj, key: string, values: readonly T[], label: string): T {
  const value = obj[key];
  if (typeof value !== "string" || !values.includes(value as T)) throw new HostCommandError("bad-request", `${label}不正确`);
  return value as T;
}

export function optOneOf<T extends string>(obj: Obj, key: string, values: readonly T[], label: string): T | undefined {
  if (obj[key] === undefined || obj[key] === null || obj[key] === "") return undefined;
  return oneOf(obj, key, values, label);
}

export function strList(
  obj: Obj,
  key: string,
  options: { readonly maxItems: number; readonly maxLength: number; readonly label: string },
): string[] {
  const value = obj[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > options.maxItems) {
    throw new HostCommandError("bad-request", `${options.label}格式不正确`);
  }
  return value.map((item) => {
    if (typeof item !== "string" || item.length > options.maxLength || hasControlChars(item, false)) {
      throw new HostCommandError("bad-request", `${options.label}格式不正确`);
    }
    return item;
  });
}

export function optDate(obj: Obj, key: string): string | null {
  const value = obj[key];
  if (value === undefined || value === null || value === "") return null;
  return parseStrictCalendarDate(value);
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function hhmm(obj: Obj, key: string): string {
  const value = obj[key];
  if (typeof value !== "string" || !HHMM.test(value)) {
    throw new HostCommandError("invalid-time", "运行时间请使用 24 小时制（00:00 至 23:59）");
  }
  return value;
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function instantParam(obj: Obj, key: string): string {
  const value = obj[key];
  if (typeof value !== "string" || !INSTANT.test(value) || Number.isNaN(Date.parse(value))) {
    throw new HostCommandError("bad-request", "数据截止时间格式不正确");
  }
  return value;
}

const INSTRUMENT_CODE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,30}[A-Za-z0-9])?$/;

export function instrumentCode(obj: Obj, key: string): string {
  const value = obj[key];
  if (typeof value !== "string" || !INSTRUMENT_CODE.test(value.trim())) {
    throw new HostCommandError("bad-request", "证券代码不正确（只能包含字母、数字、点和短横线）");
  }
  return value.trim().toUpperCase();
}

const OPAQUE_ID = /^[A-Za-z0-9_-]{1,80}$/;

export function opaqueId(obj: Obj, key: string, label: string): string {
  const value = obj[key];
  if (typeof value !== "string" || !OPAQUE_ID.test(value)) throw new HostCommandError("bad-request", `${label}不正确`);
  return value;
}
