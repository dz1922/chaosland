import { type Instant, instantFromDate } from "@chaosland/kernel";
import type { SecretRedactor } from "./secrets.js";
import type { Clock, ConnectorKind } from "./types.js";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type OutboundRequestContext = {
  readonly connectorId?: number;
  readonly connectorKind?: ConnectorKind;
};

export type OutboundRequestLogEntry = {
  readonly timestamp: Instant;
  readonly connectorId: number | null;
  readonly connectorKind: ConnectorKind | null;
  readonly method: string;
  readonly origin: string;
  readonly pathname: string;
  readonly redactedQuery: string | null;
  readonly allowed: boolean;
  readonly status?: number;
  readonly blockedReason?: string;
};

export type OutboundAuditReport = {
  readonly ok: boolean;
  readonly totalRequests: number;
  readonly allowedCount: number;
  readonly blockedCount: number;
  readonly configuredOrigins: readonly string[];
  readonly contactedOrigins: readonly string[];
  readonly unauthorizedOrigins: readonly string[];
};

export class OutboundBlockedError extends Error {
  readonly code = "permission-denied";
  readonly origin: string;
  readonly reason: string;

  constructor(origin: string, reason: string) {
    super(`出站请求被拦截（${origin}）：${reason}`);
    this.name = "OutboundBlockedError";
    this.origin = origin;
    this.reason = reason;
  }
}

export type OutboundNetworkGuardOptions = {
  readonly allowedOrigins?: readonly string[];
  /**
   * Loopback hosts (`127.0.0.1`, `localhost`, `[::1]`) are rejected unless explicitly permitted
   * (e.g. when local Futu OpenD or CI replay server is configured).
   */
  readonly allowLoopback?: boolean;
  readonly redactor?: SecretRedactor;
  readonly fetchImpl?: FetchLike;
  readonly clock?: Clock;
};

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const READONLY_HTTP_METHODS = new Set(["GET", "HEAD"]);
const SENSITIVE_QUERY_KEYS =
  /^(?:api[_-]?key|apikey|token|access[_-]?token|secret|signature|sig|passphrase|password|auth|key|usersecret|consumerkey)$/i;

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(lower)) return true;
  if (lower.startsWith("127.")) return true;
  return false;
}

export function normalizeOrigin(input: string): string {
  const parsed = new URL(input);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol '${parsed.protocol}' for outbound origin`);
  }
  return parsed.origin;
}

function redactSearchParams(url: URL, redactor?: SecretRedactor): string | null {
  if (!url.search || url.search === "?") return null;
  const parts: string[] = [];
  for (const [key, value] of url.searchParams.entries()) {
    if (SENSITIVE_QUERY_KEYS.test(key)) {
      parts.push(`${key}=[redacted]`);
    } else {
      const safeVal = redactor ? redactor.redactText(value) : value;
      parts.push(`${key}=${safeVal}`);
    }
  }
  return parts.length > 0 ? `?${parts.join("&")}` : null;
}

/**
 * Enforces N1 & V12 outbound network boundaries:
 * - Only configured connector origins (`protocol + host + port`) are permitted.
 * - Loopback (`127.0.0.1` / `localhost` / `[::1]`) is denied unless explicitly enabled & whitelisted.
 * - Only read-only HTTP methods (`GET` / `HEAD`) are allowed.
 * - Every outbound request is logged with query secrets & registered secret values redacted.
 */
export class OutboundNetworkGuard {
  readonly #allowedOrigins = new Set<string>();
  readonly #allowLoopback: boolean;
  readonly #redactor: SecretRedactor | undefined;
  readonly #fetchImpl: FetchLike;
  readonly #clock: Clock;
  readonly #logs: OutboundRequestLogEntry[] = [];

  constructor(options?: OutboundNetworkGuardOptions) {
    this.#allowLoopback = options?.allowLoopback ?? false;
    this.#redactor = options?.redactor;
    this.#fetchImpl = options?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.#clock = options?.clock ?? { now: () => instantFromDate(new Date()) };

    for (const origin of options?.allowedOrigins ?? []) {
      this.allowOrigin(origin);
    }
  }

  allowOrigin(originOrUrl: string): string {
    const parsed = new URL(originOrUrl);
    const normalized = normalizeOrigin(originOrUrl);
    if (isLoopbackHostname(parsed.hostname) && !this.#allowLoopback) {
      throw new OutboundBlockedError(normalized, "未启用本地回环访问（仅配置 OpenD 或本地回放测试时放行）");
    }
    this.#allowedOrigins.add(normalized);
    return normalized;
  }

  isOriginAllowed(originOrUrl: string): boolean {
    try {
      const parsed = new URL(originOrUrl);
      const normalized = normalizeOrigin(originOrUrl);
      if (isLoopbackHostname(parsed.hostname) && !this.#allowLoopback) {
        return false;
      }
      return this.#allowedOrigins.has(normalized);
    } catch {
      return false;
    }
  }

  getAllowedOrigins(): readonly string[] {
    return [...this.#allowedOrigins].sort();
  }

  getLogs(): readonly OutboundRequestLogEntry[] {
    return [...this.#logs];
  }

  clearLogs(): void {
    this.#logs.length = 0;
  }

  async fetch(input: string | URL, init?: RequestInit, context?: OutboundRequestContext): Promise<Response> {
    const url = input instanceof URL ? new URL(input.toString()) : new URL(input);
    const origin = normalizeOrigin(url.toString());
    const method = (init?.method ?? "GET").toUpperCase();
    const timestamp = this.#clock.now();
    const pathname = this.#redactor ? this.#redactor.redactText(url.pathname) : url.pathname;
    const redactedQuery = redactSearchParams(url, this.#redactor);

    const recordBlocked = (reason: string): never => {
      this.#logs.push({
        timestamp,
        connectorId: context?.connectorId ?? null,
        connectorKind: context?.connectorKind ?? null,
        method,
        origin,
        pathname,
        redactedQuery,
        allowed: false,
        blockedReason: reason,
      });
      throw new OutboundBlockedError(origin, reason);
    };

    if (!READONLY_HTTP_METHODS.has(method)) {
      recordBlocked(`禁止非只读 HTTP 方法 ${method}`);
    }

    if (isLoopbackHostname(url.hostname) && !this.#allowLoopback) {
      recordBlocked("本机回环地址未获授权（仅配置 OpenD 或本地回放测试时放行）");
    }

    if (!this.#allowedOrigins.has(origin)) {
      recordBlocked("目标域名不在已配置连接器的出站白名单内");
    }

    try {
      const response = await this.#fetchImpl(url, { ...init, method });
      this.#logs.push({
        timestamp,
        connectorId: context?.connectorId ?? null,
        connectorKind: context?.connectorKind ?? null,
        method,
        origin,
        pathname,
        redactedQuery,
        allowed: true,
        status: response.status,
      });
      return response;
    } catch (error) {
      const rawMsg = error instanceof Error ? error.message : String(error);
      const safeMsg = this.#redactor ? this.#redactor.redactText(rawMsg) : rawMsg;
      this.#logs.push({
        timestamp,
        connectorId: context?.connectorId ?? null,
        connectorKind: context?.connectorKind ?? null,
        method,
        origin,
        pathname,
        redactedQuery,
        allowed: true,
        blockedReason: safeMsg,
      });
      const sanitizedErr = new Error(safeMsg);
      if (error instanceof Error && "code" in error) {
        (sanitizedErr as { code?: unknown }).code = (error as { code?: unknown }).code;
      }
      throw sanitizedErr;
    }
  }

  auditOutboundLog(): OutboundAuditReport {
    const contacted = new Set<string>();
    const unauthorized = new Set<string>();
    let allowedCount = 0;
    let blockedCount = 0;

    for (const entry of this.#logs) {
      if (entry.allowed) {
        allowedCount += 1;
        contacted.add(entry.origin);
        if (!this.#allowedOrigins.has(entry.origin)) {
          unauthorized.add(entry.origin);
        }
      } else {
        blockedCount += 1;
      }
    }

    return {
      ok: unauthorized.size === 0,
      totalRequests: this.#logs.length,
      allowedCount,
      blockedCount,
      configuredOrigins: this.getAllowedOrigins(),
      contactedOrigins: [...contacted].sort(),
      unauthorizedOrigins: [...unauthorized].sort(),
    };
  }
}
