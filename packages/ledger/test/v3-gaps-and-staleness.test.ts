import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Currency, Decimal, Instant } from "@chaosland/kernel";
import { afterEach, describe, expect, it } from "vitest";
import {
  holdingsAt,
  LedgerValidationError,
  openLedgerReader,
  openLedgerWriter,
  resolveHiddenAccountsAt,
  type ViewPolicy,
} from "../src/index.js";

const inst = (s: string) => s as Instant;
const dec = (s: string) => s as Decimal;
const ccy = (s: string) => s as Currency;

const tempDirs: string[] = [];

async function createTestLedger() {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-v3-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "ledger.db");
  const writer = await openLedgerWriter(dbPath);
  return { dbPath, writer };
}

function defaultPolicy(overrides?: Partial<ViewPolicy>): ViewPolicy {
  return {
    staleRule: "market-calendar",
    manualMaxAgeDays: 30,
    captureMaxAgeHours: 36,
    hidden: [],
    display: ccy("USD"),
    dayTz: "Asia/Shanghai",
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("[V3] failures never read as zero, staleness & §8 C/J/L/O gap semantics", () => {
  it("carries forward prior ok capture on source-failed, marks incomplete when no prior history exists, and emits never-captured", async () => {
    const { dbPath, writer } = await createTestLedger();
    try {
      const { repo } = writer;
      const aapl = repo.insertInstrument({
        class: "equity",
        symbol: "AAPL",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Apple Inc.",
      });
      const acctWithHistory = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "brok-hist" },
        label: "US Broker With History",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const acctOnlyFailed = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "brok-fail" },
        label: "US Broker Only Failed",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const acctNever = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "brok-never" },
        label: "US Broker Never Captured",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      // Created after cutoff: must not appear or emit never-captured
      repo.insertAccount({
        source: { kind: "manual" },
        label: "Future Manual Account",
        createdAt: inst("2026-03-15T00:00:00.000Z"),
      });

      const aliasAapl = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "AAPL" });
      repo.insertAliasBinding({
        aliasId: aliasAapl.id,
        recordedAt: inst("2026-03-01T01:00:00.000Z"),
        instrumentId: aapl.id,
        by: { kind: "connector", connectorId: 1 },
      });

      const runDay1 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-09",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-03-09T23:00:00.000Z"),
        endedAt: inst("2026-03-09T23:00:10.000Z"),
      });
      const okCap = repo.insertCapture({
        accountId: acctWithHistory.id,
        asOf: inst("2026-03-09T23:00:05.000Z"),
        recordedAt: inst("2026-03-09T23:00:05.000Z"),
        slot: "2026-03-09",
        sourceAsOf: inst("2026-03-09T20:00:00.000Z"),
        origin: { kind: "run", runId: runDay1.id },
        outcome: {
          status: "ok",
          lines: [{ aliasId: aliasAapl.id, bucket: "spot", qty: dec("10") }],
        },
      });

      const runDay2 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-10",
        triggerKind: "scheduled",
        state: "failed",
        startedAt: inst("2026-03-10T23:00:00.000Z"),
        endedAt: inst("2026-03-10T23:00:10.000Z"),
        error: { code: "auth-expired", message: "token expired" },
      });
      const failWithHistory = repo.insertCapture({
        accountId: acctWithHistory.id,
        asOf: inst("2026-03-10T23:00:05.000Z"),
        recordedAt: inst("2026-03-10T23:00:05.000Z"),
        slot: "2026-03-10",
        origin: { kind: "run", runId: runDay2.id },
        outcome: { status: "failed", error: { code: "auth-expired", message: "API key expired" } },
      });
      const failOnly = repo.insertCapture({
        accountId: acctOnlyFailed.id,
        asOf: inst("2026-03-10T23:00:06.000Z"),
        recordedAt: inst("2026-03-10T23:00:06.000Z"),
        slot: "2026-03-10",
        origin: { kind: "run", runId: runDay2.id },
        outcome: { status: "failed", error: { code: "auth-expired", message: "API key expired" } },
      });

      repo.insertPricePoint({
        instrumentId: aapl.id,
        asOf: inst("2026-03-10T20:00:00.000Z"),
        connectorId: 9,
        recordedAt: inst("2026-03-10T20:05:00.000Z"),
        price: { amount: dec("200"), currency: ccy("USD") },
      });

      // Verify on strict mode=ro reader connection
      const reader = openLedgerReader(dbPath);
      try {
        const view = holdingsAt(reader, {
          cutoff: inst("2026-03-10T23:00:00.000Z"),
          knownAt: null,
          mode: "day",
          slot: "2026-03-10",
          policy: defaultPolicy({ dayTz: "America/New_York" }),
        });

        expect(view.accounts.map((a) => a.accountId)).toEqual([acctWithHistory.id, acctOnlyFailed.id, acctNever.id]);
        expect(view.total.usd).toBe("2000"); // 10 * 200 carried forward, never 0
        expect(view.incomplete).toBe(true);
        expect(view.total.hasGaps).toBe(true);

        const histAcct = view.accounts.find((a) => a.accountId === acctWithHistory.id);
        expect(histAcct?.status).toBe("carried-forward");
        expect(histAcct?.captureId).toBe(okCap.id);
        expect(histAcct?.usd).toBe("2000");
        // V3: source-failed / missed-slot gaps mark account & total incomplete while preserving valued amounts
        expect(histAcct?.incomplete).toBe(true);

        const failAcct = view.accounts.find((a) => a.accountId === acctOnlyFailed.id);
        expect(failAcct?.status).toBe("failed-no-history");
        expect(failAcct?.incomplete).toBe(true);

        const neverAcct = view.accounts.find((a) => a.accountId === acctNever.id);
        expect(neverAcct?.status).toBe("never-captured");
        expect(neverAcct?.incomplete).toBe(true);

        // Gaps: source-failed for both failed accounts, missed-slot for all 3 connector accounts, never-captured ONLY for acctNever
        expect(view.gaps).toContainEqual(
          expect.objectContaining({
            kind: "source-failed",
            accountId: acctWithHistory.id,
            captureId: failWithHistory.id,
            carriedForwardCaptureId: okCap.id,
          }),
        );
        expect(view.gaps).toContainEqual(
          expect.objectContaining({
            kind: "source-failed",
            accountId: acctOnlyFailed.id,
            captureId: failOnly.id,
            carriedForwardCaptureId: null,
          }),
        );
        expect(view.gaps.filter((g) => g.kind === "never-captured")).toEqual([
          { kind: "never-captured", accountId: acctNever.id },
        ]);
        expect(view.gaps.filter((g) => g.kind === "missed-slot")).toHaveLength(3);
      } finally {
        reader.close();
      }
    } finally {
      writer.close();
    }
  });

  it("carries forward missing buckets on partial captures and flags incomplete when a missing bucket has no history", async () => {
    const { writer } = await createTestLedger();
    try {
      const { repo } = writer;
      const btc = repo.insertInstrument({
        class: "crypto",
        symbol: "BTC",
        venue: "",
        market: "CRYPTO",
        currency: ccy("USD"),
        name: "Bitcoin",
      });
      const eth = repo.insertInstrument({
        class: "crypto",
        symbol: "ETH",
        venue: "",
        market: "CRYPTO",
        currency: ccy("USD"),
        name: "Ethereum",
      });
      const acct = repo.insertAccount({
        source: { kind: "connector", connectorId: 2, externalKey: "cex-1" },
        label: "Exchange Main",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });

      const aBtc = repo.insertAlias({ scope: { kind: "connector", ref: "2" }, rawKey: "BTC" });
      const aEth = repo.insertAlias({ scope: { kind: "connector", ref: "2" }, rawKey: "ETH" });
      repo.insertAliasBinding({
        aliasId: aBtc.id,
        recordedAt: inst("2026-03-01T00:01:00.000Z"),
        instrumentId: btc.id,
        by: { kind: "connector", connectorId: 2 },
      });
      repo.insertAliasBinding({
        aliasId: aEth.id,
        recordedAt: inst("2026-03-01T00:01:00.000Z"),
        instrumentId: eth.id,
        by: { kind: "connector", connectorId: 2 },
      });

      const run1 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-09",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-03-09T00:00:00.000Z"),
        endedAt: inst("2026-03-09T00:00:05.000Z"),
      });
      const cap1 = repo.insertCapture({
        accountId: acct.id,
        asOf: inst("2026-03-09T00:00:03.000Z"),
        recordedAt: inst("2026-03-09T00:00:03.000Z"),
        slot: "2026-03-09",
        sourceAsOf: inst("2026-03-09T00:00:00.000Z"),
        origin: { kind: "run", runId: run1.id },
        outcome: {
          status: "ok",
          lines: [
            { aliasId: aBtc.id, bucket: "spot", qty: dec("1") },
            { aliasId: aEth.id, bucket: "earn", qty: dec("10") },
          ],
        },
      });

      const run2 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-10",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-03-10T00:00:00.000Z"),
        endedAt: inst("2026-03-10T00:00:05.000Z"),
      });
      const cap2 = repo.insertCapture({
        accountId: acct.id,
        asOf: inst("2026-03-10T00:00:03.000Z"),
        recordedAt: inst("2026-03-10T00:00:03.000Z"),
        slot: "2026-03-10",
        sourceAsOf: inst("2026-03-10T00:00:00.000Z"),
        origin: { kind: "run", runId: run2.id },
        outcome: {
          status: "partial",
          lines: [{ aliasId: aBtc.id, bucket: "spot", qty: dec("2") }],
          missing: [{ bucket: "earn", error: { code: "timeout", message: "earn endpoint timed out" } }],
        },
      });

      repo.insertPricePoint({
        instrumentId: btc.id,
        asOf: inst("2026-03-10T00:00:00.000Z"),
        connectorId: 2,
        recordedAt: inst("2026-03-10T00:00:01.000Z"),
        price: { amount: dec("50000"), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: eth.id,
        asOf: inst("2026-03-10T00:00:00.000Z"),
        connectorId: 2,
        recordedAt: inst("2026-03-10T00:00:01.000Z"),
        price: { amount: dec("3000"), currency: ccy("USD") },
      });

      const view = holdingsAt(writer.db, {
        cutoff: inst("2026-03-10T00:00:00.000Z"),
        knownAt: null,
        mode: "day",
        slot: "2026-03-10",
        policy: defaultPolicy({ dayTz: "UTC" }),
      });

      // Spot updated to 2 BTC (100,000) + earn carried forward 10 ETH (30,000) = 130,000 USD
      expect(view.total.usd).toBe("130000");
      // V3: source-partial gap marks total incomplete while retaining exact carried-forward valuation
      expect(view.incomplete).toBe(true);
      expect(view.gaps).toEqual([
        {
          kind: "source-partial",
          accountId: acct.id,
          captureId: cap2.id,
          bucket: "earn",
          error: { code: "timeout", message: "earn endpoint timed out" },
          carriedForwardCaptureId: cap1.id,
        },
      ]);

      // Account whose first-ever capture is partial with no history for the missing bucket -> incomplete: true
      const acctNoHist = repo.insertAccount({
        source: { kind: "connector", connectorId: 2, externalKey: "cex-2" },
        label: "Exchange New",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const capNoHist = repo.insertCapture({
        accountId: acctNoHist.id,
        asOf: inst("2026-03-10T00:00:04.000Z"),
        recordedAt: inst("2026-03-10T00:00:04.000Z"),
        slot: "2026-03-10",
        sourceAsOf: inst("2026-03-10T00:00:00.000Z"),
        origin: { kind: "run", runId: run2.id },
        outcome: {
          status: "partial",
          lines: [{ aliasId: aBtc.id, bucket: "spot", qty: dec("1") }],
          missing: [{ bucket: "staking", error: { code: "connector-error", message: "staking unavailable" } }],
        },
      });

      const view2 = holdingsAt(writer.db, {
        cutoff: inst("2026-03-10T00:00:00.000Z"),
        knownAt: null,
        mode: "day",
        slot: "2026-03-10",
        policy: defaultPolicy({ dayTz: "UTC" }),
      });
      expect(view2.incomplete).toBe(true);
      expect(view2.gaps).toContainEqual(
        expect.objectContaining({
          kind: "source-partial",
          accountId: acctNoHist.id,
          captureId: capNoHist.id,
          bucket: "staking",
          carriedForwardCaptureId: null,
        }),
      );
    } finally {
      writer.close();
    }
  });

  it("handles D-day slot attribution, catch-up tagging, missed-slot, now mode, capture-old, and hidden account exclusion (§8-C)", async () => {
    const { writer } = await createTestLedger();
    try {
      const { repo } = writer;
      const msft = repo.insertInstrument({
        class: "equity",
        symbol: "MSFT",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Microsoft",
      });
      const acctCatchUp = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "u-catchup" },
        label: "CatchUp Account",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const acctStaleConn = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "u-stale" },
        label: "Stale Connector Account",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const acctManualOld = repo.insertAccount({
        source: { kind: "manual" },
        label: "Old Manual Screenshot",
        createdAt: inst("2026-01-01T00:00:00.000Z"),
      });
      const acctHidden = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "u-hidden" },
        label: "Hidden Account",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });

      const alias = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "MSFT" });
      repo.insertAliasBinding({
        aliasId: alias.id,
        recordedAt: inst("2026-01-01T00:00:00.000Z"),
        instrumentId: msft.id,
        by: { kind: "connector", connectorId: 1 },
      });

      // Earlier scheduled capture for acctStaleConn (48h before cutoff -> capture-old > 36h)
      const oldRun = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-07",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-03-07T23:00:00.000Z"),
        endedAt: inst("2026-03-07T23:00:05.000Z"),
      });
      repo.insertCapture({
        accountId: acctStaleConn.id,
        asOf: inst("2026-03-07T23:00:05.000Z"),
        recordedAt: inst("2026-03-07T23:00:05.000Z"),
        slot: "2026-03-07",
        sourceAsOf: inst("2026-03-07T20:00:00.000Z"),
        origin: { kind: "run", runId: oldRun.id },
        outcome: { status: "ok", lines: [{ aliasId: alias.id, bucket: "main", qty: dec("5") }] },
      });

      // Manual screenshot 40 days old (> 30d manualMaxAgeDays -> capture-old)
      repo.insertCapture({
        accountId: acctManualOld.id,
        asOf: inst("2026-01-25T10:00:00.000Z"),
        recordedAt: inst("2026-01-25T10:05:00.000Z"),
        sourceAsOf: inst("2026-01-25T10:00:00.000Z"),
        origin: { kind: "import", draftId: "draft-old-1" },
        outcome: { status: "ok", lines: [{ aliasId: alias.id, bucket: "main", qty: dec("2") }] },
      });

      // Missed scheduled run for slot 2026-03-10 + catch-up run that succeeded AFTER cutoff (07:00 -> 14:30)
      repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-10",
        attempt: 1,
        triggerKind: "scheduled",
        state: "missed",
        startedAt: inst("2026-03-10T01:00:00.000Z"),
      });
      const catchUpRun = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-10",
        attempt: 2,
        triggerKind: "catch-up",
        state: "succeeded",
        startedAt: inst("2026-03-10T06:30:00.000Z"),
        endedAt: inst("2026-03-10T06:30:10.000Z"),
      });
      // Notice asOf (06:30:05Z) > cutoff (00:00:00Z), yet slot = 2026-03-10 still belongs to D-day view!
      repo.insertCapture({
        accountId: acctCatchUp.id,
        asOf: inst("2026-03-10T06:30:05.000Z"),
        recordedAt: inst("2026-03-10T06:30:06.000Z"),
        slot: "2026-03-10",
        sourceAsOf: inst("2026-03-09T20:00:00.000Z"),
        origin: { kind: "run", runId: catchUpRun.id },
        outcome: { status: "ok", lines: [{ aliasId: alias.id, bucket: "main", qty: dec("10") }] },
      });

      // Hidden account never captured: must NOT emit never-captured or missed-slot once in policy.hidden
      repo.insertPricePoint({
        instrumentId: msft.id,
        asOf: inst("2026-03-09T20:00:00.000Z"),
        connectorId: 9,
        recordedAt: inst("2026-03-09T20:05:00.000Z"),
        price: { amount: dec("400"), currency: ccy("USD") },
      });

      const dayView = holdingsAt(writer.db, {
        cutoff: inst("2026-03-10T00:00:00.000Z"),
        knownAt: null,
        mode: "day",
        slot: "2026-03-10",
        policy: defaultPolicy({ hidden: [acctHidden.id], dayTz: "Asia/Shanghai" }),
      });

      // Hidden account completely excluded
      expect(dayView.accounts.map((a) => a.accountId)).toEqual([acctCatchUp.id, acctStaleConn.id, acctManualOld.id]);
      expect(dayView.gaps.some((g) => "accountId" in g && g.accountId === acctHidden.id)).toBe(false);

      // Catch-up account selected for slot=2026-03-10 with catchUp: true and real recordedAt
      const catchUpSummary = dayView.accounts.find((a) => a.accountId === acctCatchUp.id);
      expect(catchUpSummary?.catchUp).toBe(true);
      expect(catchUpSummary?.captureRecordedAt).toBe("2026-03-10T06:30:06.000Z");
      expect(catchUpSummary?.usd).toBe("4000");

      // acctStaleConn got missed-slot AND capture-old (connector); acctManualOld got capture-old (manual) but NOT missed-slot
      expect(dayView.gaps).toContainEqual(
        expect.objectContaining({ kind: "missed-slot", accountId: acctStaleConn.id, slot: "2026-03-10", reason: "run-missed" }),
      );
      expect(dayView.gaps.some((g) => g.kind === "missed-slot" && g.accountId === acctManualOld.id)).toBe(false);
      expect(dayView.gaps).toContainEqual(
        expect.objectContaining({ kind: "capture-old", accountId: acctStaleConn.id, sourceKind: "connector" }),
      );
      expect(dayView.gaps).toContainEqual(
        expect.objectContaining({ kind: "capture-old", accountId: acctManualOld.id, sourceKind: "manual" }),
      );

      // Total = (10 + 5 + 2) * 400 = 6800 USD
      expect(dayView.total.usd).toBe("6800");

      // In "now" mode at 00:00:00Z, catch-up capture (asOf 06:30:05Z > cutoff) is NOT visible yet
      const nowBeforeCatchUp = holdingsAt(writer.db, {
        cutoff: inst("2026-03-10T00:00:00.000Z"),
        knownAt: null,
        mode: "now",
        policy: defaultPolicy({ hidden: [acctHidden.id], dayTz: "Asia/Shanghai" }),
      });
      expect(nowBeforeCatchUp.gaps).toContainEqual({ kind: "never-captured", accountId: acctCatchUp.id });
    } finally {
      writer.close();
    }
  });

  it("enforces CN Golden Week non-staleness, sourceAsOf fallback (§8-L), price-fetch-failed, connector rank, and FX conversion", async () => {
    const { writer } = await createTestLedger();
    try {
      const { repo } = writer;
      const cnStock = repo.insertInstrument({
        class: "equity",
        symbol: "600519",
        venue: "XSHG",
        market: "CN",
        currency: ccy("CNY"),
        name: "Kweichow Moutai",
      });
      const usdCash = repo.insertInstrument({
        class: "cash",
        symbol: "USD",
        market: "US",
        currency: ccy("USD"),
        name: "US Dollar",
      });
      const cnyCash = repo.insertInstrument({
        class: "cash",
        symbol: "CNY",
        market: "CN",
        currency: ccy("CNY"),
        name: "Chinese Yuan",
      });
      const hkdCash = repo.insertInstrument({
        class: "cash",
        symbol: "HKD",
        market: "HK",
        currency: ccy("HKD"),
        name: "Hong Kong Dollar",
      });

      const acct = repo.insertAccount({
        source: { kind: "connector", connectorId: 3, externalKey: "cn-1" },
        label: "CN Account",
        createdAt: inst("2026-09-01T00:00:00.000Z"),
      });

      const aCn = repo.insertAlias({ scope: { kind: "connector", ref: "3" }, rawKey: "600519" });
      const aUsd = repo.insertAlias({ scope: { kind: "connector", ref: "3" }, rawKey: "USD" });
      const aCny = repo.insertAlias({ scope: { kind: "connector", ref: "3" }, rawKey: "CNY" });
      const aHkd = repo.insertAlias({ scope: { kind: "connector", ref: "3" }, rawKey: "HKD" });
      for (const [aliasId, instrumentId] of [
        [aCn.id, cnStock.id],
        [aUsd.id, usdCash.id],
        [aCny.id, cnyCash.id],
        [aHkd.id, hkdCash.id],
      ] as const) {
        repo.insertAliasBinding({
          aliasId,
          recordedAt: inst("2026-09-01T00:01:00.000Z"),
          instrumentId,
          by: { kind: "connector", connectorId: 3 },
        });
      }

      // Same-day capture on 2026-10-05 (Golden Week) with MISSING sourceAsOf -> must emit source-old & fall back to market price!
      const runOct5 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-10-05",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-10-05T02:00:00.000Z"),
        endedAt: inst("2026-10-05T02:00:05.000Z"),
      });
      repo.insertCapture({
        accountId: acct.id,
        asOf: inst("2026-10-05T02:00:03.000Z"),
        recordedAt: inst("2026-10-05T02:00:03.000Z"),
        slot: "2026-10-05",
        sourceAsOf: null,
        origin: { kind: "run", runId: runOct5.id },
        outcome: {
          status: "ok",
          lines: [
            {
              aliasId: aCn.id,
              bucket: "main",
              qty: dec("10"),
              reportedPrice: { amount: dec("9999"), currency: ccy("CNY") },
            },
            { aliasId: aUsd.id, bucket: "cash", qty: dec("500") },
            { aliasId: aCny.id, bucket: "cash", qty: dec("1000") },
          ],
        },
      });

      // Two connectors quote the same Sep 30 close for 600519: connector 20 has better rank (1) than connector 10 (5)
      repo.insertPricePoint({
        instrumentId: cnStock.id,
        asOf: inst("2026-09-30T07:00:00.000Z"),
        connectorId: 10,
        recordedAt: inst("2026-09-30T07:05:00.000Z"),
        price: { amount: dec("1500"), currency: ccy("CNY") },
      });
      repo.insertPricePoint({
        instrumentId: cnStock.id,
        asOf: inst("2026-09-30T07:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-09-30T07:04:00.000Z"),
        price: { amount: dec("1600"), currency: ccy("CNY") },
      });
      // CNY FX on Sep 30 close: 1 CNY = 0.14 USD
      repo.insertPricePoint({
        instrumentId: cnyCash.id,
        asOf: inst("2026-09-30T07:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-09-30T07:05:00.000Z"),
        price: { amount: dec("0.14"), currency: ccy("USD") },
      });

      // Failed price fetch on Oct 4 for cnStock (newer than Sep 30 price) -> must emit price-fetch-failed even though Sep 30 is NOT stale!
      const failedFetch = repo.insertPriceFetch({
        connectorId: 20,
        at: inst("2026-10-04T08:00:00.000Z"),
        recordedAt: inst("2026-10-04T08:00:05.000Z"),
        outcome: { status: "failed", error: { code: "rate-limited", message: "429" }, wanted: [cnStock.id] },
      });

      const goldenWeekView = holdingsAt(writer.db, {
        cutoff: inst("2026-10-05T04:00:00.000Z"),
        knownAt: null,
        mode: "day",
        slot: "2026-10-05",
        policy: defaultPolicy({
          display: ccy("CNY"),
          dayTz: "Asia/Shanghai",
          connectorCapabilityRank: { 20: 1, 10: 5 },
        }),
      });

      // Must NOT emit stale-price during Golden Week!
      expect(goldenWeekView.gaps.filter((g) => g.kind === "stale-price")).toEqual([]);
      // Must emit source-old (sourceAsOf missing) and fall back to connector 20's market price (1600 CNY, NOT reported 9999)
      expect(goldenWeekView.gaps).toContainEqual(
        expect.objectContaining({ kind: "source-old", instrumentId: cnStock.id, sourceAsOf: null }),
      );
      expect(goldenWeekView.gaps).toContainEqual(
        expect.objectContaining({ kind: "price-fetch-failed", instrumentId: cnStock.id, priceFetchId: failedFetch.id }),
      );

      const cnPos = goldenWeekView.positions.find((p) => p.instrumentId === cnStock.id);
      expect(cnPos?.valuationSource).toBe("market");
      expect(cnPos?.usd).toBe("2240"); // 10 * 1600 * 0.14 = 2240 USD
      // Total USD = 2240 (stock) + 500 (USD cash) + 140 (1000 CNY * 0.14) = 2880 USD
      expect(goldenWeekView.total.usd).toBe("2880");
      // V3: source-old + price-fetch-failed gaps mark total incomplete while preserving valued amounts
      expect(goldenWeekView.incomplete).toBe(true);
      // Display in CNY: cnStock (16000 CNY direct) + cnyCash (1000 CNY direct) + usdCash (500 / 0.14)
      expect(goldenWeekView.total.display?.currency).toBe("CNY");
      expect(cnPos?.display).toEqual({ amount: "16000", currency: "CNY" });

      // After Oct 8 close (15:10 CST), Sep 30 price BECOMES stale
      const postHolidayView = holdingsAt(writer.db, {
        cutoff: inst("2026-10-08T07:10:00.000Z"),
        knownAt: null,
        mode: "day",
        slot: "2026-10-08",
        policy: defaultPolicy({
          display: ccy("USD"),
          dayTz: "Asia/Shanghai",
          connectorCapabilityRank: { 20: 1, 10: 5 },
        }),
      });
      expect(postHolidayView.gaps.filter((g) => g.kind === "stale-price").map((g) => g.instrumentId)).toEqual([
        cnStock.id,
        cnyCash.id,
      ]);

      // Display currency HKD with missing FX -> emits missing-fx (instrumentId: null since unquoted hkdCash has no visible facts) and incomplete: true
      const missingDisplayFxView = holdingsAt(writer.db, {
        cutoff: inst("2026-10-05T04:00:00.000Z"),
        knownAt: null,
        mode: "day",
        slot: "2026-10-05",
        policy: defaultPolicy({ display: ccy("HKD"), dayTz: "Asia/Shanghai" }),
      });
      expect(missingDisplayFxView.incomplete).toBe(true);
      expect(missingDisplayFxView.total.display).toBeNull();
      expect(missingDisplayFxView.gaps).toContainEqual({
        kind: "missing-fx",
        currency: ccy("HKD"),
        instrumentId: null,
        reason: "usd-to-display",
      });
    } finally {
      writer.close();
    }
  });

  it("handles user-priority alias resolution, unbound-alias, corporate_action splits on manual accounts, and suspected splits (§8-O)", async () => {
    const { writer } = await createTestLedger();
    try {
      const { repo } = writer;
      const nvda = repo.insertInstrument({
        class: "equity",
        symbol: "NVDA",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "NVIDIA",
      });
      const suspect = repo.insertInstrument({
        class: "equity",
        symbol: "SPLT",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Unrecorded Split Corp",
      });

      const manualAcct = repo.insertAccount({
        source: { kind: "manual" },
        label: "Manual Screenshot",
        createdAt: inst("2026-06-01T00:00:00.000Z"),
      });
      const connAcct = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "conn-1" },
        label: "Broker API",
        createdAt: inst("2026-06-01T00:00:00.000Z"),
      });

      const aNvda = repo.insertAlias({ scope: { kind: "account", ref: String(manualAcct.id) }, rawKey: "NVDA" });
      const aUnbound = repo.insertAlias({ scope: { kind: "account", ref: String(manualAcct.id) }, rawKey: "MYSTERY" });
      const aConnNvda = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "NVDA" });
      const aSuspect = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "SPLT" });

      // User explicit unbind beats a newer connector binding!
      repo.insertAliasBinding({
        aliasId: aUnbound.id,
        recordedAt: inst("2026-06-01T01:00:00.000Z"),
        instrumentId: null,
        by: { kind: "user" },
      });
      repo.insertAliasBinding({
        aliasId: aUnbound.id,
        recordedAt: inst("2026-06-02T01:00:00.000Z"),
        instrumentId: nvda.id,
        by: { kind: "connector", connectorId: 1 },
      });

      repo.insertAliasBinding({
        aliasId: aNvda.id,
        recordedAt: inst("2026-06-01T01:00:00.000Z"),
        instrumentId: nvda.id,
        by: { kind: "user" },
      });
      repo.insertAliasBinding({
        aliasId: aConnNvda.id,
        recordedAt: inst("2026-06-01T01:00:00.000Z"),
        instrumentId: nvda.id,
        by: { kind: "connector", connectorId: 1 },
      });
      repo.insertAliasBinding({
        aliasId: aSuspect.id,
        recordedAt: inst("2026-06-01T01:00:00.000Z"),
        instrumentId: suspect.id,
        by: { kind: "connector", connectorId: 1 },
      });

      // Manual screenshot before 10:1 split (on 2026-06-09): holds 10 pre-split NVDA shares + 5 unbound MYSTERY
      const manualCap = repo.insertCapture({
        accountId: manualAcct.id,
        asOf: inst("2026-06-09T20:00:00.000Z"),
        recordedAt: inst("2026-06-09T20:05:00.000Z"),
        sourceAsOf: inst("2026-06-09T20:00:00.000Z"),
        origin: { kind: "import", draftId: "draft-split-1" },
        outcome: {
          status: "ok",
          lines: [
            { aliasId: aNvda.id, bucket: "main", qty: dec("10") },
            { aliasId: aUnbound.id, bucket: "main", qty: dec("5") },
          ],
        },
      });

      // Connector account already reports post-split 100 NVDA shares on 2026-06-10 + 10 SPLT
      const runJun10 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-06-10",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-06-10T21:00:00.000Z"),
        endedAt: inst("2026-06-10T21:00:05.000Z"),
      });
      repo.insertCapture({
        accountId: connAcct.id,
        asOf: inst("2026-06-10T21:00:03.000Z"),
        recordedAt: inst("2026-06-10T21:00:03.000Z"),
        slot: "2026-06-10",
        sourceAsOf: inst("2026-06-10T20:00:00.000Z"),
        origin: { kind: "run", runId: runJun10.id },
        outcome: {
          status: "ok",
          lines: [
            { aliasId: aConnNvda.id, bucket: "main", qty: dec("100") },
            { aliasId: aSuspect.id, bucket: "main", qty: dec("10") },
          ],
        },
      });

      // Recorded 10:1 split for NVDA on 2026-06-10
      const ca = repo.insertCorporateAction({
        instrumentId: nvda.id,
        effectiveDate: "2026-06-10",
        recordedAt: inst("2026-06-10T12:00:00.000Z"),
        kind: "split",
        ratioNum: dec("10"),
        ratioDen: dec("1"),
        connectorId: 9,
      });

      // Unadjusted prices for NVDA (1200 -> 120, explained by `ca`) and SPLT (500 -> 50, NO corporate_action!)
      repo.insertPricePoint({
        instrumentId: nvda.id,
        asOf: inst("2026-06-09T20:00:00.000Z"),
        connectorId: 9,
        recordedAt: inst("2026-06-09T20:05:00.000Z"),
        price: { amount: dec("1200"), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: nvda.id,
        asOf: inst("2026-06-10T20:00:00.000Z"),
        connectorId: 9,
        recordedAt: inst("2026-06-10T20:05:00.000Z"),
        price: { amount: dec("120"), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: suspect.id,
        asOf: inst("2026-06-09T20:00:00.000Z"),
        connectorId: 9,
        recordedAt: inst("2026-06-09T20:05:00.000Z"),
        price: { amount: dec("500"), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: suspect.id,
        asOf: inst("2026-06-10T20:00:00.000Z"),
        connectorId: 9,
        recordedAt: inst("2026-06-10T20:05:00.000Z"),
        price: { amount: dec("50"), currency: ccy("USD") },
      });

      const view = holdingsAt(writer.db, {
        cutoff: inst("2026-06-10T21:00:00.000Z"),
        knownAt: null,
        mode: "day",
        slot: "2026-06-10",
        policy: defaultPolicy({ dayTz: "America/New_York" }),
      });

      // Manual NVDA adjusted 10 -> 100 (rawQty 10 preserved, label "按拆股调整"); connector NVDA stays 100 (not double-adjusted!)
      const manualNvdaPos = view.positions.find((p) => p.accountId === manualAcct.id && p.instrumentId === nvda.id);
      expect(manualNvdaPos?.rawQty).toBe("10");
      expect(manualNvdaPos?.qty).toBe("100");
      expect(manualNvdaPos?.usd).toBe("12000");
      expect(manualNvdaPos?.corporateActionAdjustments).toEqual([
        {
          corporateActionId: ca.id,
          effectiveDate: "2026-06-10",
          kind: "split",
          ratioNum: "10",
          ratioDen: "1",
          label: "按拆股调整",
        },
      ]);

      const connNvdaPos = view.positions.find((p) => p.accountId === connAcct.id && p.instrumentId === nvda.id);
      expect(connNvdaPos?.rawQty).toBe("100");
      expect(connNvdaPos?.qty).toBe("100");
      expect(connNvdaPos?.corporateActionAdjustments).toEqual([]);

      // Merged NVDA holding = 200 shares = 24,000 USD
      const mergedNvda = view.holdings.find((h) => h.instrumentId === nvda.id);
      expect(mergedNvda?.qty).toBe("200");
      expect(mergedNvda?.usd).toBe("24000");

      // Unbound MYSTERY emits exact unbound-alias gap and sets incomplete: true
      expect(view.gaps).toContainEqual({
        kind: "unbound-alias",
        accountId: manualAcct.id,
        captureId: manualCap.id,
        lineNo: 2,
        aliasId: aUnbound.id,
      });
      expect(view.incomplete).toBe(true);

      // NVDA has recorded corporate_action -> NO suspected-corporate-action; SPLT has none -> emits suspected-corporate-action [10, 1]
      expect(view.gaps.filter((g) => g.kind === "suspected-corporate-action")).toEqual([
        expect.objectContaining({
          kind: "suspected-corporate-action",
          instrumentId: suspect.id,
          suspectedRatio: [10, 1],
        }),
      ]);
    } finally {
      writer.close();
    }
  });

  it("uses reported valuation on same day with fresh sourceAsOf, falls back on stale sourceAsOf, checks capture-old on carried-forward snapshot, and derives default D-day slot", async () => {
    const { writer } = await createTestLedger();
    try {
      const { repo } = writer;
      const aapl = repo.insertInstrument({
        class: "equity",
        symbol: "AAPL",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Apple",
      });
      const unpriced = repo.insertInstrument({
        class: "equity",
        symbol: "NOQUOTE",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "No Quote Corp",
      });
      const acctFreshRep = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "rep-fresh" },
        label: "Fresh Reported",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const acctStaleRep = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "rep-stale" },
        label: "Stale Reported",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const acctOldCarry = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "old-carry" },
        label: "Old Carried Forward",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });

      const aAapl = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "AAPL" });
      const aNoQuote = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "NOQUOTE" });
      repo.insertAliasBinding({
        aliasId: aAapl.id,
        recordedAt: inst("2026-03-01T00:01:00.000Z"),
        instrumentId: aapl.id,
        by: { kind: "connector", connectorId: 1 },
      });
      repo.insertAliasBinding({
        aliasId: aNoQuote.id,
        recordedAt: inst("2026-03-01T00:01:00.000Z"),
        instrumentId: unpriced.id,
        by: { kind: "connector", connectorId: 1 },
      });

      // Market close on Tue 2026-03-10 (20:00Z = 16:00 EDT) is 210 USD
      repo.insertPricePoint({
        instrumentId: aapl.id,
        asOf: inst("2026-03-10T20:00:00.000Z"),
        connectorId: 9,
        recordedAt: inst("2026-03-10T20:05:00.000Z"),
        price: { amount: dec("210"), currency: ccy("USD") },
      });
      // Failed price_fetch for NOQUOTE before cutoff (should emit) and one after cutoff (must NOT emit)
      const pfBefore = repo.insertPriceFetch({
        connectorId: 9,
        at: inst("2026-03-10T21:00:00.000Z"),
        recordedAt: inst("2026-03-10T21:00:05.000Z"),
        outcome: { status: "failed", error: { code: "not-found", message: "symbol missing" }, wanted: [unpriced.id] },
      });
      repo.insertPriceFetch({
        connectorId: 9,
        at: inst("2026-03-10T23:59:00.000Z"),
        recordedAt: inst("2026-03-10T23:59:05.000Z"),
        outcome: { status: "failed", error: { code: "timeout", message: "future fail" }, wanted: [aapl.id] },
      });

      // acctOldCarry: 48h old ok capture (slot 2026-03-08) + today failed capture -> must emit BOTH source-failed AND capture-old!
      const runMar08 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-08",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-03-08T22:00:00.000Z"),
        endedAt: inst("2026-03-08T22:00:05.000Z"),
      });
      const oldOk = repo.insertCapture({
        accountId: acctOldCarry.id,
        asOf: inst("2026-03-08T22:00:03.000Z"),
        recordedAt: inst("2026-03-08T22:00:03.000Z"),
        slot: "2026-03-08",
        sourceAsOf: inst("2026-03-06T21:00:00.000Z"),
        origin: { kind: "run", runId: runMar08.id },
        outcome: { status: "ok", lines: [{ aliasId: aAapl.id, bucket: "main", qty: dec("1") }] },
      });

      const runMar10 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-10",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-03-10T22:00:00.000Z"),
        endedAt: inst("2026-03-10T22:00:10.000Z"),
      });
      // Fresh sourceAsOf (2026-03-10T20:00:00Z = today's close): reportedPrice 212 must be used!
      repo.insertCapture({
        accountId: acctFreshRep.id,
        asOf: inst("2026-03-10T22:00:03.000Z"),
        recordedAt: inst("2026-03-10T22:00:03.000Z"),
        slot: "2026-03-10",
        sourceAsOf: inst("2026-03-10T20:00:00.000Z"),
        origin: { kind: "run", runId: runMar10.id },
        outcome: {
          status: "ok",
          lines: [
            { aliasId: aAapl.id, bucket: "main", qty: dec("2"), reportedPrice: { amount: dec("212"), currency: ccy("USD") } },
            { aliasId: aNoQuote.id, bucket: "main", qty: dec("3") },
          ],
        },
      });
      // Non-null STALE sourceAsOf (Fri Mar 6 close = >1 trading session prior to Tue Mar 10 close): must emit source-old & fall back to market 210!
      repo.insertCapture({
        accountId: acctStaleRep.id,
        asOf: inst("2026-03-10T22:00:04.000Z"),
        recordedAt: inst("2026-03-10T22:00:04.000Z"),
        slot: "2026-03-10",
        sourceAsOf: inst("2026-03-06T21:00:00.000Z"),
        origin: { kind: "run", runId: runMar10.id },
        outcome: {
          status: "ok",
          lines: [
            { aliasId: aAapl.id, bucket: "main", qty: dec("2"), reportedValue: { amount: dec("999"), currency: ccy("USD") } },
          ],
        },
      });
      // Failed capture on Mar 10 for acctOldCarry
      repo.insertCapture({
        accountId: acctOldCarry.id,
        asOf: inst("2026-03-10T22:00:05.000Z"),
        recordedAt: inst("2026-03-10T22:00:05.000Z"),
        slot: "2026-03-10",
        origin: { kind: "run", runId: runMar10.id },
        outcome: { status: "failed", error: { code: "timeout", message: "broker down" } },
      });

      // Omit `slot`: defaults to day mode with slot derived from cutoff in America/New_York -> "2026-03-10"
      const view = holdingsAt(writer.db, {
        cutoff: inst("2026-03-10T22:00:00.000Z"),
        knownAt: null,
        policy: defaultPolicy({ dayTz: "America/New_York" }),
      });

      expect(view.key.slot).toBe("2026-03-10");
      expect(view.key.mode).toBe("day");

      const freshPos = view.positions.find((p) => p.accountId === acctFreshRep.id && p.instrumentId === aapl.id);
      expect(freshPos?.valuationSource).toBe("reported");
      expect(freshPos?.usd).toBe("424"); // 2 * 212 reported

      const staleRepPos = view.positions.find((p) => p.accountId === acctStaleRep.id && p.instrumentId === aapl.id);
      expect(staleRepPos?.valuationSource).toBe("market");
      expect(staleRepPos?.usd).toBe("420"); // 2 * 210 market fallback
      expect(view.gaps).toContainEqual(
        expect.objectContaining({
          kind: "source-old",
          accountId: acctStaleRep.id,
          sourceAsOf: "2026-03-06T21:00:00.000Z",
        }),
      );

      // NOQUOTE missing-price + price-fetch-failed (and future AAPL price_fetch NOT emitted)
      expect(view.gaps).toContainEqual(expect.objectContaining({ kind: "missing-price", instrumentId: unpriced.id }));
      expect(view.gaps.filter((g) => g.kind === "price-fetch-failed")).toEqual([
        expect.objectContaining({ kind: "price-fetch-failed", instrumentId: unpriced.id, priceFetchId: pfBefore.id }),
      ]);

      // Carried-forward 48h old ok capture emits capture-old referencing oldOk.id
      expect(view.gaps).toContainEqual(
        expect.objectContaining({ kind: "capture-old", accountId: acctOldCarry.id, captureId: oldOk.id }),
      );
      expect(view.total.usd).toBe("1054"); // 424 + 420 + 210
      expect(view.incomplete).toBe(true);
    } finally {
      writer.close();
    }
  });

  it("enforces exact BigInt rational corporate actions, market-tz alignment, economic dedup, price/reported alignment, and suspected-CA ratio verification (§8-O)", async () => {
    const { writer } = await createTestLedger();
    try {
      const { repo } = writer;
      const usEq = repo.insertInstrument({
        class: "equity",
        symbol: "SPLIT",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Split Corp",
      });
      const tinyEq = repo.insertInstrument({
        class: "equity",
        symbol: "TINY",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Tiny Precision Corp",
      });
      const jumpEq = repo.insertInstrument({
        class: "equity",
        symbol: "JMP",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Jump Corp",
      });

      const acct = repo.insertAccount({
        source: { kind: "manual" },
        label: "US Split Manual Acct",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const aSplit = repo.insertAlias({ scope: { kind: "account", ref: String(acct.id) }, rawKey: "SPLIT", rawName: "Split" });
      const aTiny = repo.insertAlias({ scope: { kind: "account", ref: String(acct.id) }, rawKey: "TINY", rawName: "Tiny" });
      const aJump = repo.insertAlias({ scope: { kind: "account", ref: String(acct.id) }, rawKey: "JMP", rawName: "Jump" });
      for (const [aliasId, instrumentId] of [
        [aSplit.id, usEq.id],
        [aTiny.id, tinyEq.id],
        [aJump.id, jumpEq.id],
      ] as const) {
        repo.insertAliasBinding({
          aliasId,
          recordedAt: inst("2026-03-01T00:00:00.000Z"),
          instrumentId,
          by: { kind: "user" },
        });
      }

      // Manual screenshot capture on US market date 2026-03-09 (2026-03-09T21:00Z = 17:00 EDT = 2026-03-10 05:00 Asia/Shanghai!)
      // Decoupling test: even with policy.dayTz = "Asia/Shanghai" where capture is already Mar 10 local date,
      // US market date is Mar 9, so a 2026-03-10 split MUST apply!
      repo.insertCapture({
        accountId: acct.id,
        asOf: inst("2026-03-09T21:00:00.000Z"),
        recordedAt: inst("2026-03-09T21:00:00.000Z"),
        origin: { kind: "import", draftId: "split-manual-1" },
        outcome: {
          status: "ok",
          lines: [
            { aliasId: aSplit.id, bucket: "main", qty: dec("10") },
            { aliasId: aTiny.id, bucket: "main", qty: dec("1") },
            { aliasId: aJump.id, bucket: "main", qty: dec("5") },
          ],
        },
      });

      // Economic event dedup on SPLIT 2026-03-10: two connectors report same date with different kinds (split 10:1 vs stock-dividend 2:1)
      // Must NOT multiply to 20:1! Connector 20 has higher capability rank -> picks 10:1 ONLY.
      repo.insertCorporateAction({
        instrumentId: usEq.id,
        effectiveDate: "2026-03-10",
        recordedAt: inst("2026-03-10T01:00:00.000Z"),
        kind: "split",
        ratioNum: dec("10"),
        ratioDen: dec("1"),
        connectorId: 20,
      });
      repo.insertCorporateAction({
        instrumentId: usEq.id,
        effectiveDate: "2026-03-10",
        recordedAt: inst("2026-03-10T02:00:00.000Z"),
        kind: "stock-dividend",
        ratioNum: dec("2"),
        ratioDen: dec("1"),
        connectorId: 10,
      });

      // Pre-split market price from 2026-03-09 ($100) — must NOT multiply post-split 100 shares * $100 = $10,000!
      // Instead must value as $1,000 and mark priceRebasedForCorporateAction: true.
      repo.insertPricePoint({
        instrumentId: usEq.id,
        asOf: inst("2026-03-09T20:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-03-09T20:05:00.000Z"),
        price: { amount: dec("100"), currency: ccy("USD") },
      });

      // Exact BigInt rational test on TINY: 1 * (1/3) * 3 === 1 (exact!) + tiny terminating decimal 10^-19 never truncated to 0
      repo.insertCorporateAction({
        instrumentId: tinyEq.id,
        effectiveDate: "2026-03-10",
        recordedAt: inst("2026-03-10T01:00:00.000Z"),
        kind: "reverse-split",
        ratioNum: dec("1"),
        ratioDen: dec("3"),
        connectorId: 20,
      });
      repo.insertCorporateAction({
        instrumentId: tinyEq.id,
        effectiveDate: "2026-03-11",
        recordedAt: inst("2026-03-11T01:00:00.000Z"),
        kind: "split",
        ratioNum: dec("3"),
        ratioDen: dec("1"),
        connectorId: 20,
      });
      repo.insertPricePoint({
        instrumentId: tinyEq.id,
        asOf: inst("2026-03-11T20:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-03-11T20:05:00.000Z"),
        price: { amount: dec("0.0000000000000000001"), currency: ccy("USD") }, // 10^-19
      });

      // Suspected CA ratio mismatch on JMP: price jumps 100 -> 10 (10:1), but only a 2:1 corporate_action exists -> STILL emits suspected-corporate-action!
      repo.insertPricePoint({
        instrumentId: jumpEq.id,
        asOf: inst("2026-03-09T20:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-03-09T20:05:00.000Z"),
        price: { amount: dec("100"), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: jumpEq.id,
        asOf: inst("2026-03-10T20:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-03-10T20:05:00.000Z"),
        price: { amount: dec("10"), currency: ccy("USD") },
      });
      repo.insertCorporateAction({
        instrumentId: jumpEq.id,
        effectiveDate: "2026-03-10",
        recordedAt: inst("2026-03-10T01:00:00.000Z"),
        kind: "split",
        ratioNum: dec("2"),
        ratioDen: dec("1"),
        connectorId: 20,
      });

      // View on 2026-03-11 (using Asia/Shanghai dayTz to prove US market timezone decoupling)
      const view = holdingsAt(writer.db, {
        cutoff: inst("2026-03-11T21:00:00.000Z"),
        knownAt: null,
        mode: "now",
        policy: defaultPolicy({
          dayTz: "Asia/Shanghai",
          connectorCapabilityRank: { 20: 1, 10: 5 },
        }),
      });

      const splitPos = view.positions.find((p) => p.instrumentId === usEq.id);
      expect(splitPos?.qty).toBe("100"); // 10 * 10 (NOT 10 * 20!)
      expect(splitPos?.usd).toBe("1000"); // aligned to pre-split price date (10 * $100), NOT 100 * $100 = $10,000!
      expect(splitPos?.priceRebasedForCorporateAction).toBe(true);

      const tinyPos = view.positions.find((p) => p.instrumentId === tinyEq.id);
      expect(tinyPos?.qty).toBe("1"); // 1 * (1/3) * 3 === 1 EXACT
      expect(tinyPos?.usd).toBe("0.0000000000000000001"); // 10^-19 preserved exactly, never truncated to 0

      // JMP 100 -> 10 with only 2:1 CA MUST still emit suspected-corporate-action!
      expect(view.gaps).toContainEqual(
        expect.objectContaining({
          kind: "suspected-corporate-action",
          instrumentId: jumpEq.id,
          suspectedRatio: [10, 1],
        }),
      );

      // Same-day reportedValue (direct, never multiplied by split) & reportedPrice (rawQty * reportedPrice, never post-split qty * pre-split price)
      const acctRep = repo.insertAccount({
        source: { kind: "manual" },
        label: "US Rep Split Manual",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      // Capture at 2026-03-11 with a 2026-03-11 split effective on a separate stock
      const repValStock = repo.insertInstrument({
        class: "equity",
        symbol: "RVAL",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "RepVal Corp",
      });
      const repPriceStock = repo.insertInstrument({
        class: "equity",
        symbol: "RPRC",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "RepPrice Corp",
      });
      const aRVal = repo.insertAlias({ scope: { kind: "account", ref: String(acctRep.id) }, rawKey: "RVAL", rawName: "RVal" });
      const aRPrc = repo.insertAlias({ scope: { kind: "account", ref: String(acctRep.id) }, rawKey: "RPRC", rawName: "RPrc" });
      repo.insertAliasBinding({
        aliasId: aRVal.id,
        recordedAt: inst("2026-03-01T00:00:00.000Z"),
        instrumentId: repValStock.id,
        by: { kind: "user" },
      });
      repo.insertAliasBinding({
        aliasId: aRPrc.id,
        recordedAt: inst("2026-03-01T00:00:00.000Z"),
        instrumentId: repPriceStock.id,
        by: { kind: "user" },
      });
      // Manual screenshot at 2026-03-11T01:00Z (Mar 10 in US NY, Mar 11 in UTC!) evaluated at 2026-03-11T18:00Z (Mar 11 in US NY and Mar 11 in UTC!)
      // -> same day in dayTz="UTC" (so reportedValue/reportedPrice eligible) AND US market date advanced Mar 10 -> Mar 11 (so 2026-03-11 4:1 split applies to qty!)
      repo.insertCorporateAction({
        instrumentId: repValStock.id,
        effectiveDate: "2026-03-11",
        recordedAt: inst("2026-03-11T02:00:00.000Z"),
        kind: "split",
        ratioNum: dec("4"),
        ratioDen: dec("1"),
        connectorId: 20,
      });
      repo.insertCorporateAction({
        instrumentId: repPriceStock.id,
        effectiveDate: "2026-03-11",
        recordedAt: inst("2026-03-11T02:00:00.000Z"),
        kind: "split",
        ratioNum: dec("4"),
        ratioDen: dec("1"),
        connectorId: 20,
      });
      repo.insertCapture({
        accountId: acctRep.id,
        asOf: inst("2026-03-11T01:00:00.000Z"), // US market date: 2026-03-10; UTC dayTz date: 2026-03-11
        recordedAt: inst("2026-03-11T01:00:00.000Z"),
        sourceAsOf: inst("2026-03-10T20:00:00.000Z"),
        origin: { kind: "import", draftId: "rep-split-manual" },
        outcome: {
          status: "ok",
          lines: [
            {
              aliasId: aRVal.id,
              bucket: "main",
              qty: dec("10"),
              reportedValue: { amount: dec("500"), currency: ccy("USD") },
            },
            {
              aliasId: aRPrc.id,
              bucket: "main",
              qty: dec("10"),
              reportedPrice: { amount: dec("50"), currency: ccy("USD") },
            },
          ],
        },
      });
      const repView = holdingsAt(writer.db, {
        cutoff: inst("2026-03-11T18:00:00.000Z"), // US market date: 2026-03-11; UTC dayTz date: 2026-03-11
        knownAt: null,
        mode: "day",
        slot: "2026-03-11",
        policy: defaultPolicy({ dayTz: "UTC" }),
      });
      const rValPos = repView.positions.find((p) => p.instrumentId === repValStock.id);
      const rPrcPos = repView.positions.find((p) => p.instrumentId === repPriceStock.id);
      expect(rValPos?.qty).toBe("40"); // 4:1 split applied to displayed qty
      expect(rValPos?.usd).toBe("500"); // reportedValue direct, NOT 4 * 500
      expect(rPrcPos?.qty).toBe("40"); // 4:1 split applied to displayed qty
      expect(rPrcPos?.usd).toBe("500"); // rawQty (10) * reportedPrice (50), NOT 40 * 50 = 2000!
    } finally {
      writer.close();
    }
  });

  it("folds supersedes chains AFTER cutoff filtering (unslotted, multi-hop, failed & partial heads)", async () => {
    const { writer } = await createTestLedger();
    try {
      const { repo } = writer;
      const aapl = repo.insertInstrument({
        class: "equity",
        symbol: "AAPL",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Apple Inc.",
      });
      repo.insertPricePoint({
        instrumentId: aapl.id,
        asOf: inst("2026-03-10T20:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-03-10T20:05:00.000Z"),
        price: { amount: dec("100"), currency: ccy("USD") },
      });
      const acct = repo.insertAccount({
        source: { kind: "manual" },
        label: "Manual Supersedes",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const alias = repo.insertAlias({ scope: { kind: "account", ref: String(acct.id) }, rawKey: "AAPL", rawName: "Apple" });
      repo.insertAliasBinding({
        aliasId: alias.id,
        recordedAt: inst("2026-03-01T00:00:00.000Z"),
        instrumentId: aapl.id,
        by: { kind: "user" },
      });

      // Multi-hop unslotted chain:
      // C1 (asOf Mar 10, qty 10) <- C2 (asOf Mar 10, qty 12, partial) <- C3 (asOf Mar 12 > cutoff!, qty 99)
      const c1 = repo.insertCapture({
        accountId: acct.id,
        asOf: inst("2026-03-10T10:00:00.000Z"),
        recordedAt: inst("2026-03-10T10:00:00.000Z"),
        origin: { kind: "import", draftId: "d1" },
        outcome: { status: "ok", lines: [{ aliasId: alias.id, bucket: "main", qty: dec("10") }] },
      });
      const c2 = repo.insertCapture({
        accountId: acct.id,
        asOf: inst("2026-03-10T12:00:00.000Z"),
        recordedAt: inst("2026-03-10T12:00:00.000Z"),
        origin: { kind: "correction", supersedes: c1.id },
        outcome: {
          status: "partial",
          lines: [{ aliasId: alias.id, bucket: "main", qty: dec("12") }],
          missing: [{ bucket: "earn", error: { code: "err", message: "missing earn" } }],
        },
      });
      // C3 has asOf = Mar 12 (> Mar 10 cutoff): MUST NOT collapse C2 out of the Mar 10 view!
      repo.insertCapture({
        accountId: acct.id,
        asOf: inst("2026-03-12T10:00:00.000Z"),
        recordedAt: inst("2026-03-12T10:00:00.000Z"),
        origin: { kind: "correction", supersedes: c2.id },
        outcome: { status: "ok", lines: [{ aliasId: alias.id, bucket: "main", qty: dec("99") }] },
      });

      const viewMar10 = holdingsAt(writer.db, {
        cutoff: inst("2026-03-10T23:00:00.000Z"),
        knownAt: null,
        mode: "now",
        policy: defaultPolicy(),
      });
      expect(viewMar10.accounts[0]?.captureId).toBe(c2.id);
      expect(viewMar10.total.usd).toBe("1200"); // C2 qty 12 * 100, NOT $0 + never-captured!
      expect(viewMar10.gaps.some((g) => g.kind === "never-captured")).toBe(false);

      // Failed chain head: C4 (asOf Mar 10) <- C5 (asOf Mar 13, failed) -> at Mar 10 C4 is still visible!
      const acct2 = repo.insertAccount({
        source: { kind: "manual" },
        label: "Manual Failed Head",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const alias2 = repo.insertAlias({ scope: { kind: "account", ref: String(acct2.id) }, rawKey: "AAPL", rawName: "Apple" });
      repo.insertAliasBinding({
        aliasId: alias2.id,
        recordedAt: inst("2026-03-01T00:00:00.000Z"),
        instrumentId: aapl.id,
        by: { kind: "user" },
      });
      const c4 = repo.insertCapture({
        accountId: acct2.id,
        asOf: inst("2026-03-10T10:00:00.000Z"),
        recordedAt: inst("2026-03-10T10:00:00.000Z"),
        origin: { kind: "import", draftId: "d4" },
        outcome: { status: "ok", lines: [{ aliasId: alias2.id, bucket: "main", qty: dec("5") }] },
      });
      repo.insertCapture({
        accountId: acct2.id,
        asOf: inst("2026-03-13T10:00:00.000Z"),
        recordedAt: inst("2026-03-13T10:00:00.000Z"),
        origin: { kind: "correction", supersedes: c4.id },
        outcome: { status: "failed", error: { code: "bad", message: "corrupted import" } },
      });
      const viewBoth = holdingsAt(writer.db, {
        cutoff: inst("2026-03-10T23:00:00.000Z"),
        knownAt: null,
        mode: "now",
        policy: defaultPolicy(),
      });
      const a2 = viewBoth.accounts.find((a) => a.accountId === acct2.id);
      expect(a2?.captureId).toBe(c4.id);
      expect(a2?.usd).toBe("500");
    } finally {
      writer.close();
    }
  });

  it("handles §8-C same-slot retries (ok->failed, partial->partial->failed) and emits missed-slot when no run exists for slot D", async () => {
    const { writer } = await createTestLedger();
    try {
      const { repo } = writer;
      const btc = repo.insertInstrument({
        class: "crypto",
        symbol: "BTC",
        venue: "BINANCE",
        market: "CRYPTO",
        currency: ccy("USD"),
        name: "Bitcoin",
      });
      const eth = repo.insertInstrument({
        class: "crypto",
        symbol: "ETH",
        venue: "BINANCE",
        market: "CRYPTO",
        currency: ccy("USD"),
        name: "Ethereum",
      });
      repo.insertPricePoint({
        instrumentId: btc.id,
        asOf: inst("2026-03-10T10:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-03-10T10:00:00.000Z"),
        price: { amount: dec("50000"), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: eth.id,
        asOf: inst("2026-03-10T10:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-03-10T10:00:00.000Z"),
        price: { amount: dec("3000"), currency: ccy("USD") },
      });

      const aBtc = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "BTC", rawName: "BTC" });
      const aEth = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "ETH", rawName: "ETH" });
      repo.insertAliasBinding({
        aliasId: aBtc.id,
        recordedAt: inst("2026-03-01T00:00:00.000Z"),
        instrumentId: btc.id,
        by: { kind: "user" },
      });
      repo.insertAliasBinding({
        aliasId: aEth.id,
        recordedAt: inst("2026-03-01T00:00:00.000Z"),
        instrumentId: eth.id,
        by: { kind: "user" },
      });

      const acctOkThenFail = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "ok-fail" },
        label: "OK Then Fail",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const acctPartialChain = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "partial-chain" },
        label: "Partial Chain",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });

      // D-1 baseline (qty 1 BTC)
      const rD1 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-09",
        triggerKind: "scheduled",
        state: "running",
        startedAt: inst("2026-03-09T08:00:00.000Z"),
      });
      repo.finishRun({ id: rD1.id, state: "succeeded", endedAt: inst("2026-03-09T08:01:00.000Z") });
      repo.insertCapture({
        accountId: acctOkThenFail.id,
        asOf: inst("2026-03-09T08:00:30.000Z"),
        recordedAt: inst("2026-03-09T08:00:30.000Z"),
        slot: "2026-03-09",
        sourceAsOf: inst("2026-03-09T08:00:00.000Z"),
        origin: { kind: "run", runId: rD1.id },
        outcome: { status: "ok", lines: [{ aliasId: aBtc.id, bucket: "spot", qty: dec("1") }] },
      });

      // Slot D (2026-03-10): 3 retry attempts
      const rD_1 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-10",
        attempt: 1,
        triggerKind: "scheduled",
        state: "running",
        startedAt: inst("2026-03-10T08:00:00.000Z"),
      });
      repo.finishRun({ id: rD_1.id, state: "succeeded", endedAt: inst("2026-03-10T08:01:00.000Z") });
      const rD_2 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-10",
        attempt: 2,
        triggerKind: "scheduled",
        state: "running",
        startedAt: inst("2026-03-10T09:00:00.000Z"),
      });
      repo.finishRun({ id: rD_2.id, state: "succeeded", endedAt: inst("2026-03-10T09:01:00.000Z") });
      const rD_3 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-10",
        attempt: 3,
        triggerKind: "scheduled",
        state: "running",
        startedAt: inst("2026-03-10T10:00:00.000Z"),
      });
      repo.finishRun({
        id: rD_3.id,
        state: "failed",
        endedAt: inst("2026-03-10T10:01:00.000Z"),
        error: { code: "e", message: "fail" },
      });

      // acctOkThenFail: attempt 1 ok (2 BTC = $100,000), attempt 3 failed -> MUST keep attempt 1's 2 BTC (NOT roll back to D-1's 1 BTC!) AND emit source-failed
      const capD_ok = repo.insertCapture({
        accountId: acctOkThenFail.id,
        asOf: inst("2026-03-10T08:00:30.000Z"),
        recordedAt: inst("2026-03-10T08:00:30.000Z"),
        slot: "2026-03-10",
        sourceAsOf: inst("2026-03-10T08:00:00.000Z"),
        origin: { kind: "run", runId: rD_1.id },
        outcome: { status: "ok", lines: [{ aliasId: aBtc.id, bucket: "spot", qty: dec("2") }] },
      });
      const capD_fail = repo.insertCapture({
        accountId: acctOkThenFail.id,
        asOf: inst("2026-03-10T10:00:30.000Z"),
        recordedAt: inst("2026-03-10T10:00:30.000Z"),
        slot: "2026-03-10",
        origin: { kind: "run", runId: rD_3.id },
        outcome: { status: "failed", error: { code: "503", message: "retry failed" } },
      });

      // acctPartialChain: attempt 1 partial(has spot 1 BTC, missing earn), attempt 2 partial(has earn 10 ETH, missing spot), attempt 3 failed
      // -> MUST merge attempt 2 (earn) + attempt 1 (spot) within slot D!
      const capP1 = repo.insertCapture({
        accountId: acctPartialChain.id,
        asOf: inst("2026-03-10T08:00:30.000Z"),
        recordedAt: inst("2026-03-10T08:00:30.000Z"),
        slot: "2026-03-10",
        sourceAsOf: inst("2026-03-10T08:00:00.000Z"),
        origin: { kind: "run", runId: rD_1.id },
        outcome: {
          status: "partial",
          lines: [{ aliasId: aBtc.id, bucket: "spot", qty: dec("1") }],
          missing: [{ bucket: "earn", error: { code: "e1", message: "earn timeout" } }],
        },
      });
      repo.insertCapture({
        accountId: acctPartialChain.id,
        asOf: inst("2026-03-10T09:00:30.000Z"),
        recordedAt: inst("2026-03-10T09:00:30.000Z"),
        slot: "2026-03-10",
        sourceAsOf: inst("2026-03-10T09:00:00.000Z"),
        origin: { kind: "run", runId: rD_2.id },
        outcome: {
          status: "partial",
          lines: [{ aliasId: aEth.id, bucket: "earn", qty: dec("10") }],
          missing: [{ bucket: "spot", error: { code: "e2", message: "spot timeout" } }],
        },
      });
      repo.insertCapture({
        accountId: acctPartialChain.id,
        asOf: inst("2026-03-10T10:00:30.000Z"),
        recordedAt: inst("2026-03-10T10:00:30.000Z"),
        slot: "2026-03-10",
        origin: { kind: "run", runId: rD_3.id },
        outcome: { status: "failed", error: { code: "503", message: "all down" } },
      });

      const viewD = holdingsAt(writer.db, {
        cutoff: inst("2026-03-10T12:00:00.000Z"),
        knownAt: null,
        mode: "day",
        slot: "2026-03-10",
        policy: defaultPolicy(),
      });
      const aOkFail = viewD.accounts.find((a) => a.accountId === acctOkThenFail.id);
      expect(aOkFail?.captureId).toBe(capD_ok.id);
      expect(aOkFail?.usd).toBe("100000"); // 2 BTC from slot D attempt 1!
      expect(viewD.gaps).toContainEqual(
        expect.objectContaining({ kind: "source-failed", accountId: acctOkThenFail.id, captureId: capD_fail.id }),
      );

      const aPartial = viewD.accounts.find((a) => a.accountId === acctPartialChain.id);
      expect(aPartial?.usd).toBe("80000"); // 10 ETH ($30,000) + 1 BTC ($50,000 carried from capP1)
      expect(viewD.gaps).toContainEqual(
        expect.objectContaining({
          kind: "source-partial",
          accountId: acctPartialChain.id,
          bucket: "spot",
          carriedForwardCaptureId: capP1.id,
        }),
      );

      // Day 2026-03-11: machine was off all day -> ZERO runs for slot "2026-03-11" -> MUST emit missed-slot (reason: "no-run")!
      const viewNoRun = holdingsAt(writer.db, {
        cutoff: inst("2026-03-11T12:00:00.000Z"),
        knownAt: null,
        mode: "day",
        slot: "2026-03-11",
        policy: defaultPolicy(),
      });
      expect(viewNoRun.gaps).toContainEqual({
        kind: "missed-slot",
        accountId: acctOkThenFail.id,
        slot: "2026-03-11",
        runId: null,
        reason: "no-run",
      });
      expect(viewNoRun.incomplete).toBe(true);
    } finally {
      writer.close();
    }
  });

  it("handles partial unseen buckets, per-bucket capture-old, duplicate missing buckets, fresh-fail vs stale-fail, independent source-old, cash reportedValue, price-fetch-failed recovery, and FX anti-shadowing", async () => {
    const { writer } = await createTestLedger();
    try {
      const { repo } = writer;
      const btc = repo.insertInstrument({
        class: "crypto",
        symbol: "BTC",
        venue: "OKX",
        market: "CRYPTO",
        currency: ccy("USD"),
        name: "Bitcoin",
      });
      const hkdCash1 = repo.insertInstrument({
        class: "cash",
        symbol: "HKD",
        market: "HK",
        currency: ccy("HKD"),
        name: "HKD Primary",
      });
      // Second HKD cash instrument added later with NO price_point -> MUST NOT shadow hkdCash1!
      repo.insertInstrument({
        class: "cash",
        symbol: "HKD-ALT",
        market: "HK",
        currency: ccy("HKD"),
        name: "HKD Alt Unpriced",
      });
      repo.insertPricePoint({
        instrumentId: hkdCash1.id,
        asOf: inst("2026-03-10T08:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-03-10T08:00:00.000Z"),
        price: { amount: dec("0.128"), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: btc.id,
        asOf: inst("2026-03-10T08:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-03-10T08:00:00.000Z"),
        price: { amount: dec("50000"), currency: ccy("USD") },
      });

      const aBtc = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "BTC", rawName: "BTC" });
      const aHkd = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "HKD", rawName: "HKD" });
      repo.insertAliasBinding({
        aliasId: aBtc.id,
        recordedAt: inst("2026-02-01T00:00:00.000Z"),
        instrumentId: btc.id,
        by: { kind: "user" },
      });
      repo.insertAliasBinding({
        aliasId: aHkd.id,
        recordedAt: inst("2026-02-01T00:00:00.000Z"),
        instrumentId: hkdCash1.id,
        by: { kind: "user" },
      });

      // 1) Partial unseen bucket + 9-day-old carried-forward bucket + duplicate missing bucket
      const acctPartial = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "p-edge" },
        label: "Partial Edge",
        createdAt: inst("2026-02-01T00:00:00.000Z"),
      });
      const rOld = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-01",
        triggerKind: "scheduled",
        state: "running",
        startedAt: inst("2026-03-01T08:00:00.000Z"),
      });
      repo.finishRun({ id: rOld.id, state: "succeeded", endedAt: inst("2026-03-01T08:01:00.000Z") });
      // Historical ok capture ONLY has "spot" and "margin" — NEVER "earn"
      const capOld = repo.insertCapture({
        accountId: acctPartial.id,
        asOf: inst("2026-03-01T08:00:30.000Z"),
        recordedAt: inst("2026-03-01T08:00:30.000Z"),
        slot: "2026-03-01",
        sourceAsOf: inst("2026-03-01T08:00:00.000Z"),
        origin: { kind: "run", runId: rOld.id },
        outcome: {
          status: "ok",
          lines: [
            { aliasId: aBtc.id, bucket: "spot", qty: dec("1") },
            { aliasId: aBtc.id, bucket: "margin", qty: dec("0.5") },
          ],
        },
      });
      const rNow = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-10",
        triggerKind: "scheduled",
        state: "running",
        startedAt: inst("2026-03-10T08:00:00.000Z"),
      });
      repo.finishRun({ id: rNow.id, state: "succeeded", endedAt: inst("2026-03-10T08:01:00.000Z") });
      // Today's partial capture: fresh spot, missing "margin" (exists in 9-day-old capOld -> emits per-bucket capture-old!),
      // missing "earn" duplicated twice (NEVER seen in capOld -> carriedForwardCaptureId: null, deduped to 1 gap!)
      // Also sourceAsOf is omitted on a line with NO reportedPrice/reportedValue -> MUST STILL emit independent source-old!
      repo.insertCapture({
        accountId: acctPartial.id,
        asOf: inst("2026-03-10T08:00:30.000Z"),
        recordedAt: inst("2026-03-10T08:00:30.000Z"),
        slot: "2026-03-10",
        origin: { kind: "run", runId: rNow.id },
        outcome: {
          status: "partial",
          lines: [{ aliasId: aBtc.id, bucket: "spot", qty: dec("1") }],
          missing: [
            { bucket: "margin", error: { code: "m1", message: "margin err" } },
            { bucket: "earn", error: { code: "e1", message: "earn err 1" } },
            { bucket: "earn", error: { code: "e2", message: "earn err 2" } },
          ],
        },
      });

      // 2) Fresh failed attempt with no history -> source-failed ONLY (NO capture-old!)
      const acctFreshFail = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "fresh-fail" },
        label: "Fresh Fail",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      repo.insertCapture({
        accountId: acctFreshFail.id,
        asOf: inst("2026-03-10T08:00:30.000Z"),
        recordedAt: inst("2026-03-10T08:00:30.000Z"),
        slot: "2026-03-10",
        origin: { kind: "run", runId: rNow.id },
        outcome: { status: "failed", error: { code: "503", message: "just failed" } },
      });

      // 3) Cash same-day reportedValue preference (100 HKD reported as 13 USD with fresh sourceAsOf) + FX anti-shadowing
      const acctCashRep = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "cash-rep" },
        label: "Cash Reported",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      repo.insertCapture({
        accountId: acctCashRep.id,
        asOf: inst("2026-03-10T08:00:30.000Z"),
        recordedAt: inst("2026-03-10T08:00:30.000Z"),
        slot: "2026-03-10",
        sourceAsOf: inst("2026-03-10T08:00:00.000Z"),
        origin: { kind: "run", runId: rNow.id },
        outcome: {
          status: "ok",
          lines: [
            {
              aliasId: aHkd.id,
              bucket: "spot",
              qty: dec("100"),
              reportedValue: { amount: dec("13"), currency: ccy("USD") },
            },
            {
              aliasId: aHkd.id,
              bucket: "margin",
              qty: dec("100"), // no reportedValue -> uses anti-shadowed hkdCash1 FX (0.128 -> $12.8)
            },
          ],
        },
      });

      // 4) price-fetch-failed recovery by gotInstruments & price_point.recorded_at (even on reportedValue line!)
      const pfFailBtc = repo.insertPriceFetch({
        connectorId: 20,
        at: inst("2026-03-10T08:30:00.000Z"),
        recordedAt: inst("2026-03-10T08:30:00.000Z"),
        outcome: { status: "failed", error: { code: "429", message: "rate limit" }, wanted: [btc.id, hkdCash1.id] },
      });
      // Subsequent ok price_fetch recovers ONLY hkdCash1 (via gotInstruments) — MUST clear hkdCash1, MUST NOT clear btc!
      repo.insertPriceFetch({
        connectorId: 20,
        at: inst("2026-03-10T08:40:00.000Z"),
        recordedAt: inst("2026-03-10T08:40:00.000Z"),
        outcome: { status: "ok", got: 1, gotInstruments: [hkdCash1.id] },
      });

      const view = holdingsAt(writer.db, {
        cutoff: inst("2026-03-10T09:00:00.000Z"),
        knownAt: null,
        mode: "day",
        slot: "2026-03-10",
        policy: defaultPolicy({ display: ccy("HKD") }),
      });

      // Duplicate missing "earn" deduped to 1 gap with carriedForwardCaptureId: null (unseen bucket!)
      const earnGaps = view.gaps.filter((g) => g.kind === "source-partial" && g.bucket === "earn");
      expect(earnGaps).toHaveLength(1);
      expect(earnGaps[0]).toMatchObject({ carriedForwardCaptureId: null });

      // Carried-forward "margin" from 9-day-old capOld emits per-bucket capture-old!
      expect(view.gaps).toContainEqual(
        expect.objectContaining({ kind: "capture-old", accountId: acctPartial.id, captureId: capOld.id }),
      );

      // Independent source-old emitted even though acctPartial had NO reportedPrice/reportedValue
      expect(view.gaps).toContainEqual(
        expect.objectContaining({ kind: "source-old", accountId: acctPartial.id, sourceAsOf: null }),
      );

      // Fresh fail has source-failed, NOT capture-old
      expect(view.gaps.filter((g) => g.kind === "source-failed" && g.accountId === acctFreshFail.id)).toHaveLength(1);
      expect(view.gaps.filter((g) => g.kind === "capture-old" && g.accountId === acctFreshFail.id)).toHaveLength(0);

      // Cash same-day reportedValue ($13) vs FX fallback ($12.8) + display HKD identity (100 HKD exact without USD round-trip)
      const cashRepPos = view.positions.find((p) => p.accountId === acctCashRep.id && p.bucket === "spot");
      const cashFxPos = view.positions.find((p) => p.accountId === acctCashRep.id && p.bucket === "margin");
      expect(cashRepPos?.valuationSource).toBe("reported");
      expect(cashRepPos?.usd).toBe("13");
      expect(cashFxPos?.valuationSource).toBe("market");
      expect(cashFxPos?.usd).toBe("12.8");
      expect(cashFxPos?.display).toEqual({ amount: "100", currency: "HKD" });

      // price-fetch-failed cleared for hkdCash1 (in gotInstruments), still active for btc!
      expect(view.gaps.filter((g) => g.kind === "price-fetch-failed")).toEqual([
        expect.objectContaining({ kind: "price-fetch-failed", instrumentId: btc.id, priceFetchId: pfFailBtc.id }),
      ]);

      // Now write a price_point for btc with as_of OLDER than pfFailBtc.at, but recorded_at NEWER than pfFailBtc.at -> MUST clear!
      repo.insertPricePoint({
        instrumentId: btc.id,
        asOf: inst("2026-03-10T08:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-03-10T08:50:00.000Z"),
        price: { amount: dec("50100"), currency: ccy("USD") },
      });
      const viewCleared = holdingsAt(writer.db, {
        cutoff: inst("2026-03-10T09:00:00.000Z"),
        knownAt: null,
        mode: "day",
        slot: "2026-03-10",
        policy: defaultPolicy(),
      });
      expect(viewCleared.gaps.filter((g) => g.kind === "price-fetch-failed")).toEqual([]);
    } finally {
      writer.close();
    }
  });

  it("rejects all invalid viewKey / policy / resolveHiddenAccountsAt inputs with structured LedgerValidationError (never raw TypeError)", async () => {
    const { writer } = await createTestLedger();
    try {
      const expectLedgerValidation = (fn: () => unknown, expectedCode?: string, expectedField?: string) => {
        let caught: unknown;
        try {
          fn();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(LedgerValidationError);
        const err = caught as LedgerValidationError;
        expect(err.code).toBeTruthy();
        if (expectedCode) expect(err.code).toBe(expectedCode);
        if (expectedField) expect(err.field).toBe(expectedField);
      };

      expectLedgerValidation(() => holdingsAt(null as never, {} as never), "INVALID_DATABASE", "db");
      expectLedgerValidation(() => holdingsAt(writer.db, null as never), "INVALID_VIEW_KEY", "viewKey");
      expectLedgerValidation(
        () =>
          holdingsAt(writer.db, {
            cutoff: inst("2026-03-10T00:00:00.000Z"),
            knownAt: null,
            mode: "bogus" as never,
            policy: defaultPolicy(),
          }),
        "INVALID_MODE",
        "viewKey.mode",
      );
      expectLedgerValidation(
        () =>
          holdingsAt(writer.db, {
            cutoff: inst("2026-03-10T00:00:00.000Z"),
            knownAt: null,
            mode: "now",
            slot: "2026-03-10",
            policy: defaultPolicy(),
          }),
        "INVALID_SLOT",
        "viewKey.slot",
      );
      expectLedgerValidation(
        () =>
          holdingsAt(writer.db, {
            cutoff: inst("2026-03-10T00:00:00.000Z"),
            knownAt: null,
            policy: defaultPolicy({ dayTz: "Invalid/Zone" }),
          }),
        "INVALID_TIMEZONE",
        "viewKey.policy.dayTz",
      );
      expectLedgerValidation(
        () =>
          holdingsAt(writer.db, {
            cutoff: inst("2026-03-10T00:00:00.000Z"),
            knownAt: null,
            policy: defaultPolicy({ hidden: "not-an-array" as never }),
          }),
        "INVALID_HIDDEN",
        "viewKey.policy.hidden",
      );
      expectLedgerValidation(
        () =>
          holdingsAt(writer.db, {
            cutoff: inst("2026-03-10T00:00:00.000Z"),
            knownAt: null,
            policy: defaultPolicy({ hidden: [Number.MAX_SAFE_INTEGER + 1] as never }),
          }),
        "INVALID_HIDDEN",
        "viewKey.policy.hidden[0]",
      );
      expectLedgerValidation(
        () =>
          holdingsAt(writer.db, {
            cutoff: inst("2026-03-10T00:00:00.000Z"),
            knownAt: null,
            policy: defaultPolicy({ manualMaxAgeDays: -1 }),
          }),
        "INVALID_THRESHOLD",
        "viewKey.policy.manualMaxAgeDays",
      );
      expectLedgerValidation(
        () =>
          holdingsAt(writer.db, {
            cutoff: inst("2026-03-10T00:00:00.000Z"),
            knownAt: null,
            policy: defaultPolicy({ connectorCapabilityRank: { 10: Number.NaN } }),
          }),
        "INVALID_CONNECTOR_RANK",
        "viewKey.policy.connectorCapabilityRank.10",
      );
      expectLedgerValidation(() => resolveHiddenAccountsAt(writer.db, "not-an-instant" as never), "INVALID_INSTANT", "knownAt");
    } finally {
      writer.close();
    }
  });

  it("prevents partial backfill resurrection, preserves multi-kind same-connector actions & exact cross-account rational totals, rejects historical-backfill price-fetch recovery, and reports missing-account-capture", async () => {
    const { writer } = await createTestLedger();
    try {
      const { repo } = writer;

      // 1) Partial backfill must NEVER resurrect a liquidated bucket:
      //    ok(earn=100) -> ok(empty) -> partial(missing earn) => $0, NOT $100!
      const token = repo.insertInstrument({
        class: "crypto",
        symbol: "TKN",
        venue: "OKX",
        market: "CRYPTO",
        currency: ccy("USD"),
        name: "Token",
      });
      repo.insertPricePoint({
        instrumentId: token.id,
        asOf: inst("2026-06-15T10:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-06-15T10:00:00.000Z"),
        price: { amount: dec("1"), currency: ccy("USD") },
      });
      const acctLiq = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "liq-acct" },
        label: "Liquidated Earn",
        createdAt: inst("2026-06-01T00:00:00.000Z"),
      });
      const aTkn = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "TKN" });
      repo.insertAliasBinding({
        aliasId: aTkn.id,
        recordedAt: inst("2026-06-01T00:00:00.000Z"),
        instrumentId: token.id,
        by: { kind: "user" },
      });

      const run13 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-06-13",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-06-13T10:00:00.000Z"),
        endedAt: inst("2026-06-13T10:01:00.000Z"),
      });
      repo.insertCapture({
        accountId: acctLiq.id,
        asOf: inst("2026-06-13T10:00:30.000Z"),
        recordedAt: inst("2026-06-13T10:00:30.000Z"),
        slot: "2026-06-13",
        sourceAsOf: inst("2026-06-13T10:00:00.000Z"),
        origin: { kind: "run", runId: run13.id },
        outcome: { status: "ok", lines: [{ aliasId: aTkn.id, bucket: "earn", qty: dec("100") }] },
      });

      const run14 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-06-14",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-06-14T10:00:00.000Z"),
        endedAt: inst("2026-06-14T10:01:00.000Z"),
      });
      const capEmpty14 = repo.insertCapture({
        accountId: acctLiq.id,
        asOf: inst("2026-06-14T10:00:30.000Z"),
        recordedAt: inst("2026-06-14T10:00:30.000Z"),
        slot: "2026-06-14",
        sourceAsOf: inst("2026-06-14T10:00:00.000Z"),
        origin: { kind: "run", runId: run14.id },
        outcome: { status: "ok", lines: [] },
      });

      const run15 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-06-15",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-06-15T10:00:00.000Z"),
        endedAt: inst("2026-06-15T10:01:00.000Z"),
      });
      repo.insertCapture({
        accountId: acctLiq.id,
        asOf: inst("2026-06-15T10:00:30.000Z"),
        recordedAt: inst("2026-06-15T10:00:30.000Z"),
        slot: "2026-06-15",
        sourceAsOf: inst("2026-06-15T10:00:00.000Z"),
        origin: { kind: "run", runId: run15.id },
        outcome: {
          status: "partial",
          lines: [],
          missing: [{ bucket: "earn", error: { code: "timeout", message: "earn timeout" } }],
        },
      });

      // 2) Connector account with NO capture on slot 2026-06-15 despite run15 succeeded -> reason: "missing-account-capture"
      const acctSilent = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "silent-acct" },
        label: "Silent Connector",
        createdAt: inst("2026-06-01T00:00:00.000Z"),
      });

      // 3) Same-connector multi-kind actions on same date (2:1 split + 3:2 stock-dividend -> 3x => 100 -> 300)
      const combo = repo.insertInstrument({
        class: "equity",
        symbol: "COMBO",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Combo Corp",
      });
      repo.insertPricePoint({
        instrumentId: combo.id,
        asOf: inst("2026-06-15T20:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-06-15T20:01:00.000Z"),
        price: { amount: dec("10"), currency: ccy("USD") },
      });
      repo.insertCorporateAction({
        instrumentId: combo.id,
        effectiveDate: "2026-06-15",
        recordedAt: inst("2026-06-15T01:00:00.000Z"),
        kind: "split",
        ratioNum: dec("2"),
        ratioDen: dec("1"),
        connectorId: 20,
      });
      repo.insertCorporateAction({
        instrumentId: combo.id,
        effectiveDate: "2026-06-15",
        recordedAt: inst("2026-06-15T01:05:00.000Z"),
        kind: "stock-dividend",
        ratioNum: dec("3"),
        ratioDen: dec("2"),
        connectorId: 20,
      });
      const acctCombo = repo.insertAccount({
        source: { kind: "manual" },
        label: "Combo Manual",
        createdAt: inst("2026-06-01T00:00:00.000Z"),
      });
      const aCombo = repo.insertAlias({ scope: { kind: "account", ref: String(acctCombo.id) }, rawKey: "COMBO" });
      repo.insertAliasBinding({
        aliasId: aCombo.id,
        recordedAt: inst("2026-06-01T00:00:00.000Z"),
        instrumentId: combo.id,
        by: { kind: "user" },
      });
      repo.insertCapture({
        accountId: acctCombo.id,
        asOf: inst("2026-06-12T20:00:00.000Z"),
        recordedAt: inst("2026-06-12T20:00:00.000Z"),
        origin: { kind: "import", draftId: "combo-1" },
        outcome: { status: "ok", lines: [{ aliasId: aCombo.id, bucket: "main", qty: dec("100") }] },
      });

      // 4) Exact cross-account rational aggregation: 3 manual accounts x 1 share x 1:3 reverse-split @ $1 => exact qty="1", usd="1"
      const third = repo.insertInstrument({
        class: "equity",
        symbol: "THIRD",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Third Corp",
      });
      repo.insertPricePoint({
        instrumentId: third.id,
        asOf: inst("2026-06-15T20:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-06-15T20:01:00.000Z"),
        price: { amount: dec("1"), currency: ccy("USD") },
      });
      repo.insertCorporateAction({
        instrumentId: third.id,
        effectiveDate: "2026-06-15",
        recordedAt: inst("2026-06-15T01:00:00.000Z"),
        kind: "reverse-split",
        ratioNum: dec("1"),
        ratioDen: dec("3"),
        connectorId: 20,
      });
      for (const idx of [1, 2, 3]) {
        const a = repo.insertAccount({
          source: { kind: "manual" },
          label: `Third Acct ${idx}`,
          createdAt: inst("2026-06-01T00:00:00.000Z"),
        });
        const al = repo.insertAlias({ scope: { kind: "account", ref: String(a.id) }, rawKey: "THIRD" });
        repo.insertAliasBinding({
          aliasId: al.id,
          recordedAt: inst("2026-06-01T00:00:00.000Z"),
          instrumentId: third.id,
          by: { kind: "user" },
        });
        repo.insertCapture({
          accountId: a.id,
          asOf: inst("2026-06-12T20:00:00.000Z"),
          recordedAt: inst("2026-06-12T20:00:00.000Z"),
          origin: { kind: "import", draftId: `third-${idx}` },
          outcome: { status: "ok", lines: [{ aliasId: al.id, bucket: "main", qty: dec("1") }] },
        });
      }

      // 5) Historical backfill (Jun 10 quote recorded on Jun 15 22:00Z) must NOT clear Jun 15 21:00Z price-fetch-failed (latest quote is Jun 12)
      const backfill = repo.insertInstrument({
        class: "equity",
        symbol: "BKFL",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Backfill Corp",
      });
      repo.insertPricePoint({
        instrumentId: backfill.id,
        asOf: inst("2026-06-12T20:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-06-12T20:05:00.000Z"),
        price: { amount: dec("50"), currency: ccy("USD") },
      });
      const pfFailBkfl = repo.insertPriceFetch({
        connectorId: 20,
        at: inst("2026-06-15T21:00:00.000Z"),
        recordedAt: inst("2026-06-15T21:00:05.000Z"),
        outcome: { status: "failed", error: { code: "503", message: "quote down" }, wanted: [backfill.id] },
      });
      // Another connector backfills an older Jun 10 historical quote AFTER the Jun 15 failure AND logs ok(gotInstruments)
      repo.insertPricePoint({
        instrumentId: backfill.id,
        asOf: inst("2026-06-10T20:00:00.000Z"),
        connectorId: 10,
        recordedAt: inst("2026-06-15T22:00:00.000Z"),
        price: { amount: dec("48"), currency: ccy("USD") },
      });
      repo.insertPriceFetch({
        connectorId: 10,
        at: inst("2026-06-15T22:00:01.000Z"),
        recordedAt: inst("2026-06-15T22:00:02.000Z"),
        outcome: { status: "ok", got: 1, gotInstruments: [backfill.id] },
      });
      const acctBkfl = repo.insertAccount({
        source: { kind: "manual" },
        label: "Backfill Acct",
        createdAt: inst("2026-06-01T00:00:00.000Z"),
      });
      const aBkfl = repo.insertAlias({ scope: { kind: "account", ref: String(acctBkfl.id) }, rawKey: "BKFL" });
      repo.insertAliasBinding({
        aliasId: aBkfl.id,
        recordedAt: inst("2026-06-01T00:00:00.000Z"),
        instrumentId: backfill.id,
        by: { kind: "user" },
      });
      repo.insertCapture({
        accountId: acctBkfl.id,
        asOf: inst("2026-06-12T20:00:00.000Z"),
        recordedAt: inst("2026-06-12T20:00:00.000Z"),
        origin: { kind: "import", draftId: "bkfl-1" },
        outcome: { status: "ok", lines: [{ aliasId: aBkfl.id, bucket: "main", qty: dec("2") }] },
      });

      const view = holdingsAt(writer.db, {
        cutoff: inst("2026-06-15T23:00:00.000Z"),
        knownAt: null,
        mode: "day",
        slot: "2026-06-15",
        policy: defaultPolicy(),
      });

      // (1) Liquidated earn stays $0 and carries forward capEmpty14 (NOT run13's $100!)
      const liqSummary = view.accounts.find((a) => a.accountId === acctLiq.id);
      expect(liqSummary?.usd).toBe("0");
      expect(view.gaps).toContainEqual(
        expect.objectContaining({
          kind: "source-partial",
          accountId: acctLiq.id,
          bucket: "earn",
          carriedForwardCaptureId: capEmpty14.id,
        }),
      );

      // (2) Silent connector reports reason: "missing-account-capture" with run15.id (not "no-run")
      expect(view.gaps).toContainEqual({
        kind: "missed-slot",
        accountId: acctSilent.id,
        slot: "2026-06-15",
        runId: run15.id,
        reason: "missing-account-capture",
      });

      // (3) Same-connector 2:1 split + 3:2 stock-dividend multiplies to 300 shares ($3000)
      const comboHolding = view.holdings.find((h) => h.instrumentId === combo.id);
      expect(comboHolding?.qty).toBe("300");
      expect(comboHolding?.usd).toBe("3000");

      // (4) 3 accounts x 1 share x 1/3 reverse-split @ $1 sums to exact "1" share & exact "1" USD
      const thirdHolding = view.holdings.find((h) => h.instrumentId === third.id);
      expect(thirdHolding?.qty).toBe("1");
      expect(thirdHolding?.usd).toBe("1");
      // Total USD: $0 (liq) + $3000 (combo) + $1 (third) + $100 (bkfl 2 * $50) = exact "3101"
      expect(view.total.usd).toBe("3101");

      // (5) Jun 10 backfill (even with ok gotInstruments!) did NOT clear Jun 15 price-fetch-failed on backfill
      expect(view.gaps).toContainEqual(
        expect.objectContaining({
          kind: "price-fetch-failed",
          instrumentId: backfill.id,
          priceFetchId: pfFailBkfl.id,
        }),
      );

      // (6) Lower-rank connector writing a same-asOf (Jun 12) recovery quote AFTER the Jun 15 failure MUST clear price-fetch-failed!
      repo.insertPricePoint({
        instrumentId: backfill.id,
        asOf: inst("2026-06-12T20:00:00.000Z"),
        connectorId: 10,
        recordedAt: inst("2026-06-15T22:30:00.000Z"),
        price: { amount: dec("50.5"), currency: ccy("USD") },
      });
      const viewAfterLowRankRecovery = holdingsAt(writer.db, {
        cutoff: inst("2026-06-15T23:00:00.000Z"),
        knownAt: null,
        mode: "day",
        slot: "2026-06-15",
        policy: defaultPolicy({ connectorCapabilityRank: { 20: 1, 10: 5 } }),
      });
      expect(viewAfterLowRankRecovery.gaps.some((g) => g.kind === "price-fetch-failed" && g.instrumentId === backfill.id)).toBe(
        false,
      );

      // (7) Same-connector historical backfill AFTER an earlier ok(gotInstruments) recovery MUST NOT resurrect price-fetch-failed!
      const stickyOk = repo.insertInstrument({
        class: "equity",
        symbol: "STKY",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Sticky Recovery Corp",
      });
      repo.insertPricePoint({
        instrumentId: stickyOk.id,
        asOf: inst("2026-06-12T20:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-06-12T20:05:00.000Z"),
        price: { amount: dec("40"), currency: ccy("USD") },
      });
      repo.insertPriceFetch({
        connectorId: 20,
        at: inst("2026-06-15T21:00:00.000Z"),
        recordedAt: inst("2026-06-15T21:00:05.000Z"),
        outcome: { status: "failed", error: { code: "503", message: "down" }, wanted: [stickyOk.id] },
      });
      // Connector 20 recovers cleanly at 21:30 via ok(gotInstruments)
      repo.insertPriceFetch({
        connectorId: 20,
        at: inst("2026-06-15T21:30:00.000Z"),
        recordedAt: inst("2026-06-15T21:30:01.000Z"),
        outcome: { status: "ok", got: 1, gotInstruments: [stickyOk.id] },
      });
      const aSticky = repo.insertAlias({ scope: { kind: "account", ref: String(acctBkfl.id) }, rawKey: "STKY" });
      repo.insertAliasBinding({
        aliasId: aSticky.id,
        recordedAt: inst("2026-06-01T00:00:00.000Z"),
        instrumentId: stickyOk.id,
        by: { kind: "user" },
      });
      repo.insertCapture({
        accountId: acctBkfl.id,
        asOf: inst("2026-06-15T20:00:00.000Z"),
        recordedAt: inst("2026-06-15T20:00:00.000Z"),
        origin: { kind: "import", draftId: "stky-1" },
        outcome: {
          status: "ok",
          lines: [
            { aliasId: aBkfl.id, bucket: "main", qty: dec("2") },
            { aliasId: aSticky.id, bucket: "main", qty: dec("1") },
          ],
        },
      });
      const viewClearedSticky = holdingsAt(writer.db, {
        cutoff: inst("2026-06-15T23:00:00.000Z"),
        knownAt: null,
        mode: "day",
        slot: "2026-06-15",
        policy: defaultPolicy(),
      });
      expect(viewClearedSticky.gaps.some((g) => g.kind === "price-fetch-failed" && g.instrumentId === stickyOk.id)).toBe(false);

      // Same connector 20 later backfills an older Jun 10 historical quote at 22:00 (with another ok fetch) -> MUST stay cleared!
      repo.insertPricePoint({
        instrumentId: stickyOk.id,
        asOf: inst("2026-06-10T20:00:00.000Z"),
        connectorId: 20,
        recordedAt: inst("2026-06-15T22:00:00.000Z"),
        price: { amount: dec("38"), currency: ccy("USD") },
      });
      repo.insertPriceFetch({
        connectorId: 20,
        at: inst("2026-06-15T22:00:01.000Z"),
        recordedAt: inst("2026-06-15T22:00:02.000Z"),
        outcome: { status: "ok", got: 1, gotInstruments: [stickyOk.id] },
      });
      const viewAfterSameConnBackfill = holdingsAt(writer.db, {
        cutoff: inst("2026-06-15T23:00:00.000Z"),
        knownAt: null,
        mode: "day",
        slot: "2026-06-15",
        policy: defaultPolicy(),
      });
      expect(viewAfterSameConnBackfill.gaps.some((g) => g.kind === "price-fetch-failed" && g.instrumentId === stickyOk.id)).toBe(
        false,
      );
    } finally {
      writer.close();
    }
  });
});
