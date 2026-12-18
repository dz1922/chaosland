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
  PermissionAuditResult,
  PermissionAuditWarning,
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

function auditSnapTradeStatusPermissions(data: SnapTradeStatusResponse): PermissionAuditResult {
  const topLevelPerms = Array.isArray(data.permissions) ? data.permissions : [];
  const connectionRecords: readonly SnapTradeAuthorizationPayload[] = [
    ...(data.connections ?? []),
    ...(data.authorizations ?? []),
  ];

  if (connectionRecords.length === 0) {
    return auditKeyPermissions("snaptrade", topLevelPerms);
  }

  const allGranted = new Set<string>();
  const allDangerous = new Set<string>();
  let anyDangerous = false;
  let anyUnverified = false;
  let unverifiedConnectionCount = 0;

  if (topLevelPerms.length > 0) {
    const topAudit = auditKeyPermissions("snaptrade", topLevelPerms);
    for (const p of topAudit.grantedPermissions) allGranted.add(p);
    for (const d of topAudit.dangerousPermissions) allDangerous.add(d);
    if (topAudit.status === "dangerous") {
      anyDangerous = true;
    }
  }

  for (const rec of connectionRecords) {
    const connPerms: string[] = [];
    collectSnapTradeAuthorizationFields(rec, connPerms);
    collectSnapTradeAuthorizationFields(rec.brokerage_authorization, connPerms);
    const connAudit = auditKeyPermissions("snaptrade", connPerms);

    for (const p of connAudit.grantedPermissions) allGranted.add(p);
    for (const d of connAudit.dangerousPermissions) allDangerous.add(d);

    if (connAudit.status === "dangerous") {
      anyDangerous = true;
    } else if (connAudit.status === "unverified") {
      anyUnverified = true;
      unverifiedConnectionCount += 1;
    }
  }

  const grantedPermissions = [...allGranted];
  const dangerousPermissions = [...allDangerous];
  const warnings: PermissionAuditWarning[] = [];

  if (anyDangerous) {
    warnings.push({
      level: "warning",
      code: "DANGEROUS_KEY_PERMISSIONS",
      dangerousPermissions,
      message: `安全警告：检测到该密钥或关联连接包含高风险权限（${dangerousPermissions.join("、")}）。chaosland 本身没有任何下单、交易或资金划转能力，为降低密钥泄露风险，强烈建议更换为仅含只读权限的密钥。`,
    });
    return {
      status: "dangerous",
      safe: false,
      grantedPermissions,
      dangerousPermissions,
      warnings,
    };
  }

  if (anyUnverified) {
    warnings.push({
      level: "warning",
      code: "UNVERIFIED_KEY_PERMISSIONS",
      dangerousPermissions: [],
      message: `安全提醒：检测到 SnapTrade 有 ${unverifiedConnectionCount} 条券商连接未返回明确的只读权限信息，无法自动核验全部连接均为只读权限。请人工核对并确认每条连接均未开启交易、下单或资金划转权限。`,
    });
    return {
      status: "unverified",
      safe: false,
      grantedPermissions,
      dangerousPermissions: [],
      warnings,
    };
  }

  return {
    status: "verified_readonly",
    safe: true,
    grantedPermissions,
    dangerousPermissions: [],
    warnings: [],
  };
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

      const permissionAudit = auditSnapTradeStatusPermissions(res.data);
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
