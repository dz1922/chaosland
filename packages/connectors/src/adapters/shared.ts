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
import { OutboundBlockedError, type OutboundNetworkGuard } from "../network-guard.js";
import type { SecretRedactor, SecretStore } from "../secrets.js";
import type { Clock, ConnectorKind } from "../types.js";

export type ConnectorHttpResult<T> =
  | { readonly ok: true; readonly status: number; readonly data: T }
  | { readonly ok: false; readonly status: number | null; readonly error: SafeError };

export function defaultClock(): Clock {
  return { now: () => instantFromDate(new Date()) };
}

export function hmacSha256Hex(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

export function hmacSha256Base64(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64");
}

export function redactAndSanitizeError(code: string, rawMessage: string, redactor?: SecretRedactor, cause?: unknown): SafeError {
  const safeMsg = redactor ? redactor.redactText(rawMessage) : rawMessage;
  const sanitized = sanitizeError(code, safeMsg, cause);
  return redactor ? redactor.redactSafeError(sanitized) : sanitized;
}

export function httpStatusToErrorCode(status: number): string {
  if (status === 401) return "auth-expired";
  if (status === 403) return "permission-denied";
  if (status === 429) return "connector-rate-limited";
  if (status === 408 || status === 504) return "connector-timeout";
  if (status >= 400 && status <= 599) return `connector-http-${status}`;
  return "connector-error";
}

export function describeConnectorError(error: SafeError): { readonly reason: string; readonly remediation: string } {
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

export async function guardedGetJson<T>(
  guard: OutboundNetworkGuard,
  url: URL,
  options: {
    readonly headers?: Record<string, string>;
    readonly signal?: AbortSignal;
    readonly connectorId: number;
    readonly connectorKind: ConnectorKind;
    readonly redactor?: SecretRedactor;
  },
): Promise<ConnectorHttpResult<T>> {
  try {
    const response = await guard.fetch(
      url,
      {
        method: "GET",
        ...(options.headers ? { headers: options.headers } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
      {
        connectorId: options.connectorId,
        connectorKind: options.connectorKind,
      },
    );

    const text = await response.text();
    if (!response.ok) {
      const code = httpStatusToErrorCode(response.status);
      return {
        ok: false,
        status: response.status,
        error: redactAndSanitizeError(code, `HTTP ${response.status}: ${text}`, options.redactor),
      };
    }

    try {
      const parsed = JSON.parse(text) as T;
      return { ok: true, status: response.status, data: parsed };
    } catch {
      return {
        ok: false,
        status: response.status,
        error: redactAndSanitizeError("parse-error", "响应 JSON 格式无效", options.redactor),
      };
    }
  } catch (error) {
    if (error instanceof OutboundBlockedError) {
      return {
        ok: false,
        status: null,
        error: redactAndSanitizeError("permission-denied", error.message, options.redactor),
      };
    }
    const rawMsg = error instanceof Error ? error.message : String(error);
    const isTimeout = error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
    return {
      ok: false,
      status: null,
      error: redactAndSanitizeError(isTimeout ? "connector-timeout" : "network-error", rawMsg, options.redactor),
    };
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
