import { createHmac } from "node:crypto";
import {
  type Currency,
  type Decimal,
  type Instant,
  instantFromDate,
  type Money,
  parseCurrency,
  parseDecimal,
  parseInstant,
  type SafeError,
  sanitizeError,
} from "@chaosland/kernel";
import type { InstrumentClass } from "@chaosland/ledger";
import { OutboundBlockedError, type OutboundNetworkGuard } from "../network-guard.js";
import { SecretRedactor, type SecretStore } from "../secrets.js";
import type { Clock, ConnectorKind } from "../types.js";
import { describeOpenDFailure } from "./futu-opend-errors.js";

export const BROKER_REPORTED_FUND_VENUE = "FUTU_FUNDS";

export function isBrokerReportedSummaryInstrument(instrumentClass: InstrumentClass, venue: string): boolean {
  return instrumentClass === "fund" && venue === BROKER_REPORTED_FUND_VENUE;
}

export type ConnectorHttpResult<T> =
  | { readonly ok: true; readonly status: number; readonly data: T }
  | { readonly ok: false; readonly status: number | null; readonly error: SafeError };

export function defaultClock(): Clock {
  return { now: () => instantFromDate(new Date()) };
}

export function hmacSha256Hex(secret: string, payload: string, redactor?: SecretRedactor): string {
  const sig = createHmac("sha256", secret).update(payload).digest("hex");
  redactor?.registerEphemeral(sig);
  return sig;
}

export function hmacSha256Base64(secret: string, payload: string, redactor?: SecretRedactor): string {
  const sig = createHmac("sha256", secret).update(payload).digest("base64");
  redactor?.registerEphemeral(sig);
  return sig;
}

export function redactAndSanitizeError(code: string, rawMessage: string, redactor?: SecretRedactor, cause?: unknown): SafeError {
  const effectiveRedactor = redactor ?? new SecretRedactor();
  const safeMsg = effectiveRedactor.redactText(rawMessage);
  const safeCause = cause !== undefined ? effectiveRedactor.redactError(cause, "internal-error") : undefined;
  return effectiveRedactor.redactSafeError(sanitizeError(code, safeMsg, safeCause));
}

export function httpStatusToErrorCode(status: number): string {
  if (status === 401) return "auth-expired";
  if (status === 403) return "permission-denied";
  if (status === 429) return "connector-rate-limited";
  if (status === 408 || status === 504) return "connector-timeout";
  if (status >= 400 && status <= 599) return `connector-http-${status}`;
  return "connector-error";
}

function classifyHttpStatusSummary(status: number): string {
  if (status === 401) return "HTTP 401：密钥认证失败或已过期";
  if (status === 403) return "HTTP 403：接口拒绝访问或权限不足";
  if (status === 404) return "HTTP 404：请求的只读资源不存在";
  if (status === 408 || status === 504) return `HTTP ${status}：上游响应超时`;
  if (status === 429) return "HTTP 429：请求触发上游频率限制";
  if (status >= 400 && status < 500) return `HTTP ${status}：上游拒绝该只读请求`;
  if (status >= 500 && status < 600) return `HTTP ${status}：上游服务暂时不可用`;
  return `HTTP ${status}：上游返回非预期状态`;
}

export function describeConnectorError(error: SafeError): { readonly reason: string; readonly remediation: string } {
  const openD = describeOpenDFailure(error);
  if (openD) return openD;
  const code = error.code.toLowerCase();
  if (code === "auth-expired" || code === "connector-auth-failed" || code === "connector-http-401" || code === "http-401") {
    return {
      reason: "密钥已过期或认证失败",
      remediation: "密钥已过期，请前往设置更新只读 API 密钥",
    };
  }
  if (code === "permission-denied" || code === "connector-http-403" || code === "http-403") {
    return {
      reason: "接口访问被拒绝或权限不足",
      remediation: "请前往设置检查 API 密钥权限、IP 白名单或域名配置",
    };
  }
  if (code === "connector-rate-limited" || code === "rate-limited" || code === "connector-http-429" || code === "http-429") {
    return {
      reason: "请求频率超出平台限制",
      remediation: "请稍后重试，或降低同步频率",
    };
  }
  if (code === "connector-timeout" || code === "timeout" || code === "connector-http-504") {
    return {
      reason: "连接超时",
      remediation: "请检查网络连接或确认本机服务运行正常后重试",
    };
  }
  if (code === "network-error") {
    return {
      reason: "网络连接失败",
      remediation: "请检查网络或确认该数据源服务地址配置正确",
    };
  }
  return {
    reason: error.message || "数据源拉取失败",
    remediation: "请前往设置检查连接器配置后重试",
  };
}

export async function requireSecret(
  store: SecretStore,
  ref: string,
  label: string,
  redactor?: SecretRedactor,
): Promise<{ readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: SafeError }> {
  const val = await store.get(ref);
  if (!val) {
    return {
      ok: false,
      error: redactAndSanitizeError("auth-expired", `未在 Keychain 中找到 ${label} 密钥引用`, redactor),
    };
  }
  redactor?.register(val);
  return { ok: true, value: val };
}

type GuardedRequestOptions = {
  readonly headers?: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly connectorId: number;
  readonly connectorKind: ConnectorKind;
  readonly redactor?: SecretRedactor;
  /** Total time for the request and reading its answer. */
  readonly timeoutMs?: number;
  /** Optional raw JSON text normalizer run before `JSON.parse` (e.g. quoting uint64 IDs). */
  readonly normalizeJsonText?: (raw: string) => string;
};

export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

/**
 * Quotes raw JSON integer literals >= 15 digits for named fields before `JSON.parse`, preventing IEEE-754
 * precision loss on 64-bit identifiers such as Futu `account_id`.
 */
export function preserveJsonUint64Fields(rawText: string, fieldNames: readonly string[]): string {
  if (fieldNames.length === 0) return rawText;
  const escaped = fieldNames.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const re = new RegExp(`("(${escaped})"\\s*:\\s*)(\\d{15,24})(?=\\s*[,}\\]])`, "g");
  return rawText.replace(re, '$1"$3"');
}

/** Stops the request when the caller stops it or when its time is up, whichever comes first. */
function requestSignal(options: GuardedRequestOptions): AbortSignal {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
}

async function handleGuardedJsonResponse<T>(
  response: Response,
  redactor: SecretRedactor,
  signal: AbortSignal,
  normalizeJsonText?: (raw: string) => string,
): Promise<ConnectorHttpResult<T>> {
  if (!response.ok) {
    // V11: Never read or embed raw upstream HTTP error bodies into error messages or persisted SQLite rows.
    await response.body?.cancel().catch(() => {});
    const code = httpStatusToErrorCode(response.status);
    return {
      ok: false,
      status: response.status,
      error: redactAndSanitizeError(code, classifyHttpStatusSummary(response.status), redactor),
    };
  }

  let text: string;
  try {
    text = await response.text();
  } catch {
    return {
      ok: false,
      status: response.status,
      error: signal.aborted
        ? redactAndSanitizeError("connector-timeout", "读取上游响应超时", redactor)
        : redactAndSanitizeError("network-error", "读取上游响应流失败", redactor),
    };
  }

  try {
    const normalized = normalizeJsonText ? normalizeJsonText(text) : text;
    const parsed = JSON.parse(normalized) as T;
    return { ok: true, status: response.status, data: parsed };
  } catch {
    return {
      ok: false,
      status: response.status,
      error: redactAndSanitizeError("parse-error", "响应 JSON 格式无效", redactor),
    };
  }
}

function handleGuardedRequestException(error: unknown, redactor: SecretRedactor): ConnectorHttpResult<never> {
  if (error instanceof OutboundBlockedError) {
    return {
      ok: false,
      status: null,
      error: redactAndSanitizeError("permission-denied", error.message, redactor),
    };
  }
  // The network guard reports a timeout as a plain error carrying this code.
  const isTimeout =
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError" || (error as { code?: unknown }).code === "connector-timeout");
  const safeErr = redactor.redactError(error, isTimeout ? "connector-timeout" : "network-error");
  return {
    ok: false,
    status: null,
    error: redactAndSanitizeError(isTimeout ? "connector-timeout" : "network-error", safeErr.message, redactor),
  };
}

export async function guardedGetJson<T>(
  guard: OutboundNetworkGuard,
  url: URL,
  options: GuardedRequestOptions,
): Promise<ConnectorHttpResult<T>> {
  const redactor = options.redactor ?? new SecretRedactor();
  const signal = requestSignal(options);
  try {
    const response = await guard.fetch(
      url,
      {
        method: "GET",
        ...(options.headers ? { headers: options.headers } : {}),
        signal,
      },
      {
        connectorId: options.connectorId,
        connectorKind: options.connectorKind,
      },
    );
    return await handleGuardedJsonResponse<T>(response, redactor, signal, options.normalizeJsonText);
  } catch (error) {
    return handleGuardedRequestException(error, redactor);
  }
}

export async function guardedReadOnlyQueryPostJson<T>(
  guard: OutboundNetworkGuard,
  url: URL,
  options: GuardedRequestOptions,
): Promise<ConnectorHttpResult<T>> {
  const redactor = options.redactor ?? new SecretRedactor();
  const signal = requestSignal(options);
  try {
    const response = await guard.fetchReadOnlyQueryPost(
      url,
      {
        ...(options.headers ? { headers: options.headers } : {}),
        signal,
      },
      {
        connectorId: options.connectorId,
        connectorKind: options.connectorKind,
      },
    );
    return await handleGuardedJsonResponse<T>(response, redactor, signal, options.normalizeJsonText);
  } catch (error) {
    return handleGuardedRequestException(error, redactor);
  }
}

export async function guardedAllowlistedBodyPostJson<T>(
  guard: OutboundNetworkGuard,
  url: URL,
  body: string,
  options: GuardedRequestOptions,
): Promise<ConnectorHttpResult<T>> {
  const redactor = options.redactor ?? new SecretRedactor();
  const signal = requestSignal(options);
  try {
    const response = await guard.fetchAllowlistedReadOnlyBodyPost(
      url,
      body,
      {
        ...(options.headers ? { headers: options.headers } : {}),
        signal,
      },
      {
        connectorId: options.connectorId,
        connectorKind: options.connectorKind,
      },
    );
    return await handleGuardedJsonResponse<T>(response, redactor, signal, options.normalizeJsonText);
  } catch (error) {
    return handleGuardedRequestException(error, redactor);
  }
}

export function parseDecimalStrict(raw: string | number, field: string): Decimal {
  const str = typeof raw === "number" ? String(raw) : raw.trim();
  const parsed = parseDecimal(str);
  if (!parsed.ok) {
    throw new Error(`Invalid decimal for ${field}`);
  }
  return parsed.value;
}

export function parseCurrencyStrict(raw: string, field: string): Currency {
  const parsed = parseCurrency(raw.trim().toUpperCase());
  if (!parsed.ok) {
    throw new Error(`Invalid currency for ${field}`);
  }
  return parsed.value;
}

export function parseOptionalMoney(
  amountRaw: string | number | null | undefined,
  currencyRaw: string | null | undefined,
  field: string,
): Money | null {
  if (amountRaw === undefined || amountRaw === null || amountRaw === "") return null;
  if (!currencyRaw) return null;
  return {
    amount: parseDecimalStrict(amountRaw, `${field}.amount`),
    currency: parseCurrencyStrict(currencyRaw, `${field}.currency`),
  };
}

export function parseOptionalInstant(raw: string | number | null | undefined): Instant | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return instantFromDate(new Date(raw));
  }
  const trimmed = raw.trim();
  if (/^\d{10,13}$/.test(trimmed)) {
    const num = Number(trimmed);
    const ms = trimmed.length === 10 ? num * 1000 : num;
    return instantFromDate(new Date(ms));
  }
  const direct = parseInstant(trimmed);
  if (direct.ok) return direct.value;
  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    return instantFromDate(new Date(parsedMs));
  }
  return null;
}

export function isPositiveDecimal(dec: Decimal): boolean {
  return dec !== "0" && !dec.startsWith("-");
}

export function isNonZeroDecimal(dec: Decimal): boolean {
  return dec !== "0" && dec !== "-0";
}
