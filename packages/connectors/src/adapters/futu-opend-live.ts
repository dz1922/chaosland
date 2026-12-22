import { type Currency, type Instant, instantFromDate, type Money, type SafeError } from "@chaosland/kernel";
import type { InstrumentClass, InstrumentId, Market } from "@chaosland/ledger";
import { normalizeOrigin, OutboundBlockedError, type OutboundNetworkGuard } from "../network-guard.js";
import { auditKeyPermissions, type SecretRedactor, type SecretStore } from "../secrets.js";
import { localWallTimeToInstant } from "../snapshot-time.js";
import type {
  Clock,
  ConnectorAccountHoldings,
  ConnectorCapability,
  ConnectorPositionLine,
  ConnectorPriceQuote,
  ConnectorProbeResult,
  HoldingsFetchResult,
  PermissionAuditResult,
  PriceQuoteRequest,
  PricesFetchResult,
  ReadOnlyConnector,
} from "../types.js";
import { OpenDSession } from "./futu-opend-connection.js";
import { createOpenDErrorFactory, OpenDError } from "./futu-opend-errors.js";
import {
  decodeAccList,
  decodeFunds,
  decodePositionList,
  decodeSecuritySnapshot,
  doubleToDecimalText,
  encodeGetAccList,
  encodeGetFunds,
  encodeGetPositionList,
  encodeGetSecuritySnapshot,
  OPEND_PROTO,
  type OpenDAccount,
  type OpenDFunds,
  type OpenDPosition,
  OpenDProtocolError,
  type OpenDQuote,
  type OpenDSecurity,
  type OpenDTrdHeader,
} from "./futu-opend-protocol.js";
import {
  describeConnectorError,
  isNonZeroDecimal,
  parseCurrencyStrict,
  parseDecimalStrict,
  redactAndSanitizeError,
} from "./shared.js";

export type FutuOpenDLiveConfig = {
  readonly id: number;
  readonly name: string;
  readonly host: string;
  readonly port: number;
  readonly secretStore?: SecretStore;
  readonly tokenRef?: string;
  readonly networkGuard: OutboundNetworkGuard;
  readonly redactor: SecretRedactor;
  readonly clock: Clock;
  /** Applies to connecting and to every single request. */
  readonly timeoutMs: number;
};

/** No financial figures: OpenD's read-only messages used here do not offer them. */
const LIVE_CAPABILITIES: readonly ConnectorCapability[] = ["holdings", "prices"];

const TRD_ENV_REAL = 1;
const SECURITIES_BUCKET = "securities";
const CASH_BUCKET = "cash";

/** Trd_Common.Currency. OpenD only knows offshore renminbi; the ledger keeps one renminbi, as screenshots do. */
const CURRENCIES: Readonly<Record<number, string>> = {
  1: "HKD",
  2: "USD",
  3: "CNY",
  4: "JPY",
  5: "SGD",
  6: "AUD",
  7: "CAD",
  8: "MYR",
  9: "NZD",
};
const CURRENCY_USD = 2;

type Listing = { readonly market: Market; readonly prefix: string; readonly venue: string };

/** Trd_Common.TrdSecMarket */
const LISTINGS: Readonly<Record<number, Listing>> = {
  1: { market: "HK", prefix: "HK", venue: "HKEX" },
  2: { market: "US", prefix: "US", venue: "US" },
  31: { market: "CN", prefix: "SH", venue: "SSE" },
  32: { market: "CN", prefix: "SZ", venue: "SZSE" },
  41: { market: "OTHER", prefix: "SG", venue: "SG" },
  51: { market: "OTHER", prefix: "JP", venue: "JP" },
  61: { market: "OTHER", prefix: "AU", venue: "AU" },
  71: { market: "OTHER", prefix: "MY", venue: "MY" },
  81: { market: "OTHER", prefix: "CA", venue: "CA" },
  91: { market: "OTHER", prefix: "FX", venue: "FX" },
  101: { market: "CRYPTO", prefix: "CC", venue: "" },
  111: { market: "OTHER", prefix: "EC", venue: "EC" },
};

/** Trd_Common.TrdMarket → home of its securities when a position does not say (mainland: told apart by the code). */
const MARKET_OF_TRD_MARKET: Readonly<Record<number, Market>> = { 1: "HK", 2: "US", 3: "CN", 4: "CN", 113: "HK", 123: "US" };
const FUND_TRD_MARKETS: ReadonlySet<number> = new Set([113, 123, 124, 125, 126]);
const FUTURES_TRD_MARKETS: ReadonlySet<number> = new Set([5, 10, 11, 12, 13]);

const HOME_CURRENCY: Readonly<Partial<Record<Market, string>>> = { HK: "HKD", US: "USD", CN: "CNY" };

/** Qot_Common.QotMarket */
const QOT_MARKET = { HK: 1, US: 11, SH: 21, SZ: 22 } as const;

const FIRMS: Readonly<Record<number, string>> = {
  1: "富途证券（香港）",
  2: "moomoo 证券（美国）",
  3: "moomoo 证券（新加坡）",
  4: "moomoo 证券（澳洲）",
  5: "moomoo 证券（加拿大）",
  6: "moomoo 证券（马来西亚）",
  7: "moomoo 证券（日本）",
};
const ACCOUNT_TYPES: Readonly<Record<number, string>> = { 1: "现金账户", 2: "保证金账户" };

/** Option contracts (`AAPL260116C200000`, `TCH260330P500000`): quoted per share but held per contract. */
const OPTION_CODE = /^[A-Z.]+\d{6}[CP]\d+$/;

/** Mainland exchange from a six-digit code, as `SH` / `SZ`; null for anything else (OpenD has no Beijing market). */
function mainlandExchange(code: string): "SH" | "SZ" | null {
  if (/^(?:60|68|90|5|11)\d+$/.test(code)) return "SH";
  if (/^(?:00|30|20|12|15|16|18)\d+$/.test(code)) return "SZ";
  return null;
}

/** Ledger spelling of a code: `0700.HK`, `600519.SS`, `AAPL`. */
function ledgerSymbol(listing: Listing, code: string): string {
  if (listing.prefix === "HK" && /^\d{1,5}$/.test(code)) return `${code.replace(/^0+/, "").padStart(4, "0")}.HK`;
  if (listing.prefix === "SH") return `${code}.SS`;
  if (listing.prefix === "SZ") return `${code}.SZ`;
  return code;
}

function listingOf(position: OpenDPosition, account: OpenDAccount): Listing {
  if (position.secMarket !== undefined) {
    return LISTINGS[position.secMarket] ?? { market: "OTHER", prefix: `M${position.secMarket}`, venue: `M${position.secMarket}` };
  }
  const trdMarket = position.trdMarket ?? (account.markets.length === 1 ? account.markets[0] : undefined);
  const market = trdMarket === undefined ? undefined : MARKET_OF_TRD_MARKET[trdMarket];
  const listing =
    market === "HK"
      ? LISTINGS[1]
      : market === "US"
        ? LISTINGS[2]
        : market === "CN"
          ? LISTINGS[mainlandExchange(position.code) === "SZ" ? 32 : 31]
          : undefined;
  if (!listing) throw new OpenDProtocolError("持仓缺少所属市场");
  return listing;
}

function currencyOf(code: number | undefined, home: string | undefined): Currency {
  const name = code === undefined ? home : CURRENCIES[code];
  if (name === undefined) throw new OpenDProtocolError("币种无法识别");
  return parseCurrencyStrict(name, "opend.currency");
}

function classOf(position: OpenDPosition, listing: Listing): InstrumentClass {
  if (OPTION_CODE.test(position.code)) return "other";
  if (position.trdMarket !== undefined && FUTURES_TRD_MARKETS.has(position.trdMarket)) return "other";
  if (position.trdMarket !== undefined && FUND_TRD_MARKETS.has(position.trdMarket)) return "fund";
  return listing.market === "CRYPTO" ? "crypto" : "equity";
}

function toPositionLine(position: OpenDPosition, account: OpenDAccount): ConnectorPositionLine | null {
  // A short position is a negative holding, whichever sign OpenD gives it.
  const signed = (value: number) => (position.short ? -Math.abs(value) : value);
  const decimal = (value: number, field: string) => parseDecimalStrict(doubleToDecimalText(value), `opend.position.${field}`);
  const qty = decimal(signed(position.qty), "qty");
  if (!isNonZeroDecimal(qty)) return null;
  const code = position.code.trim().toUpperCase();
  if (code === "") throw new OpenDProtocolError("持仓缺少代码");
  const listing = listingOf({ ...position, code }, account);
  const currency = currencyOf(position.currency, HOME_CURRENCY[listing.market]);
  const instrumentClass = classOf({ ...position, code }, listing);
  const value = decimal(position.qty < 0 ? -Math.abs(position.value) : signed(position.value), "val");
  // Contracts: price × quantity is not their value, so only the value OpenD worked out itself is kept (0 = not given).
  const isContract = instrumentClass === "other";
  return {
    rawKey: `${listing.prefix}.${code}`,
    rawName: position.name.trim() || code,
    symbol: ledgerSymbol(listing, code),
    instrumentClass,
    venue: listing.venue,
    market: listing.market,
    currency,
    bucket: SECURITIES_BUCKET,
    qty,
    availableQty: qty.startsWith("-") ? null : decimal(position.canSellQty, "canSellQty"),
    costBasis: position.costPrice === undefined ? null : { amount: decimal(position.costPrice, "cost"), currency },
    reportedPrice: isContract ? null : { amount: decimal(position.price, "price"), currency },
    reportedValue: isContract && !isNonZeroDecimal(value) ? null : { amount: value, currency },
  };
}

function toCashLines(funds: OpenDFunds, account: OpenDAccount): ConnectorPositionLine[] {
  const balances =
    funds.byCurrency.length > 0
      ? funds.byCurrency.map((b) => ({ currency: currencyOf(b.currency, undefined), cash: b.cash }))
      : [{ currency: currencyOf(funds.currency, soleHomeCurrency(account)), cash: funds.cash }];
  return balances.flatMap(({ currency, cash }) => {
    const qty = parseDecimalStrict(doubleToDecimalText(cash), "opend.cash.amount");
    if (!isNonZeroDecimal(qty)) return [];
    return [
      {
        rawKey: `opend:CASH:${currency}`,
        rawName: `${currency} Cash`,
        symbol: currency,
        instrumentClass: "cash" as const,
        venue: "",
        market: currency === "HKD" ? "HK" : currency === "CNY" ? "CN" : currency === "USD" ? "US" : "OTHER",
        currency,
        bucket: CASH_BUCKET,
        qty,
        reportedValue: { amount: qty, currency },
      } satisfies ConnectorPositionLine,
    ];
  });
}

function totalOf(funds: OpenDFunds, account: OpenDAccount): Money {
  return {
    amount: parseDecimalStrict(doubleToDecimalText(funds.totalAssets), "opend.totalAssets"),
    currency: currencyOf(funds.currency, soleHomeCurrency(account)),
  };
}

/** Older accounts trade one market and leave the currency out: it is that market's. Never guessed for the others. */
function soleHomeCurrency(account: OpenDAccount): string | undefined {
  const [only, ...more] = account.markets;
  const market = only === undefined || more.length > 0 ? undefined : MARKET_OF_TRD_MARKET[only];
  return market === undefined ? undefined : HOME_CURRENCY[market];
}

/** The security to ask OpenD about, or null when it cannot price it (cash, coins, contracts, other markets). */
function toSecurity(req: PriceQuoteRequest): OpenDSecurity | null {
  if (req.instrumentClass !== "equity" && req.instrumentClass !== "etf" && req.instrumentClass !== "fund") return null;
  const symbol = req.symbol.trim().toUpperCase();
  if (req.market === "HK") {
    const code = /^(\d{1,5})(?:\.HK)?$/.exec(symbol)?.[1];
    return code ? { market: QOT_MARKET.HK, code: code.padStart(5, "0") } : null;
  }
  if (req.market === "CN") {
    const [, code, suffix] = /^(\d{6})(?:\.(SS|SH|SZ))?$/.exec(symbol) ?? [];
    if (!code) return null;
    const exchange =
      suffix === "SZ" || (!suffix && req.venue === "SZSE") ? "SZ" : suffix || req.venue === "SSE" ? "SH" : mainlandExchange(code);
    return exchange ? { market: QOT_MARKET[exchange], code } : null;
  }
  if (req.market === "US" && /^[A-Z][A-Z0-9.-]{0,9}$/.test(symbol)) {
    return { market: QOT_MARKET.US, code: symbol.replace("-", ".") };
  }
  return null;
}

const securityKey = (s: OpenDSecurity) => `${s.market}:${s.code}`;

/** When the price was last updated; null (then the price is not used) rather than pretending it is from just now. */
function quoteInstant(quote: OpenDQuote): Instant | null {
  try {
    if (quote.updateTimestamp !== undefined && quote.updateTimestamp > 0) {
      return instantFromDate(new Date(quote.updateTimestamp * 1000));
    }
    const [, date, time] = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(quote.updateTime.trim()) ?? [];
    if (!date || !time) return null;
    return localWallTimeToInstant(date, time, quote.market === QOT_MARKET.US ? "America/New_York" : "Asia/Shanghai");
  } catch {
    return null;
  }
}

/** OpenD does not say what the account may do, so read-only access is never claimed to be confirmed. */
function openDPermissionAudit(): PermissionAuditResult {
  const audit = auditKeyPermissions("futu-opend", []);
  return {
    ...audit,
    warnings: audit.warnings.map((w) => ({
      ...w,
      message: "OpenD 不提供账户权限信息。这里只读取账户、资金、持仓和行情，没有下单功能；请不要在 OpenD 里解锁交易。",
    })),
  };
}

/** Holdings and quotes straight from the OpenD program running on this Mac. Read-only by construction. */
export function createFutuOpenDLiveConnector(config: FutuOpenDLiveConfig): ReadOnlyConnector {
  const { clock, redactor } = config;
  const origin = normalizeOrigin(`tcp://${config.host}:${config.port}`);
  const fail = createOpenDErrorFactory(origin.replace("tcp://", ""), config.timeoutMs, redactor);

  function toOpenDError(error: unknown): { readonly safeError: SafeError } {
    if (error instanceof OpenDError) return error;
    if (error instanceof OutboundBlockedError) {
      return { safeError: redactAndSanitizeError("permission-denied", error.message, redactor) };
    }
    return fail(error instanceof OpenDProtocolError ? "bad-data" : "unknown");
  }

  async function inSession<T>(signal: AbortSignal | undefined, work: (session: OpenDSession) => Promise<T>): Promise<T> {
    try {
      const token = config.secretStore && config.tokenRef ? await config.secretStore.get(config.tokenRef) : null;
      if (token) redactor.register(token);
      return await OpenDSession.run(
        {
          guard: config.networkGuard,
          host: config.host,
          port: config.port,
          context: { connectorId: config.id, connectorKind: "futu-opend" },
          clientId: "chaosland",
          ...(token ? { token } : {}),
          timeoutMs: config.timeoutMs,
          ...(signal ? { signal } : {}),
          fail,
        },
        work,
      );
    } catch (error) {
      const { safeError } = toOpenDError(error);
      throw Object.assign(new Error(safeError.message), { safeError });
    }
  }

  /** Real accounts that are still in use. Having none is an error with its own explanation, never an empty success. */
  async function realAccounts(session: OpenDSession): Promise<readonly OpenDAccount[]> {
    const all = session.read(await session.request(OPEND_PROTO.GetAccList, encodeGetAccList()), decodeAccList);
    const real = all.filter((a) => a.trdEnv === TRD_ENV_REAL && !a.disabled);
    if (real.length === 0) throw fail(all.length === 0 ? "no-account" : "simulated-only");
    return real;
  }

  /** One part of an account; a refusal or unreadable content costs only that part, a lost connection costs everything. */
  async function part<T>(empty: T, read: () => Promise<T>): Promise<{ readonly value: T; readonly error: SafeError | null }> {
    try {
      return { value: await read(), error: null };
    } catch (error) {
      if (error instanceof OpenDError && error.kind !== "rejected" && error.kind !== "bad-data") throw error;
      return { value: empty, error: toOpenDError(error).safeError };
    }
  }

  async function readAccount(session: OpenDSession, account: OpenDAccount, asOf: Instant): Promise<ConnectorAccountHoldings> {
    // OpenD wants one market the account may use in every request, but answers for the whole account (like its own SDK).
    const [trdMarket] = account.markets;
    const header: OpenDTrdHeader = { trdEnv: TRD_ENV_REAL, accId: account.accId, trdMarket: trdMarket ?? 0 };
    const positions = await part<{ lines: ConnectorPositionLine[]; partialError: SafeError | null }>(
      { lines: [], partialError: null },
      async () => {
        const rawPositions = session.read(
          await session.request(OPEND_PROTO.GetPositionList, encodeGetPositionList(header)),
          decodePositionList,
        );
        const lines: ConnectorPositionLine[] = [];
        let partialError: SafeError | null = null;
        for (const p of rawPositions) {
          try {
            const line = toPositionLine(p, account);
            if (line) lines.push(line);
          } catch (error) {
            if (!partialError) partialError = toOpenDError(error).safeError;
          }
        }
        return { lines, partialError };
      },
    );
    const cash = await part<{ lines: ConnectorPositionLine[]; total: Money | null }>({ lines: [], total: null }, async () => {
      const s2c = await session.request(OPEND_PROTO.GetFunds, encodeGetFunds(header, CURRENCY_USD));
      const funds = session.read(s2c, decodeFunds);
      const lines = toCashLines(funds, account);
      let total: Money | null = null;
      try {
        total = totalOf(funds, account);
      } catch {
        // Multi-market GetFunds may omit top-level Funds.currency while returning valid cashInfoList rows:
        // preserve cash lines and degrade reportedTotal to null instead of dropping the whole cash bucket.
        total = null;
      }
      return { lines, total };
    });

    const digits = (account.cardNum ?? String(account.accId)).slice(-4);
    const firm = FIRMS[account.securityFirm] ?? "富途 / moomoo";
    const base = {
      externalKey: String(account.accId),
      label: `${firm}${ACCOUNT_TYPES[account.accType] ?? "账户"}（尾号 ${digits}）`,
      institution: firm,
      maskedNumber: `****${digits}`,
      asOf,
    };
    const securitiesError = positions.error ?? positions.value.partialError;
    const missing = [
      ...(securitiesError ? [{ bucket: SECURITIES_BUCKET, error: securitiesError }] : []),
      ...(cash.error ? [{ bucket: CASH_BUCKET, error: cash.error }] : []),
    ];
    if (positions.error && cash.error) {
      return { ...base, sourceAsOf: null, status: "failed", lines: [], error: positions.error };
    }
    const lines = [...positions.value.lines, ...cash.value.lines];
    const reportedTotal = cash.value.total;
    if (missing.length > 0) return { ...base, sourceAsOf: asOf, status: "partial", lines, reportedTotal, missing };
    return { ...base, sourceAsOf: asOf, status: "ok", lines, reportedTotal };
  }

  return {
    id: config.id,
    kind: "futu-opend",
    name: config.name,
    readOnly: true,
    transportMode: "live",
    allowedOrigins: [origin],
    capabilities: LIVE_CAPABILITIES,

    async probe(signal?: AbortSignal): Promise<ConnectorProbeResult> {
      const base = {
        connectorId: config.id,
        kind: "futu-opend" as const,
        capabilities: LIVE_CAPABILITIES,
        permissionAudit: openDPermissionAudit(),
        checkedAt: clock.now(),
      };
      try {
        await inSession(signal, realAccounts);
        return { ...base, ok: true };
      } catch (error) {
        const { safeError } = error as { readonly safeError: SafeError };
        return { ...base, ok: false, error: safeError, remediation: describeConnectorError(safeError).remediation };
      }
    },

    async fetchHoldings(signal?: AbortSignal): Promise<HoldingsFetchResult> {
      return inSession(signal, async (session) => {
        const accounts: ConnectorAccountHoldings[] = [];
        for (const account of await realAccounts(session)) {
          accounts.push(await readAccount(session, account, clock.now()));
        }
        return { accounts };
      });
    },

    /**
     * Latest unadjusted prices via read-only Qot_GetSecuritySnapshot (3203), which requires no subscription (Qot_Sub 3001
     * is never sent). Requests are batched at OpenD's 400-security snapshot limit.
     */
    async fetchPrices(requests: readonly PriceQuoteRequest[], signal?: AbortSignal): Promise<PricesFetchResult> {
      const asOf = clock.now();
      const wanted = new Map<string, OpenDSecurity>();
      for (const req of requests) {
        const security = toSecurity(req);
        if (security) wanted.set(securityKey(security), security);
      }
      const answers = new Map<string, OpenDQuote>();
      if (wanted.size > 0) {
        const list = [...wanted.values()];
        const SNAPSHOT_BATCH_SIZE = 400;
        const received = await inSession(signal, async (session) => {
          const all: OpenDQuote[] = [];
          for (let offset = 0; offset < list.length; offset += SNAPSHOT_BATCH_SIZE) {
            const batch = list.slice(offset, offset + SNAPSHOT_BATCH_SIZE);
            const quotes = session.read(
              await session.request(OPEND_PROTO.GetSecuritySnapshot, encodeGetSecuritySnapshot(batch), "quotes-rejected"),
              decodeSecuritySnapshot,
            );
            all.push(...quotes);
          }
          return all;
        });
        for (const quote of received) answers.set(securityKey(quote), quote);
      }

      const quotes: ConnectorPriceQuote[] = [];
      const missingInstrumentIds: InstrumentId[] = [];
      for (const req of requests) {
        const security = toSecurity(req);
        const quote = security ? answers.get(securityKey(security)) : undefined;
        const quotedAt = quote && quote.price > 0 && Number.isFinite(quote.price) ? quoteInstant(quote) : null;
        if (!quote || !quotedAt) {
          missingInstrumentIds.push(req.instrumentId);
          continue;
        }
        quotes.push({
          instrumentId: req.instrumentId,
          symbol: req.symbol,
          asOf: quotedAt,
          // OpenD gives no currency with a quote; it is the one the security is listed and held in.
          price: { amount: parseDecimalStrict(doubleToDecimalText(quote.price), "opend.quote.price"), currency: req.currency },
          adjusted: false,
        });
      }
      return { quotes, asOf, missingInstrumentIds };
    },
  };
}
