import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Currency, Decimal, Instant } from "@chaosland/kernel";
import { afterEach, describe, expect, it } from "vitest";
import {
  holdingsAt,
  openLedgerReader,
  openLedgerWriter,
  resolveHiddenAccountsAt,
  serializeHoldingsView,
  type ViewKey,
} from "../src/index.js";

const inst = (s: string) => s as Instant;
const dec = (s: string) => s as Decimal;
const ccy = (s: string) => s as Currency;

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("[V4] bitemporal byte-for-byte reproducibility under fixed ViewKey + ViewPolicy", () => {
  it("reproduces the exact byte-for-byte holdings snapshot after corrections, rebindings, new prices, splits, catch-up runs, and hidden flag flips", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chaosland-v4-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "ledger.db");
    const writer = await openLedgerWriter(dbPath);

    try {
      const { repo } = writer;
      const t0 = inst("2026-06-10T22:00:00.000Z"); // Report lock knownAt

      // Instruments: Ping An A-share, Ping An H-share, NVDA, CNY cash, HKD cash
      const pingAnA = repo.insertInstrument({
        class: "equity",
        symbol: "601318",
        venue: "XSHG",
        market: "CN",
        currency: ccy("CNY"),
        name: "Ping An A",
      });
      const pingAnH = repo.insertInstrument({
        class: "equity",
        symbol: "02318",
        venue: "XHKG",
        market: "HK",
        currency: ccy("HKD"),
        name: "Ping An H",
      });
      const nvda = repo.insertInstrument({
        class: "equity",
        symbol: "NVDA",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "NVIDIA",
      });
      const cnyCash = repo.insertInstrument({
        class: "cash",
        symbol: "CNY",
        market: "CN",
        currency: ccy("CNY"),
        name: "CNY",
      });
      const hkdCash = repo.insertInstrument({
        class: "cash",
        symbol: "HKD",
        market: "HK",
        currency: ccy("HKD"),
        name: "HKD",
      });

      // Accounts: 1) scheduled connector, 2) manual screenshot, 3) initially hidden connector, 4) account waiting for catch-up
      const acctBroker = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "b-1" },
        label: "Primary Broker",
        createdAt: inst("2026-06-01T00:00:00.000Z"),
      });
      const acctManual = repo.insertAccount({
        source: { kind: "manual" },
        label: "Manual Screenshot",
        createdAt: inst("2026-06-01T00:00:00.000Z"),
      });
      const acctHiddenAtT0 = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "b-hidden" },
        label: "Initially Hidden",
        createdAt: inst("2026-06-01T00:00:00.000Z"),
      });
      const acctLaterCatchUp = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "b-catchup" },
        label: "CatchUp Account",
        createdAt: inst("2026-06-01T00:00:00.000Z"),
      });

      // Hide acctHiddenAtT0 before T0
      repo.insertAccountFlag({
        accountId: acctHiddenAtT0.id,
        recordedAt: inst("2026-06-02T00:00:00.000Z"),
        hidden: true,
      });

      const aPingAn = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "PINGAN" });
      const aNvdaManual = repo.insertAlias({ scope: { kind: "account", ref: String(acctManual.id) }, rawKey: "NVDA" });
      const aHiddenNvda = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "NVDA" });

      // Initial connector binding: PINGAN -> Ping An A-share (will be rebound by user to H-share AFTER T0!)
      repo.insertAliasBinding({
        aliasId: aPingAn.id,
        recordedAt: inst("2026-06-01T01:00:00.000Z"),
        instrumentId: pingAnA.id,
        by: { kind: "connector", connectorId: 1 },
      });
      repo.insertAliasBinding({
        aliasId: aNvdaManual.id,
        recordedAt: inst("2026-06-01T01:00:00.000Z"),
        instrumentId: nvda.id,
        by: { kind: "user" },
      });
      repo.insertAliasBinding({
        aliasId: aHiddenNvda.id,
        recordedAt: inst("2026-06-01T01:00:00.000Z"),
        instrumentId: nvda.id,
        by: { kind: "connector", connectorId: 1 },
      });

      // Slot 2026-06-10 scheduled run before T0
      const runJun10 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-06-10",
        attempt: 1,
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-06-10T21:00:00.000Z"),
        endedAt: inst("2026-06-10T21:00:10.000Z"),
      });
      const brokerCap1 = repo.insertCapture({
        accountId: acctBroker.id,
        asOf: inst("2026-06-10T21:00:05.000Z"),
        recordedAt: inst("2026-06-10T21:00:05.000Z"),
        slot: "2026-06-10",
        sourceAsOf: inst("2026-06-10T20:00:00.000Z"),
        origin: { kind: "run", runId: runJun10.id },
        outcome: {
          status: "ok",
          lines: [{ aliasId: aPingAn.id, bucket: "main", qty: dec("100") }],
        },
      });
      repo.insertCapture({
        accountId: acctHiddenAtT0.id,
        asOf: inst("2026-06-10T21:00:06.000Z"),
        recordedAt: inst("2026-06-10T21:00:06.000Z"),
        slot: "2026-06-10",
        sourceAsOf: inst("2026-06-10T20:00:00.000Z"),
        origin: { kind: "run", runId: runJun10.id },
        outcome: {
          status: "ok",
          lines: [{ aliasId: aHiddenNvda.id, bucket: "main", qty: dec("50") }],
        },
      });

      // Manual screenshot before T0 (pre-split 10 shares of NVDA on 2026-06-09)
      repo.insertCapture({
        accountId: acctManual.id,
        asOf: inst("2026-06-09T20:00:00.000Z"),
        recordedAt: inst("2026-06-09T20:05:00.000Z"),
        sourceAsOf: inst("2026-06-09T20:00:00.000Z"),
        origin: { kind: "import", draftId: "draft-v4-1" },
        outcome: {
          status: "ok",
          lines: [{ aliasId: aNvdaManual.id, bucket: "main", qty: dec("10") }],
        },
      });

      // An in-flight run started before T0 that will finish as failed AFTER T0
      const inFlightRun = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-06-10",
        attempt: 2,
        triggerKind: "scheduled",
        state: "running",
        startedAt: inst("2026-06-10T21:55:00.000Z"),
      });

      // Prices recorded before T0
      repo.insertPricePoint({
        instrumentId: pingAnA.id,
        asOf: inst("2026-06-10T07:00:00.000Z"),
        connectorId: 9,
        recordedAt: inst("2026-06-10T07:05:00.000Z"),
        price: { amount: dec("50"), currency: ccy("CNY") },
      });
      repo.insertPricePoint({
        instrumentId: pingAnH.id,
        asOf: inst("2026-06-10T08:00:00.000Z"),
        connectorId: 9,
        recordedAt: inst("2026-06-10T08:05:00.000Z"),
        price: { amount: dec("45"), currency: ccy("HKD") },
      });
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
        instrumentId: cnyCash.id,
        asOf: inst("2026-06-10T07:00:00.000Z"),
        connectorId: 9,
        recordedAt: inst("2026-06-10T07:05:00.000Z"),
        price: { amount: dec("0.14"), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: hkdCash.id,
        asOf: inst("2026-06-10T08:00:00.000Z"),
        connectorId: 9,
        recordedAt: inst("2026-06-10T08:05:00.000Z"),
        price: { amount: dec("0.128"), currency: ccy("USD") },
      });

      // --- LOCK REPORT SNAPSHOT AT T0 ---
      const hiddenAtT0 = resolveHiddenAccountsAt(writer.db, t0);
      expect(hiddenAtT0).toEqual([acctHiddenAtT0.id]);

      const lockedViewKey: ViewKey = {
        cutoff: inst("2026-06-10T21:00:00.000Z"),
        knownAt: t0,
        mode: "day",
        slot: "2026-06-10",
        policy: {
          staleRule: "market-calendar",
          manualMaxAgeDays: 30,
          captureMaxAgeHours: 36,
          hidden: hiddenAtT0,
          display: ccy("USD"),
          dayTz: "America/New_York",
        },
      };

      const baselineView = holdingsAt(writer.db, lockedViewKey);
      const baselineJson = serializeHoldingsView(baselineView);

      // Sanity check baseline at T0:
      // - acctBroker: 100 Ping An A * 50 CNY * 0.14 = 700 USD
      // - acctManual: 10 NVDA (no corporate_action known at T0!) * 120 USD = 1200 USD (plus suspected-corporate-action!)
      // - acctHiddenAtT0: excluded
      // - acctLaterCatchUp: never-captured (incomplete: true)
      expect(baselineView.total.usd).toBe("1900");
      expect(baselineView.gaps).toContainEqual(
        expect.objectContaining({ kind: "suspected-corporate-action", instrumentId: nvda.id }),
      );
      expect(baselineView.gaps).toContainEqual({ kind: "never-captured", accountId: acctLaterCatchUp.id });

      // --- NOW APPEND MUTATIONS / NEW FACTS STRICTLY AFTER T0 ---

      // 1. Correction superseding brokerCap1 (100 -> 200 shares, inherits slot = 2026-06-10 from root!)
      repo.insertCapture({
        accountId: acctBroker.id,
        asOf: inst("2026-06-10T21:00:05.000Z"),
        recordedAt: inst("2026-06-11T01:00:00.000Z"),
        sourceAsOf: inst("2026-06-10T20:00:00.000Z"),
        origin: { kind: "correction", supersedes: brokerCap1.id },
        outcome: {
          status: "ok",
          lines: [{ aliasId: aPingAn.id, bucket: "main", qty: dec("200") }],
        },
      });

      // 2. User rebinds PINGAN from Ping An A-share to Ping An H-share after T0
      repo.insertAliasBinding({
        aliasId: aPingAn.id,
        recordedAt: inst("2026-06-11T02:00:00.000Z"),
        instrumentId: pingAnH.id,
        by: { kind: "user" },
      });

      // 3. Corrected price point for NVDA at 2026-06-10T20:00:00Z recorded after T0 (120 -> 125)
      repo.insertPricePoint({
        instrumentId: nvda.id,
        asOf: inst("2026-06-10T20:00:00.000Z"),
        connectorId: 9,
        recordedAt: inst("2026-06-11T03:00:00.000Z"),
        price: { amount: dec("125"), currency: ccy("USD") },
      });

      // 4. Corporate action (10:1 split for NVDA on 2026-06-10) recorded after T0
      repo.insertCorporateAction({
        instrumentId: nvda.id,
        effectiveDate: "2026-06-10",
        recordedAt: inst("2026-06-11T04:00:00.000Z"),
        kind: "split",
        ratioNum: dec("10"),
        ratioDen: dec("1"),
        connectorId: 9,
      });

      // 5. Failed price fetch recorded after T0
      repo.insertPriceFetch({
        connectorId: 9,
        at: inst("2026-06-10T22:30:00.000Z"),
        outcome: { status: "failed", error: { code: "timeout", message: "late fail" }, wanted: [nvda.id] },
      });

      // 6. Flip account_flag hidden flags after T0: unhide acctHiddenAtT0, hide acctBroker
      repo.insertAccountFlag({
        accountId: acctHiddenAtT0.id,
        recordedAt: inst("2026-06-11T05:00:00.000Z"),
        hidden: false,
      });
      repo.insertAccountFlag({
        accountId: acctBroker.id,
        recordedAt: inst("2026-06-11T05:00:00.000Z"),
        hidden: true,
      });

      // 7. Finish the in-flight run after T0 as failed, and run a catch-up run for acctLaterCatchUp
      repo.finishRun({
        id: inFlightRun.id,
        state: "failed",
        endedAt: inst("2026-06-11T05:30:00.000Z"),
        error: { code: "timeout", message: "timed out after T0" },
      });
      const catchUpRun = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-06-10",
        attempt: 3,
        triggerKind: "catch-up",
        state: "succeeded",
        startedAt: inst("2026-06-11T06:00:00.000Z"),
        endedAt: inst("2026-06-11T06:00:10.000Z"),
      });
      repo.insertCapture({
        accountId: acctLaterCatchUp.id,
        asOf: inst("2026-06-11T06:00:05.000Z"),
        recordedAt: inst("2026-06-11T06:00:06.000Z"),
        slot: "2026-06-10",
        sourceAsOf: inst("2026-06-10T20:00:00.000Z"),
        origin: { kind: "run", runId: catchUpRun.id },
        outcome: {
          status: "ok",
          lines: [{ aliasId: aHiddenNvda.id, bucket: "main", qty: dec("20") }],
        },
      });

      // --- RECOMPUTE WITH LOCKED ViewKey + ViewPolicy: MUST BE BYTE-FOR-BYTE IDENTICAL ---
      const recomputedWriterJson = serializeHoldingsView(holdingsAt(writer.db, lockedViewKey));
      expect(recomputedWriterJson).toBe(baselineJson);

      // Also verify on a strict mode=ro reader connection
      const reader = openLedgerReader(dbPath);
      try {
        const recomputedReaderJson = serializeHoldingsView(holdingsAt(reader, lockedViewKey));
        expect(recomputedReaderJson).toBe(baselineJson);
      } finally {
        reader.close();
      }

      // resolveHiddenAccountsAt(T0) still returns [acctHiddenAtT0.id], while resolveHiddenAccountsAt(null) returns [acctBroker.id]
      expect(resolveHiddenAccountsAt(writer.db, t0)).toEqual([acctHiddenAtT0.id]);
      expect(resolveHiddenAccountsAt(writer.db, null)).toEqual([acctBroker.id]);

      // --- VERIFY CURRENT BEST KNOWLEDGE (knownAt: null) ACTUALLY SEES ALL POST-T0 UPDATES ---
      const latestView = holdingsAt(writer.db, {
        cutoff: inst("2026-06-10T21:00:00.000Z"),
        knownAt: null,
        mode: "day",
        slot: "2026-06-10",
        policy: {
          ...lockedViewKey.policy,
          hidden: [], // inspect all accounts under latest knowledge
        },
      });

      // acctBroker: corrected to 200 shares, rebound to Ping An H (45 HKD * 0.128 = 5.76 USD/share) -> 1152 USD
      const latestBroker = latestView.accounts.find((a) => a.accountId === acctBroker.id);
      expect(latestBroker?.slot).toBe("2026-06-10"); // correction inherited root slot!
      expect(latestBroker?.usd).toBe("1152");

      // acctManual: 10 pre-split NVDA * 10:1 split = 100 shares * corrected price 125 USD = 12,500 USD
      const latestManual = latestView.accounts.find((a) => a.accountId === acctManual.id);
      expect(latestManual?.usd).toBe("12500");

      // acctHiddenAtT0: 50 NVDA * 125 = 6250 USD
      const latestUnhidden = latestView.accounts.find((a) => a.accountId === acctHiddenAtT0.id);
      expect(latestUnhidden?.usd).toBe("6250");

      // acctLaterCatchUp: catch-up capture for slot=2026-06-10 visible with catchUp: true -> 20 * 125 = 2500 USD
      const latestCatchUp = latestView.accounts.find((a) => a.accountId === acctLaterCatchUp.id);
      expect(latestCatchUp?.catchUp).toBe(true);
      expect(latestCatchUp?.captureRecordedAt).toBe("2026-06-11T06:00:06.000Z");
      expect(latestCatchUp?.usd).toBe("2500");

      // Suspected corporate action on NVDA is now gone because corporate_action is visible
      expect(latestView.gaps.filter((g) => g.kind === "suspected-corporate-action")).toEqual([]);
      expect(latestView.incomplete).toBe(false);
      // Total = 1152 + 12500 + 6250 + 2500 = 22402 USD
      expect(latestView.total.usd).toBe("22402");
    } finally {
      writer.close();
    }
  });
});
