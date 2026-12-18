import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type ReplayRequestLog = {
  readonly method: string;
  readonly pathname: string;
  readonly query: Record<string, string>;
  readonly headers: Record<string, string | undefined>;
};

export type ReplayServerScenario = {
  /** Inject HTTP error for specific endpoints or buckets. */
  readonly faults?: {
    readonly okxConfig?: { readonly status: number; readonly body: string };
    readonly okxTrading?: { readonly status: number; readonly body: string };
    readonly okxFunding?: { readonly status: number; readonly body: string };
    readonly okxEarn?: { readonly status: number; readonly body: string };
    readonly binanceRestrictions?: { readonly status: number; readonly body: string };
    readonly binanceSpot?: { readonly status: number; readonly body: string };
    readonly binanceFunding?: { readonly status: number; readonly body: string };
    readonly binanceEarn?: { readonly status: number; readonly body: string };
    readonly snapTradeStatus?: { readonly status: number; readonly body: string };
    readonly snapTradeHoldings?: { readonly status: number; readonly body: string };
    readonly openDStatus?: { readonly status: number; readonly body: string };
    readonly openDPositions?: { readonly status: number; readonly body: string };
    readonly openDQuotes?: { readonly status: number; readonly body: string };
    readonly openDFundamentals?: { readonly status: number; readonly body: string };
    readonly twelveDataUsage?: { readonly status: number; readonly body: string };
    readonly twelveDataQuote?: { readonly status: number; readonly body: string };
    readonly twelveDataSplits?: { readonly status: number; readonly body: string };
  };
  /** Permission overrides for V11 dangerous key permission tests. */
  readonly permissions?: {
    readonly okxPerm?: string;
    readonly binanceRestrictions?: {
      readonly enableReading?: boolean;
      readonly enableSpotAndMarginTrading?: boolean;
      readonly enableWithdrawals?: boolean;
      readonly enableInternalTransfer?: boolean;
    };
    readonly snapTradePermissions?: readonly string[];
    readonly openDPermissions?: readonly string[];
  };
  /** Override SnapTrade sourceAsOf (§8-L tests: null or stale timestamp). */
  readonly snapTradeSourceAsOf?: string | null;
  /** Optional delay in ms for holdings endpoints (useful for concurrency / deduplication tests). */
  readonly delayMs?: number;
  /** Override timestamp used in sanitized fixture payloads. */
  readonly asOf?: string;
};

export type ReplayServerHandle = {
  readonly origin: string;
  readonly port: number;
  readonly requests: readonly ReplayRequestLog[];
  setScenario(next: ReplayServerScenario): void;
  clearRequests(): void;
  close(): Promise<void>;
};

const DEFAULT_FIXTURE_AS_OF = "2026-03-18T22:00:00.000Z";

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function writeRaw(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Starts a local `127.0.0.1` HTTP replay server serving sanitized fixtures for all 5 data sources:
 * OKX, Binance, SnapTrade, Futu OpenD, and Twelve Data. Zero external internet traffic.
 */
export async function startReplayServer(initialScenario: ReplayServerScenario = {}): Promise<ReplayServerHandle> {
  let scenario: ReplayServerScenario = { ...initialScenario };
  const requests: ReplayRequestLog[] = [];

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const query: Record<string, string> = {};
    for (const [k, v] of url.searchParams.entries()) {
      query[k] = v;
    }

    const headerMap: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      headerMap[k.toLowerCase()] = Array.isArray(v) ? v.join(",") : v;
    }

    requests.push({
      method: (req.method ?? "GET").toUpperCase(),
      pathname: url.pathname,
      query,
      headers: headerMap,
    });

    if (scenario.delayMs && scenario.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, scenario.delayMs));
    }

    const asOf = scenario.asOf ?? DEFAULT_FIXTURE_AS_OF;
    const asOfMs = Date.parse(asOf);
    const faults = scenario.faults ?? {};

    // ---------------- OKX ----------------
    if (url.pathname === "/api/v5/account/config") {
      if (faults.okxConfig) return writeRaw(res, faults.okxConfig.status, faults.okxConfig.body);
      return writeJson(res, 200, {
        code: "0",
        msg: "",
        data: [{ uid: "demo-okx-001", perm: scenario.permissions?.okxPerm ?? "read_only", label: "readonly-key" }],
      });
    }

    if (url.pathname === "/api/v5/account/balance") {
      if (faults.okxTrading) return writeRaw(res, faults.okxTrading.status, faults.okxTrading.body);
      return writeJson(res, 200, {
        code: "0",
        msg: "",
        data: [
          {
            uTime: String(asOfMs),
            totalEq: "34000",
            details: [{ ccy: "BTC", eq: "0.5", availBal: "0.5", eqUsd: "34000", uTime: String(asOfMs) }],
          },
        ],
      });
    }

    if (url.pathname === "/api/v5/asset/balances") {
      if (faults.okxFunding) return writeRaw(res, faults.okxFunding.status, faults.okxFunding.body);
      return writeJson(res, 200, {
        code: "0",
        msg: "",
        data: [{ ccy: "ETH", bal: "4", availBal: "4", eqUsd: "12000", uTime: String(asOfMs) }],
      });
    }

    if (url.pathname === "/api/v5/finance/savings/balance") {
      if (faults.okxEarn) return writeRaw(res, faults.okxEarn.status, faults.okxEarn.body);
      return writeJson(res, 200, {
        code: "0",
        msg: "",
        data: [{ ccy: "USDT", amt: "5000", eqUsd: "5000", uTime: String(asOfMs) }],
      });
    }

    // ---------------- Binance ----------------
    if (url.pathname === "/sapi/v1/account/apiRestrictions") {
      if (faults.binanceRestrictions) return writeRaw(res, faults.binanceRestrictions.status, faults.binanceRestrictions.body);
      return writeJson(res, 200, {
        enableReading: scenario.permissions?.binanceRestrictions?.enableReading ?? true,
        enableSpotAndMarginTrading: scenario.permissions?.binanceRestrictions?.enableSpotAndMarginTrading ?? false,
        enableWithdrawals: scenario.permissions?.binanceRestrictions?.enableWithdrawals ?? false,
        enableInternalTransfer: scenario.permissions?.binanceRestrictions?.enableInternalTransfer ?? false,
        enableFutures: false,
        enableMargin: false,
      });
    }

    if (url.pathname === "/api/v3/account") {
      if (faults.binanceSpot) return writeRaw(res, faults.binanceSpot.status, faults.binanceSpot.body);
      return writeJson(res, 200, {
        updateTime: asOfMs,
        balances: [{ asset: "BTC", free: "0.2", locked: "0.05", usdValue: "17000" }],
      });
    }

    if (url.pathname === "/sapi/v1/asset/get-funding-asset") {
      if (faults.binanceFunding) return writeRaw(res, faults.binanceFunding.status, faults.binanceFunding.body);
      return writeJson(res, 200, [{ asset: "SOL", free: "20", locked: "0", usdValue: "3000", updateTime: asOfMs }]);
    }

    if (url.pathname === "/sapi/v1/simple-earn/flexible/position") {
      if (faults.binanceEarn) return writeRaw(res, faults.binanceEarn.status, faults.binanceEarn.body);
      return writeJson(res, 200, {
        rows: [{ asset: "USDT", totalAmount: "2500", usdValue: "2500", updateTime: asOfMs }],
      });
    }

    // ---------------- SnapTrade ----------------
    if (url.pathname === "/api/v1/snapTrade/status") {
      if (faults.snapTradeStatus) return writeRaw(res, faults.snapTradeStatus.status, faults.snapTradeStatus.body);
      return writeJson(res, 200, {
        online: true,
        permissions: scenario.permissions?.snapTradePermissions ?? ["read"],
      });
    }

    if (url.pathname === "/api/v1/holdings") {
      if (faults.snapTradeHoldings) return writeRaw(res, faults.snapTradeHoldings.status, faults.snapTradeHoldings.body);
      const sourceAsOf = scenario.snapTradeSourceAsOf !== undefined ? scenario.snapTradeSourceAsOf : asOf;
      return writeJson(res, 200, {
        accounts: [
          {
            id: "st-ibkr-001",
            name: "美股模拟券商账户",
            institutionName: "DemoBroker US",
            maskedNumber: "****1042",
            lastSuccessfulSync: sourceAsOf,
            positions: [
              {
                symbol: "AAPL",
                rawKey: "snaptrade:AAPL",
                name: "Apple Inc.",
                class: "equity",
                venue: "NASDAQ",
                market: "US",
                currency: "USD",
                units: "10",
                price: "200",
                marketValue: "2000",
                averagePurchasePrice: "165",
              },
              {
                symbol: "MSFT",
                rawKey: "snaptrade:MSFT",
                name: "Microsoft Corp.",
                class: "equity",
                venue: "NASDAQ",
                market: "US",
                currency: "USD",
                units: "5",
                price: "420",
                marketValue: "2100",
                averagePurchasePrice: "350",
              },
            ],
            cashBalances: [{ currency: "USD", amount: "1500" }],
          },
        ],
      });
    }

    // ---------------- Futu OpenD ----------------
    if (url.pathname === "/opend/v1/status") {
      if (faults.openDStatus) return writeRaw(res, faults.openDStatus.status, faults.openDStatus.body);
      return writeJson(res, 200, {
        connected: true,
        permissions: scenario.permissions?.openDPermissions ?? ["read"],
        capabilities: ["holdings", "prices", "fundamentals"],
      });
    }

    if (url.pathname === "/opend/v1/positions") {
      if (faults.openDPositions) return writeRaw(res, faults.openDPositions.status, faults.openDPositions.body);
      return writeJson(res, 200, {
        accounts: [
          {
            accId: "opend-hk-001",
            label: "富途港美股模拟户",
            institution: "Futu OpenD",
            maskedNumber: "****8831",
            sourceAsOf: asOf,
            positions: [
              {
                code: "HK.00700",
                symbol: "0700.HK",
                name: "腾讯控股",
                class: "equity",
                venue: "HKEX",
                market: "HK",
                currency: "HKD",
                qty: "200",
                canSellQty: "200",
                costPrice: "320",
                nominalPrice: "400",
                marketVal: "80000",
              },
              {
                code: "US.AAPL",
                symbol: "AAPL",
                name: "Apple Inc.",
                class: "equity",
                venue: "NASDAQ",
                market: "US",
                currency: "USD",
                qty: "5",
                canSellQty: "5",
                costPrice: "180",
                nominalPrice: "200",
                marketVal: "1000",
              },
            ],
            cash: [{ currency: "HKD", amount: "8000" }],
          },
        ],
      });
    }

    if (url.pathname === "/opend/v1/quotes") {
      if (faults.openDQuotes) return writeRaw(res, faults.openDQuotes.status, faults.openDQuotes.body);
      const requestedSymbols = new Set(
        (query.symbols ?? "")
          .split(",")
          .map((s) => s.trim().toUpperCase())
          .filter((s) => s.length > 0),
      );
      const catalog = [
        { symbol: "0700.HK", market: "HK", price: "400", currency: "HKD", asOf, adjusted: false },
        { symbol: "AAPL", market: "US", price: "200", currency: "USD", asOf, adjusted: false },
        { symbol: "MSFT", market: "US", price: "420", currency: "USD", asOf, adjusted: false },
      ];
      const quotes = requestedSymbols.size > 0 ? catalog.filter((q) => requestedSymbols.has(q.symbol)) : catalog;
      return writeJson(res, 200, { quotes });
    }

    if (url.pathname === "/opend/v1/fundamentals") {
      if (faults.openDFundamentals) return writeRaw(res, faults.openDFundamentals.status, faults.openDFundamentals.body);
      return writeJson(res, 200, {
        fundamentals: [
          {
            symbol: "0700.HK",
            metric: "pe_ttm",
            period: "2025-Q4",
            periodEnd: "2025-12-31T00:00:00.000Z",
            asOf,
            value: "18.5",
            unit: "x",
          },
          {
            symbol: "AAPL",
            metric: "eps_ttm",
            period: "2025-Q4",
            periodEnd: "2025-12-31T00:00:00.000Z",
            asOf,
            value: "6.42",
            unit: "USD",
          },
        ],
      });
    }

    // ---------------- Twelve Data ----------------
    if (url.pathname === "/api_usage") {
      if (faults.twelveDataUsage) return writeRaw(res, faults.twelveDataUsage.status, faults.twelveDataUsage.body);
      return writeJson(res, 200, {
        status: "ok",
        current_usage: 12,
        plan_limit: 800,
        permissions: ["read"],
      });
    }

    if (url.pathname === "/quote") {
      if (faults.twelveDataQuote) return writeRaw(res, faults.twelveDataQuote.status, faults.twelveDataQuote.body);
      // Enforce §8-O at replay server too so any missing adjust=none fails loudly.
      if (query.adjust !== "none") {
        return writeJson(res, 400, { status: "error", message: "adjust=none is required for raw unadjusted prices" });
      }
      const catalog = [
        { symbol: "AAPL", close: "200", currency: "USD", datetime: asOf, adjusted: false },
        { symbol: "MSFT", close: "420", currency: "USD", datetime: asOf, adjusted: false },
        { symbol: "0700.HK", close: "400", currency: "HKD", datetime: asOf, adjusted: false },
        { symbol: "BTC", close: "68000", currency: "USD", datetime: asOf, adjusted: false },
        { symbol: "ETH", close: "3000", currency: "USD", datetime: asOf, adjusted: false },
        { symbol: "SOL", close: "150", currency: "USD", datetime: asOf, adjusted: false },
        { symbol: "USDT", close: "1", currency: "USD", datetime: asOf, adjusted: false },
        { symbol: "HKD/USD", close: "0.128", currency: "USD", datetime: asOf, adjusted: false },
        { symbol: "CNY/USD", close: "0.138", currency: "USD", datetime: asOf, adjusted: false },
      ];
      const requestedSymbols = new Set(
        (query.symbol ?? "")
          .split(",")
          .map((s) => s.trim().toUpperCase())
          .filter((s) => s.length > 0),
      );
      const quotes = requestedSymbols.size > 0 ? catalog.filter((q) => requestedSymbols.has(q.symbol)) : catalog;
      return writeJson(res, 200, { status: "ok", quotes });
    }

    if (url.pathname === "/splits") {
      if (faults.twelveDataSplits) return writeRaw(res, faults.twelveDataSplits.status, faults.twelveDataSplits.body);
      return writeJson(res, 200, {
        status: "ok",
        splits: [
          {
            symbol: "AAPL",
            date: "2020-08-31",
            from_factor: "1",
            to_factor: "4",
            kind: "split",
            note: "4-for-1 stock split",
          },
        ],
      });
    }

    writeJson(res, 404, { error: "not-found", pathname: url.pathname });
  };

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const port = addr.port;
  const origin = `http://127.0.0.1:${port}`;

  return {
    origin,
    port,
    requests,
    setScenario(next: ReplayServerScenario): void {
      scenario = { ...next };
    },
    clearRequests(): void {
      requests.length = 0;
    },
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
