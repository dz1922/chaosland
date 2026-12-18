import type { CorporateActionKind, InstrumentId } from "@chaosland/ledger";
import { normalizeOrigin, type OutboundNetworkGuard } from "../network-guard.js";
import { auditKeyPermissions, SecretRedactor, type SecretStore } from "../secrets.js";
import type {
  Clock,
  ConnectorCapability,
  ConnectorCorporateAction,
  ConnectorPriceQuote,
  ConnectorProbeResult,
  HistoricalPriceRequest,
  HistoricalPricesFetchResult,
  PriceQuoteRequest,
  PricesFetchResult,
  ReadOnlyConnector,
} from "../types.js";
import {
  defaultClock,
  describeConnectorError,
  guardedGetJson,
  parseCurrencyStrict,
  parseDecimalStrict,
  parseOptionalInstant,
  redactAndSanitizeError,
  requireSecret,
} from "./shared.js";

export type TwelveDataConnectorConfig = {
  readonly id: number;
  readonly name?: string;
  readonly baseUrl?: string;
  readonly secretStore: SecretStore;
  readonly secretRefs: {
    readonly apiKeyRef: string;
  };
  readonly networkGuard: OutboundNetworkGuard;
  readonly redactor?: SecretRedactor;
  readonly clock?: Clock;
};

type TwelveDataUsageResponse = {
  readonly status?: string;
  readonly message?: string;
  readonly current_usage?: number;
  readonly plan_limit?: number;
  readonly permissions?: readonly string[];
};

type TwelveDataQuoteItem = {
  readonly symbol: string;
  readonly close: string;
  readonly currency: string;
  readonly datetime: string;
  readonly adjusted?: boolean;
};

type TwelveDataQuotesResponse = {
  readonly status?: string;
  readonly message?: string;
  readonly quotes?: readonly TwelveDataQuoteItem[];
};

type TwelveDataSeriesPoint = {
  readonly datetime: string;
  readonly close: string;
  readonly adjusted?: boolean;
};

type TwelveDataSeriesBlock = {
  readonly symbol: string;
  readonly currency: string;
  readonly adjusted?: boolean;
  readonly values: readonly TwelveDataSeriesPoint[];
};

type TwelveDataTimeSeriesResponse = {
  readonly status?: string;
  readonly message?: string;
  readonly series?: readonly TwelveDataSeriesBlock[];
};

type TwelveDataSplitItem = {
  readonly symbol?: string;
  readonly date: string;
  readonly from_factor: string | number;
  readonly to_factor: string | number;
  readonly kind?: CorporateActionKind;
  readonly note?: string | null;
};

type TwelveDataSplitsResponse = {
  readonly status?: string;
  readonly message?: string;
  readonly splits?: readonly TwelveDataSplitItem[];
};

const DEFAULT_TWELVEDATA_BASE_URL = "https://api.twelvedata.com";
const TWELVEDATA_CAPABILITIES: readonly ConnectorCapability[] = ["prices", "corporate-actions"];

function inferActionKind(fromFactor: string, toFactor: string, explicit?: CorporateActionKind): CorporateActionKind {
  if (explicit) return explicit;
  const fromNum = Number(fromFactor);
  const toNum = Number(toFactor);
  if (Number.isFinite(fromNum) && Number.isFinite(toNum) && toNum < fromNum) {
    return "reverse-split";
  }
  return "split";
}

export function createTwelveDataConnector(config: TwelveDataConnectorConfig): ReadOnlyConnector {
  const baseUrl = config.baseUrl ?? DEFAULT_TWELVEDATA_BASE_URL;
  const origin = normalizeOrigin(baseUrl);
  const clock = config.clock ?? defaultClock();
  const name = config.name ?? "Twelve Data";
  const redactor = config.redactor ?? new SecretRedactor();

  async function requestTwelveData<T extends { readonly status?: string; readonly message?: string }>(
    pathname: string,
    params: Record<string, string>,
    signal?: AbortSignal,
  ) {
    const apiKey = await requireSecret(config.secretStore, config.secretRefs.apiKeyRef, "Twelve Data API Key", redactor);
    if (!apiKey.ok) return { ok: false as const, error: apiKey.error };

    const url = new URL(pathname, baseUrl);
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, v);
    }
    url.searchParams.set("apikey", apiKey.value);

    const res = await guardedGetJson<T>(config.networkGuard, url, {
      ...(signal ? { signal } : {}),
      connectorId: config.id,
      connectorKind: "twelvedata",
      redactor,
    });

    if (!res.ok) {
      return { ok: false as const, error: res.error };
    }
    if (res.data.status === "error") {
      const msg = res.data.message ?? "Twelve Data API error";
      const code = /apikey|unauthorized|invalid api/i.test(msg) ? "auth-expired" : "connector-error";
      return {
        ok: false as const,
        error: redactAndSanitizeError(code, msg, redactor),
      };
    }
    return { ok: true as const, data: res.data };
  }

  return {
    id: config.id,
    kind: "twelvedata",
    name,
    readOnly: true,
    transportMode: "replay",
    allowedOrigins: [origin],
    capabilities: TWELVEDATA_CAPABILITIES,

    async probe(signal?: AbortSignal): Promise<ConnectorProbeResult> {
      const checkedAt = clock.now();
      const res = await requestTwelveData<TwelveDataUsageResponse>("/api_usage", {}, signal);
      if (!res.ok) {
        const desc = describeConnectorError(res.error);
        return {
          ok: false,
          connectorId: config.id,
          kind: "twelvedata",
          capabilities: TWELVEDATA_CAPABILITIES,
          permissionAudit: auditKeyPermissions("twelvedata", []),
          checkedAt,
          error: res.error,
          remediation: desc.remediation,
        };
      }

      const permissionAudit = auditKeyPermissions("twelvedata", res.data.permissions ?? []);
      return {
        ok: true,
        connectorId: config.id,
        kind: "twelvedata",
        capabilities: TWELVEDATA_CAPABILITIES,
        permissionAudit,
        checkedAt,
      };
    },

    async fetchPrices(requests: readonly PriceQuoteRequest[], signal?: AbortSignal): Promise<PricesFetchResult> {
      const asOf = clock.now();
      if (requests.length === 0) {
        return { quotes: [], asOf };
      }

      const symbols = requests.map((req) => (req.instrumentClass === "cash" ? `${req.symbol}/USD` : req.symbol)).join(",");

      // §8-O MANDATORY: Always request unadjusted raw prices via `adjust=none`.
      const res = await requestTwelveData<TwelveDataQuotesResponse>(
        "/quote",
        {
          symbol: symbols,
          adjust: "none",
        },
        signal,
      );

      if (!res.ok) {
        throw Object.assign(new Error(res.error.message), { safeError: res.error });
      }

      const bySymbol = new Map<string, TwelveDataQuoteItem>();
      for (const item of res.data.quotes ?? []) {
        if (item.adjusted === true) {
          throw Object.assign(new Error("Twelve Data returned adjusted quote when adjust=none is required"), {
            safeError: redactAndSanitizeError("parse-error", "Twelve Data 返回了复权价格，已拒绝入账", redactor),
          });
        }
        bySymbol.set(item.symbol.toUpperCase(), item);
      }

      const quotes: ConnectorPriceQuote[] = [];
      const missingInstrumentIds: InstrumentId[] = [];

      for (const req of requests) {
        const lookupKey = req.instrumentClass === "cash" ? `${req.symbol.toUpperCase()}/USD` : req.symbol.toUpperCase();
        const item = bySymbol.get(lookupKey) ?? bySymbol.get(req.symbol.toUpperCase());
        if (!item) {
          missingInstrumentIds.push(req.instrumentId);
          continue;
        }
        const quoteAsOf = parseOptionalInstant(item.datetime) ?? asOf;
        quotes.push({
          instrumentId: req.instrumentId,
          symbol: req.symbol,
          asOf: quoteAsOf,
          price: {
            amount: parseDecimalStrict(item.close, "twelvedata.quote.close"),
            currency: parseCurrencyStrict(req.instrumentClass === "cash" ? "USD" : item.currency, "twelvedata.quote.currency"),
          },
          adjusted: false,
        });
      }

      return { quotes, asOf, missingInstrumentIds };
    },

    async fetchHistoricalPrices(
      requests: readonly HistoricalPriceRequest[],
      signal?: AbortSignal,
    ): Promise<HistoricalPricesFetchResult> {
      const asOf = clock.now();
      if (requests.length === 0) {
        return { points: [], asOf };
      }

      const points: ConnectorPriceQuote[] = [];
      const missingInstrumentIds: InstrumentId[] = [];

      for (const req of requests) {
        const apiSymbol = req.instrumentClass === "cash" ? `${req.symbol}/USD` : req.symbol;
        // §8-O MANDATORY: Historical series MUST also enforce `adjust=none` (unadjusted raw prices).
        const res = await requestTwelveData<TwelveDataTimeSeriesResponse>(
          "/time_series",
          {
            symbol: apiSymbol,
            interval: req.interval ?? "1day",
            start_date: req.startDate,
            end_date: req.endDate,
            adjust: "none",
          },
          signal,
        );

        if (!res.ok) {
          throw Object.assign(new Error(res.error.message), { safeError: res.error });
        }

        const block = (res.data.series ?? []).find(
          (item) =>
            item.symbol.toUpperCase() === apiSymbol.toUpperCase() || item.symbol.toUpperCase() === req.symbol.toUpperCase(),
        );
        if (!block || block.values.length === 0) {
          missingInstrumentIds.push(req.instrumentId);
          continue;
        }
        if (block.adjusted === true) {
          throw Object.assign(new Error("Twelve Data returned adjusted historical series when adjust=none is required"), {
            safeError: redactAndSanitizeError("parse-error", "Twelve Data 返回了复权历史价序列，已拒绝入账", redactor),
          });
        }

        const currency = parseCurrencyStrict(
          req.instrumentClass === "cash" ? "USD" : block.currency,
          "twelvedata.time_series.currency",
        );

        let addedForReq = 0;
        for (const bar of block.values) {
          if (bar.adjusted === true) {
            throw Object.assign(new Error("Twelve Data returned adjusted historical bar when adjust=none is required"), {
              safeError: redactAndSanitizeError("parse-error", "Twelve Data 返回了复权历史价数据点，已拒绝入账", redactor),
            });
          }
          const barAsOf = parseOptionalInstant(bar.datetime);
          if (!barAsOf) continue;
          points.push({
            instrumentId: req.instrumentId,
            symbol: req.symbol,
            asOf: barAsOf,
            price: {
              amount: parseDecimalStrict(bar.close, "twelvedata.time_series.close"),
              currency,
            },
            adjusted: false,
          });
          addedForReq += 1;
        }

        if (addedForReq === 0) {
          missingInstrumentIds.push(req.instrumentId);
        }
      }

      return { points, asOf, missingInstrumentIds };
    },

    async fetchCorporateActions(
      requests: readonly PriceQuoteRequest[],
      signal?: AbortSignal,
    ): Promise<readonly ConnectorCorporateAction[]> {
      if (requests.length === 0) return [];
      const nonCashRequests = requests.filter((req) => req.instrumentClass !== "cash");
      if (nonCashRequests.length === 0) return [];

      const symbols = nonCashRequests.map((req) => req.symbol).join(",");
      const res = await requestTwelveData<TwelveDataSplitsResponse>("/splits", { symbol: symbols }, signal);
      if (!res.ok) {
        throw Object.assign(new Error(res.error.message), { safeError: res.error });
      }

      const reqBySymbol = new Map(nonCashRequests.map((r) => [r.symbol.toUpperCase(), r]));
      const out: ConnectorCorporateAction[] = [];

      for (const item of res.data.splits ?? []) {
        const sym = (item.symbol ?? "").toUpperCase();
        const req = reqBySymbol.get(sym);
        if (!req) continue;
        const ratioNum = parseDecimalStrict(item.to_factor, "twelvedata.splits.to_factor");
        const ratioDen = parseDecimalStrict(item.from_factor, "twelvedata.splits.from_factor");
        out.push({
          instrumentId: req.instrumentId,
          symbol: req.symbol,
          effectiveDate: item.date,
          kind: inferActionKind(ratioDen, ratioNum, item.kind),
          ratioNum,
          ratioDen,
          note: item.note ?? null,
        });
      }

      return out;
    },
  };
}
