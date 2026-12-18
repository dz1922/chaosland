import type { Currency, Instant } from "@chaosland/kernel";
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
  hmacSha256Base64,
  isNonZeroDecimal,
  parseCurrencyStrict,
  parseDecimalStrict,
  parseOptionalInstant,
  parseOptionalMoney,
  redactAndSanitizeError,
  requireSecret,
} from "./shared.js";

export type OkxConnectorConfig = {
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
    readonly passphraseRef: string;
  };
  readonly networkGuard: OutboundNetworkGuard;
  readonly redactor?: SecretRedactor;
  readonly clock?: Clock;
};

type OkxApiEnvelope<T> = {
  readonly code: string;
  readonly msg?: string;
  readonly data?: readonly T[];
};

type OkxAccountConfigRow = {
  readonly uid?: string;
  readonly perm?: string;
  readonly label?: string;
};

type OkxTradingBalanceDetail = {
  readonly ccy: string;
  readonly eq: string;
  readonly availBal?: string;
  readonly eqUsd?: string;
  readonly uTime?: string;
};

type OkxTradingBalanceRow = {
  readonly uTime?: string;
  readonly totalEq?: string;
  readonly details?: readonly OkxTradingBalanceDetail[];
};

type OkxFundingBalanceRow = {
  readonly ccy: string;
  readonly bal: string;
  readonly availBal?: string;
  readonly eqUsd?: string;
  readonly uTime?: string;
};

type OkxEarnBalanceRow = {
  readonly ccy: string;
  readonly amt: string;
  readonly eqUsd?: string;
  readonly uTime?: string;
};

const DEFAULT_OKX_BASE_URL = "https://www.okx.com";
const USD_CURRENCY = "USD" as Currency;
const OKX_CAPABILITIES: readonly ConnectorCapability[] = ["holdings"];

function parseOkxCurrencyClass(symbol: string): { readonly instrumentClass: "crypto" | "cash"; readonly currency: Currency } {
  const upper = symbol.toUpperCase();
  if (upper === "USD") {
    return { instrumentClass: "cash", currency: USD_CURRENCY };
  }
  return { instrumentClass: "crypto", currency: USD_CURRENCY };
}

export function createOkxConnector(config: OkxConnectorConfig): ReadOnlyConnector {
  const baseUrl = config.baseUrl ?? DEFAULT_OKX_BASE_URL;
  const origin = normalizeOrigin(baseUrl);
  const clock = config.clock ?? defaultClock();
  const name = config.name ?? "OKX";
  const redactor = config.redactor ?? new SecretRedactor();

  async function loadHeaders(pathWithQuery: string, timestamp: Instant) {
    const apiKey = await requireSecret(config.secretStore, config.secretRefs.apiKeyRef, "OKX API Key", redactor);
    if (!apiKey.ok) return apiKey;
    const secretKey = await requireSecret(config.secretStore, config.secretRefs.secretKeyRef, "OKX Secret Key", redactor);
    if (!secretKey.ok) return secretKey;
    const passphrase = await requireSecret(config.secretStore, config.secretRefs.passphraseRef, "OKX Passphrase", redactor);
    if (!passphrase.ok) return passphrase;

    const signPayload = `${timestamp}GET${pathWithQuery}`;
    const signature = hmacSha256Base64(secretKey.value, signPayload, redactor);
    return {
      ok: true as const,
      headers: {
        "OK-ACCESS-KEY": apiKey.value,
        "OK-ACCESS-SIGN": signature,
        "OK-ACCESS-TIMESTAMP": timestamp,
        "OK-ACCESS-PASSPHRASE": passphrase.value,
      },
    };
  }

  async function requestOkx<T>(path: string, signal?: AbortSignal) {
    const now = clock.now();
    const auth = await loadHeaders(path, now);
    if (!auth.ok) {
      return { ok: false as const, error: auth.error };
    }
    const url = new URL(path, baseUrl);
    const res = await guardedGetJson<OkxApiEnvelope<T>>(config.networkGuard, url, {
      headers: auth.headers,
      ...(signal ? { signal } : {}),
      connectorId: config.id,
      connectorKind: "okx",
      redactor,
    });
    if (!res.ok) {
      return { ok: false as const, error: res.error };
    }
    if (res.data.code !== "0") {
      const errCode =
        res.data.code === "50111" || res.data.code === "50113" || res.data.code === "50119" ? "auth-expired" : "connector-error";
      return {
        ok: false as const,
        error: redactAndSanitizeError(errCode, res.data.msg ?? `OKX error code ${res.data.code}`, redactor),
      };
    }
    return { ok: true as const, data: res.data.data ?? [] };
  }

  return {
    id: config.id,
    kind: "okx",
    name,
    readOnly: true,
    transportMode: "replay",
    allowedOrigins: [origin],
    capabilities: OKX_CAPABILITIES,

    async probe(signal?: AbortSignal): Promise<ConnectorProbeResult> {
      const checkedAt = clock.now();
      const res = await requestOkx<OkxAccountConfigRow>("/api/v5/account/config", signal);
      if (!res.ok) {
        const desc = describeConnectorError(res.error);
        return {
          ok: false,
          connectorId: config.id,
          kind: "okx",
          capabilities: OKX_CAPABILITIES,
          permissionAudit: auditKeyPermissions("okx", []),
          checkedAt,
          error: res.error,
          remediation: desc.remediation,
        };
      }

      const row = res.data[0];
      const rawPerms =
        typeof row?.perm === "string"
          ? row.perm
              .split(",")
              .map((p) => p.trim())
              .filter((p) => p.length > 0)
          : [];
      const permissionAudit = auditKeyPermissions("okx", rawPerms);

      return {
        ok: true,
        connectorId: config.id,
        kind: "okx",
        capabilities: OKX_CAPABILITIES,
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

      const [tradingRes, fundingRes, earnRes] = await Promise.all([
        requestOkx<OkxTradingBalanceRow>("/api/v5/account/balance", signal),
        requestOkx<OkxFundingBalanceRow>("/api/v5/asset/balances", signal),
        requestOkx<OkxEarnBalanceRow>("/api/v5/finance/savings/balance", signal),
      ]);

      let succeededBuckets = 0;

      if (tradingRes.ok) {
        succeededBuckets += 1;
        for (const row of tradingRes.data) {
          updateSourceAsOf(parseOptionalInstant(row.uTime));
          for (const detail of row.details ?? []) {
            const qty = parseDecimalStrict(detail.eq, "okx.trading.eq");
            if (!isNonZeroDecimal(qty)) continue;
            updateSourceAsOf(parseOptionalInstant(detail.uTime));
            const symbol = detail.ccy.trim().toUpperCase();
            const meta = parseOkxCurrencyClass(symbol);
            lines.push({
              rawKey: `okx:${symbol}`,
              rawName: symbol,
              symbol,
              instrumentClass: meta.instrumentClass,
              venue: "",
              market: "CRYPTO",
              currency: meta.currency,
              bucket: "trading",
              qty,
              availableQty: detail.availBal ? parseDecimalStrict(detail.availBal, "okx.trading.availBal") : null,
              reportedValue: parseOptionalMoney(detail.eqUsd, "USD", "okx.trading.eqUsd"),
            });
          }
        }
      } else {
        missing.push({ bucket: "trading", error: tradingRes.error });
      }

      if (fundingRes.ok) {
        succeededBuckets += 1;
        for (const row of fundingRes.data) {
          const qty = parseDecimalStrict(row.bal, "okx.funding.bal");
          if (!isNonZeroDecimal(qty)) continue;
          updateSourceAsOf(parseOptionalInstant(row.uTime));
          const symbol = row.ccy.trim().toUpperCase();
          const meta = parseOkxCurrencyClass(symbol);
          lines.push({
            rawKey: `okx:${symbol}`,
            rawName: symbol,
            symbol,
            instrumentClass: meta.instrumentClass,
            venue: "",
            market: "CRYPTO",
            currency: meta.currency,
            bucket: "funding",
            qty,
            availableQty: row.availBal ? parseDecimalStrict(row.availBal, "okx.funding.availBal") : null,
            reportedValue: parseOptionalMoney(row.eqUsd, "USD", "okx.funding.eqUsd"),
          });
        }
      } else {
        missing.push({ bucket: "funding", error: fundingRes.error });
      }

      if (earnRes.ok) {
        succeededBuckets += 1;
        for (const row of earnRes.data) {
          const qty = parseDecimalStrict(row.amt, "okx.earn.amt");
          if (!isNonZeroDecimal(qty)) continue;
          updateSourceAsOf(parseOptionalInstant(row.uTime));
          const symbol = row.ccy.trim().toUpperCase();
          const meta = parseOkxCurrencyClass(symbol);
          lines.push({
            rawKey: `okx:${symbol}`,
            rawName: symbol,
            symbol,
            instrumentClass: meta.instrumentClass,
            venue: "",
            market: "CRYPTO",
            currency: parseCurrencyStrict(meta.currency, "okx.earn.currency"),
            bucket: "earn",
            qty,
            reportedValue: parseOptionalMoney(row.eqUsd, "USD", "okx.earn.eqUsd"),
          });
        }
      } else {
        missing.push({ bucket: "earn", error: earnRes.error });
      }

      const externalKey = config.accountExternalKey ?? "okx-main";
      const label = config.accountLabel ?? "OKX 主账户";

      let account: ConnectorAccountHoldings;
      if (succeededBuckets === 0) {
        const primaryError = missing[0]?.error ?? redactAndSanitizeError("connector-error", "OKX 全部子账户拉取失败", redactor);
        account = {
          externalKey,
          label,
          institution: "OKX",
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
          institution: "OKX",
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
          institution: "OKX",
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
