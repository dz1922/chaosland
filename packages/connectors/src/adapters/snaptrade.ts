import type { InstrumentClass, Market } from "@chaosland/ledger";
import { normalizeOrigin, type OutboundNetworkGuard } from "../network-guard.js";
import { auditKeyPermissions, SecretRedactor, type SecretStore } from "../secrets.js";
import type {
  Clock,
  ConnectorAccountHoldings,
  ConnectorCapability,
  ConnectorPositionLine,
  ConnectorProbeResult,
  HoldingsFetchResult,
  ReadOnlyConnector,
} from "../types.js";
import {
  defaultClock,
  describeConnectorError,
  guardedGetJson,
  isNonZeroDecimal,
  parseCurrencyStrict,
  parseDecimalStrict,
  parseOptionalInstant,
  parseOptionalMoney,
  requireSecret,
} from "./shared.js";

export type SnapTradeConnectorConfig = {
  readonly id: number;
  readonly name?: string;
  readonly baseUrl?: string;
  readonly secretStore: SecretStore;
  readonly secretRefs: {
    readonly clientIdRef: string;
    readonly consumerKeyRef: string;
    readonly userSecretRef: string;
  };
  readonly networkGuard: OutboundNetworkGuard;
  readonly redactor?: SecretRedactor;
  readonly clock?: Clock;
};

type SnapTradeAuthorizationFields = {
  readonly type?: string;
  readonly permissions?: readonly string[];
  readonly readOnly?: boolean;
};

type SnapTradeAuthorizationPayload = SnapTradeAuthorizationFields & {
  readonly id?: string;
  readonly brokerage_authorization?: SnapTradeAuthorizationFields;
};

type SnapTradeStatusResponse = {
  readonly online?: boolean;
  readonly permissions?: readonly string[];
  readonly connections?: readonly SnapTradeAuthorizationPayload[];
  readonly authorizations?: readonly SnapTradeAuthorizationPayload[];
};

type SnapTradePositionPayload = {
  readonly symbol: string;
  readonly rawKey?: string;
  readonly name?: string;
  readonly class?: InstrumentClass;
  readonly venue?: string;
  readonly market?: Market;
  readonly currency: string;
  readonly units: string;
  readonly price?: string | null;
  readonly marketValue?: string | null;
  readonly averagePurchasePrice?: string | null;
  readonly bucket?: string;
};

type SnapTradeAccountPayload = {
  readonly id: string;
  readonly name: string;
  readonly institutionName?: string | null;
  readonly maskedNumber?: string | null;
  /**
   * Source-reported data freshness timestamp (§8-L).
   * Explicitly preserved as null or stale timestamp when brokerage sync lags behind.
   */
  readonly lastSuccessfulSync?: string | null;
  readonly sourceAsOf?: string | null;
  readonly positions: readonly SnapTradePositionPayload[];
  readonly cashBalances?: readonly {
    readonly currency: string;
    readonly amount: string;
  }[];
};

type SnapTradeHoldingsResponse = {
  readonly accounts: readonly SnapTradeAccountPayload[];
};

const DEFAULT_SNAPTRADE_BASE_URL = "https://api.snaptrade.com";
const SNAPTRADE_CAPABILITIES: readonly ConnectorCapability[] = ["holdings"];

function collectSnapTradeAuthorizationFields(rec: SnapTradeAuthorizationFields | undefined, out: string[]): void {
  if (!rec) return;
  if (Array.isArray(rec.permissions)) {
    out.push(...rec.permissions);
  }
  if (typeof rec.type === "string" && rec.type.trim().length > 0) {
    out.push(rec.type.trim());
  }
  if (rec.readOnly === true) {
    out.push("read");
  } else if (rec.readOnly === false) {
    out.push("trade");
  }
}

function collectSnapTradeConnectionPermissions(records: readonly SnapTradeAuthorizationPayload[] | undefined): string[] {
  const out: string[] = [];
  for (const rec of records ?? []) {
    collectSnapTradeAuthorizationFields(rec, out);
    collectSnapTradeAuthorizationFields(rec.brokerage_authorization, out);
  }
  return out;
}

export function createSnapTradeConnector(config: SnapTradeConnectorConfig): ReadOnlyConnector {
  const baseUrl = config.baseUrl ?? DEFAULT_SNAPTRADE_BASE_URL;
  const origin = normalizeOrigin(baseUrl);
  const clock = config.clock ?? defaultClock();
  const name = config.name ?? "SnapTrade";
  const redactor = config.redactor ?? new SecretRedactor();

  async function requestSnapTrade<T>(path: string, signal?: AbortSignal) {
    const clientId = await requireSecret(config.secretStore, config.secretRefs.clientIdRef, "SnapTrade Client ID", redactor);
    if (!clientId.ok) return { ok: false as const, error: clientId.error };

    const consumerKey = await requireSecret(
      config.secretStore,
      config.secretRefs.consumerKeyRef,
      "SnapTrade Consumer Key",
      redactor,
    );
    if (!consumerKey.ok) return { ok: false as const, error: consumerKey.error };

    const userSecret = await requireSecret(
      config.secretStore,
      config.secretRefs.userSecretRef,
      "SnapTrade User Secret",
      redactor,
    );
    if (!userSecret.ok) return { ok: false as const, error: userSecret.error };

    const url = new URL(path, baseUrl);
    const res = await guardedGetJson<T>(config.networkGuard, url, {
      headers: {
        "X-SnapTrade-Client-Id": clientId.value,
        "X-SnapTrade-Consumer-Key": consumerKey.value,
        "X-SnapTrade-User-Secret": userSecret.value,
      },
      ...(signal ? { signal } : {}),
      connectorId: config.id,
      connectorKind: "snaptrade",
      redactor,
    });

    if (!res.ok) {
      return { ok: false as const, error: res.error };
    }
    return { ok: true as const, data: res.data };
  }

  return {
    id: config.id,
    kind: "snaptrade",
    name,
    readOnly: true,
    transportMode: "replay",
    allowedOrigins: [origin],
    capabilities: SNAPTRADE_CAPABILITIES,

    async probe(signal?: AbortSignal): Promise<ConnectorProbeResult> {
      const checkedAt = clock.now();
      const res = await requestSnapTrade<SnapTradeStatusResponse>("/api/v1/snapTrade/status", signal);
      if (!res.ok) {
        const desc = describeConnectorError(res.error);
        return {
          ok: false,
          connectorId: config.id,
          kind: "snaptrade",
          capabilities: SNAPTRADE_CAPABILITIES,
          permissionAudit: auditKeyPermissions("snaptrade", []),
          checkedAt,
          error: res.error,
          remediation: desc.remediation,
        };
      }

      const granted: string[] = [];
      if (Array.isArray(res.data.permissions)) {
        granted.push(...res.data.permissions);
      }
      granted.push(...collectSnapTradeConnectionPermissions(res.data.connections));
      granted.push(...collectSnapTradeConnectionPermissions(res.data.authorizations));

      const permissionAudit = auditKeyPermissions("snaptrade", granted);
      return {
        ok: res.data.online !== false,
        connectorId: config.id,
        kind: "snaptrade",
        capabilities: SNAPTRADE_CAPABILITIES,
        permissionAudit,
        checkedAt,
      };
    },

    async fetchHoldings(signal?: AbortSignal): Promise<HoldingsFetchResult> {
      const asOf = clock.now();
      const res = await requestSnapTrade<SnapTradeHoldingsResponse>("/api/v1/holdings", signal);
      if (!res.ok) {
        throw Object.assign(new Error(res.error.message), { safeError: res.error });
      }

      const accounts: ConnectorAccountHoldings[] = [];

      for (const acc of res.data.accounts) {
        // §8-L: Explicitly preserve null or stale sourceAsOf reported by SnapTrade.
        const rawSourceAsOf = acc.sourceAsOf !== undefined ? acc.sourceAsOf : acc.lastSuccessfulSync;
        const sourceAsOf = parseOptionalInstant(rawSourceAsOf);

        const lines: ConnectorPositionLine[] = [];
        for (const pos of acc.positions) {
          const qty = parseDecimalStrict(pos.units, "snaptrade.position.units");
          if (!isNonZeroDecimal(qty)) continue;
          const currency = parseCurrencyStrict(pos.currency, "snaptrade.position.currency");
          const symbol = pos.symbol.trim().toUpperCase();
          const instrumentClass: InstrumentClass = pos.class ?? "equity";
          const market: Market = pos.market ?? (currency === "HKD" ? "HK" : currency === "CNY" ? "CN" : "US");

          lines.push({
            rawKey: pos.rawKey ?? `snaptrade:${symbol}`,
            rawName: pos.name ?? symbol,
            symbol,
            instrumentClass,
            venue: instrumentClass === "cash" ? "" : (pos.venue ?? (market === "US" ? "NASDAQ" : market)),
            market,
            currency,
            bucket: pos.bucket ?? "brokerage",
            qty,
            costBasis: parseOptionalMoney(pos.averagePurchasePrice, currency, "snaptrade.position.averagePurchasePrice"),
            reportedPrice: parseOptionalMoney(pos.price, currency, "snaptrade.position.price"),
            reportedValue: parseOptionalMoney(pos.marketValue, currency, "snaptrade.position.marketValue"),
          });
        }

        for (const cash of acc.cashBalances ?? []) {
          const qty = parseDecimalStrict(cash.amount, "snaptrade.cash.amount");
          if (!isNonZeroDecimal(qty)) continue;
          const currency = parseCurrencyStrict(cash.currency, "snaptrade.cash.currency");
          lines.push({
            rawKey: `snaptrade:CASH:${currency}`,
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
          externalKey: acc.id,
          label: acc.name,
          institution: acc.institutionName ?? "SnapTrade",
          maskedNumber: acc.maskedNumber ?? null,
          asOf,
          sourceAsOf,
          status: "ok",
          lines,
        });
      }

      return { accounts };
    },
  };
}
