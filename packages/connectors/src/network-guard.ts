import { createConnection, type Socket } from "node:net";
import { type Instant, instantFromDate } from "@chaosland/kernel";
import { SecretRedactor } from "./secrets.js";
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
   * Loopback hosts (`127.0.0.0/8`, `localhost`, `localhost.`, `[::1]`, IPv4-mapped IPv6 loopback)
   * are rejected unless explicitly permitted (e.g. when local Futu OpenD or CI replay server is configured).
   */
  readonly allowLoopback?: boolean;
  readonly redactor?: SecretRedactor;
  readonly fetchImpl?: FetchLike;
  readonly clock?: Clock;
};

const READONLY_HTTP_METHODS = new Set(["GET", "HEAD"]);

/**
 * Official provider read-only query endpoints that require HTTP POST with an empty body.
 * Every other POST path (including order/trade/withdraw endpoints) is unconditionally rejected.
 */
const READONLY_QUERY_POST_ALLOWLIST: Readonly<Partial<Record<ConnectorKind, ReadonlySet<string>>>> = {
  binance: new Set(["/sapi/v1/asset/get-funding-asset"]),
};

/**
 * Strict allowlist of non-sensitive query parameter names whose values may appear in audit logs.
 * Every other query parameter value is unconditionally masked as `<redacted>`.
 */
const SAFE_QUERY_KEY_ALLOWLIST = new Set([
  "symbol",
  "symbols",
  "interval",
  "adjust",
  "market",
  "markets",
  "currency",
  "start_date",
  "end_date",
  "outputsize",
  "format",
]);

function parseIpv6ToGroups(raw: string): number[] | null {
  const input = raw.toLowerCase();
  if (!input.includes(":")) return null;

  // Handle IPv4 tail inside IPv6 (e.g. ::ffff:127.0.0.1)
  let normalized = input;
  const lastColon = normalized.lastIndexOf(":");
  const tail = normalized.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = tail.split(".");
    if (octets.length !== 4) return null;
    const nums = octets.map((o) => Number(o));
    if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = (((nums[0] ?? 0) << 8) | (nums[1] ?? 0)).toString(16);
    const lo = (((nums[2] ?? 0) << 8) | (nums[3] ?? 0)).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const parts = normalized.split("::");
  if (parts.length > 2) return null;

  const left = parts[0] ? parts[0].split(":").filter((s) => s.length > 0) : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(":").filter((s) => s.length > 0) : [];
  const missing = parts.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (parts.length === 1 && left.length !== 8)) return null;

  const hexGroups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (hexGroups.length !== 8) return null;

  const groups: number[] = [];
  for (const hex of hexGroups) {
    if (!/^[0-9a-f]{1,4}$/.test(hex)) return null;
    groups.push(Number.parseInt(hex, 16));
  }
  return groups;
}

export function isLoopbackHostname(hostname: string): boolean {
  let cleaned = hostname.trim().toLowerCase();
  if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
    cleaned = cleaned.slice(1, -1);
  }
  // Strip trailing DNS root dot(s) such as `localhost.`
  const noTrailingDots = cleaned.replace(/\.+$/, "");
  if (noTrailingDots === "localhost" || noTrailingDots.endsWith(".localhost")) {
    return true;
  }

  // IPv4 127.0.0.0/8
  if (/^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(noTrailingDots)) {
    return true;
  }

  // IPv6 ::1 and IPv4-mapped IPv6 ::ffff:127.0.0.0/8 (both dotted and hex normalized forms)
  const ipv6 = parseIpv6ToGroups(cleaned);
  if (ipv6) {
    const isIpv6Loopback =
      ipv6[0] === 0 &&
      ipv6[1] === 0 &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0 &&
      ipv6[6] === 0 &&
      ipv6[7] === 1;
    if (isIpv6Loopback) return true;

    const isIpv4MappedLoopback =
      ipv6[0] === 0 &&
      ipv6[1] === 0 &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0xffff &&
      (ipv6[6] ?? 0) >> 8 === 0x7f;
    if (isIpv4MappedLoopback) return true;
  }

  return false;
}

function hasUserinfo(parsed: URL): boolean {
  return parsed.username.length > 0 || parsed.password.length > 0;
}

/** `tcp://host:port` of a local program: this machine only, an explicit port and nothing else in the address. */
function normalizeTcpOrigin(parsed: URL): string {
  // Non-HTTP addresses are not canonicalised by `URL` itself, so the host goes through an HTTP one.
  const host = new URL(`http://${parsed.host}`).hostname;
  if (!isLoopbackHostname(host)) {
    throw new OutboundBlockedError(`tcp://${host}`, "直连方式只允许本机地址");
  }
  if (hasUserinfo(parsed) || parsed.port === "" || parsed.port === "0" || parsed.search || parsed.hash) {
    throw new OutboundBlockedError(`tcp://${host}`, "本机地址或端口无效");
  }
  if (parsed.pathname !== "" && parsed.pathname !== "/") {
    throw new OutboundBlockedError(`tcp://${host}`, "本机地址或端口无效");
  }
  return `tcp://${host}:${parsed.port}`;
}

export function normalizeOrigin(input: string): string {
  const parsed = new URL(input);
  if (parsed.protocol === "tcp:") return normalizeTcpOrigin(parsed);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol '${parsed.protocol}' for outbound origin`);
  }
  if (hasUserinfo(parsed)) {
    throw new OutboundBlockedError(parsed.origin, "禁止在出站 URL 中携带 userinfo 凭证");
  }
  return parsed.origin;
}

function redactSearchParams(url: URL, redactor: SecretRedactor): string | null {
  if (!url.search || url.search === "?") return null;
  const parts: string[] = [];
  for (const [key, value] of url.searchParams.entries()) {
    const safeKey = redactor.redactText(key);
    if (SAFE_QUERY_KEY_ALLOWLIST.has(key.toLowerCase())) {
      parts.push(`${safeKey}=${redactor.redactText(value)}`);
    } else {
      parts.push(`${safeKey}=<redacted>`);
    }
  }
  return parts.length > 0 ? `?${parts.join("&")}` : null;
}

function buildSafeTransportErrorSummary(
  error: unknown,
  redactor: SecretRedactor,
): { readonly code: string; readonly summary: string } {
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return { code: "connector-timeout", summary: "出站网络请求超时" };
  }
  const rawCode =
    typeof error === "object" && error !== null && "code" in error && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : typeof error === "object" &&
          error !== null &&
          "cause" in error &&
          typeof (error as { cause?: unknown }).cause === "object" &&
          (error as { cause?: unknown }).cause !== null &&
          "code" in (error as { cause: object }).cause &&
          typeof (error as { cause: { code?: unknown } }).cause.code === "string"
        ? (error as { cause: { code: string } }).cause.code
        : null;

  if (rawCode && /^[A-Z0-9_-]{2,40}$/i.test(rawCode)) {
    const safeCode = redactor.redactText(rawCode);
    return { code: "network-error", summary: `出站网络请求失败（${safeCode}）` };
  }
  return { code: "network-error", summary: "出站网络请求失败" };
}

const LOCALHOST_CALLBACK_RE = /^http:\/\/localhost:\d{1,5}\/callback$/;
const FUTU_WRITE_SCOPE_RE = /\b(?:trade|quote):write\b/i;

function isAllowedFutuOpenApiPost(pathname: string, init: RequestInit | undefined): boolean {
  const body = init?.body;
  if (typeof body !== "string" || body.length === 0 || body.length > 65_536) return false;

  if (pathname === "/api/v1.0/quote/snapshot") {
    try {
      const parsed = JSON.parse(body) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
      const keys = Object.keys(parsed);
      if (keys.length !== 1 || keys[0] !== "code_list") return false;
      const list = (parsed as { code_list?: unknown }).code_list;
      return (
        Array.isArray(list) &&
        list.length >= 1 &&
        list.length <= 400 &&
        list.every((c) => typeof c === "string" && c.trim().length > 0 && c.length <= 64)
      );
    } catch {
      return false;
    }
  }

  if (pathname === "/oauth2/register") {
    try {
      const parsed = JSON.parse(body) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
      const obj = parsed as Record<string, unknown>;
      if (obj.token_endpoint_auth_method !== "none") return false;
      if (!Array.isArray(obj.redirect_uris) || obj.redirect_uris.length === 0) return false;
      if (!obj.redirect_uris.every((u) => typeof u === "string" && LOCALHOST_CALLBACK_RE.test(u))) return false;
      if (typeof obj.scope === "string" && FUTU_WRITE_SCOPE_RE.test(obj.scope)) return false;
      return true;
    } catch {
      return false;
    }
  }

  if (pathname === "/oauth2/token") {
    const params = new URLSearchParams(body);
    const grantType = params.get("grant_type");
    if (grantType !== "authorization_code" && grantType !== "refresh_token") return false;
    const scope = params.get("scope");
    if (scope && FUTU_WRITE_SCOPE_RE.test(scope)) return false;
    return true;
  }

  return false;
}

function isAllowedReadOnlyQueryPost(
  method: string,
  pathname: string,
  init: RequestInit | undefined,
  context: OutboundRequestContext | undefined,
): boolean {
  if (method !== "POST") return false;
  const kind = context?.connectorKind;
  if (!kind) return false;
  if (kind === "futu-openapi") {
    return isAllowedFutuOpenApiPost(pathname, init);
  }
  if (init?.body !== undefined && init.body !== null) return false;
  const allowedPaths = READONLY_QUERY_POST_ALLOWLIST[kind];
  return allowedPaths?.has(pathname) === true;
}

/**
 * Enforces N1 & V12 outbound network boundaries:
 * - Only configured connector origins (`protocol + host + port`) are permitted.
 * - Rejects `userinfo` in both allowlist configuration and every outbound request.
 * - Loopback (`127.0.0.0/8` / `localhost` / `localhost.` / `[::1]` / IPv4-mapped IPv6) is denied unless explicitly enabled & whitelisted.
 * - Enforces `redirect: "manual"` (non-overridable) and rejects every 3xx redirect to prevent allowlist bypass.
 * - Only read-only HTTP methods (`GET` / `HEAD`) or explicitly allowlisted empty-body read-only query POST endpoints are permitted.
 * - Raw connections exist only through `openLocalTcp`: configured `tcp://` address, this machine only.
 * - Every outbound request is logged with non-allowlisted query parameters masked as `<redacted>` and mandatory secret redaction.
 */
export class OutboundNetworkGuard {
  readonly #allowedOrigins = new Set<string>();
  readonly #allowLoopback: boolean;
  readonly #redactor: SecretRedactor;
  readonly #fetchImpl: FetchLike;
  readonly #clock: Clock;
  readonly #logs: OutboundRequestLogEntry[] = [];

  constructor(options?: OutboundNetworkGuardOptions) {
    this.#allowLoopback = options?.allowLoopback ?? false;
    this.#redactor = options?.redactor ?? new SecretRedactor();
    this.#fetchImpl = options?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.#clock = options?.clock ?? { now: () => instantFromDate(new Date()) };

    for (const origin of options?.allowedOrigins ?? []) {
      this.allowOrigin(origin);
    }
  }

  allowOrigin(originOrUrl: string): string {
    const parsed = new URL(originOrUrl);
    if (hasUserinfo(parsed)) {
      throw new OutboundBlockedError(parsed.origin, "禁止在出站白名单 URL 中携带 userinfo 凭证");
    }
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
      if (hasUserinfo(parsed)) {
        return false;
      }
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

  /**
   * Executes an official empty-body read-only query endpoint that requires HTTP POST
   * (strictly gated by `READONLY_QUERY_POST_ALLOWLIST`).
   */
  async fetchReadOnlyQueryPost(
    input: string | URL,
    init?: Omit<RequestInit, "method" | "body" | "redirect">,
    context?: OutboundRequestContext,
  ): Promise<Response> {
    return this.fetch(input, { ...init, method: "POST" }, context);
  }

  /**
   * Executes a strictly allowlisted read-only query or OAuth PKCE POST endpoint with a serialized string body
   * (gated by `isAllowedReadOnlyQueryPost` — all trading/order endpoints are unconditionally blocked).
   */
  async fetchAllowlistedReadOnlyBodyPost(
    input: string | URL,
    body: string,
    init?: Omit<RequestInit, "method" | "body" | "redirect">,
    context?: OutboundRequestContext,
  ): Promise<Response> {
    return this.fetch(input, { ...init, method: "POST", body }, context);
  }

  async fetch(input: string | URL, init?: RequestInit, context?: OutboundRequestContext): Promise<Response> {
    const url = input instanceof URL ? new URL(input.toString()) : new URL(input);
    const origin = url.origin;
    const method = (init?.method ?? "GET").toUpperCase();
    const timestamp = this.#clock.now();
    const pathname = this.#redactor.redactText(url.pathname);
    const redactedQuery = redactSearchParams(url, this.#redactor);

    const recordBlocked = (reason: string, status?: number): never => {
      this.#logs.push({
        timestamp,
        connectorId: context?.connectorId ?? null,
        connectorKind: context?.connectorKind ?? null,
        method,
        origin,
        pathname,
        redactedQuery,
        allowed: false,
        ...(status !== undefined ? { status } : {}),
        blockedReason: this.#redactor.redactText(reason),
      });
      throw new OutboundBlockedError(origin, reason);
    };

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      recordBlocked(`不支持的出站协议 ${url.protocol}`);
    }

    if (hasUserinfo(url)) {
      recordBlocked("禁止在出站 URL 中携带 userinfo 凭证");
    }

    if (!READONLY_HTTP_METHODS.has(method) && !isAllowedReadOnlyQueryPost(method, url.pathname, init, context)) {
      recordBlocked(`禁止非只读 HTTP 方法 ${method}`);
    }

    if (isLoopbackHostname(url.hostname) && !this.#allowLoopback) {
      recordBlocked("本机回环地址未获授权（仅配置 OpenD 或本地回放测试时放行）");
    }

    if (!this.#allowedOrigins.has(origin)) {
      recordBlocked("目标域名不在已配置连接器的出站白名单内");
    }

    // Force `redirect: "manual"` AFTER spreading `init` so callers can NEVER override it.
    const safeInit: RequestInit = {
      ...init,
      method,
      redirect: "manual",
    };

    let response: Response;
    try {
      response = await this.#fetchImpl(url, safeInit);
    } catch (error) {
      const { code, summary } = buildSafeTransportErrorSummary(error, this.#redactor);
      this.#logs.push({
        timestamp,
        connectorId: context?.connectorId ?? null,
        connectorKind: context?.connectorKind ?? null,
        method,
        origin,
        pathname,
        redactedQuery,
        allowed: true,
        blockedReason: summary,
      });
      const sanitizedErr = new Error(summary);
      (sanitizedErr as { code?: string }).code = code;
      throw sanitizedErr;
    }

    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      void response.body?.cancel().catch(() => {});
      recordBlocked("禁止出站 HTTP 重定向（3xx），防止绕过出站域名白名单", response.status);
    }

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
  }

  /**
   * Opens a direct connection to a configured local program (Futu OpenD). The only way a connector gets a raw
   * connection: same allowlist, loopback switch and audit log as `fetch`, and only ever to this machine.
   */
  openLocalTcp(host: string, port: number, context?: OutboundRequestContext): Socket {
    const requested = `tcp://${host}:${port}`;
    let origin = requested;
    let blockedReason: string | null = null;
    try {
      origin = normalizeOrigin(requested);
      if (!this.#allowLoopback) blockedReason = "本机回环地址未获授权（仅配置 OpenD 或本地回放测试时放行）";
      else if (!this.#allowedOrigins.has(origin)) blockedReason = "目标地址不在已配置连接器的出站白名单内";
    } catch (error) {
      blockedReason = error instanceof OutboundBlockedError ? error.reason : "本机地址或端口无效";
    }
    this.#logs.push({
      timestamp: this.#clock.now(),
      connectorId: context?.connectorId ?? null,
      connectorKind: context?.connectorKind ?? null,
      method: "TCP",
      origin: this.#redactor.redactText(origin),
      pathname: "/",
      redactedQuery: null,
      allowed: blockedReason === null,
      ...(blockedReason !== null ? { blockedReason } : {}),
    });
    if (blockedReason !== null) throw new OutboundBlockedError(origin, blockedReason);

    const socket = createConnection({ host: new URL(origin).hostname.replace(/^\[|\]$/g, ""), port });
    socket.once("connect", () => {
      // A local name must also have led to this machine.
      if (!isLoopbackHostname(socket.remoteAddress ?? "")) {
        socket.destroy(new OutboundBlockedError(origin, "直连方式只允许本机地址"));
      }
    });
    return socket;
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
