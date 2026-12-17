import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Currency, Decimal, Instant } from "@chaosland/kernel";
import { afterEach, describe, expect, it } from "vitest";
import {
  CalendarValidationError,
  holdingsAt,
  LedgerValidationError,
  openLedgerReader,
  openLedgerWriter,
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
        expect(histAcct?.incomplete).toBe(false);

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
      expect(view.incomplete).toBe(false);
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
        outcome: { status: "failed", error: { code: "rate-limited", message: "429" }, wanted: [cnStock.id] },
      });

      const goldenWeekView = holdingsAt(
        writer.db,
        {
          cutoff: inst("2026-10-05T04:00:00.000Z"),
          knownAt: null,
          mode: "day",
          slot: "2026-10-05",
          policy: defaultPolicy({ display: ccy("CNY"), dayTz: "Asia/Shanghai" }),
        },
        { connectorCapabilityRank: { 20: 1, 10: 5 } },
      );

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
      expect(goldenWeekView.incomplete).toBe(false);
      // Display in CNY = 2880 / 0.14
      expect(goldenWeekView.total.display?.currency).toBe("CNY");

      // After Oct 8 close (15:10 CST), Sep 30 price BECOMES stale
      const postHolidayView = holdingsAt(
        writer.db,
        {
          cutoff: inst("2026-10-08T07:10:00.000Z"),
          knownAt: null,
          mode: "day",
          slot: "2026-10-08",
          policy: defaultPolicy({ display: ccy("USD"), dayTz: "Asia/Shanghai" }),
        },
        { connectorCapabilityRank: { 20: 1, 10: 5 } },
      );
      expect(postHolidayView.gaps.filter((g) => g.kind === "stale-price").map((g) => g.instrumentId)).toEqual([
        cnStock.id,
        cnyCash.id,
      ]);

      // Display currency HKD with missing FX -> emits missing-fx and incomplete: true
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
        instrumentId: hkdCash.id,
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
        outcome: { status: "failed", error: { code: "not-found", message: "symbol missing" }, wanted: [unpriced.id] },
      });
      repo.insertPriceFetch({
        connectorId: 9,
        at: inst("2026-03-10T23:59:00.000Z"),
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
      // Non-null STALE sourceAsOf (Mon Mar 9 close when capture is after Tue Mar 10 close): must emit source-old & fall back to market 210!
      repo.insertCapture({
        accountId: acctStaleRep.id,
        asOf: inst("2026-03-10T22:00:04.000Z"),
        recordedAt: inst("2026-03-10T22:00:04.000Z"),
        slot: "2026-03-10",
        sourceAsOf: inst("2026-03-09T20:00:00.000Z"),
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
          sourceAsOf: "2026-03-09T20:00:00.000Z",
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

  it("rejects invalid viewKey configurations with explicit validation errors", async () => {
    const { writer } = await createTestLedger();
    try {
      expect(() =>
        holdingsAt(writer.db, {
          cutoff: inst("2026-03-10T00:00:00.000Z"),
          knownAt: null,
          mode: "now",
          slot: "2026-03-10",
          policy: defaultPolicy(),
        }),
      ).toThrow(LedgerValidationError);

      expect(() =>
        holdingsAt(writer.db, {
          cutoff: inst("2026-03-10T00:00:00.000Z"),
          knownAt: null,
          policy: defaultPolicy({ dayTz: "Invalid/Zone" }),
        }),
      ).toThrow(CalendarValidationError);
    } finally {
      writer.close();
    }
  });
});
