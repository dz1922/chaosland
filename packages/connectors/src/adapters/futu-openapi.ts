import {
  absDecimal,
  addDecimal,
  compareDecimal,
  type Decimal,
  mulDecimal,
  parseDecimal,
  type SafeError,
  subDecimal,
} from "@chaosland/kernel";
import type { InstrumentClass, InstrumentId, Market, PartialMissingEntry } from "@chaosland/ledger";
import {
  FUTU_OPENAPI_DEFAULT_ORIGIN,
  FUTU_OPENAPI_READONLY_SCOPE,
  parseFutuScopeList,
  parseFutuTokenMeta,
  refreshFutuOAuthToken,
  serializeFutuTokenMeta,
} from "../futu-openapi-oauth.js";
import { normalizeOrigin, type OutboundNetworkGuard } from "../network-guard.js";
import { auditKeyPermissions, SecretRedactor, type SecretStore } from "../secrets.js";
import type {
  Clock,
  ConnectorAccountHoldings,
  ConnectorCapability,
  ConnectorPositionLine,
  ConnectorPriceQuote,
  ConnectorProbeResult,
  HoldingsFetchResult,
  PriceQuoteRequest,
  PricesFetchResult,
  ReadOnlyConnector,
} from "../types.js";
import {
  BROKER_REPORTED_FUND_VENUE,
  defaultClock,
  describeConnectorError,
  guardedAllowlistedBodyPostJson,
  guardedGetJson,
  isBrokerReportedSummaryInstrument,
  isNonZeroDecimal,
  isPositiveDecimal,
  parseCurrencyStrict,
  parseDecimalStrict,
  parseOptionalInstant,
  parseOptionalMoney,
  preserveJsonUint64Fields,
  redactAndSanitizeError,
  requireSecret,
} from "./shared.js";

const TOKEN_REFRESH_LEAD_MS = 120_000;
const SNAPSHOT_MAX_BATCH = 400;
const ACCOUNT_ID_FIELDS = ["account_id", "acc_id", "trd_acc"] as const;
const SECURITIES_BUCKET = "securities";
const CASH_BUCKET = "cash";
const DEFAULT_NAME = "富途 / moomoo 在线只读";
const UNIT_PAR_PRICE = parseDecimalStrict("1", "futu.funds.unitPrice");
const ZERO_DECIMAL = parseDecimalStrict("0", "futu.funds.zero");
const FUND_DEDUP_EPSILON = parseDecimalStrict("0.01", "futu.funds.dedupEpsilon");
const FUND_IDENTITY_MIN_TOL = parseDecimalStrict("0.05", "futu.funds.identityMinTol");
const FUND_IDENTITY_REL_TOL = parseDecimalStrict("0.005", "futu.funds.identityRelTol");

export type FutuOpenApiSecretRefs = {
  readonly clientIdRef: string;
  readonly accessTokenRef: string;
  readonly refreshTokenRef: string;
  readonly metaRef?: string;
};

export type FutuOpenApiConnectorConfig = {
  readonly id: number;
  readonly name?: string;
  readonly baseUrl?: string;
  readonly secretRefs: FutuOpenApiSecretRefs;
  readonly secretStore: SecretStore;
  readonly networkGuard: OutboundNetworkGuard;
  readonly redactor?: SecretRedactor;
  readonly clock?: Clock;
};

type FutuAuthorizedAccount = {
  readonly account_id?: string | number;
  readonly account_id_str?: string;
  readonly acc_id?: string | number;
  readonly trd_env?: string | number;
  readonly security_firm?: string;
  readonly display_name?: string;
  readonly acc_type?: string;
  readonly account_card_number?: string;
  readonly univs_account_card_number?: string;
  readonly enable_market?: readonly number[];
  readonly currency?: string;
};

type FutuPositionItem = {
  readonly position_id?: string;
  readonly position_side?: string;
  readonly code?: string;
  readonly stock_name?: string;
  readonly name?: string;
  readonly qty?: string | number;
  readonly can_sell_qty?: string | number;
  readonly currency?: string;
  readonly nominal_price?: string | number;
  readonly cost_price?: string | number;
  readonly cost_price_valid?: boolean;
  readonly market_val?: string | number;
  readonly security_type?: string;
  readonly sec_type?: string;
};

type FutuCashInfoItem = {
  readonly currency?: string;
  readonly cash?: string | number;
  readonly available_balance?: string | number;
};

type FutuFundsPayload = {
  readonly currency?: string;
  readonly total_assets?: string | number;
  readonly securities_assets?: string | number;
  readonly funds_assets?: string | number;
  readonly fund_assets?: string | number;
  readonly pending_asset?: string | number;
  readonly cash?: string | number;
  readonly market_val?: string | number;
  readonly hk_cash?: string | number;
  readonly us_cash?: string | number;
  readonly cn_cash?: string | number;
  readonly cnh_cash?: string | number;
  readonly sg_cash?: string | number;
  readonly jp_cash?: string | number;
  readonly kr_cash?: string | number;
  readonly au_cash?: string | number;
  readonly ca_cash?: string | number;
  readonly my_cash?: string | number;
  readonly cash_info_list?: readonly FutuCashInfoItem[];
};

type FutuSnapshotItem = {
  readonly code?: string;
  readonly name?: string;
  readonly sc_name?: string;
  readonly update_time?: string | number;
  readonly last_price?: string | number;
  readonly currency?: string;
};

const SECURITY_FIRM_LABELS: Readonly<Record<string, string>> = {
  FUTUSECURITIES: "富途证券（香港）",
  FUTUINC: "moomoo 证券（美国）",
  MOOMOOUS: "moomoo 证券（美国）",
  FUTUSG: "moomoo 证券（新加坡）",
  MOOMOOSG: "moomoo 证券（新加坡）",
  FUTUAU: "moomoo 证券（澳大利亚）",
  MOOMOOAU: "moomoo 证券（澳大利亚）",
  MOOMOOJP: "moomoo 证券（日本）",
  MOOMOOCA: "moomoo 证券（加拿大）",
  MOOMOOMY: "moomoo 证券（马来西亚）",
};

const MULTI_CURRENCY_CASH_FIELDS: readonly (readonly [keyof FutuFundsPayload, string])[] = [
  ["hk_cash", "HKD"],
  ["us_cash", "USD"],
  ["cn_cash", "CNY"],
  ["cnh_cash", "CNY"],
  ["sg_cash", "SGD"],
  ["jp_cash", "JPY"],
  ["kr_cash", "KRW"],
  ["au_cash", "AUD"],
  ["ca_cash", "CAD"],
  ["my_cash", "MYR"],
];

const FX_CODE_BY_CURRENCY: Readonly<Record<string, { readonly code: string; readonly inverse: boolean }>> = {
  HKD: { code: "FX.USDHKD", inverse: true },
  CNY: { code: "FX.USDCNH", inverse: true },
  CNH: { code: "FX.USDCNH", inverse: true },
  JPY: { code: "FX.USDJPY", inverse: true },
  KRW: { code: "FX.USDKRW", inverse: true },
  SGD: { code: "FX.USDSGD", inverse: true },
  CAD: { code: "FX.USDCAD", inverse: true },
  MYR: { code: "FX.USDMYR", inverse: true },
  EUR: { code: "FX.EURUSD", inverse: false },
  GBP: { code: "FX.GBPUSD", inverse: false },
  AUD: { code: "FX.AUDUSD", inverse: false },
  NZD: { code: "FX.NZDUSD", inverse: false },
};

const MARKET_CURRENCY_MAP: Readonly<
  Record<string, { readonly market: Market; readonly venue: string; readonly currency: string }>
> = {
  HK: { market: "HK", venue: "HKEX", currency: "HKD" },
  US: { market: "US", venue: "US", currency: "USD" },
  SH: { market: "CN", venue: "SSE", currency: "CNY" },
  SZ: { market: "CN", venue: "SZSE", currency: "CNY" },
  SG: { market: "OTHER", venue: "SGX", currency: "SGD" },
  JP: { market: "OTHER", venue: "TSE", currency: "JPY" },
  KR: { market: "OTHER", venue: "KRX", currency: "KRW" },
  AU: { market: "OTHER", venue: "ASX", currency: "AUD" },
  CA: { market: "OTHER", venue: "TSX", currency: "CAD" },
  MY: { market: "OTHER", venue: "BURSA", currency: "MYR" },
};

function unwrapFutuEnvelope<T>(
  raw: unknown,
  redactor: SecretRedactor,
): { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: SafeError } {
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, error: redactAndSanitizeError("parse-error", "富途接口返回数据格式无效", redactor) };
  }
  const obj = raw as Record<string, unknown>;
  const statusStr = typeof obj.s === "string" ? obj.s.trim().toLowerCase() : undefined;
  const errCodeNum = typeof obj.errcode === "number" ? obj.errcode : undefined;
  const retCode = typeof obj.ret_code === "number" ? obj.ret_code : undefined;
  const numCode = typeof obj.code === "number" ? obj.code : undefined;
  const errObj =
    typeof obj.error === "object" && obj.error !== null ? (obj.error as { code?: unknown; message?: unknown }) : undefined;
  const errCodeStr = typeof errObj?.code === "string" ? errObj.code.toLowerCase() : "";

  if (retCode === -11 || numCode === -11 || errCodeNum === -11 || errCodeStr === "rate_limited") {
    return {
      ok: false,
      error: redactAndSanitizeError("connector-rate-limited", "富途接口请求触发频率限制，请稍后重试", redactor),
    };
  }
  if (retCode === -9 || numCode === -9 || errCodeNum === -9 || errCodeStr === "permission_denied") {
    return {
      ok: false,
      error: redactAndSanitizeError("permission-denied", "富途账号暂无该市场或接口的只读权限", redactor),
    };
  }
  if (
    retCode === 401 ||
    numCode === 401 ||
    errCodeNum === 401 ||
    errCodeStr === "unauthorized" ||
    errCodeStr === "invalid_token"
  ) {
    return {
      ok: false,
      error: redactAndSanitizeError("auth-expired", "富途授权已失效，请重新授权", redactor),
    };
  }
  if (statusStr !== undefined && statusStr !== "ok") {
    const codeVal = errCodeNum ?? retCode ?? numCode;
    return {
      ok: false,
      error: redactAndSanitizeError(
        "connector-error",
        codeVal !== undefined ? `富途接口返回业务错误（状态码 ${String(codeVal)}）` : "富途接口返回异常状态",
        redactor,
      ),
    };
  }
  if ((retCode !== undefined && retCode !== 0) || (numCode !== undefined && numCode !== 0)) {
    const codeVal = retCode ?? numCode;
    return {
      ok: false,
      error: redactAndSanitizeError("connector-error", `富途接口返回业务错误（状态码 ${String(codeVal)}）`, redactor),
    };
  }
  if (errObj && errCodeStr) {
    return {
      ok: false,
      error: redactAndSanitizeError("connector-error", "富途接口返回异常状态", redactor),
    };
  }

  // Trading endpoints wrap responses as `{ "s": "ok", "d": ... }`; quote endpoints use `{ "ret_code": 0, "data": ... }`.
  if (statusStr === "ok") {
    if ("d" in obj && obj.d !== undefined) {
      return { ok: true, data: obj.d as T };
    }
    return { ok: false, error: redactAndSanitizeError("parse-error", "富途接口返回缺少数据体", redactor) };
  }
  if ("data" in obj && obj.data !== undefined && obj.data !== null) {
    return { ok: true, data: obj.data as T };
  }
  return { ok: true, data: raw as T };
}

function normalizeHkTicker(rawCode: string): string {
  const digits = rawCode.replace(/^0+/, "") || "0";
  const padded = digits.length < 4 ? digits.padStart(4, "0") : digits;
  return `${padded}.HK`;
}

function parseFutuPositionCode(
  rawCode: string,
  secType?: string,
): {
  readonly symbol: string;
  readonly market: Market;
  readonly venue: string;
  readonly defaultCurrency: string;
  readonly instrumentClass: InstrumentClass;
} {
  const trimmed = rawCode.trim().toUpperCase();
  const dot = trimmed.indexOf(".");
  const prefix = dot > 0 ? trimmed.slice(0, dot) : "";
  const body = dot > 0 ? trimmed.slice(dot + 1) : trimmed;

  const meta = MARKET_CURRENCY_MAP[prefix] ?? { market: "OTHER" as Market, venue: prefix || "FUTU", currency: "USD" };
  let symbol = body;
  if (prefix === "HK" && /^\d+$/.test(body)) {
    symbol = normalizeHkTicker(body);
  } else if (prefix === "SH" && /^\d+$/.test(body)) {
    symbol = `${body}.SS`;
  } else if (prefix === "SZ" && /^\d+$/.test(body)) {
    symbol = `${body}.SZ`;
  } else if (prefix && prefix !== "US" && !body.includes(".")) {
    symbol = `${body}.${prefix}`;
  }

  const normalizedType = (secType ?? "").toUpperCase();
  let instrumentClass: InstrumentClass = "equity";
  if (prefix === "CRYPTO" || normalizedType === "CRYPTO") {
    instrumentClass = "crypto";
  } else if (normalizedType === "ETF") {
    instrumentClass = "etf";
  } else if (normalizedType === "FUND") {
    instrumentClass = "fund";
  } else if (
    normalizedType === "OPTION" ||
    normalizedType === "WARRANT" ||
    normalizedType === "FUTURE" ||
    normalizedType === "BOND" ||
    normalizedType === "DRVT" ||
    /^[A-Z]{1,6}\d{6}[CP]\d+$/.test(body)
  ) {
    instrumentClass = "other";
  }

  return {
    symbol,
    market: meta.market,
    venue: meta.venue,
    defaultCurrency: meta.currency,
    instrumentClass,
  };
}

function toFutuQuoteCode(
  req: PriceQuoteRequest,
): { readonly code: string; readonly inverseFx: boolean; readonly currency: string } | null {
  if (req.instrumentClass === "cash") {
    const ccy = req.symbol.trim().toUpperCase();
    const fx = FX_CODE_BY_CURRENCY[ccy];
    if (!fx) return null;
    return { code: fx.code, inverseFx: fx.inverse, currency: "USD" };
  }

  if (isBrokerReportedSummaryInstrument(req.instrumentClass, req.venue ?? "")) {
    return null;
  }

  if (req.instrumentClass !== "equity" && req.instrumentClass !== "etf" && req.instrumentClass !== "fund") {
    return null;
  }

  const sym = req.symbol.trim().toUpperCase();
  if (!sym) return null;

  if (/^(?:HK|US|SH|SZ|SG|JP|AU|CA|MY)\./.test(sym)) {
    const prefix = sym.slice(0, sym.indexOf("."));
    return { code: sym, inverseFx: false, currency: MARKET_CURRENCY_MAP[prefix]?.currency ?? "USD" };
  }
  if (sym.endsWith(".HK")) {
    const raw = sym.slice(0, -3).replace(/^0+/, "") || "0";
    return { code: `HK.${raw.padStart(5, "0")}`, inverseFx: false, currency: "HKD" };
  }
  if (sym.endsWith(".SS") || sym.endsWith(".SH")) {
    return { code: `SH.${sym.slice(0, -3)}`, inverseFx: false, currency: "CNY" };
  }
  if (sym.endsWith(".SZ")) {
    return { code: `SZ.${sym.slice(0, -3)}`, inverseFx: false, currency: "CNY" };
  }
  if (req.market === "HK" && /^\d+$/.test(sym)) {
    return { code: `HK.${sym.padStart(5, "0")}`, inverseFx: false, currency: "HKD" };
  }
  if (req.market === "CN" && /^\d{6}$/.test(sym)) {
    const prefix = sym.startsWith("6") ? "SH" : "SZ";
    return { code: `${prefix}.${sym}`, inverseFx: false, currency: "CNY" };
  }
  if (req.market === "US") {
    return { code: `US.${sym}`, inverseFx: false, currency: "USD" };
  }
  return null;
}

function invertDecimalRate(rawPrice: string | number, field: string): Decimal {
  const positive = parseDecimalStrict(rawPrice, field);
  const numeric = Number(positive);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    throw new Error(`Invalid positive rate for ${field}`);
  }
  const inverted = (1 / numeric).toFixed(8).replace(/\.?0+$/, "");
  const parsed = parseDecimal(inverted);
  if (!parsed.ok) {
    throw new Error(`Failed to invert rate for ${field}`);
  }
  return parsed.value;
}

function extractAccountId(row: FutuAuthorizedAccount): string | null {
  if (typeof row.account_id_str === "string" && row.account_id_str.trim().length > 0) {
    return row.account_id_str.trim();
  }
  const raw = row.account_id ?? row.acc_id;
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return String(raw);
  return null;
}

function isSimulatedAccount(row: FutuAuthorizedAccount): boolean {
  if (row.trd_env === 0) return true;
  if (typeof row.trd_env === "string" && row.trd_env.trim().toUpperCase().includes("SIM")) return true;
  return false;
}

function buildAccountLabel(row: FutuAuthorizedAccount, accId: string): string {
  const firmKey = (row.security_firm ?? "").trim().toUpperCase();
  const firm = SECURITY_FIRM_LABELS[firmKey] ?? "富途证券";
  const accTypeRaw = (row.acc_type ?? "").trim().toLowerCase();
  const typeLabel = accTypeRaw === "cash" ? "现金账户" : accTypeRaw === "margin" ? "保证金账户" : "";
  const card = (row.account_card_number ?? row.univs_account_card_number ?? accId).trim();
  const tail = card.length > 4 ? card.slice(-4) : card;
  return [firm, typeLabel, tail ? `(${tail})` : ""].filter(Boolean).join(" ");
}

function hasAccountsPayload(data: unknown): boolean {
  if (Array.isArray(data)) return true;
  if (typeof data === "object" && data !== null) {
    const obj = data as { accounts?: unknown; acc_list?: unknown; list?: unknown };
    return Array.isArray(obj.accounts) || Array.isArray(obj.acc_list) || Array.isArray(obj.list);
  }
  return false;
}

function extractAccountsList(data: unknown): readonly FutuAuthorizedAccount[] {
  if (Array.isArray(data)) return data as FutuAuthorizedAccount[];
  if (typeof data === "object" && data !== null) {
    const obj = data as { accounts?: unknown; acc_list?: unknown; list?: unknown };
    if (Array.isArray(obj.accounts)) return obj.accounts as FutuAuthorizedAccount[];
    if (Array.isArray(obj.acc_list)) return obj.acc_list as FutuAuthorizedAccount[];
    if (Array.isArray(obj.list)) return obj.list as FutuAuthorizedAccount[];
  }
  return [];
}

function extractPositionsList(data: unknown): readonly FutuPositionItem[] {
  if (Array.isArray(data)) return data as FutuPositionItem[];
  if (typeof data === "object" && data !== null) {
    const obj = data as { positions?: unknown; position_list?: unknown; list?: unknown };
    if (Array.isArray(obj.positions)) return obj.positions as FutuPositionItem[];
    if (Array.isArray(obj.position_list)) return obj.position_list as FutuPositionItem[];
    if (Array.isArray(obj.list)) return obj.list as FutuPositionItem[];
  }
  return [];
}

function extractSnapshotList(data: unknown): readonly FutuSnapshotItem[] {
  if (Array.isArray(data)) return data as FutuSnapshotItem[];
  if (typeof data === "object" && data !== null) {
    const obj = data as { snapshot_list?: unknown; list?: unknown };
    if (Array.isArray(obj.snapshot_list)) return obj.snapshot_list as FutuSnapshotItem[];
    if (Array.isArray(obj.list)) return obj.list as FutuSnapshotItem[];
  }
  return [];
}

function cashMarketForCurrency(currency: string): Market {
  if (currency === "HKD") return "HK";
  if (currency === "CNY") return "CN";
  if (currency === "USD") return "US";
  return "OTHER";
}

function extractCashLines(funds: FutuFundsPayload | null | undefined): readonly ConnectorPositionLine[] {
  if (!funds || typeof funds !== "object") return [];
  const lines: ConnectorPositionLine[] = [];
  const seenCurrencies = new Set<string>();

  if (Array.isArray(funds.cash_info_list) && funds.cash_info_list.length > 0) {
    for (const item of funds.cash_info_list) {
      if (!item.currency || item.cash === undefined || item.cash === null || item.cash === "") continue;
      const currency = parseCurrencyStrict(item.currency, "futu.funds.cash_info_list.currency");
      const qty = parseDecimalStrict(item.cash, "futu.funds.cash_info_list.cash");
      if (!isNonZeroDecimal(qty)) continue;
      const availableQty =
        item.available_balance !== undefined && item.available_balance !== null && item.available_balance !== ""
          ? parseDecimalStrict(item.available_balance, "futu.funds.cash_info_list.available")
          : null;
      lines.push({
        rawKey: `futu-openapi:CASH:${currency}`,
        rawName: `${currency} Cash`,
        symbol: currency,
        instrumentClass: "cash",
        venue: "",
        market: cashMarketForCurrency(currency),
        currency,
        bucket: CASH_BUCKET,
        qty,
        availableQty,
        reportedValue: { amount: qty, currency },
      });
      seenCurrencies.add(currency);
    }
  }

  if (lines.length === 0) {
    for (const [field, ccyCode] of MULTI_CURRENCY_CASH_FIELDS) {
      const raw = funds[field];
      if (raw === undefined || raw === null || raw === "") continue;
      const currency = parseCurrencyStrict(ccyCode, `futu.funds.${String(field)}.currency`);
      if (seenCurrencies.has(currency)) continue;
      const qty = parseDecimalStrict(raw as string | number, `futu.funds.${String(field)}`);
      if (!isNonZeroDecimal(qty)) continue;
      lines.push({
        rawKey: `futu-openapi:CASH:${currency}`,
        rawName: `${currency} Cash`,
        symbol: currency,
        instrumentClass: "cash",
        venue: "",
        market: cashMarketForCurrency(currency),
        currency,
        bucket: CASH_BUCKET,
        qty,
        reportedValue: { amount: qty, currency },
      });
      seenCurrencies.add(currency);
    }
  }

  if (lines.length === 0 && funds.cash !== undefined && funds.cash !== null && funds.cash !== "") {
    const currency = parseCurrencyStrict(funds.currency ?? "USD", "futu.funds.currency");
    const qty = parseDecimalStrict(funds.cash, "futu.funds.cash");
    if (isNonZeroDecimal(qty)) {
      lines.push({
        rawKey: `futu-openapi:CASH:${currency}`,
        rawName: `${currency} Cash`,
        symbol: currency,
        instrumentClass: "cash",
        venue: "",
        market: cashMarketForCurrency(currency),
        currency,
        bucket: CASH_BUCKET,
        qty,
        reportedValue: { amount: qty, currency },
      });
    }
  }

  return lines;
}

function lineValueInCurrency(line: ConnectorPositionLine, currency: string): Decimal | null {
  if (line.reportedValue && line.reportedValue.currency === currency) {
    return line.reportedValue.amount;
  }
  if (line.reportedPrice && line.reportedPrice.currency === currency) {
    return mulDecimal(line.qty, line.reportedPrice.amount);
  }
  return null;
}

function extractFundLines(
  funds: FutuFundsPayload | null | undefined,
  positionLines: readonly ConnectorPositionLine[],
): readonly ConnectorPositionLine[] {
  if (!funds || typeof funds !== "object") return [];
  const rawFundAssets = funds.funds_assets ?? funds.fund_assets;
  if (rawFundAssets === undefined || rawFundAssets === null || rawFundAssets === "") return [];

  const fundAssets = parseDecimalStrict(rawFundAssets, "futu.funds.funds_assets");
  if (!isPositiveDecimal(fundAssets)) return [];

  const currency = parseCurrencyStrict(funds.currency ?? "USD", "futu.funds.currency");
  const fundPositionLines = positionLines.filter((line) => line.instrumentClass === "fund");

  let remainingFundAssets = fundAssets;

  if (fundPositionLines.length > 0) {
    const rawSecAssets = funds.securities_assets;
    const secAssets =
      rawSecAssets !== undefined && rawSecAssets !== null && rawSecAssets !== ""
        ? parseDecimalStrict(rawSecAssets, "futu.funds.securities_assets")
        : null;

    let allPosSameCcySum: Decimal | null = ZERO_DECIMAL;
    for (const line of positionLines) {
      const val = lineValueInCurrency(line, currency);
      if (val === null) {
        allPosSameCcySum = null;
        break;
      }
      allPosSameCcySum = addDecimal(allPosSameCcySum, val);
    }

    let provedDisjointViaSecuritiesAssets = false;
    if (secAssets !== null && allPosSameCcySum !== null) {
      const refScale = addDecimal(absDecimal(secAssets), fundAssets);
      const relTol = mulDecimal(refScale, FUND_IDENTITY_REL_TOL);
      const tol = compareDecimal(relTol, FUND_IDENTITY_MIN_TOL) > 0 ? relTol : FUND_IDENTITY_MIN_TOL;
      const diffSec = absDecimal(subDecimal(allPosSameCcySum, secAssets));
      const diffSecPlusFund = absDecimal(subDecimal(allPosSameCcySum, addDecimal(secAssets, fundAssets)));
      if (compareDecimal(diffSec, tol) <= 0 && compareDecimal(diffSecPlusFund, tol) > 0) {
        provedDisjointViaSecuritiesAssets = true;
      }
    }

    if (!provedDisjointViaSecuritiesAssets) {
      let sameCcyFundPosSum = ZERO_DECIMAL;
      for (const line of fundPositionLines) {
        const val = lineValueInCurrency(line, currency);
        if (val !== null && isPositiveDecimal(val)) {
          sameCcyFundPosSum = addDecimal(sameCcyFundPosSum, val);
        }
      }

      if (isPositiveDecimal(sameCcyFundPosSum)) {
        remainingFundAssets = subDecimal(fundAssets, sameCcyFundPosSum);
        if (compareDecimal(remainingFundAssets, FUND_DEDUP_EPSILON) <= 0) {
          return [];
        }
      } else if (secAssets !== null && !isNonZeroDecimal(secAssets) && fundPositionLines.length === positionLines.length) {
        return [];
      }
    }
  }

  return [
    {
      rawKey: `futu-openapi:FUNDS:${currency}`,
      rawName: "富途基金 / 现金宝",
      symbol: `FUTU_FUNDS_${currency}`,
      instrumentClass: "fund",
      venue: BROKER_REPORTED_FUND_VENUE,
      market: "OTHER",
      currency,
      bucket: CASH_BUCKET,
      qty: remainingFundAssets,
      reportedPrice: { amount: UNIT_PAR_PRICE, currency },
      reportedValue: { amount: remainingFundAssets, currency },
    },
  ];
}

export function createFutuOpenApiConnector(config: FutuOpenApiConnectorConfig): ReadOnlyConnector {
  const baseUrl = new URL(config.baseUrl ?? FUTU_OPENAPI_DEFAULT_ORIGIN);
  const origin = normalizeOrigin(baseUrl.toString());
  const redactor = config.redactor ?? new SecretRedactor();
  const clock = config.clock ?? defaultClock();
  const name = config.name ?? DEFAULT_NAME;
  const capabilities: readonly ConnectorCapability[] = ["holdings", "prices"];

  let refreshInFlight: Promise<
    | { readonly ok: true; readonly accessToken: string; readonly scope: string }
    | { readonly ok: false; readonly error: SafeError }
  > | null = null;

  async function refreshTokensOnce(
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly accessToken: string; readonly scope: string }
    | { readonly ok: false; readonly error: SafeError }
  > {
    if (refreshInFlight) return refreshInFlight;

    refreshInFlight = (async () => {
      const clientIdRes = await requireSecret(config.secretStore, config.secretRefs.clientIdRef, "富途客户端标识", redactor);
      if (!clientIdRes.ok) return clientIdRes;
      const refreshRes = await requireSecret(config.secretStore, config.secretRefs.refreshTokenRef, "富途刷新凭证", redactor);
      if (!refreshRes.ok) return refreshRes;

      const prevMeta = config.secretRefs.metaRef
        ? parseFutuTokenMeta(await config.secretStore.get(config.secretRefs.metaRef))
        : null;

      const refreshed = await refreshFutuOAuthToken({
        baseUrl: baseUrl.toString(),
        networkGuard: config.networkGuard,
        redactor,
        clientId: clientIdRes.value,
        refreshToken: refreshRes.value,
        ...(prevMeta?.scope ? { previousScope: prevMeta.scope } : {}),
        connectorId: config.id,
        ...(signal ? { signal } : {}),
      });

      if (!refreshed.ok) {
        return refreshed;
      }

      await config.secretStore.set(config.secretRefs.accessTokenRef, refreshed.tokens.accessToken);
      if (refreshed.tokens.refreshToken !== refreshRes.value) {
        await config.secretStore.set(config.secretRefs.refreshTokenRef, refreshed.tokens.refreshToken);
      }
      if (config.secretRefs.metaRef) {
        await config.secretStore.set(
          config.secretRefs.metaRef,
          serializeFutuTokenMeta({
            expiresAtMs: refreshed.tokens.expiresAtMs,
            scope: refreshed.tokens.scope,
          }),
        );
      }

      return {
        ok: true as const,
        accessToken: refreshed.tokens.accessToken,
        scope: refreshed.tokens.scope,
      };
    })();

    try {
      return await refreshInFlight;
    } finally {
      refreshInFlight = null;
    }
  }

  async function resolveValidAccessToken(
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly accessToken: string; readonly scope: string }
    | { readonly ok: false; readonly error: SafeError }
  > {
    const meta = config.secretRefs.metaRef ? parseFutuTokenMeta(await config.secretStore.get(config.secretRefs.metaRef)) : null;
    const scope = meta?.scope || FUTU_OPENAPI_READONLY_SCOPE;

    const audit = auditKeyPermissions("futu-openapi", parseFutuScopeList(scope));
    if (audit.status === "dangerous") {
      return {
        ok: false,
        error: redactAndSanitizeError("permission-denied", "检测到写权限或交易权限，已拒绝使用该富途授权", redactor),
      };
    }

    const tokenRes = await requireSecret(config.secretStore, config.secretRefs.accessTokenRef, "富途访问凭证", redactor);
    const nearingExpiry = meta !== null && meta.expiresAtMs > 0 && Date.now() >= meta.expiresAtMs - TOKEN_REFRESH_LEAD_MS;

    if (!tokenRes.ok || nearingExpiry) {
      return refreshTokensOnce(signal);
    }

    return { ok: true, accessToken: tokenRes.value, scope };
  }

  async function authedGet<T>(
    pathname: string,
    searchParams?: Record<string, string>,
    signal?: AbortSignal,
    normalizeJsonText?: (raw: string) => string,
  ): Promise<{ readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: SafeError }> {
    const url = new URL(pathname, baseUrl);
    if (searchParams) {
      for (const [k, v] of Object.entries(searchParams)) {
        url.searchParams.set(k, v);
      }
    }

    const attempt = async (accessToken: string) => {
      const res = await guardedGetJson<unknown>(config.networkGuard, url, {
        connectorId: config.id,
        connectorKind: "futu-openapi",
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: "application/json",
        },
        redactor,
        ...(signal ? { signal } : {}),
        ...(normalizeJsonText ? { normalizeJsonText } : {}),
      });
      if (!res.ok) return { ok: false as const, error: res.error, status: res.status };
      const unwrapped = unwrapFutuEnvelope<T>(res.data, redactor);
      if (!unwrapped.ok) return { ok: false as const, error: unwrapped.error, status: res.status };
      return { ok: true as const, data: unwrapped.data };
    };

    const token = await resolveValidAccessToken(signal);
    if (!token.ok) return token;

    const first = await attempt(token.accessToken);
    if (first.ok) return first;

    if (first.status === 401 || first.error.code === "auth-expired") {
      const refreshed = await refreshTokensOnce(signal);
      if (!refreshed.ok) return refreshed;
      const retry = await attempt(refreshed.accessToken);
      return retry.ok ? retry : { ok: false, error: retry.error };
    }

    return { ok: false, error: first.error };
  }

  async function authedSnapshotPost<T>(
    codeList: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: SafeError }> {
    const url = new URL("/api/v1.0/quote/snapshot", baseUrl);
    const body = JSON.stringify({ code_list: codeList });

    const attempt = async (accessToken: string) => {
      const res = await guardedAllowlistedBodyPostJson<unknown>(config.networkGuard, url, body, {
        connectorId: config.id,
        connectorKind: "futu-openapi",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        redactor,
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) return { ok: false as const, error: res.error, status: res.status };
      const unwrapped = unwrapFutuEnvelope<T>(res.data, redactor);
      if (!unwrapped.ok) return { ok: false as const, error: unwrapped.error, status: res.status };
      return { ok: true as const, data: unwrapped.data };
    };

    const token = await resolveValidAccessToken(signal);
    if (!token.ok) return token;

    const first = await attempt(token.accessToken);
    if (first.ok) return first;

    if (first.status === 401 || first.error.code === "auth-expired") {
      const refreshed = await refreshTokensOnce(signal);
      if (!refreshed.ok) return refreshed;
      const retry = await attempt(refreshed.accessToken);
      return retry.ok ? retry : { ok: false, error: retry.error };
    }

    return { ok: false, error: first.error };
  }

  return {
    id: config.id,
    kind: "futu-openapi",
    name,
    readOnly: true,
    transportMode: "live",
    allowedOrigins: [origin],
    capabilities,

    async probe(signal?: AbortSignal): Promise<ConnectorProbeResult> {
      const checkedAt = clock.now();
      const meta = config.secretRefs.metaRef ? parseFutuTokenMeta(await config.secretStore.get(config.secretRefs.metaRef)) : null;
      const scopes = parseFutuScopeList(meta?.scope || FUTU_OPENAPI_READONLY_SCOPE);
      const permissionAudit = auditKeyPermissions("futu-openapi", scopes);

      if (permissionAudit.status === "dangerous") {
        const error = redactAndSanitizeError("permission-denied", "检测到写权限或交易权限，已拒绝连接该富途授权", redactor);
        return {
          ok: false,
          connectorId: config.id,
          kind: "futu-openapi",
          capabilities,
          permissionAudit,
          checkedAt,
          error,
          remediation: "请重新发起授权，且仅保留只读权限",
        };
      }

      const accRes = await authedGet<unknown>("/api/v1.0/accounts/authorized_trd_accs", undefined, signal, (raw) =>
        preserveJsonUint64Fields(raw, ACCOUNT_ID_FIELDS),
      );

      if (!accRes.ok) {
        const described = describeConnectorError(accRes.error);
        return {
          ok: false,
          connectorId: config.id,
          kind: "futu-openapi",
          capabilities,
          permissionAudit,
          checkedAt,
          error: accRes.error,
          remediation:
            accRes.error.code === "auth-expired" ? "富途授权已过期，请在数据源卡片点击「重新授权」" : described.remediation,
        };
      }

      if (!hasAccountsPayload(accRes.data)) {
        const error = redactAndSanitizeError("parse-error", "富途账户列表响应格式异常，请稍后重试或升级客户端", redactor);
        return {
          ok: false,
          connectorId: config.id,
          kind: "futu-openapi",
          capabilities,
          permissionAudit,
          checkedAt,
          error,
          remediation: "请稍后重试，或点击「重新授权」检查账号权限",
        };
      }

      // Re-read scope in case probe triggered an automatic token refresh.
      const updatedMeta = config.secretRefs.metaRef
        ? parseFutuTokenMeta(await config.secretStore.get(config.secretRefs.metaRef))
        : meta;
      const finalAudit = auditKeyPermissions(
        "futu-openapi",
        parseFutuScopeList(updatedMeta?.scope || FUTU_OPENAPI_READONLY_SCOPE),
      );

      if (finalAudit.status === "dangerous") {
        const error = redactAndSanitizeError("permission-denied", "检测到写权限或交易权限，已拒绝连接该富途授权", redactor);
        return {
          ok: false,
          connectorId: config.id,
          kind: "futu-openapi",
          capabilities,
          permissionAudit: finalAudit,
          checkedAt,
          error,
          remediation: "请重新发起授权，且仅保留只读权限",
        };
      }

      return {
        ok: true,
        connectorId: config.id,
        kind: "futu-openapi",
        capabilities,
        permissionAudit: finalAudit,
        checkedAt,
      };
    },

    async fetchHoldings(signal?: AbortSignal): Promise<HoldingsFetchResult> {
      const asOf = clock.now();
      const accRes = await authedGet<unknown>("/api/v1.0/accounts/authorized_trd_accs", undefined, signal, (raw) =>
        preserveJsonUint64Fields(raw, ACCOUNT_ID_FIELDS),
      );

      if (!accRes.ok) {
        return {
          accounts: [
            {
              externalKey: `futu-openapi:connector:${config.id}`,
              label: name,
              institution: "富途证券",
              asOf,
              sourceAsOf: null,
              status: "failed",
              lines: [],
              error: accRes.error,
            },
          ],
        };
      }

      if (!hasAccountsPayload(accRes.data)) {
        return {
          accounts: [
            {
              externalKey: `futu-openapi:connector:${config.id}`,
              label: name,
              institution: "富途证券",
              asOf,
              sourceAsOf: null,
              status: "failed",
              lines: [],
              error: redactAndSanitizeError("parse-error", "富途账户列表响应格式异常", redactor),
            },
          ],
        };
      }

      const realAccounts = extractAccountsList(accRes.data).filter((a) => !isSimulatedAccount(a));
      const accounts: ConnectorAccountHoldings[] = [];

      for (const acc of realAccounts) {
        const accId = extractAccountId(acc);
        if (!accId) continue;

        const label = buildAccountLabel(acc, accId);
        const externalKey = `futu-openapi:${accId}`;
        const firmKey = (acc.security_firm ?? "").trim().toUpperCase();
        const institution = SECURITY_FIRM_LABELS[firmKey] ?? "富途证券";
        const card = (acc.account_card_number ?? acc.univs_account_card_number ?? accId).trim();
        const maskedNumber = card.length > 4 ? `****${card.slice(-4)}` : card;

        const [posRes, fundsRes] = await Promise.all([
          authedGet<unknown>(`/api/v1.0/accounts/${encodeURIComponent(accId)}/positions`, undefined, signal),
          authedGet<FutuFundsPayload>(`/api/v1.0/accounts/${encodeURIComponent(accId)}/funds`, { currency: "USD" }, signal),
        ]);

        if (!posRes.ok && !fundsRes.ok) {
          accounts.push({
            externalKey,
            label,
            institution,
            maskedNumber,
            asOf,
            sourceAsOf: null,
            status: "failed",
            lines: [],
            reportedTotal: null,
            error: posRes.error,
          });
          continue;
        }

        const lines: ConnectorPositionLine[] = [];
        const missing: PartialMissingEntry[] = [];

        if (posRes.ok) {
          for (const item of extractPositionsList(posRes.data)) {
            if (!item.code || item.qty === undefined || item.qty === null || item.qty === "") continue;
            let qty = parseDecimalStrict(item.qty, "futu.position.qty");
            if (!isNonZeroDecimal(qty)) continue;

            const side = (item.position_side ?? "").trim().toUpperCase();
            if (side === "SHORT" && isPositiveDecimal(qty)) {
              qty = parseDecimalStrict(`-${qty}`, "futu.position.shortQty");
            }

            const parsedCode = parseFutuPositionCode(item.code, item.security_type ?? item.sec_type);
            const currency = parseCurrencyStrict(item.currency || parsedCode.defaultCurrency, "futu.position.currency");
            const availableQty =
              item.can_sell_qty !== undefined && item.can_sell_qty !== null && item.can_sell_qty !== ""
                ? parseDecimalStrict(item.can_sell_qty, "futu.position.can_sell_qty")
                : null;
            const reportedPrice =
              parsedCode.instrumentClass !== "other" &&
              item.nominal_price !== undefined &&
              item.nominal_price !== null &&
              item.nominal_price !== ""
                ? parseOptionalMoney(item.nominal_price, currency, "futu.position.nominal_price")
                : null;
            const costBasis =
              item.cost_price_valid !== false &&
              item.cost_price !== undefined &&
              item.cost_price !== null &&
              item.cost_price !== ""
                ? parseOptionalMoney(item.cost_price, currency, "futu.position.cost_price")
                : null;
            const reportedValue =
              item.market_val !== undefined && item.market_val !== null && item.market_val !== ""
                ? parseOptionalMoney(item.market_val, currency, "futu.position.market_val")
                : null;

            lines.push({
              rawKey: item.position_id ? `futu-openapi:${accId}:${item.position_id}` : `futu-openapi:${accId}:${item.code}`,
              rawName: (item.stock_name ?? item.name)?.trim() || parsedCode.symbol,
              symbol: parsedCode.symbol,
              instrumentClass: parsedCode.instrumentClass,
              venue: parsedCode.venue,
              market: parsedCode.market,
              currency,
              bucket: SECURITIES_BUCKET,
              qty,
              availableQty,
              costBasis,
              reportedPrice,
              reportedValue,
            });
          }
        } else {
          missing.push({
            bucket: SECURITIES_BUCKET,
            error: posRes.error,
          });
        }

        let reportedTotal = null;
        if (fundsRes.ok) {
          const positionLines = [...lines];
          lines.push(...extractCashLines(fundsRes.data));
          lines.push(...extractFundLines(fundsRes.data, positionLines));
          reportedTotal =
            fundsRes.data && typeof fundsRes.data === "object"
              ? parseOptionalMoney(fundsRes.data.total_assets, fundsRes.data.currency ?? "USD", "futu.funds.total_assets")
              : null;
        } else {
          missing.push({
            bucket: CASH_BUCKET,
            error: fundsRes.error,
          });
        }

        const partialError = !posRes.ok ? posRes.error : !fundsRes.ok ? fundsRes.error : undefined;

        accounts.push({
          externalKey,
          label,
          institution,
          maskedNumber,
          asOf,
          sourceAsOf: asOf,
          status: missing.length > 0 ? "partial" : "ok",
          lines,
          reportedTotal,
          ...(missing.length > 0 ? { missing } : {}),
          ...(partialError ? { error: partialError } : {}),
        });
      }

      if (accounts.length === 0) {
        return {
          accounts: [
            {
              externalKey: `futu-openapi:connector:${config.id}`,
              label: name,
              institution: "富途证券",
              asOf,
              sourceAsOf: null,
              status: "failed",
              lines: [],
              error: redactAndSanitizeError(
                "permission-denied",
                "未获取到已授权的富途实盘账户，请在数据源卡片点击「重新授权」并勾选实盘账户",
                redactor,
              ),
            },
          ],
        };
      }

      return { accounts };
    },

    async fetchPrices(requests: readonly PriceQuoteRequest[], signal?: AbortSignal): Promise<PricesFetchResult> {
      const asOf = clock.now();
      if (requests.length === 0) {
        return { quotes: [], asOf, missingInstrumentIds: [] };
      }

      const mapped = new Map<
        string,
        {
          readonly requests: { readonly req: PriceQuoteRequest; readonly inverseFx: boolean; readonly currency: string }[];
        }
      >();
      const missing = new Set<InstrumentId>();

      for (const req of requests) {
        const target = toFutuQuoteCode(req);
        if (!target) {
          missing.add(req.instrumentId);
          continue;
        }
        const entry = mapped.get(target.code);
        if (entry) {
          entry.requests.push({ req, inverseFx: target.inverseFx, currency: target.currency });
        } else {
          mapped.set(target.code, {
            requests: [{ req, inverseFx: target.inverseFx, currency: target.currency }],
          });
        }
      }

      const codes = [...mapped.keys()];
      if (codes.length === 0) {
        return { quotes: [], asOf, missingInstrumentIds: [...missing] };
      }

      const quotes: ConnectorPriceQuote[] = [];
      const seenInstruments = new Set<InstrumentId>();

      for (let offset = 0; offset < codes.length; offset += SNAPSHOT_MAX_BATCH) {
        const batch = codes.slice(offset, offset + SNAPSHOT_MAX_BATCH);
        const res = await authedSnapshotPost<unknown>(batch, signal);
        if (!res.ok) {
          for (const code of batch) {
            for (const item of mapped.get(code)?.requests ?? []) {
              missing.add(item.req.instrumentId);
            }
          }
          continue;
        }

        const snapshots = extractSnapshotList(res.data);
        for (const snap of snapshots) {
          if (!snap.code || snap.last_price === undefined || snap.last_price === null || snap.last_price === "") continue;
          const key = snap.code.trim().toUpperCase();
          const bucket = mapped.get(key);
          if (!bucket) continue;

          const quoteAsOf = parseOptionalInstant(snap.update_time) ?? asOf;
          for (const target of bucket.requests) {
            try {
              const amount = target.inverseFx
                ? invertDecimalRate(snap.last_price, `futu.snapshot.${key}`)
                : parseDecimalStrict(snap.last_price, `futu.snapshot.${key}`);
              if (!isPositiveDecimal(amount)) continue;
              const currency = parseCurrencyStrict(
                target.req.instrumentClass === "cash" ? "USD" : snap.currency || target.currency,
                `futu.snapshot.${key}.currency`,
              );
              quotes.push({
                instrumentId: target.req.instrumentId,
                symbol: target.req.symbol,
                asOf: quoteAsOf,
                price: { amount, currency },
                adjusted: false,
              });
              seenInstruments.add(target.req.instrumentId);
            } catch {
              missing.add(target.req.instrumentId);
            }
          }
        }
      }

      for (const req of requests) {
        if (!seenInstruments.has(req.instrumentId)) {
          missing.add(req.instrumentId);
        }
      }

      return {
        quotes,
        asOf,
        missingInstrumentIds: [...missing],
      };
    },
  };
}
