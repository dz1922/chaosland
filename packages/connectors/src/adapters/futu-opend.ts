import type { InstrumentClass, InstrumentId, Market } from "@chaosland/ledger";
import { normalizeOrigin, type OutboundNetworkGuard } from "../network-guard.js";
import { auditKeyPermissions, SecretRedactor, type SecretStore } from "../secrets.js";
import type {
  Clock,
  ConnectorAccountHoldings,
  ConnectorCapability,
  ConnectorFundamentalPoint,
  ConnectorPositionLine,
  ConnectorPriceQuote,
  ConnectorProbeResult,
  ConnectorTransportMode,
  HoldingsFetchResult,
  PriceQuoteRequest,
  PricesFetchResult,
  ReadOnlyConnector,
} from "../types.js";
import { createFutuOpenDLiveConnector } from "./futu-opend-live.js";
import {
  defaultClock,
  describeConnectorError,
  guardedGetJson,
  isNonZeroDecimal,
  parseCurrencyStrict,
  parseDecimalStrict,
  parseOptionalInstant,
  parseOptionalMoney,
  redactAndSanitizeError,
} from "./shared.js";

export type FutuOpenDConnectorConfig = {
  readonly id: number;
  readonly name?: string;
  readonly host?: string;
  readonly port: number;
  /** `live` (default): OpenD's own protocol. `replay`: the HTTP shape answered by the recorded test server. */
  readonly transportMode?: ConnectorTransportMode;
  /** `tcp` goes with `live`; `http` / `https` select `replay`. */
  readonly protocol?: "tcp" | "http" | "https";
  /** `live` only: time allowed for connecting and for every single request (default 5 seconds). */
  readonly timeoutMs?: number;
  readonly secretStore?: SecretStore;
  readonly tokenRef?: string;
  readonly networkGuard: OutboundNetworkGuard;
  readonly redactor?: SecretRedactor;
  readonly clock?: Clock;
};

type OpenDStatusResponse = {
  readonly connected?: boolean;
  readonly permissions?: readonly string[];
  readonly capabilities?: readonly ConnectorCapability[];
};

type OpenDPositionPayload = {
  readonly code: string;
  readonly symbol: string;
  readonly name?: string;
  readonly class?: InstrumentClass;
  readonly venue?: string;
  readonly market: Market;
  readonly currency: string;
  readonly qty: string;
  readonly canSellQty?: string | null;
  readonly costPrice?: string | null;
  readonly nominalPrice?: string | null;
  readonly marketVal?: string | null;
};

type OpenDAccountPayload = {
  readonly accId: string;
  readonly label: string;
  readonly institution?: string | null;
  readonly maskedNumber?: string | null;
  readonly sourceAsOf?: string | null;
  readonly positions: readonly OpenDPositionPayload[];
  readonly cash?: readonly {
    readonly currency: string;
    readonly amount: string;
  }[];
};

type OpenDPositionsResponse = {
  readonly accounts: readonly OpenDAccountPayload[];
};

type OpenDQuotePayload = {
  readonly symbol: string;
  readonly market?: Market;
  readonly price: string;
  readonly currency: string;
  readonly asOf: string;
  readonly adjusted?: boolean;
};

type OpenDQuotesResponse = {
  readonly quotes: readonly OpenDQuotePayload[];
};

type OpenDFundamentalPayload = {
  readonly symbol: string;
  readonly market?: Market;
  readonly metric: string;
  readonly period: string;
  readonly periodEnd: string;
  readonly asOf: string;
  readonly value: string;
  readonly unit: string;
};

type OpenDFundamentalsResponse = {
  readonly fundamentals: readonly OpenDFundamentalPayload[];
};

const OPEND_CAPABILITIES: readonly ConnectorCapability[] = ["holdings", "prices", "fundamentals"];

function marketSymbolKey(market: Market, symbol: string): string {
  return `${market}:${symbol.trim().toUpperCase()}`;
}

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_NAME = "富途 / moomoo OpenD";
const DEFAULT_LIVE_TIMEOUT_MS = 5000;

export function createFutuOpenDConnector(config: FutuOpenDConnectorConfig): ReadOnlyConnector {
  const usesHttp = config.protocol === "http" || config.protocol === "https";
  const transportMode = config.transportMode ?? (usesHttp ? "replay" : "live");
  if (config.protocol !== undefined && usesHttp !== (transportMode === "replay")) {
    throw new Error(`OpenD transport '${transportMode}' does not go with protocol '${config.protocol}'`);
  }
  if (transportMode === "replay") return createFutuOpenDReplayConnector(config);
  return createFutuOpenDLiveConnector({
    id: config.id,
    name: config.name ?? DEFAULT_NAME,
    host: config.host ?? DEFAULT_HOST,
    port: config.port,
    ...(config.secretStore ? { secretStore: config.secretStore } : {}),
    ...(config.tokenRef ? { tokenRef: config.tokenRef } : {}),
    networkGuard: config.networkGuard,
    redactor: config.redactor ?? new SecretRedactor(),
    clock: config.clock ?? defaultClock(),
    timeoutMs: config.timeoutMs ?? DEFAULT_LIVE_TIMEOUT_MS,
  });
}

/** Recorded-answer variant for tests: plain HTTP requests, which the real OpenD does not understand. */
function createFutuOpenDReplayConnector(config: FutuOpenDConnectorConfig): ReadOnlyConnector {
  const host = config.host ?? DEFAULT_HOST;
  const protocol = config.protocol ?? "http";
  const baseUrl = `${protocol}://${host}:${config.port}`;
  const origin = normalizeOrigin(baseUrl);
  const clock = config.clock ?? defaultClock();
  const name = config.name ?? DEFAULT_NAME;
  const redactor = config.redactor ?? new SecretRedactor();

  async function requestOpenD<T>(pathWithQuery: string, signal?: AbortSignal) {
    const headers: Record<string, string> = {};
    if (config.secretStore && config.tokenRef) {
      const token = await config.secretStore.get(config.tokenRef);
      if (token) {
        redactor.register(token);
        headers["X-OpenD-Token"] = token;
      }
    }

    const url = new URL(pathWithQuery, baseUrl);
    const res = await guardedGetJson<T>(config.networkGuard, url, {
      headers,
      ...(signal ? { signal } : {}),
      connectorId: config.id,
      connectorKind: "futu-opend",
      redactor,
    });

    if (!res.ok) {
      return { ok: false as const, error: res.error };
    }
    return { ok: true as const, data: res.data };
  }

  return {
    id: config.id,
    kind: "futu-opend",
    name,
    readOnly: true,
    transportMode: "replay",
    allowedOrigins: [origin],
    capabilities: OPEND_CAPABILITIES,

    async probe(signal?: AbortSignal): Promise<ConnectorProbeResult> {
      const checkedAt = clock.now();
      const res = await requestOpenD<OpenDStatusResponse>("/opend/v1/status", signal);
      if (!res.ok) {
        const desc = describeConnectorError(res.error);
        return {
          ok: false,
          connectorId: config.id,
          kind: "futu-opend",
          capabilities: OPEND_CAPABILITIES,
          permissionAudit: auditKeyPermissions("futu-opend", []),
          checkedAt,
          error: res.error,
          remediation: desc.remediation,
        };
      }

      const permissionAudit = auditKeyPermissions("futu-opend", res.data.permissions ?? []);
      return {
        ok: res.data.connected !== false,
        connectorId: config.id,
        kind: "futu-opend",
        capabilities: OPEND_CAPABILITIES,
        permissionAudit,
        checkedAt,
      };
    },

    async fetchHoldings(signal?: AbortSignal): Promise<HoldingsFetchResult> {
      const asOf = clock.now();
      const res = await requestOpenD<OpenDPositionsResponse>("/opend/v1/positions", signal);
      if (!res.ok) {
        throw Object.assign(new Error(res.error.message), { safeError: res.error });
      }

      const accounts: ConnectorAccountHoldings[] = [];
      for (const acc of res.data.accounts) {
        const lines: ConnectorPositionLine[] = [];
        for (const pos of acc.positions) {
          const qty = parseDecimalStrict(pos.qty, "opend.position.qty");
          if (!isNonZeroDecimal(qty)) continue;
          const currency = parseCurrencyStrict(pos.currency, "opend.position.currency");
          const symbol = pos.symbol.trim().toUpperCase();
          const instrumentClass: InstrumentClass = pos.class ?? "equity";
          lines.push({
            rawKey: pos.code,
            rawName: pos.name ?? symbol,
            symbol,
            instrumentClass,
            venue: instrumentClass === "cash" ? "" : (pos.venue ?? (pos.market === "HK" ? "HKEX" : pos.market)),
            market: pos.market,
            currency,
            bucket: "securities",
            qty,
            availableQty: pos.canSellQty ? parseDecimalStrict(pos.canSellQty, "opend.position.canSellQty") : null,
            costBasis: parseOptionalMoney(pos.costPrice, currency, "opend.position.costPrice"),
            reportedPrice: parseOptionalMoney(pos.nominalPrice, currency, "opend.position.nominalPrice"),
            reportedValue: parseOptionalMoney(pos.marketVal, currency, "opend.position.marketVal"),
          });
        }

        for (const cash of acc.cash ?? []) {
          const qty = parseDecimalStrict(cash.amount, "opend.cash.amount");
          if (!isNonZeroDecimal(qty)) continue;
          const currency = parseCurrencyStrict(cash.currency, "opend.cash.currency");
          lines.push({
            rawKey: `opend:CASH:${currency}`,
            rawName: `${currency} Cash`,
            symbol: currency,
            instrumentClass: "cash",
            venue: "",
            market: currency === "HKD" ? "HK" : currency === "CNY" ? "CN" : "US",
            currency,
            bucket: "cash",
            qty,
            reportedValue: { amount: qty, currency },
          });
        }

        accounts.push({
          externalKey: acc.accId,
          label: acc.label,
          institution: acc.institution ?? "Futu OpenD",
          maskedNumber: acc.maskedNumber ?? null,
          asOf,
          sourceAsOf: parseOptionalInstant(acc.sourceAsOf) ?? asOf,
          status: "ok",
          lines,
        });
      }

      return { accounts };
    },

    async fetchPrices(requests: readonly PriceQuoteRequest[], signal?: AbortSignal): Promise<PricesFetchResult> {
      const asOf = clock.now();
      if (requests.length === 0) {
        return { quotes: [], asOf };
      }

      const symbols = requests.map((req) => req.symbol).join(",");
      const markets = requests.map((req) => req.market).join(",");
      const url = new URL("/opend/v1/quotes", baseUrl);
      url.searchParams.set("symbols", symbols);
      url.searchParams.set("markets", markets);
      url.searchParams.set("adjust", "none");

      const res = await requestOpenD<OpenDQuotesResponse>(`${url.pathname}${url.search}`, signal);
      if (!res.ok) {
        throw Object.assign(new Error(res.error.message), { safeError: res.error });
      }

      const quoteByMarketSymbol = new Map<string, OpenDQuotePayload>();
      const unscopedQuoteBySymbol = new Map<string, OpenDQuotePayload>();
      const requestCountBySymbol = new Map<string, number>();
      for (const req of requests) {
        const sym = req.symbol.trim().toUpperCase();
        requestCountBySymbol.set(sym, (requestCountBySymbol.get(sym) ?? 0) + 1);
      }

      for (const q of res.data.quotes) {
        if (q.adjusted === true) {
          throw Object.assign(new Error("OpenD returned adjusted quote when unadjusted price is required"), {
            safeError: redactAndSanitizeError("parse-error", "OpenD 返回了复权价格，已拒绝入账", redactor),
          });
        }
        const sym = q.symbol.trim().toUpperCase();
        if (q.market) {
          quoteByMarketSymbol.set(marketSymbolKey(q.market, sym), q);
        } else if (!unscopedQuoteBySymbol.has(sym)) {
          unscopedQuoteBySymbol.set(sym, q);
        }
      }

      const quotes: ConnectorPriceQuote[] = [];
      const missingInstrumentIds: InstrumentId[] = [];

      for (const req of requests) {
        const sym = req.symbol.trim().toUpperCase();
        const exactHit = quoteByMarketSymbol.get(marketSymbolKey(req.market, sym));
        // Only fall back to unscoped symbol match when that symbol is unambiguous across markets.
        const hit = exactHit ?? ((requestCountBySymbol.get(sym) ?? 0) === 1 ? unscopedQuoteBySymbol.get(sym) : undefined);
        if (!hit) {
          missingInstrumentIds.push(req.instrumentId);
          continue;
        }
        const quoteAsOf = parseOptionalInstant(hit.asOf) ?? asOf;
        quotes.push({
          instrumentId: req.instrumentId,
          symbol: req.symbol,
          asOf: quoteAsOf,
          price: {
            amount: parseDecimalStrict(hit.price, "opend.quote.price"),
            currency: parseCurrencyStrict(hit.currency, "opend.quote.currency"),
          },
          adjusted: false,
        });
      }

      return { quotes, asOf, missingInstrumentIds };
    },

    async fetchFundamentals(
      requests: readonly PriceQuoteRequest[],
      signal?: AbortSignal,
    ): Promise<readonly ConnectorFundamentalPoint[]> {
      if (requests.length === 0) return [];
      const symbols = requests.map((req) => req.symbol).join(",");
      const markets = requests.map((req) => req.market).join(",");
      const url = new URL("/opend/v1/fundamentals", baseUrl);
      url.searchParams.set("symbols", symbols);
      url.searchParams.set("markets", markets);

      const res = await requestOpenD<OpenDFundamentalsResponse>(`${url.pathname}${url.search}`, signal);
      if (!res.ok) {
        throw Object.assign(new Error(res.error.message), { safeError: res.error });
      }

      const reqByMarketSymbol = new Map<string, PriceQuoteRequest>();
      const reqsBySymbol = new Map<string, PriceQuoteRequest[]>();
      for (const req of requests) {
        const sym = req.symbol.trim().toUpperCase();
        reqByMarketSymbol.set(marketSymbolKey(req.market, sym), req);
        const list = reqsBySymbol.get(sym) ?? [];
        list.push(req);
        reqsBySymbol.set(sym, list);
      }

      const out: ConnectorFundamentalPoint[] = [];

      for (const item of res.data.fundamentals) {
        const sym = item.symbol.trim().toUpperCase();
        let req: PriceQuoteRequest | undefined;
        if (item.market) {
          req = reqByMarketSymbol.get(marketSymbolKey(item.market, sym));
        } else {
          const candidates = reqsBySymbol.get(sym) ?? [];
          if (candidates.length === 1) {
            req = candidates[0];
          }
        }
        if (!req) continue;
        const periodEnd = parseOptionalInstant(item.periodEnd);
        const asOf = parseOptionalInstant(item.asOf);
        if (!periodEnd || !asOf) continue;
        out.push({
          instrumentId: req.instrumentId,
          symbol: req.symbol,
          metric: item.metric,
          period: item.period,
          periodEnd,
          asOf,
          value: parseDecimalStrict(item.value, "opend.fundamental.value"),
          unit: item.unit,
        });
      }

      return out;
    },
  };
}
