import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Currency, compareDecimal, type Decimal, type Instant, subDecimal } from "@chaosland/kernel";
import { holdingsAt, openLedgerWriter } from "@chaosland/ledger";
import { afterEach, describe, expect, it } from "vitest";
import {
  createBinanceConnector,
  createFutuOpenDConnector,
  createOkxConnector,
  createSnapTradeConnector,
  createTwelveDataConnector,
  InMemorySecretStore,
  OutboundNetworkGuard,
  type ReplayServerHandle,
  SecretRedactor,
  SyncEngine,
  startReplayServer,
} from "../src/index.js";

const ZERO = "0" as Decimal;
const USD = "USD" as Currency;

function createTempDir(): string {
  return mkdtempSync(join(tmpdir(), "chaosland-v5-"));
}

async function seedSecrets(store: InMemorySecretStore): Promise<void> {
  await store.set("okx:apiKey", "demo-okx-key-readonly");
  await store.set("okx:secretKey", "demo-okx-secret-readonly");
  await store.set("okx:passphrase", "demo-okx-pass");
  await store.set("binance:apiKey", "demo-bn-key-readonly");
  await store.set("binance:secretKey", "demo-bn-secret-readonly");
  await store.set("snaptrade:clientId", "demo-st-client");
  await store.set("snaptrade:consumerKey", "demo-st-consumer");
  await store.set("snaptrade:userSecret", "demo-st-user-secret");
  await store.set("twelvedata:apiKey", "demo-td-apikey-readonly");
}

function makeStepClock(startIso: string) {
  let currentMs = Date.parse(startIso);
  return {
    now(): Instant {
      const val = new Date(currentMs).toISOString() as Instant;
      currentMs += 1000;
      return val;
    },
    peek(): Instant {
      return new Date(currentMs).toISOString() as Instant;
    },
  };
}

describe("[V5] 5-source replay reconciliation, partial buckets, sourceAsOf & price router failover", () => {
  const dirsToCleanup: string[] = [];
  const serversToClose: ReplayServerHandle[] = [];

  afterEach(async () => {
    for (const s of serversToClose.splice(0)) {
      await s.close();
    }
    for (const d of dirsToCleanup.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("syncs all 5 replay sources into SQLite ledger and reconciles every position quantity and native value with zero error", async () => {
    const asOf = "2026-03-18T22:00:00.000Z";
    const replay = await startReplayServer({ asOf });
    serversToClose.push(replay);

    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "ledger.db"));

    try {
      const redactor = new SecretRedactor();
      const secrets = new InMemorySecretStore({ redactor });
      await seedSecrets(secrets);

      const clock = makeStepClock("2026-03-18T23:00:00.000Z");
      const guard = new OutboundNetworkGuard({
        allowLoopback: true,
        allowedOrigins: [replay.origin],
        redactor,
        clock,
      });

      const okx = createOkxConnector({
        id: 1,
        baseUrl: replay.origin,
        secretStore: secrets,
        secretRefs: { apiKeyRef: "okx:apiKey", secretKeyRef: "okx:secretKey", passphraseRef: "okx:passphrase" },
        networkGuard: guard,
        redactor,
        clock,
      });
      const binance = createBinanceConnector({
        id: 2,
        baseUrl: replay.origin,
        secretStore: secrets,
        secretRefs: { apiKeyRef: "binance:apiKey", secretKeyRef: "binance:secretKey" },
        networkGuard: guard,
        redactor,
        clock,
      });
      const snaptrade = createSnapTradeConnector({
        id: 3,
        baseUrl: replay.origin,
        secretStore: secrets,
        secretRefs: {
          clientIdRef: "snaptrade:clientId",
          consumerKeyRef: "snaptrade:consumerKey",
          userSecretRef: "snaptrade:userSecret",
        },
        networkGuard: guard,
        redactor,
        clock,
      });
      const futu = createFutuOpenDConnector({
        id: 4,
        transportMode: "replay",
        host: "127.0.0.1",
        port: replay.port,
        networkGuard: guard,
        redactor,
        clock,
      });
      const twelveData = createTwelveDataConnector({
        id: 5,
        baseUrl: replay.origin,
        secretStore: secrets,
        secretRefs: { apiKeyRef: "twelvedata:apiKey" },
        networkGuard: guard,
        redactor,
        clock,
      });

      // Probe all 5 connectors first
      const probes = await Promise.all([okx.probe(), binance.probe(), snaptrade.probe(), futu.probe(), twelveData.probe()]);
      for (const p of probes) {
        expect(p.ok).toBe(true);
        expect(p.permissionAudit.safe).toBe(true);
      }

      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [
          { connector: okx },
          { connector: binance },
          { connector: snaptrade },
          { connector: futu, pricePriority: 1, fetchFundamentals: true },
          { connector: twelveData, pricePriority: 2, fetchCorporateActions: true },
        ],
        redactor,
        clock,
      });

      const handle = engine.runScheduledSlot("daily-snapshot", "2026-03-19");
      const result = await handle.completion;

      expect(result.state).toBe("succeeded");
      expect(result.captures).toHaveLength(4);
      expect(result.corporateActions.length).toBeGreaterThanOrEqual(1);
      expect(result.fundamentals.length).toBeGreaterThanOrEqual(2);
      expect(result.priceResult?.failedInstrumentIds).toEqual([]);

      // Verify Twelve Data enforced adjust=none (§8-O) on every /quote request
      const tdQuoteReqs = replay.requests.filter((r) => r.pathname === "/quote");
      expect(tdQuoteReqs.length).toBeGreaterThan(0);
      for (const req of tdQuoteReqs) {
        expect(req.query.adjust).toBe("none");
      }

      // Query merged holdings view from the real SQLite ledger
      const cutoff = "2026-03-19T00:00:00.000Z" as Instant;
      const view = holdingsAt(ledger.db, {
        cutoff,
        knownAt: null,
        mode: "day",
        slot: "2026-03-19",
        policy: {
          staleRule: "market-calendar",
          manualMaxAgeDays: 7,
          captureMaxAgeHours: 24,
          hidden: [],
          display: USD,
          dayTz: "Asia/Shanghai",
          connectorCapabilityRank: { "4": 1, "5": 2 },
        },
      });

      expect(view.incomplete).toBe(false);
      expect(view.gaps).toEqual([]);
      expect(view.accounts).toHaveLength(4);

      // Row-by-row reconciliation of every position line against raw replay fixture expectations:
      // Expected (externalKey, symbol, bucket) -> (qty, nativeCurrency, nativeValue)
      const expectedLines: readonly {
        readonly accountLabel: string;
        readonly symbol: string;
        readonly bucket: string;
        readonly qty: Decimal;
        readonly currency: Currency;
        readonly localValue: Decimal;
      }[] = [
        // OKX: BTC 0.5 ($34,000), ETH 4 ($12,000), USDT 5000 ($5,000)
        {
          accountLabel: "OKX 主账户",
          symbol: "BTC",
          bucket: "trading",
          qty: "0.5" as Decimal,
          currency: USD,
          localValue: "34000" as Decimal,
        },
        {
          accountLabel: "OKX 主账户",
          symbol: "ETH",
          bucket: "funding",
          qty: "4" as Decimal,
          currency: USD,
          localValue: "12000" as Decimal,
        },
        {
          accountLabel: "OKX 主账户",
          symbol: "USDT",
          bucket: "earn",
          qty: "5000" as Decimal,
          currency: USD,
          localValue: "5000" as Decimal,
        },
        // Binance: BTC 0.25 ($17,000), SOL 20 ($3,000), USDT 2500 ($2,500)
        {
          accountLabel: "Binance 主账户",
          symbol: "BTC",
          bucket: "trading",
          qty: "0.25" as Decimal,
          currency: USD,
          localValue: "17000" as Decimal,
        },
        {
          accountLabel: "Binance 主账户",
          symbol: "SOL",
          bucket: "funding",
          qty: "20" as Decimal,
          currency: USD,
          localValue: "3000" as Decimal,
        },
        {
          accountLabel: "Binance 主账户",
          symbol: "USDT",
          bucket: "earn",
          qty: "2500" as Decimal,
          currency: USD,
          localValue: "2500" as Decimal,
        },
        // SnapTrade: AAPL 10 ($2,000), MSFT 5 ($2,100), USD cash 1500 ($1,500)
        {
          accountLabel: "美股模拟券商账户",
          symbol: "AAPL",
          bucket: "brokerage",
          qty: "10" as Decimal,
          currency: USD,
          localValue: "2000" as Decimal,
        },
        {
          accountLabel: "美股模拟券商账户",
          symbol: "MSFT",
          bucket: "brokerage",
          qty: "5" as Decimal,
          currency: USD,
          localValue: "2100" as Decimal,
        },
        {
          accountLabel: "美股模拟券商账户",
          symbol: "USD",
          bucket: "cash",
          qty: "1500" as Decimal,
          currency: USD,
          localValue: "1500" as Decimal,
        },
        // Futu OpenD: 0700.HK 200 (HKD 80,000), AAPL 5 ($1,000), HKD cash 8000 (HKD 8,000)
        {
          accountLabel: "富途港美股模拟户",
          symbol: "0700.HK",
          bucket: "securities",
          qty: "200" as Decimal,
          currency: "HKD" as Currency,
          localValue: "80000" as Decimal,
        },
        {
          accountLabel: "富途港美股模拟户",
          symbol: "AAPL",
          bucket: "securities",
          qty: "5" as Decimal,
          currency: USD,
          localValue: "1000" as Decimal,
        },
        {
          accountLabel: "富途港美股模拟户",
          symbol: "HKD",
          bucket: "cash",
          qty: "8000" as Decimal,
          currency: "HKD" as Currency,
          localValue: "8000" as Decimal,
        },
      ];

      expect(view.positions).toHaveLength(expectedLines.length);

      const accountLabelById = new Map(view.accounts.map((a) => [a.accountId, a.label]));
      for (const expected of expectedLines) {
        const match = view.positions.find(
          (p) =>
            accountLabelById.get(p.accountId) === expected.accountLabel &&
            p.symbol === expected.symbol &&
            p.bucket === expected.bucket,
        );
        expect(match).toBeDefined();
        if (!match) continue;
        // Exact quantity reconciliation: error === 0
        expect(compareDecimal(subDecimal(match.qty, expected.qty), ZERO)).toBe(0);
        // Exact native currency market value reconciliation: error === 0
        expect(match.valuation.kind).not.toBe("unpriced");
        if (match.valuation.kind === "quoted" || match.valuation.kind === "reported") {
          expect(match.valuation.localValue.currency).toBe(expected.currency);
          expect(compareDecimal(subDecimal(match.valuation.localValue.amount, expected.localValue), ZERO)).toBe(0);
        }
      }

      // Cross-account merged holdings check (BTC across OKX+Binance, AAPL across SnapTrade+Futu, USDT across OKX+Binance)
      const mergedBtc = view.holdings.find((h) => h.symbol === "BTC");
      expect(mergedBtc?.accounts).toHaveLength(2);
      if (!mergedBtc || mergedBtc.usd === null) {
        throw new Error("expected merged BTC holding with USD valuation");
      }
      expect(compareDecimal(subDecimal(mergedBtc.qty, "0.75" as Decimal), ZERO)).toBe(0);
      expect(compareDecimal(subDecimal(mergedBtc.usd, "51000" as Decimal), ZERO)).toBe(0);

      const mergedAapl = view.holdings.find((h) => h.symbol === "AAPL");
      expect(mergedAapl?.accounts).toHaveLength(2);
      if (!mergedAapl || mergedAapl.usd === null) {
        throw new Error("expected merged AAPL holding with USD valuation");
      }
      expect(compareDecimal(subDecimal(mergedAapl.qty, "15" as Decimal), ZERO)).toBe(0);
      expect(compareDecimal(subDecimal(mergedAapl.usd, "3000" as Decimal), ZERO)).toBe(0);

      // Expected grand total USD:
      // OKX: 34000 + 12000 + 5000 = 51000
      // Binance: 17000 + 3000 + 2500 = 22500
      // SnapTrade: 2000 + 2100 + 1500 = 5600
      // Futu: 80000*0.128 (10240) + 1000 + 8000*0.128 (1024) = 12264
      // Total = 91364 USD
      expect(compareDecimal(subDecimal(view.total.usd, "91364" as Decimal), ZERO)).toBe(0);
    } finally {
      ledger.close();
    }
  });

  it("handles partial bucket failure (OKX earn), stale SnapTrade sourceAsOf (§8-L), and PriceSourceRouter failover (C3)", async () => {
    const asOf = "2026-03-18T22:00:00.000Z";
    const replay = await startReplayServer({
      asOf,
      // SnapTrade brokerage sync is 4 days stale (§8-L)
      snapTradeSourceAsOf: "2026-03-14T10:00:00.000Z",
      faults: {
        // OKX earn bucket fails -> partial capture with missing: [{ bucket: 'earn', error }]
        okxEarn: { status: 503, body: JSON.stringify({ code: "50001", msg: "Earn service temporarily unavailable" }) },
        // Primary price source (OpenD) fails -> PriceSourceRouter must degrade to Twelve Data!
        openDQuotes: { status: 503, body: JSON.stringify({ error: "OpenD quote feed offline" }) },
      },
    });
    serversToClose.push(replay);

    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "ledger-partial.db"));

    try {
      const redactor = new SecretRedactor();
      const secrets = new InMemorySecretStore({ redactor });
      await seedSecrets(secrets);

      const clock = makeStepClock("2026-03-18T23:00:00.000Z");
      const guard = new OutboundNetworkGuard({
        allowLoopback: true,
        allowedOrigins: [replay.origin],
        redactor,
        clock,
      });

      const okx = createOkxConnector({
        id: 1,
        baseUrl: replay.origin,
        secretStore: secrets,
        secretRefs: { apiKeyRef: "okx:apiKey", secretKeyRef: "okx:secretKey", passphraseRef: "okx:passphrase" },
        networkGuard: guard,
        redactor,
        clock,
      });
      const snaptrade = createSnapTradeConnector({
        id: 3,
        baseUrl: replay.origin,
        secretStore: secrets,
        secretRefs: {
          clientIdRef: "snaptrade:clientId",
          consumerKeyRef: "snaptrade:consumerKey",
          userSecretRef: "snaptrade:userSecret",
        },
        networkGuard: guard,
        redactor,
        clock,
      });
      const futu = createFutuOpenDConnector({
        id: 4,
        transportMode: "replay",
        host: "127.0.0.1",
        port: replay.port,
        networkGuard: guard,
        redactor,
        clock,
      });
      const twelveData = createTwelveDataConnector({
        id: 5,
        baseUrl: replay.origin,
        secretStore: secrets,
        secretRefs: { apiKeyRef: "twelvedata:apiKey" },
        networkGuard: guard,
        redactor,
        clock,
      });

      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [
          { connector: okx },
          { connector: snaptrade },
          { connector: futu, pricePriority: 1 },
          { connector: twelveData, pricePriority: 2 },
        ],
        redactor,
        clock,
      });

      const res = await engine.runManualSync().completion;
      expect(res.state).toBe("partial");

      // OKX capture must be `partial` with `earn` missing
      const okxCap = res.captures.find((c) => c.status === "partial");
      expect(okxCap).toBeDefined();

      // PriceSourceRouter tried OpenD (id=4 -> failed) and degraded to Twelve Data (id=5 -> ok)
      expect(res.priceResult?.fetches).toHaveLength(2);
      expect(res.priceResult?.fetches[0]?.connectorId).toBe(4);
      expect(res.priceResult?.fetches[0]?.outcome.status).toBe("failed");
      expect(res.priceResult?.fetches[1]?.connectorId).toBe(5);
      expect(res.priceResult?.fetches[1]?.outcome.status).toBe("ok");
      expect(res.priceResult?.failedInstrumentIds).toEqual([]);
      expect(res.priceResult?.points.every((pt) => pt.connectorId === 5)).toBe(true);

      // Verify ledger view reflects both `source-partial` and `source-old` (§8-L) and values SnapTrade via market quotes
      const view = holdingsAt(ledger.db, {
        cutoff: "2026-03-19T00:00:00.000Z" as Instant,
        knownAt: null,
        mode: "now",
        policy: {
          staleRule: "market-calendar",
          manualMaxAgeDays: 7,
          captureMaxAgeHours: 24,
          hidden: [],
          display: USD,
          dayTz: "Asia/Shanghai",
          connectorCapabilityRank: { "4": 1, "5": 2 },
        },
      });

      expect(view.incomplete).toBe(true);
      expect(view.gaps.some((g) => g.kind === "source-partial" && g.bucket === "earn")).toBe(true);
      expect(view.gaps.some((g) => g.kind === "source-old")).toBe(true);

      const stAccount = view.accounts.find((a) => a.label === "美股模拟券商账户");
      expect(stAccount?.sourceAsOf).toBe("2026-03-14T10:00:00.000Z");
      const stAapl = view.positions.find((p) => p.accountId === stAccount?.accountId && p.symbol === "AAPL");
      // Stale sourceAsOf forces valuationSource = "market" from Twelve Data quote
      expect(stAapl?.valuationSource).toBe("market");
      expect(stAapl?.valuation.kind).toBe("quoted");
    } finally {
      ledger.close();
    }
  });

  it("declares replay transportMode, uses Binance Funding POST, fetches unadjusted Twelve Data history, and covers 4 vendor edge fixtures (Important 7)", async () => {
    const replay = await startReplayServer({
      asOf: "2026-03-19T22:00:00.000Z",
      signedPositions: true,
      openDCrossMarketCollision: true,
    });
    serversToClose.push(replay);

    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v5-important7.db"));

    try {
      const redactor = new SecretRedactor();
      const secrets = new InMemorySecretStore({ redactor });
      await seedSecrets(secrets);
      const clock = makeStepClock("2026-03-19T23:00:00.000Z");
      const guard = new OutboundNetworkGuard({
        allowLoopback: true,
        allowedOrigins: [replay.origin],
        redactor,
        clock,
      });

      const okx = createOkxConnector({
        id: 1,
        baseUrl: replay.origin,
        secretStore: secrets,
        secretRefs: { apiKeyRef: "okx:apiKey", secretKeyRef: "okx:secretKey", passphraseRef: "okx:passphrase" },
        networkGuard: guard,
        redactor,
        clock,
      });
      const binance = createBinanceConnector({
        id: 2,
        baseUrl: replay.origin,
        secretStore: secrets,
        secretRefs: { apiKeyRef: "binance:apiKey", secretKeyRef: "binance:secretKey" },
        networkGuard: guard,
        redactor,
        clock,
      });
      const snaptrade = createSnapTradeConnector({
        id: 3,
        baseUrl: replay.origin,
        secretStore: secrets,
        secretRefs: {
          clientIdRef: "snaptrade:clientId",
          consumerKeyRef: "snaptrade:consumerKey",
          userSecretRef: "snaptrade:userSecret",
        },
        networkGuard: guard,
        redactor,
        clock,
      });
      const futu = createFutuOpenDConnector({
        id: 4,
        transportMode: "replay",
        host: "127.0.0.1",
        port: replay.port,
        networkGuard: guard,
        redactor,
        clock,
      });
      const twelveData = createTwelveDataConnector({
        id: 5,
        baseUrl: replay.origin,
        secretStore: secrets,
        secretRefs: { apiKeyRef: "twelvedata:apiKey" },
        networkGuard: guard,
        redactor,
        clock,
      });

      // 0) Explicit transportMode === "replay" on all 5 adapters
      for (const c of [okx, binance, snaptrade, futu, twelveData]) {
        expect(c.transportMode).toBe("replay");
      }

      // 1) Baseline healthy sync with signed positions (MSFT -2 shares, USD cash -350) + Binance Funding POST
      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [
          { connector: binance },
          { connector: snaptrade },
          { connector: futu, pricePriority: 1 },
          { connector: twelveData, pricePriority: 2 },
        ],
        redactor,
        clock,
      });

      const baselineRes = await engine.runManualSync().completion;
      expect(baselineRes.state).toBe("succeeded");

      // Confirm Binance Funding endpoint used official read-only query POST method
      const fundingReq = replay.requests.find((r) => r.pathname === "/sapi/v1/asset/get-funding-asset");
      expect(fundingReq).toBeDefined();
      expect(fundingReq?.method).toBe("POST");

      // Edge ③: Signed positions (short equity -2 MSFT + negative margin cash -350 USD) reconcile accurately
      const signedView = holdingsAt(ledger.db, {
        cutoff: "2026-03-20T00:00:00.000Z" as Instant,
        knownAt: null,
        mode: "now",
        policy: {
          staleRule: "market-calendar",
          manualMaxAgeDays: 7,
          captureMaxAgeHours: 24,
          hidden: [],
          display: USD,
          dayTz: "Asia/Shanghai",
          connectorCapabilityRank: { "4": 1, "5": 2 },
        },
      });
      const stAcc = signedView.accounts.find((a) => a.label === "美股模拟券商账户");
      const msftShort = signedView.positions.find((p) => p.accountId === stAcc?.accountId && p.symbol === "MSFT");
      const usdMargin = signedView.positions.find((p) => p.accountId === stAcc?.accountId && p.symbol === "USD");
      expect(msftShort?.qty).toBe("-2");
      expect(usdMargin?.qty).toBe("-350");
      // AAPL (10 * 200 = 2000) + MSFT (-2 * 420 = -840) + USD (-350) = 810 USD
      const stPositions = signedView.positions.filter((p) => p.accountId === stAcc?.accountId);
      let stTotalUsd = ZERO;
      for (const pos of stPositions) {
        expect(pos.valuation.kind === "quoted" || pos.valuation.kind === "reported").toBe(true);
        if (pos.valuation.kind === "quoted" || pos.valuation.kind === "reported") {
          stTotalUsd = subDecimal(stTotalUsd, subDecimal(ZERO, pos.valuation.localValue.amount));
        }
      }
      expect(compareDecimal(stTotalUsd, "810" as Decimal)).toBe(0);

      // Edge ① & ②: All-bucket failure on Binance (spot + funding + earn all fail) retains prior good snapshot (never zeroes out);
      // SnapTrade sourceAsOf = null persists null and triggers `source-old` gap!
      replay.setScenario({
        asOf: "2026-03-20T22:00:00.000Z",
        signedPositions: true,
        snapTradeSourceAsOf: null,
        openDCrossMarketCollision: true,
        faults: {
          binanceSpot: { status: 503, body: "spot down" },
          binanceFunding: { status: 503, body: "funding down" },
          binanceEarn: { status: 503, body: "earn down" },
        },
      });

      const dualFailRes = await engine.runManualSync().completion;
      expect(dualFailRes.state).toBe("partial");
      const bnFailedCap = dualFailRes.captures.find((c) => c.status === "failed");
      expect(bnFailedCap).toBeDefined();

      const afterDualFailView = holdingsAt(ledger.db, {
        cutoff: "2026-03-21T00:00:00.000Z" as Instant,
        knownAt: null,
        mode: "now",
        policy: {
          staleRule: "market-calendar",
          manualMaxAgeDays: 7,
          captureMaxAgeHours: 72,
          hidden: [],
          display: USD,
          dayTz: "Asia/Shanghai",
          connectorCapabilityRank: { "4": 1, "5": 2 },
        },
      });
      // Binance still has its prior good BTC/SOL/USDT holdings (NOT zeroed out!)
      const bnAcc = afterDualFailView.accounts.find((a) => a.label === "Binance 主账户");
      const bnBtc = afterDualFailView.positions.find((p) => p.accountId === bnAcc?.accountId && p.symbol === "BTC");
      expect(bnBtc).toBeDefined();
      if (bnBtc) {
        expect(compareDecimal(bnBtc.qty, ZERO)).toBeGreaterThan(0);
      }

      // SnapTrade sourceAsOf === null persisted and flagged as `source-old` gap
      const stAccNull = afterDualFailView.accounts.find((a) => a.label === "美股模拟券商账户");
      expect(stAccNull?.sourceAsOf).toBeNull();
      expect(afterDualFailView.gaps.some((g) => g.kind === "source-old" && g.accountId === stAccNull?.accountId)).toBe(true);

      // Edge ④: OpenD cross-market same-symbol ("6000" in HK vs CN) quotes & fundamentals stay strictly isolated
      const hk6000 = ledger.repo.insertInstrument({
        class: "equity",
        symbol: "6000",
        venue: "HKEX",
        market: "HK",
        currency: "HKD" as Currency,
        name: "HK 6000 Corp",
      });
      const cn6000 = ledger.repo.insertInstrument({
        class: "equity",
        symbol: "6000",
        venue: "SSE",
        market: "CN",
        currency: "CNY" as Currency,
        name: "CN 6000 Corp",
      });

      const futuFetchPrices = futu.fetchPrices;
      const futuFetchFundamentals = futu.fetchFundamentals;
      const tdFetchHistoricalPrices = twelveData.fetchHistoricalPrices;
      expect(futuFetchPrices).toBeDefined();
      expect(futuFetchFundamentals).toBeDefined();
      expect(tdFetchHistoricalPrices).toBeDefined();
      if (!futuFetchPrices || !futuFetchFundamentals || !tdFetchHistoricalPrices) {
        throw new Error("expected OpenD price/fundamentals and Twelve Data historical hooks");
      }

      const crossQuoteRes = await futuFetchPrices([
        { instrumentId: hk6000.id, symbol: "6000", market: "HK", currency: "HKD" as Currency, instrumentClass: "equity" },
        { instrumentId: cn6000.id, symbol: "6000", market: "CN", currency: "CNY" as Currency, instrumentClass: "equity" },
      ]);
      const hkQuote = crossQuoteRes.quotes.find((q) => q.instrumentId === hk6000.id);
      const cnQuote = crossQuoteRes.quotes.find((q) => q.instrumentId === cn6000.id);
      expect(hkQuote?.price).toEqual({ amount: "52.5", currency: "HKD" });
      expect(cnQuote?.price).toEqual({ amount: "14.2", currency: "CNY" });

      const crossFundRes = await futuFetchFundamentals([
        { instrumentId: hk6000.id, symbol: "6000", market: "HK", currency: "HKD" as Currency, instrumentClass: "equity" },
        { instrumentId: cn6000.id, symbol: "6000", market: "CN", currency: "CNY" as Currency, instrumentClass: "equity" },
      ]);
      const hkPe = crossFundRes.find((p) => p.instrumentId === hk6000.id && p.metric === "pe_ttm");
      const cnPe = crossFundRes.find((p) => p.instrumentId === cn6000.id && p.metric === "pe_ttm");
      expect(hkPe?.value).toBe("11.8");
      expect(cnPe?.value).toBe("24.6");

      // Twelve Data unadjusted historical prices (`fetchHistoricalPrices`) strictly enforces adjust=none
      replay.clearRequests();
      const histRes = await tdFetchHistoricalPrices([
        {
          instrumentId: hk6000.id,
          symbol: "AAPL",
          market: "US",
          currency: "USD" as Currency,
          instrumentClass: "equity",
          interval: "1day",
          startDate: "2026-03-16",
          endDate: "2026-03-18",
        },
      ]);
      expect(histRes.points).toHaveLength(2);
      expect(histRes.points.every((p) => p.adjusted === false)).toBe(true);
      expect(histRes.points.map((p) => p.price.amount)).toEqual(["198.5", "200"]);
      const tsReq = replay.requests.find((r) => r.pathname === "/time_series");
      expect(tsReq?.query.adjust).toBe("none");
      expect(tsReq?.query.symbol).toBe("AAPL");
    } finally {
      ledger.close();
    }
  });
});
