import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { InstrumentId } from "@chaosland/ledger";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditAdapterSourceReadOnly,
  auditConnectorReadOnly,
  auditKeyPermissions,
  createFutuOpenApiConnector,
  InMemorySecretStore,
  OutboundBlockedError,
  OutboundNetworkGuard,
  serializeFutuTokenMeta,
  startFutuOAuthFlow,
  validateFutuAuthorizeUrl,
} from "../src/index.js";

type MockFutuState = {
  registeredClients: Map<string, { redirectUri: string; scope: string }>;
  issuedCodes: Map<string, { clientId: string; redirectUri: string; codeChallenge: string; scope: string }>;
  validAccessToken: string;
  validRefreshToken: string;
  tokenScope: string;
  refreshCalls: number;
  rotateRefreshToken: boolean;
  failPositions: boolean;
  rateLimitAccounts: boolean;
  accountsBodyOverride: string | null;
  lastAuthHeader: string | null;
  lastSnapshotBody: unknown;
};

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function json(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(body);
}

async function startMockFutuServer(overrides: Partial<MockFutuState> = {}): Promise<{
  readonly origin: string;
  readonly state: MockFutuState;
  readonly close: () => Promise<void>;
}> {
  const state: MockFutuState = {
    registeredClients: new Map(),
    issuedCodes: new Map(),
    validAccessToken: "futu_access_v1",
    validRefreshToken: "futu_refresh_stable",
    tokenScope: "quote:read trade:read accid:281756476993717634",
    refreshCalls: 0,
    rotateRefreshToken: false,
    failPositions: false,
    rateLimitAccounts: false,
    accountsBodyOverride: null,
    lastAuthHeader: null,
    lastSnapshotBody: null,
    ...overrides,
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "POST" && url.pathname === "/oauth2/register") {
      const raw = await readBody(req);
      const parsed = JSON.parse(raw) as { redirect_uris?: string[]; scope?: string; token_endpoint_auth_method?: string };
      if (parsed.token_endpoint_auth_method !== "none" || !parsed.redirect_uris?.[0]) {
        json(res, 400, JSON.stringify({ error: "invalid_client_metadata" }));
        return;
      }
      const clientId = "futu_client_pkce_001";
      state.registeredClients.set(clientId, {
        redirectUri: parsed.redirect_uris[0],
        scope: parsed.scope ?? "quote:read trade:read",
      });
      json(res, 200, JSON.stringify({ client_id: clientId, token_endpoint_auth_method: "none" }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/oauth2/token") {
      const raw = await readBody(req);
      const params = new URLSearchParams(raw);
      const grantType = params.get("grant_type");

      if (grantType === "authorization_code") {
        const code = params.get("code") ?? "";
        const verifier = params.get("code_verifier") ?? "";
        const clientId = params.get("client_id") ?? "";
        const issued = state.issuedCodes.get(code);
        if (!issued || issued.clientId !== clientId) {
          json(res, 400, JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        const computed = createHash("sha256").update(verifier, "utf8").digest("base64url");
        if (computed !== issued.codeChallenge) {
          json(res, 400, JSON.stringify({ error: "invalid_grant", error_description: "pkce mismatch" }));
          return;
        }
        state.issuedCodes.delete(code);
        json(
          res,
          200,
          JSON.stringify({
            access_token: state.validAccessToken,
            token_type: "Bearer",
            expires_in: 7200,
            refresh_token: state.validRefreshToken,
            scope: state.tokenScope,
          }),
        );
        return;
      }

      if (grantType === "refresh_token") {
        const rt = params.get("refresh_token") ?? "";
        if (rt !== state.validRefreshToken) {
          json(res, 401, JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        state.refreshCalls += 1;
        state.validAccessToken = `futu_access_v${state.refreshCalls + 1}`;
        const nextRefresh = state.rotateRefreshToken ? `futu_refresh_v${state.refreshCalls + 1}` : undefined;
        if (nextRefresh) state.validRefreshToken = nextRefresh;
        json(
          res,
          200,
          JSON.stringify({
            access_token: state.validAccessToken,
            token_type: "Bearer",
            expires_in: 7200,
            ...(nextRefresh ? { refresh_token: nextRefresh } : {}),
            scope: state.tokenScope,
          }),
        );
        return;
      }

      json(res, 400, JSON.stringify({ error: "unsupported_grant_type" }));
      return;
    }

    // Authenticated data endpoints
    const auth = req.headers.authorization ?? "";
    state.lastAuthHeader = auth;
    if (auth !== `Bearer ${state.validAccessToken}`) {
      json(res, 401, JSON.stringify({ error: { code: "unauthorized", message: "token expired" } }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1.0/accounts/authorized_trd_accs") {
      if (state.rateLimitAccounts) {
        json(res, 200, JSON.stringify({ s: "error", errcode: -11, errmsg: "too many requests" }));
        return;
      }
      if (state.accountsBodyOverride !== null) {
        json(res, 200, state.accountsBodyOverride);
        return;
      }
      // Real Futu WebAPI envelope (`{ "s": "ok", "d": { "accounts": [...] } }`) with literal 64-bit integer > Number.MAX_SAFE_INTEGER
      json(
        res,
        200,
        `{"s":"ok","d":{"accounts":[{"account_id":281756476993717634,"account_id_str":"281756476993717634","trd_env":"REAL","security_firm":"FUTUSECURITIES","acc_type":"margin","account_card_number":"1001888899991234"},{"account_id":999000111,"trd_env":"SIMULATE","security_firm":"FUTUSECURITIES","acc_type":"cash"}]}}`,
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1.0/accounts/281756476993717634/positions") {
      if (state.failPositions) {
        json(res, 500, JSON.stringify({ error: { code: "internal_error" } }));
        return;
      }
      // Real Futu WebAPI positions envelope: `{ "s": "ok", "d": [ ... ] }` with `security_type`
      json(
        res,
        200,
        JSON.stringify({
          s: "ok",
          d: [
            {
              position_id: "pos-hk-1",
              position_side: "LONG",
              code: "HK.00700",
              stock_name: "腾讯控股",
              security_type: "STOCK",
              qty: "200",
              can_sell_qty: "200",
              currency: "HKD",
              nominal_price: "420.5",
              cost_price: "350.0",
              cost_price_valid: true,
              market_val: "84100",
            },
            {
              position_id: "pos-us-1",
              position_side: "LONG",
              code: "US.AAPL",
              stock_name: "Apple Inc.",
              security_type: "STOCK",
              qty: "50",
              can_sell_qty: "50",
              currency: "USD",
              nominal_price: "210.0",
              cost_price: "180.0",
              cost_price_valid: true,
              market_val: "10500",
            },
            {
              position_id: "pos-etf-1",
              position_side: "LONG",
              code: "US.QQQ",
              stock_name: "Invesco QQQ",
              security_type: "ETF",
              qty: "10",
              can_sell_qty: "10",
              currency: "USD",
              nominal_price: "500.0",
              cost_price: "450.0",
              cost_price_valid: true,
              market_val: "5000",
            },
            {
              position_id: "pos-cn-1",
              position_side: "LONG",
              code: "SH.600519",
              stock_name: "贵州茅台",
              security_type: "STOCK",
              qty: "100",
              can_sell_qty: "100",
              currency: "CNY",
              nominal_price: "1500",
              cost_price: "1400",
              cost_price_valid: true,
              market_val: "150000",
            },
            {
              position_id: "pos-short-1",
              position_side: "SHORT",
              code: "US.TSLA",
              stock_name: "Tesla",
              security_type: "STOCK",
              qty: "10",
              currency: "USD",
              nominal_price: "250",
              cost_price: "260",
              cost_price_valid: true,
              market_val: "-2500",
            },
            {
              position_id: "pos-opt-1",
              position_side: "LONG",
              code: "US.AAPL260116C200000",
              stock_name: "AAPL Call",
              security_type: "DRVT",
              qty: "1",
              currency: "USD",
              nominal_price: "12.5",
              cost_price_valid: false,
              market_val: "1250",
            },
          ],
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1.0/accounts/281756476993717634/funds") {
      json(
        res,
        200,
        JSON.stringify({
          s: "ok",
          d: {
            currency: "USD",
            total_assets: "50000.25",
            hk_cash: "15625.00",
            us_cash: "4200.50",
            cn_cash: "7250.00",
            kr_cash: "50000",
          },
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1.0/quote/snapshot") {
      const raw = await readBody(req);
      const parsed = JSON.parse(raw) as { code_list?: string[] };
      state.lastSnapshotBody = parsed;
      const nowMs = Date.UTC(2026, 3, 18, 12, 0, 0);
      const map: Record<string, { last_price: string; currency?: string }> = {
        "HK.00700": { last_price: "425.2", currency: "HKD" },
        "US.AAPL": { last_price: "212.5", currency: "USD" },
        "SH.600519": { last_price: "1510.0", currency: "CNY" },
        "FX.USDHKD": { last_price: "7.8125" },
        "FX.EURUSD": { last_price: "1.085" },
      };
      const list = (parsed.code_list ?? [])
        .filter((code) => code in map)
        .map((code) => ({
          code,
          update_time: nowMs,
          last_price: map[code]!.last_price,
          ...(map[code]!.currency ? { currency: map[code]!.currency } : {}),
        }));
      json(res, 200, JSON.stringify({ ret_code: 0, data: { snapshot_list: list } }));
      return;
    }

    json(res, 404, JSON.stringify({ error: "not_found" }));
  });

  await new Promise<void>((resolveReady) => {
    server.listen(0, "127.0.0.1", () => resolveReady());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("mock server failed to bind");
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    state,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("futu-openapi OAuth 2.1 + PKCE & read-only connector", () => {
  it("completes dynamic client registration, PKCE S256 callback, state validation, and token exchange", async () => {
    const mock = await startMockFutuServer();
    cleanups.push(mock.close);

    const guard = new OutboundNetworkGuard({
      allowedOrigins: [mock.origin],
      allowLoopback: true,
    });

    const flow = await startFutuOAuthFlow({
      baseUrl: mock.origin,
      networkGuard: guard,
      timeoutMs: 15_000,
    });
    cleanups.push(() => flow.cancel());

    const authUrl = validateFutuAuthorizeUrl(flow.authorizeUrl, mock.origin);
    expect(authUrl.searchParams.get("client_id")).toBe("futu_client_pkce_001");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("scope")).toBe("quote:read trade:read");
    const state = authUrl.searchParams.get("state")!;
    const challenge = authUrl.searchParams.get("code_challenge")!;

    mock.state.issuedCodes.set("auth_code_999", {
      clientId: flow.clientId,
      redirectUri: flow.redirectUri,
      codeChallenge: challenge,
      scope: mock.state.tokenScope,
    });

    // Wrong state must be rejected with 400 without terminating the flow
    const badCb = await fetch(`${flow.redirectUri}?code=auth_code_999&state=wrong_state`);
    expect(badCb.status).toBe(400);

    // Valid callback completes token exchange
    const tokensPromise = flow.waitForTokens();
    const okCb = await fetch(`${flow.redirectUri}?code=auth_code_999&state=${encodeURIComponent(state)}`);
    expect(okCb.status).toBe(200);
    expect(await okCb.text()).toContain("富途只读授权已完成");

    const tokens = await tokensPromise;
    expect(tokens.clientId).toBe("futu_client_pkce_001");
    expect(tokens.accessToken).toBe("futu_access_v1");
    expect(tokens.refreshToken).toBe("futu_refresh_stable");
    expect(tokens.permissionAudit.status).toBe("verified_readonly");
    expect(tokens.permissionAudit.safe).toBe(true);
  });

  it("handles user denial callback and explicit cancellation cleanly", async () => {
    const mock = await startMockFutuServer();
    cleanups.push(mock.close);

    const guard = new OutboundNetworkGuard({ allowedOrigins: [mock.origin], allowLoopback: true });
    const flow1 = await startFutuOAuthFlow({ baseUrl: mock.origin, networkGuard: guard, timeoutMs: 15_000 });
    const wait1 = expect(flow1.waitForTokens()).rejects.toThrow("取消了授权");
    const denied = await fetch(`${flow1.redirectUri}?error=access_denied`);
    expect(denied.status).toBe(200);
    await wait1;

    const flow2 = await startFutuOAuthFlow({ baseUrl: mock.origin, networkGuard: guard, timeoutMs: 15_000 });
    const wait2 = expect(flow2.waitForTokens()).rejects.toThrow("用户主动取消");
    flow2.cancel("用户主动取消");
    await wait2;
  });

  it("audits scopes strictly (V11): allows quote:read + trade:read + accid, rejects trade:write", async () => {
    const okAudit = auditKeyPermissions("futu-openapi", ["quote:read", "trade:read", "accid:281756476993717634"]);
    expect(okAudit.status).toBe("verified_readonly");
    expect(okAudit.safe).toBe(true);

    const badAudit = auditKeyPermissions("futu-openapi", ["quote:read", "trade:read", "trade:write"]);
    expect(badAudit.status).toBe("dangerous");
    expect(badAudit.safe).toBe(false);
    expect(badAudit.dangerousPermissions).toContain("trade:write");

    const mock = await startMockFutuServer();
    cleanups.push(mock.close);
    const guard = new OutboundNetworkGuard({ allowedOrigins: [mock.origin], allowLoopback: true });
    const store = new InMemorySecretStore();
    await store.set("futu:clientId", "futu_client_pkce_001");
    await store.set("futu:access", mock.state.validAccessToken);
    await store.set("futu:refresh", mock.state.validRefreshToken);
    await store.set("futu:meta", serializeFutuTokenMeta({ expiresAtMs: Date.now() + 3600_000, scope: "quote:read trade:write" }));

    const connector = createFutuOpenApiConnector({
      id: 11,
      baseUrl: mock.origin,
      secretRefs: {
        clientIdRef: "futu:clientId",
        accessTokenRef: "futu:access",
        refreshTokenRef: "futu:refresh",
        metaRef: "futu:meta",
      },
      secretStore: store,
      networkGuard: guard,
    });

    const probe = await connector.probe();
    expect(probe.ok).toBe(false);
    expect(probe.permissionAudit.status).toBe("dangerous");
    expect(guard.getLogs()).toHaveLength(0);
  });

  it("enforces V12 read-only compliance and blocks non-allowlisted POST endpoints like orders", async () => {
    const mock = await startMockFutuServer();
    cleanups.push(mock.close);
    const guard = new OutboundNetworkGuard({ allowedOrigins: [mock.origin], allowLoopback: true });
    const store = new InMemorySecretStore();

    const connector = createFutuOpenApiConnector({
      id: 12,
      baseUrl: mock.origin,
      secretRefs: { clientIdRef: "c", accessTokenRef: "a", refreshTokenRef: "r", metaRef: "m" },
      secretStore: store,
      networkGuard: guard,
    });

    expect(auditConnectorReadOnly(connector).ok).toBe(true);

    const adapterSrc = await readFile(resolve(import.meta.dirname, "../src/adapters/futu-openapi.ts"), "utf8");
    expect(auditAdapterSourceReadOnly(adapterSrc, "futu-openapi.ts").ok).toBe(true);

    // Order placement POST must be blocked by OutboundNetworkGuard
    await expect(
      guard.fetch(
        `${mock.origin}/api/v1.0/accounts/281756476993717634/orders`,
        { method: "POST", body: JSON.stringify({ code: "US.AAPL", qty: 1 }) },
        { connectorId: 12, connectorKind: "futu-openapi" },
      ),
    ).rejects.toBeInstanceOf(OutboundBlockedError);

    // Snapshot POST with extra properties must be blocked
    await expect(
      guard.fetchAllowlistedReadOnlyBodyPost(
        `${mock.origin}/api/v1.0/quote/snapshot`,
        JSON.stringify({ code_list: ["US.AAPL"], side: "BUY" }),
        {},
        { connectorId: 12, connectorKind: "futu-openapi" },
      ),
    ).rejects.toBeInstanceOf(OutboundBlockedError);

    // OAuth register POST requesting trade:write must be blocked
    await expect(
      guard.fetchAllowlistedReadOnlyBodyPost(
        `${mock.origin}/oauth2/register`,
        JSON.stringify({
          token_endpoint_auth_method: "none",
          redirect_uris: ["http://localhost:12345/callback"],
          scope: "quote:read trade:write",
        }),
        {},
        { connectorId: 12, connectorKind: "futu-openapi" },
      ),
    ).rejects.toBeInstanceOf(OutboundBlockedError);
  });

  it("fetches uint64 accounts, positions (long/short/option), multi-currency cash, and prices + FX snapshots", async () => {
    const mock = await startMockFutuServer();
    cleanups.push(mock.close);
    const guard = new OutboundNetworkGuard({ allowedOrigins: [mock.origin], allowLoopback: true });
    const store = new InMemorySecretStore();
    await store.set("futu:clientId", "futu_client_pkce_001");
    await store.set("futu:access", mock.state.validAccessToken);
    await store.set("futu:refresh", mock.state.validRefreshToken);
    await store.set("futu:meta", serializeFutuTokenMeta({ expiresAtMs: Date.now() + 3600_000, scope: mock.state.tokenScope }));

    const connector = createFutuOpenApiConnector({
      id: 13,
      baseUrl: mock.origin,
      secretRefs: {
        clientIdRef: "futu:clientId",
        accessTokenRef: "futu:access",
        refreshTokenRef: "futu:refresh",
        metaRef: "futu:meta",
      },
      secretStore: store,
      networkGuard: guard,
    });

    const probe = await connector.probe();
    expect(probe.ok).toBe(true);
    expect(probe.permissionAudit.status).toBe("verified_readonly");

    const holdings = await connector.fetchHoldings!();
    // Simulated account filtered out; exact 64-bit integer account_id preserved
    expect(holdings.accounts).toHaveLength(1);
    const acc = holdings.accounts[0]!;
    expect(acc.externalKey).toBe("futu-openapi:281756476993717634");
    expect(acc.status).toBe("ok");
    expect(acc.maskedNumber).toBe("****1234");
    expect(acc.reportedTotal).toEqual({ amount: "50000.25", currency: "USD" });

    const bySym = new Map(acc.lines.map((l) => [l.symbol, l]));
    expect(bySym.get("0700.HK")?.qty).toBe("200");
    expect(bySym.get("0700.HK")?.currency).toBe("HKD");
    expect(bySym.get("AAPL")?.qty).toBe("50");
    expect(bySym.get("QQQ")?.instrumentClass).toBe("etf");
    expect(bySym.get("600519.SS")?.market).toBe("CN");
    expect(bySym.get("TSLA")?.qty).toBe("-10");
    expect(bySym.get("AAPL260116C200000")?.instrumentClass).toBe("other");
    expect(bySym.get("AAPL260116C200000")?.costBasis).toBeNull();
    expect(bySym.get("HKD")?.qty).toBe("15625");
    expect(bySym.get("USD")?.qty).toBe("4200.5");
    expect(bySym.get("CNY")?.qty).toBe("7250");
    expect(bySym.get("KRW")?.qty).toBe("50000");

    // Prices + FX
    const idHk = 1 as InstrumentId;
    const idUs = 2 as InstrumentId;
    const idCn = 3 as InstrumentId;
    const idFxHkd = 4 as InstrumentId;
    const idFxEur = 5 as InstrumentId;
    const idCrypto = 6 as InstrumentId;

    const prices = await connector.fetchPrices!([
      { instrumentId: idHk, symbol: "0700.HK", market: "HK", currency: "HKD", instrumentClass: "equity" },
      { instrumentId: idUs, symbol: "AAPL", market: "US", currency: "USD", instrumentClass: "equity" },
      { instrumentId: idCn, symbol: "600519.SS", market: "CN", currency: "CNY", instrumentClass: "equity" },
      { instrumentId: idFxHkd, symbol: "HKD", market: "HK", currency: "HKD", instrumentClass: "cash" },
      { instrumentId: idFxEur, symbol: "EUR", market: "OTHER", currency: "EUR", instrumentClass: "cash" },
      { instrumentId: idCrypto, symbol: "BTC", market: "CRYPTO", currency: "USD", instrumentClass: "crypto" },
    ]);

    const qById = new Map(prices.quotes.map((q) => [q.instrumentId, q]));
    expect(qById.get(idHk)?.price).toEqual({ amount: "425.2", currency: "HKD" });
    expect(qById.get(idUs)?.price).toEqual({ amount: "212.5", currency: "USD" });
    expect(qById.get(idCn)?.price).toEqual({ amount: "1510", currency: "CNY" });
    expect(qById.get(idFxHkd)?.price).toEqual({ amount: "0.128", currency: "USD" });
    expect(qById.get(idFxEur)?.price).toEqual({ amount: "1.085", currency: "USD" });
    expect(prices.missingInstrumentIds).toEqual([idCrypto]);
  });

  it("refreshes access token once on 401 (preserving non-rotated refresh_token) and handles partial failures & HTTP 200 rate limits", async () => {
    const mock = await startMockFutuServer();
    cleanups.push(mock.close);
    const guard = new OutboundNetworkGuard({ allowedOrigins: [mock.origin], allowLoopback: true });
    const store = new InMemorySecretStore();
    await store.set("futu:clientId", "futu_client_pkce_001");
    await store.set("futu:access", "stale_expired_token");
    await store.set("futu:refresh", mock.state.validRefreshToken);
    await store.set("futu:meta", serializeFutuTokenMeta({ expiresAtMs: Date.now() + 3600_000, scope: mock.state.tokenScope }));

    const connector = createFutuOpenApiConnector({
      id: 14,
      baseUrl: mock.origin,
      secretRefs: {
        clientIdRef: "futu:clientId",
        accessTokenRef: "futu:access",
        refreshTokenRef: "futu:refresh",
        metaRef: "futu:meta",
      },
      secretStore: store,
      networkGuard: guard,
    });

    // Two concurrent probes trigger only 1 refresh call
    const [p1, p2] = await Promise.all([connector.probe(), connector.probe()]);
    expect(p1.ok).toBe(true);
    expect(p2.ok).toBe(true);
    expect(mock.state.refreshCalls).toBe(1);
    expect(await store.get("futu:access")).toBe("futu_access_v2");
    expect(await store.get("futu:refresh")).toBe("futu_refresh_stable");

    // Partial isolation: positions 500, funds 200 -> partial account with cash intact
    mock.state.failPositions = true;
    const partial = await connector.fetchHoldings!();
    expect(partial.accounts[0]?.status).toBe("partial");
    expect(partial.accounts[0]?.missing?.[0]?.bucket).toBe("securities");
    expect(partial.accounts[0]?.lines.some((l) => l.instrumentClass === "cash")).toBe(true);

    // HTTP 200 business rate limit (-11)
    mock.state.rateLimitAccounts = true;
    const rateLimited = await connector.probe();
    expect(rateLimited.ok).toBe(false);
    expect(rateLimited.error?.code).toBe("connector-rate-limited");
  });

  it("handles {s:'error'}, malformed accounts payload, and zero real accounts explicitly without silent empty success", async () => {
    const mock = await startMockFutuServer();
    cleanups.push(mock.close);
    const guard = new OutboundNetworkGuard({ allowedOrigins: [mock.origin], allowLoopback: true });
    const store = new InMemorySecretStore();
    await store.set("futu:clientId", "futu_client_pkce_001");
    await store.set("futu:access", mock.state.validAccessToken);
    await store.set("futu:refresh", mock.state.validRefreshToken);
    await store.set("futu:meta", serializeFutuTokenMeta({ expiresAtMs: Date.now() + 3600_000, scope: mock.state.tokenScope }));

    const connector = createFutuOpenApiConnector({
      id: 15,
      baseUrl: mock.origin,
      secretRefs: {
        clientIdRef: "futu:clientId",
        accessTokenRef: "futu:access",
        refreshTokenRef: "futu:refresh",
        metaRef: "futu:meta",
      },
      secretStore: store,
      networkGuard: guard,
    });

    // Business error in `{ s: "error", errcode, errmsg }` must fail and never leak raw upstream errmsg
    mock.state.accountsBodyOverride = JSON.stringify({
      s: "error",
      errcode: -1200,
      errmsg: "raw-upstream-secret-detail",
    });
    const errProbe = await connector.probe();
    expect(errProbe.ok).toBe(false);
    expect(errProbe.error?.code).toBe("connector-error");
    expect(errProbe.error?.message).not.toContain("raw-upstream-secret-detail");

    // Malformed `{ s: "ok", d: {} }` (no accounts array) must fail both probe and fetchHoldings
    mock.state.accountsBodyOverride = JSON.stringify({ s: "ok", d: {} });
    const badShapeProbe = await connector.probe();
    expect(badShapeProbe.ok).toBe(false);
    expect(badShapeProbe.error?.code).toBe("parse-error");
    const fetchHoldings = connector.fetchHoldings;
    expect(fetchHoldings).toBeDefined();
    if (!fetchHoldings) return;

    const badShapeHoldings = await fetchHoldings();
    expect(badShapeHoldings.accounts).toHaveLength(1);
    expect(badShapeHoldings.accounts[0]?.status).toBe("failed");
    expect(badShapeHoldings.accounts[0]?.error?.code).toBe("parse-error");

    // Zero real accounts (only simulated) must fail explicitly rather than returning [] as "0 succeeded"
    mock.state.accountsBodyOverride = JSON.stringify({
      s: "ok",
      d: { accounts: [{ account_id: 999000111, trd_env: "SIMULATE", security_firm: "FUTUSECURITIES" }] },
    });
    const emptyRealHoldings = await fetchHoldings();
    expect(emptyRealHoldings.accounts).toHaveLength(1);
    expect(emptyRealHoldings.accounts[0]?.status).toBe("failed");
    expect(emptyRealHoldings.accounts[0]?.error?.code).toBe("permission-denied");

    // Legacy `{ ret_code: 0, data: { accounts: [...] } }` remains supported
    mock.state.accountsBodyOverride = `{"ret_code":0,"data":{"accounts":[{"account_id":281756476993717634,"trd_env":"REAL","security_firm":"FUTUSECURITIES","acc_type":"margin","account_card_number":"1001888899991234"}]}}`;
    const legacyProbe = await connector.probe();
    expect(legacyProbe.ok).toBe(true);
    const legacyHoldings = await fetchHoldings();
    expect(legacyHoldings.accounts).toHaveLength(1);
    expect(legacyHoldings.accounts[0]?.status).toBe("ok");
  });
});
