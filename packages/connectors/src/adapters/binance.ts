import { addDecimal, type Currency, type Instant } from "@chaosland/kernel";
import type { PartialMissingEntry } from "@chaosland/ledger";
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
  guardedReadOnlyQueryPostJson,
  hmacSha256Hex,
  isNonZeroDecimal,
  parseDecimalStrict,
  parseOptionalInstant,
  parseOptionalMoney,
  redactAndSanitizeError,
  requireSecret,
} from "./shared.js";

export type BinanceConnectorConfig = {
  readonly id: number;
  readonly name?: string;
  readonly baseUrl?: string;
  readonly accountExternalKey?: string;
  readonly accountLabel?: string;
  readonly maskedNumber?: string | null;
  readonly secretStore: SecretStore;
  readonly secretRefs: {
    readonly apiKeyRef: string;
    readonly secretKeyRef: string;
  };
  readonly networkGuard: OutboundNetworkGuard;
  readonly redactor?: SecretRedactor;
  readonly clock?: Clock;
};

type BinanceApiRestrictionsResponse = {
  readonly enableReading?: boolean;
  readonly enableSpotAndMarginTrading?: boolean;
  readonly enableWithdrawals?: boolean;
  readonly enableInternalTransfer?: boolean;
  readonly enableFutures?: boolean;
  readonly enableMargin?: boolean;
  readonly enableVanillaOptions?: boolean;
  readonly permitsUniversalTransfer?: boolean;
};

type BinanceSpotBalance = {
  readonly asset: string;
  readonly free: string;
  readonly locked: string;
  readonly usdValue?: string;
};

type BinanceSpotAccountResponse = {
  readonly updateTime?: number;
  readonly balances?: readonly BinanceSpotBalance[];
};

type BinanceFundingAssetRow = {
  readonly asset: string;
  readonly free: string;
  readonly locked?: string;
  readonly freeze?: string;
  readonly usdValue?: string;
  readonly updateTime?: number;
};

type BinanceEarnPositionRow = {
  readonly asset: string;
  readonly totalAmount: string;
  readonly usdValue?: string;
  readonly updateTime?: number;
};

type BinanceEarnResponse = {
  readonly rows?: readonly BinanceEarnPositionRow[];
};

const DEFAULT_BINANCE_BASE_URL = "https://api.binance.com";
const USD_CURRENCY = "USD" as Currency;
const BINANCE_CAPABILITIES: readonly ConnectorCapability[] = ["holdings"];

export function createBinanceConnector(config: BinanceConnectorConfig): ReadOnlyConnector {
  const baseUrl = config.baseUrl ?? DEFAULT_BINANCE_BASE_URL;
  const origin = normalizeOrigin(baseUrl);
  const clock = config.clock ?? defaultClock();
  const name = config.name ?? "Binance";
  const redactor = config.redactor ?? new SecretRedactor();

  async function buildSignedBinanceRequest(path: string) {
    const apiKey = await requireSecret(config.secretStore, config.secretRefs.apiKeyRef, "Binance API Key", redactor);
    if (!apiKey.ok) return { ok: false as const, error: apiKey.error };

    const secretKey = await requireSecret(config.secretStore, config.secretRefs.secretKeyRef, "Binance Secret Key", redactor);
    if (!secretKey.ok) return { ok: false as const, error: secretKey.error };

    const timestampMs = Date.parse(clock.now());
    const query = `timestamp=${timestampMs}`;
    const signature = hmacSha256Hex(secretKey.value, query, redactor);
    const url = new URL(`${path}?${query}&signature=${signature}`, baseUrl);
    return {
      ok: true as const,
      url,
      headers: {
        "X-MBX-APIKEY": apiKey.value,
      },
    };
  }

  async function requestBinance<T>(path: string, signal?: AbortSignal) {
    const req = await buildSignedBinanceRequest(path);
    if (!req.ok) return req;

    const res = await guardedGetJson<T>(config.networkGuard, req.url, {
      headers: req.headers,
      ...(signal ? { signal } : {}),
      connectorId: config.id,
      connectorKind: "binance",
      redactor,
    });

    if (!res.ok) {
      return { ok: false as const, error: res.error };
    }
    return { ok: true as const, data: res.data };
  }

  async function requestBinanceReadOnlyQueryPost<T>(path: string, signal?: AbortSignal) {
    const req = await buildSignedBinanceRequest(path);
    if (!req.ok) return req;

    const res = await guardedReadOnlyQueryPostJson<T>(config.networkGuard, req.url, {
      headers: req.headers,
      ...(signal ? { signal } : {}),
      connectorId: config.id,
      connectorKind: "binance",
      redactor,
    });

    if (!res.ok) {
      return { ok: false as const, error: res.error };
    }
    return { ok: true as const, data: res.data };
  }

  return {
    id: config.id,
    kind: "binance",
    name,
    readOnly: true,
    transportMode: "replay",
    allowedOrigins: [origin],
    capabilities: BINANCE_CAPABILITIES,

    async probe(signal?: AbortSignal): Promise<ConnectorProbeResult> {
      const checkedAt = clock.now();
      const res = await requestBinance<BinanceApiRestrictionsResponse>("/sapi/v1/account/apiRestrictions", signal);
      if (!res.ok) {
        const desc = describeConnectorError(res.error);
        return {
          ok: false,
          connectorId: config.id,
          kind: "binance",
          capabilities: BINANCE_CAPABILITIES,
          permissionAudit: auditKeyPermissions("binance", []),
          checkedAt,
          error: res.error,
          remediation: desc.remediation,
        };
      }

      const granted: string[] = [];
      const flags = res.data;
      if (flags.enableReading) granted.push("enableReading");
      if (flags.enableSpotAndMarginTrading) granted.push("enableSpotAndMarginTrading");
      if (flags.enableWithdrawals) granted.push("enableWithdrawals");
      if (flags.enableInternalTransfer) granted.push("enableInternalTransfer");
      if (flags.enableFutures) granted.push("enableFutures");
      if (flags.enableMargin) granted.push("enableMargin");
      if (flags.enableVanillaOptions) granted.push("enableVanillaOptions");
      if (flags.permitsUniversalTransfer) granted.push("permitsUniversalTransfer");

      const permissionAudit = auditKeyPermissions("binance", granted);
      return {
        ok: true,
        connectorId: config.id,
        kind: "binance",
        capabilities: BINANCE_CAPABILITIES,
        permissionAudit,
        checkedAt,
      };
    },

    async fetchHoldings(signal?: AbortSignal): Promise<HoldingsFetchResult> {
      const asOf = clock.now();
      const lines: ConnectorPositionLine[] = [];
      const missing: PartialMissingEntry[] = [];
      let latestSourceAsOf: Instant | null = null;

      const updateSourceAsOf = (candidate: Instant | null): void => {
        if (candidate && (latestSourceAsOf === null || candidate > latestSourceAsOf)) {
          latestSourceAsOf = candidate;
        }
      };

      const [spotRes, fundingRes, earnRes] = await Promise.all([
        requestBinance<BinanceSpotAccountResponse>("/api/v3/account", signal),
        requestBinanceReadOnlyQueryPost<readonly BinanceFundingAssetRow[]>("/sapi/v1/asset/get-funding-asset", signal),
        requestBinance<BinanceEarnResponse>("/sapi/v1/simple-earn/flexible/position", signal),
      ]);

      let succeededBuckets = 0;

      if (spotRes.ok) {
        succeededBuckets += 1;
        updateSourceAsOf(parseOptionalInstant(spotRes.data.updateTime));
        for (const bal of spotRes.data.balances ?? []) {
          const free = parseDecimalStrict(bal.free, "binance.spot.free");
          const locked = parseDecimalStrict(bal.locked, "binance.spot.locked");
          const qty = addDecimal(free, locked);
          if (!isNonZeroDecimal(qty)) continue;
          const symbol = bal.asset.trim().toUpperCase();
          lines.push({
            rawKey: `binance:${symbol}`,
            rawName: symbol,
            symbol,
            instrumentClass: symbol === "USD" ? "cash" : "crypto",
            venue: "",
            market: "CRYPTO",
            currency: USD_CURRENCY,
            bucket: "trading",
            qty,
            availableQty: free,
            reportedValue: parseOptionalMoney(bal.usdValue, "USD", "binance.spot.usdValue"),
          });
        }
      } else {
        missing.push({ bucket: "trading", error: spotRes.error });
      }

      if (fundingRes.ok) {
        succeededBuckets += 1;
        for (const row of fundingRes.data) {
          const free = parseDecimalStrict(row.free, "binance.funding.free");
          const locked = row.locked ? parseDecimalStrict(row.locked, "binance.funding.locked") : parseDecimalStrict("0", "zero");
          const freeze = row.freeze ? parseDecimalStrict(row.freeze, "binance.funding.freeze") : parseDecimalStrict("0", "zero");
          const qty = addDecimal(addDecimal(free, locked), freeze);
          if (!isNonZeroDecimal(qty)) continue;
          updateSourceAsOf(parseOptionalInstant(row.updateTime));
          const symbol = row.asset.trim().toUpperCase();
          lines.push({
            rawKey: `binance:${symbol}`,
            rawName: symbol,
            symbol,
            instrumentClass: symbol === "USD" ? "cash" : "crypto",
            venue: "",
            market: "CRYPTO",
            currency: USD_CURRENCY,
            bucket: "funding",
            qty,
            availableQty: free,
            reportedValue: parseOptionalMoney(row.usdValue, "USD", "binance.funding.usdValue"),
          });
        }
      } else {
        missing.push({ bucket: "funding", error: fundingRes.error });
      }

      if (earnRes.ok) {
        succeededBuckets += 1;
        for (const row of earnRes.data.rows ?? []) {
          const qty = parseDecimalStrict(row.totalAmount, "binance.earn.totalAmount");
          if (!isNonZeroDecimal(qty)) continue;
          updateSourceAsOf(parseOptionalInstant(row.updateTime));
          const symbol = row.asset.trim().toUpperCase();
          lines.push({
            rawKey: `binance:${symbol}`,
            rawName: symbol,
            symbol,
            instrumentClass: symbol === "USD" ? "cash" : "crypto",
            venue: "",
            market: "CRYPTO",
            currency: USD_CURRENCY,
            bucket: "earn",
            qty,
            reportedValue: parseOptionalMoney(row.usdValue, "USD", "binance.earn.usdValue"),
          });
        }
      } else {
        missing.push({ bucket: "earn", error: earnRes.error });
      }

      const externalKey = config.accountExternalKey ?? "binance-main";
      const label = config.accountLabel ?? "Binance 主账户";

      let account: ConnectorAccountHoldings;
      if (succeededBuckets === 0) {
        const primaryError =
          missing[0]?.error ?? redactAndSanitizeError("connector-error", "Binance 全部子账户拉取失败", redactor);
        account = {
          externalKey,
          label,
          institution: "Binance",
          maskedNumber: config.maskedNumber ?? null,
          asOf,
          sourceAsOf: null,
          status: "failed",
          lines: [],
          error: primaryError,
        };
      } else if (missing.length > 0) {
        account = {
          externalKey,
          label,
          institution: "Binance",
          maskedNumber: config.maskedNumber ?? null,
          asOf,
          sourceAsOf: latestSourceAsOf ?? asOf,
          status: "partial",
          lines,
          missing,
        };
      } else {
        account = {
          externalKey,
          label,
          institution: "Binance",
          maskedNumber: config.maskedNumber ?? null,
          asOf,
          sourceAsOf: latestSourceAsOf ?? asOf,
          status: "ok",
          lines,
        };
      }

      return { accounts: [account] };
    },
  };
}
