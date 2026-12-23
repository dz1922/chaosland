import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { SafeError } from "@chaosland/kernel";
import { guardedAllowlistedBodyPostJson, redactAndSanitizeError } from "./adapters/shared.js";
import type { OutboundNetworkGuard } from "./network-guard.js";
import { auditKeyPermissions, SecretRedactor } from "./secrets.js";
import type { PermissionAuditResult } from "./types.js";

export const FUTU_OPENAPI_DEFAULT_ORIGIN = "https://webapi.futunn.com";
export const FUTU_OPENAPI_AUTHORIZE_PATH = "/oauth2/authorize/confirm";
export const FUTU_OPENAPI_READONLY_SCOPE = "quote:read trade:read";
export const FUTU_OAUTH_DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

export type FutuOAuthTokens = {
  readonly clientId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAtMs: number;
  readonly scope: string;
  readonly scopes: readonly string[];
  readonly permissionAudit: PermissionAuditResult;
};

export type FutuOAuthTokenMeta = {
  readonly expiresAtMs: number;
  readonly scope: string;
};

export type FutuOAuthFlowHandle = {
  readonly authorizeUrl: string;
  readonly redirectUri: string;
  readonly clientId: string;
  readonly waitForTokens: (signal?: AbortSignal) => Promise<FutuOAuthTokens>;
  readonly cancel: (reason?: string) => void;
};

export type StartFutuOAuthFlowOptions = {
  readonly baseUrl?: string;
  readonly networkGuard: OutboundNetworkGuard;
  readonly redactor?: SecretRedactor;
  readonly clientName?: string;
  readonly connectorId?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
};

type FutuRegisterResponse = {
  readonly client_id?: string;
  readonly error?: string;
  readonly error_description?: string;
};

type FutuTokenResponse = {
  readonly access_token?: string;
  readonly token_type?: string;
  readonly expires_in?: number | string;
  readonly refresh_token?: string;
  readonly scope?: string;
  readonly error?: string;
  readonly error_description?: string;
};

export function parseFutuScopeList(scopeRaw: string | undefined): readonly string[] {
  if (!scopeRaw) return [];
  return scopeRaw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function serializeFutuTokenMeta(meta: FutuOAuthTokenMeta): string {
  return JSON.stringify({
    expiresAtMs: Math.trunc(meta.expiresAtMs),
    scope: meta.scope,
  });
}

export function parseFutuTokenMeta(raw: string | null | undefined): FutuOAuthTokenMeta | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const obj = parsed as { expiresAtMs?: unknown; scope?: unknown };
    const expiresAtMs = typeof obj.expiresAtMs === "number" && Number.isFinite(obj.expiresAtMs) ? obj.expiresAtMs : 0;
    const scope = typeof obj.scope === "string" ? obj.scope : "";
    return { expiresAtMs, scope };
  } catch {
    return null;
  }
}

export function validateFutuAuthorizeUrl(rawUrl: string, expectedOrigin: string = FUTU_OPENAPI_DEFAULT_ORIGIN): URL {
  const expected = new URL(expectedOrigin);
  const parsed = new URL(rawUrl);
  if (parsed.origin !== expected.origin || parsed.pathname !== FUTU_OPENAPI_AUTHORIZE_PATH) {
    throw new Error("富途授权链接校验失败");
  }
  return parsed;
}

function generateCodeVerifier(): string {
  return randomBytes(48).toString("base64url");
}

function computeCodeChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

function generateState(): string {
  return randomBytes(24).toString("hex");
}

function safeStateEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function callbackHtml(title: string, detail: string, ok: boolean): string {
  const badgeColor = ok ? "#16a34a" : "#dc2626";
  const badgeText = ok ? "授权成功" : "授权未完成";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; }
  .card { max-width: 420px; width: calc(100% - 32px); background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.35); }
  .badge { display: inline-block; font-size: 13px; font-weight: 600; padding: 4px 10px; border-radius: 999px; background: ${badgeColor}22; color: ${badgeColor}; border: 1px solid ${badgeColor}55; margin-bottom: 14px; }
  h1 { margin: 0 0 10px; font-size: 20px; line-height: 1.35; }
  p { margin: 0; font-size: 14px; line-height: 1.65; color: #cbd5e1; }
</style>
</head>
<body>
  <div class="card">
    <span class="badge">${badgeText}</span>
    <h1>${title}</h1>
    <p>${detail}</p>
  </div>
</body>
</html>`;
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    "cache-control": "no-store",
  });
  res.end(html);
}

function parseExpiresInSeconds(raw: number | string | undefined): number {
  const num = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  if (!Number.isFinite(num) || num <= 0) return 7200;
  return Math.max(60, Math.min(Math.trunc(num), 86_400 * 30));
}

function normalizeBaseUrl(raw: string | undefined): URL {
  const url = new URL(raw ?? FUTU_OPENAPI_DEFAULT_ORIGIN);
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
    throw new Error("富途在线接口必须使用安全连接");
  }
  return url;
}

export async function refreshFutuOAuthToken(options: {
  readonly baseUrl?: string;
  readonly networkGuard: OutboundNetworkGuard;
  readonly redactor?: SecretRedactor;
  readonly clientId: string;
  readonly refreshToken: string;
  readonly previousScope?: string;
  readonly connectorId?: number;
  readonly signal?: AbortSignal;
}): Promise<{ readonly ok: true; readonly tokens: FutuOAuthTokens } | { readonly ok: false; readonly error: SafeError }> {
  const redactor = options.redactor ?? new SecretRedactor();
  redactor.register(options.refreshToken);
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const tokenUrl = new URL("/oauth2/token", baseUrl);

  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: options.refreshToken,
    client_id: options.clientId,
  });

  const res = await guardedAllowlistedBodyPostJson<FutuTokenResponse>(options.networkGuard, tokenUrl, form.toString(), {
    connectorId: options.connectorId ?? 0,
    connectorKind: "futu-openapi",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    redactor,
    ...(options.signal ? { signal: options.signal } : {}),
  });

  if (!res.ok) {
    return {
      ok: false,
      error:
        res.status === 400 || res.status === 401
          ? redactAndSanitizeError("auth-expired", "富途授权已过期或已撤销，请重新授权", redactor)
          : res.error,
    };
  }

  const data = res.data;
  if (data.error || !data.access_token || data.access_token.trim().length === 0) {
    return {
      ok: false,
      error: redactAndSanitizeError("auth-expired", "富途刷新授权失败，请重新授权", redactor),
    };
  }

  const accessToken = data.access_token.trim();
  // Futu OAuth docs state refresh does not rotate refresh_token; keep the original if none is returned.
  const refreshToken = data.refresh_token?.trim() || options.refreshToken;
  redactor.register(accessToken);
  redactor.register(refreshToken);

  const effectiveScope =
    data.scope && data.scope.trim().length > 0 ? data.scope.trim() : options.previousScope || FUTU_OPENAPI_READONLY_SCOPE;
  const scopes = parseFutuScopeList(effectiveScope);
  const permissionAudit = auditKeyPermissions("futu-openapi", scopes);
  if (permissionAudit.status === "dangerous") {
    return {
      ok: false,
      error: redactAndSanitizeError("permission-denied", "检测到写权限或交易权限，已拒绝使用该富途授权", redactor),
    };
  }

  const expiresInSec = parseExpiresInSeconds(data.expires_in);
  return {
    ok: true,
    tokens: {
      clientId: options.clientId,
      accessToken,
      refreshToken,
      expiresAtMs: Date.now() + expiresInSec * 1000,
      scope: effectiveScope,
      scopes,
      permissionAudit,
    },
  };
}

async function listenLoopback(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{
  readonly port: number;
  readonly close: () => void;
}> {
  const ipv4Server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    ipv4Server.once("error", reject);
    ipv4Server.listen(0, "127.0.0.1", () => {
      ipv4Server.off("error", reject);
      resolve();
    });
  });

  const addr = ipv4Server.address();
  if (!addr || typeof addr === "string") {
    ipv4Server.close();
    throw new Error("无法启动本机授权回调监听");
  }
  const port = addr.port;

  // Also opportunistically bind IPv6 loopback on the same port so macOS browsers resolving `localhost` to `::1`
  // connect on the first packet without waiting for Happy Eyeballs fallback.
  const servers: Server[] = [ipv4Server];
  const ipv6Server = createServer(handler);
  await new Promise<void>((resolve) => {
    const done = (): void => {
      ipv6Server.removeAllListeners("error");
      ipv6Server.removeAllListeners("listening");
      resolve();
    };
    ipv6Server.once("error", () => {
      try {
        ipv6Server.close();
      } catch {
        // ignore
      }
      done();
    });
    ipv6Server.once("listening", () => {
      servers.push(ipv6Server);
      done();
    });
    try {
      ipv6Server.listen(port, "::1");
    } catch {
      done();
    }
  });

  let closed = false;
  return {
    port,
    close: () => {
      if (closed) return;
      closed = true;
      for (const s of servers) {
        try {
          s.close();
          s.closeAllConnections?.();
        } catch {
          // ignore
        }
      }
    },
  };
}

/**
 * Starts a read-only Futu OpenAPI OAuth 2.1 + PKCE session:
 * 1. Binds an ephemeral local callback listener on loopback port 0.
 * 2. Registers a public PKCE client via `POST /oauth2/register` (`quote:read trade:read`).
 * 3. Returns the verified authorize URL for the host to open in the user's browser and a waiter for the callback.
 */
export async function startFutuOAuthFlow(options: StartFutuOAuthFlowOptions): Promise<FutuOAuthFlowHandle> {
  const redactor = options.redactor ?? new SecretRedactor();
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const timeoutMs = options.timeoutMs ?? FUTU_OAUTH_DEFAULT_TIMEOUT_MS;

  const codeVerifier = generateCodeVerifier();
  const codeChallenge = computeCodeChallenge(codeVerifier);
  const expectedState = generateState();
  redactor.registerEphemeral(codeVerifier);

  let settled = false;
  let resolveCallback!: (code: string) => void;
  let rejectCallback!: (err: Error) => void;
  const callbackPromise = new Promise<string>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  // Avoid unhandled rejection if caller cancels before awaiting `waitForTokens()`.
  callbackPromise.catch(() => {});

  const listener = await listenLoopback((req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }
    const reqUrl = new URL(req.url ?? "/", "http://localhost");
    if (reqUrl.pathname !== "/callback") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (settled) {
      sendHtml(res, 200, callbackHtml("授权已处理", "你可以关闭此页面，回到 chaosland 查看连接状态。", true));
      return;
    }

    const oauthError = reqUrl.searchParams.get("error");
    if (oauthError) {
      settled = true;
      const denied = oauthError === "access_denied";
      const msg = denied ? "你在富途页面取消了授权" : "富途拒绝了本次授权请求，请稍后重试";
      sendHtml(res, 200, callbackHtml(denied ? "已取消授权" : "授权失败", `${msg}。你可以关闭此页面并回到 chaosland。`, false));
      listener.close();
      rejectCallback(new Error(msg));
      return;
    }

    const returnedState = reqUrl.searchParams.get("state") ?? "";
    const code = reqUrl.searchParams.get("code")?.trim() ?? "";
    if (!returnedState || !safeStateEquals(returnedState, expectedState)) {
      sendHtml(res, 400, callbackHtml("授权校验未通过", "本次回调状态不匹配，请回到 chaosland 重新发起授权。", false));
      return;
    }
    if (!code) {
      settled = true;
      sendHtml(res, 400, callbackHtml("未收到授权凭证", "请回到 chaosland 重新发起富途授权。", false));
      listener.close();
      rejectCallback(new Error("未收到富途授权码"));
      return;
    }

    settled = true;
    sendHtml(
      res,
      200,
      callbackHtml("富途只读授权已完成", "chaosland 正在完成连接并验证只读权限，你可以关闭此标签页并返回应用。", true),
    );
    listener.close();
    resolveCallback(code);
  });

  const redirectUri = `http://localhost:${listener.port}/callback`;

  let clientId: string;
  try {
    const registerUrl = new URL("/oauth2/register", baseUrl);
    const registerPayload = JSON.stringify({
      client_name: options.clientName ?? "chaosland",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: FUTU_OPENAPI_READONLY_SCOPE,
    });

    const regRes = await guardedAllowlistedBodyPostJson<FutuRegisterResponse>(
      options.networkGuard,
      registerUrl,
      registerPayload,
      {
        connectorId: options.connectorId ?? 0,
        connectorKind: "futu-openapi",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        redactor,
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );

    if (!regRes.ok || !regRes.data.client_id || regRes.data.client_id.trim().length === 0) {
      throw new Error(regRes.ok ? "富途服务未返回有效的客户端标识" : regRes.error.message || "无法向富途发起授权注册");
    }
    clientId = regRes.data.client_id.trim();
  } catch (err) {
    settled = true;
    listener.close();
    throw err;
  }

  const authorizeUrlObj = new URL(FUTU_OPENAPI_AUTHORIZE_PATH, baseUrl);
  const query = new URLSearchParams({
    client_id: clientId,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    redirect_uri: redirectUri,
    response_type: "code",
    scope: FUTU_OPENAPI_READONLY_SCOPE,
    state: expectedState,
  });
  authorizeUrlObj.search = query.toString().replace(/\+/g, "%20");
  const authorizeUrl = authorizeUrlObj.toString();

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    listener.close();
    rejectCallback(new Error("等待浏览器完成富途授权超时，请重新点击授权"));
  }, timeoutMs);
  timer.unref?.();

  const cancel = (reason = "已取消富途授权"): void => {
    clearTimeout(timer);
    if (settled) return;
    settled = true;
    listener.close();
    rejectCallback(new Error(reason));
  };

  const waitForTokens = async (waitSignal?: AbortSignal): Promise<FutuOAuthTokens> => {
    const onAbort = (): void => cancel("已取消富途授权");
    if (waitSignal?.aborted) {
      onAbort();
    } else {
      waitSignal?.addEventListener("abort", onAbort, { once: true });
    }

    let authCode: string;
    try {
      authCode = await callbackPromise;
    } finally {
      clearTimeout(timer);
      waitSignal?.removeEventListener("abort", onAbort);
      listener.close();
    }

    redactor.registerEphemeral(authCode);

    const tokenUrl = new URL("/oauth2/token", baseUrl);
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: authCode,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    });

    const tokenRes = await guardedAllowlistedBodyPostJson<FutuTokenResponse>(options.networkGuard, tokenUrl, form.toString(), {
      connectorId: options.connectorId ?? 0,
      connectorKind: "futu-openapi",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      redactor,
      ...(waitSignal ? { signal: waitSignal } : {}),
    });

    if (!tokenRes.ok) {
      throw new Error(tokenRes.error.message || "富途授权凭证交换失败，请重试");
    }

    const data = tokenRes.data;
    if (data.error || !data.access_token || !data.refresh_token) {
      throw new Error("富途未返回完整的只读授权凭证，请重新授权");
    }

    const accessToken = data.access_token.trim();
    const refreshToken = data.refresh_token.trim();
    redactor.register(accessToken);
    redactor.register(refreshToken);

    // Per RFC 6749 §5.1, `scope` is optional when identical to the requested scope; always audit returned scope verbatim.
    const effectiveScope = data.scope && data.scope.trim().length > 0 ? data.scope.trim() : FUTU_OPENAPI_READONLY_SCOPE;
    const scopes = parseFutuScopeList(effectiveScope);
    const permissionAudit = auditKeyPermissions("futu-openapi", scopes);
    const expiresInSec = parseExpiresInSeconds(data.expires_in);

    return {
      clientId,
      accessToken,
      refreshToken,
      expiresAtMs: Date.now() + expiresInSec * 1000,
      scope: effectiveScope,
      scopes,
      permissionAudit,
    };
  };

  return {
    authorizeUrl,
    redirectUri,
    clientId,
    waitForTokens,
    cancel,
  };
}
