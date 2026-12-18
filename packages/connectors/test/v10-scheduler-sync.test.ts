import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Instant } from "@chaosland/kernel";
import { openLedgerWriter } from "@chaosland/ledger";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOkxConnector,
  createSnapTradeConnector,
  createTwelveDataConnector,
  InMemorySecretStore,
  OutboundNetworkGuard,
  type ReplayServerHandle,
  recommendSnapshotTime,
  SecretRedactor,
  SyncEngine,
  type SyncNotificationPayload,
  type SyncProgressEvent,
  startReplayServer,
} from "../src/index.js";

function createTempDir(): string {
  return mkdtempSync(join(tmpdir(), "chaosland-v10-"));
}

function createFakeClock(initialIso: string) {
  let ms = Date.parse(initialIso);
  return {
    now(): Instant {
      const value = new Date(ms).toISOString() as Instant;
      ms += 100;
      return value;
    },
    set(iso: string): void {
      ms = Date.parse(iso);
    },
  };
}

async function seedSecrets(store: InMemorySecretStore): Promise<void> {
  await store.set("okx:apiKey", "v10-okx-key");
  await store.set("okx:secretKey", "v10-okx-secret");
  await store.set("okx:passphrase", "v10-okx-pass");
  await store.set("snaptrade:clientId", "v10-st-client");
  await store.set("snaptrade:consumerKey", "v10-st-consumer");
  await store.set("snaptrade:userSecret", "v10-st-user-secret");
  await store.set("twelvedata:apiKey", "v10-td-key");
}

describe("[V10] scheduler deduplication, 3-day sleep catch-up, crash recovery, manual sync (C12) & snapshot time (§8-J)", () => {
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

  it("runs on-time slot once, handles 3-day sleep wake-up catch-up with missed slot records, recovers after crash, and deduplicates concurrent triggers", async () => {
    const replay = await startReplayServer({ asOf: "2026-03-15T22:00:00.000Z", delayMs: 25 });
    serversToClose.push(replay);

    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-ledger.db"));

    try {
      const redactor = new SecretRedactor();
      const secrets = new InMemorySecretStore({ redactor });
      await seedSecrets(secrets);

      // 2026-03-16 07:00:05 Asia/Shanghai == 2026-03-15T23:00:05.000Z
      const clock = createFakeClock("2026-03-15T23:00:05.000Z");
      const guard = new OutboundNetworkGuard({
        allowLoopback: true,
        allowedOrigins: [replay.origin],
        redactor,
        clock,
      });

      const makeSources = () => [
        {
          connector: createOkxConnector({
            id: 1,
            baseUrl: replay.origin,
            secretStore: secrets,
            secretRefs: { apiKeyRef: "okx:apiKey", secretKeyRef: "okx:secretKey", passphraseRef: "okx:passphrase" },
            networkGuard: guard,
            redactor,
            clock,
          }),
        },
        {
          connector: createTwelveDataConnector({
            id: 5,
            baseUrl: replay.origin,
            secretStore: secrets,
            secretRefs: { apiKeyRef: "twelvedata:apiKey" },
            networkGuard: guard,
            redactor,
            clock,
          }),
          pricePriority: 1,
        },
      ];

      const schedule = {
        scheduleId: "daily-snapshot",
        time: "07:00",
        timeZone: "Asia/Shanghai",
      } as const;

      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: makeSources(),
        redactor,
        clock,
        bootId: "boot-1",
      });

      // 1) Normal on-time scheduled run + concurrent duplicate trigger hitting the exact same (scheduleId, slot)
      const [h1, h2] = [
        engine.runScheduledSlot(schedule.scheduleId, "2026-03-16"),
        engine.runScheduledSlot(schedule.scheduleId, "2026-03-16"),
      ];
      expect(h1.reused).toBe(false);
      expect(h2.reused).toBe(true);
      expect(h2.runId).toBe(h1.runId);

      const [r1, r2] = await Promise.all([h1.completion, h2.completion]);
      expect(r1.state).toBe("succeeded");
      expect(r1.triggerKind).toBe("scheduled");
      expect(r2.runId).toBe(r1.runId);
      expect(r2.reused).toBe(true);

      // Re-triggering the already-succeeded slot must skip cleanly without a second run
      const repeat = await engine.runScheduledSlot(schedule.scheduleId, "2026-03-16").completion;
      expect(repeat.skipped).toBe(true);
      expect(repeat.skipReason).toBe("already-succeeded");

      // 2) Machine sleeps 3 days (misses 2026-03-17, 2026-03-18, wakes up 2026-03-19 10:30 Asia/Shanghai)
      clock.set("2026-03-19T02:30:00.000Z");
      replay.setScenario({ asOf: "2026-03-19T02:00:00.000Z" });

      const wakeResult = await engine.reconcileMissedSlots(schedule, { fromDate: "2026-03-16" });
      expect(wakeResult.missedSlots.map((m) => m.slot)).toEqual(["2026-03-17", "2026-03-18"]);
      expect(wakeResult.executedRuns).toHaveLength(1);
      expect(wakeResult.executedRuns[0]?.slot).toBe("2026-03-19");
      expect(wakeResult.executedRuns[0]?.triggerKind).toBe("catch-up");
      expect(wakeResult.executedRuns[0]?.backfill).toBe(true);
      expect(wakeResult.executedRuns[0]?.state).toBe("succeeded");

      // Calling reconcileMissedSlots again immediately is strictly idempotent
      const wakeAgain = await engine.reconcileMissedSlots(schedule, { fromDate: "2026-03-16" });
      expect(wakeAgain.missedSlots).toEqual([]);
      expect(wakeAgain.executedRuns).toEqual([]);

      // 3) Crash & restart recovery: simulate a crashed in-flight run from an old bootId for 2026-03-20
      clock.set("2026-03-19T23:00:05.000Z"); // 2026-03-20 07:00:05 Asia/Shanghai
      const crashedRun = ledger.repo.insertRun({
        scheduleId: schedule.scheduleId,
        slot: "2026-03-20",
        attempt: 1,
        triggerKind: "scheduled",
        state: "running",
        startedAt: clock.now(),
        bootId: "boot-crashed-old",
      });

      // Restart engine with a new bootId after crash
      clock.set("2026-03-19T23:25:00.000Z"); // 2026-03-20 07:25:00 Asia/Shanghai
      const restartedEngine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: makeSources(),
        redactor,
        clock,
        bootId: "boot-2",
      });

      const recoveryResult = await restartedEngine.reconcileMissedSlots(schedule, { fromDate: "2026-03-16" });
      expect(recoveryResult.recoveredRunIds).toContain(crashedRun.id);
      expect(recoveryResult.executedRuns).toHaveLength(1);
      expect(recoveryResult.executedRuns[0]?.slot).toBe("2026-03-20");
      expect(recoveryResult.executedRuns[0]?.attempt).toBe(2);
      expect(recoveryResult.executedRuns[0]?.state).toBe("succeeded");

      // Assert invariant across ALL slots in SQLite:
      // - Every slot succeeded at most once
      // - Skipped slots (2026-03-17, 2026-03-18) have durable `missed` records
      // - Crashed run was marked `abandoned`
      const allRuns = ledger.db
        .prepare("SELECT id, slot, attempt, trigger_kind, state FROM run WHERE schedule_id = ? ORDER BY id ASC")
        .all(schedule.scheduleId) as {
        readonly id: number;
        readonly slot: string;
        readonly attempt: number;
        readonly trigger_kind: string;
        readonly state: string;
      }[];

      const succeededPerSlot = new Map<string, number>();
      for (const row of allRuns) {
        if (row.state === "succeeded") {
          succeededPerSlot.set(row.slot, (succeededPerSlot.get(row.slot) ?? 0) + 1);
        }
      }
      for (const [, count] of succeededPerSlot) {
        expect(count).toBe(1);
      }

      expect(allRuns.find((r) => r.slot === "2026-03-17")?.state).toBe("missed");
      expect(allRuns.find((r) => r.slot === "2026-03-18")?.state).toBe("missed");
      expect(allRuns.find((r) => r.id === crashedRun.id)?.state).toBe("abandoned");
      expect(allRuns.filter((r) => r.slot === "2026-03-20" && r.state === "succeeded")).toHaveLength(1);
    } finally {
      ledger.close();
    }
  });

  it("supports manual sync deduplication without occupying scheduled slots, isolates single-source failure, and emits progress & summary notification (C12 / §8-N)", async () => {
    const replay = await startReplayServer({
      asOf: "2026-03-20T22:00:00.000Z",
      delayMs: 30,
      faults: {
        // SnapTrade fails with 401 auth expired; OKX & Twelve Data must still succeed!
        snapTradeHoldings: { status: 401, body: JSON.stringify({ error: "token expired" }) },
      },
    });
    serversToClose.push(replay);

    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-manual.db"));

    try {
      const redactor = new SecretRedactor();
      const secrets = new InMemorySecretStore({ redactor });
      await seedSecrets(secrets);

      const clock = createFakeClock("2026-03-20T22:30:00.000Z"); // 2026-03-21 06:30 Asia/Shanghai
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
      const twelveData = createTwelveDataConnector({
        id: 5,
        baseUrl: replay.origin,
        secretStore: secrets,
        secretRefs: { apiKeyRef: "twelvedata:apiKey" },
        networkGuard: guard,
        redactor,
        clock,
      });

      // Pre-register a SnapTrade account so the failing manual sync writes capture.status = 'failed'
      ledger.repo.insertAccount({
        source: { kind: "connector", connectorId: 3, externalKey: "st-ibkr-001" },
        label: "美股模拟券商账户",
        createdAt: "2026-03-01T00:00:00.000Z" as Instant,
      });

      const notifications: SyncNotificationPayload[] = [];
      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector: okx }, { connector: snaptrade }, { connector: twelveData, pricePriority: 1 }],
        redactor,
        clock,
        onComplete: (n) => notifications.push(n),
      });

      // Trigger manual sync twice concurrently -> second MUST reuse the running handle and share live event stream
      const m1 = engine.runManualSync();
      const m2 = engine.runManualSync();
      expect(m1.reused).toBe(false);
      expect(m2.reused).toBe(true);
      expect(m2.runId).toBe(m1.runId);
      expect(m1.triggerKind).toBe("manual");
      expect(m1.slot).toBeNull();

      const streamedEvents: SyncProgressEvent[] = [];
      const unsubscribe = m2.subscribe((ev) => streamedEvents.push(ev));

      const [res1, res2] = await Promise.all([m1.completion, m2.completion]);
      unsubscribe();

      expect(res1.runId).toBe(res2.runId);
      expect(res1.slot).toBeNull();
      expect(res1.triggerKind).toBe("manual");
      expect(res1.state).toBe("succeeded");

      // Single-source failure isolated: OKX capture ok, SnapTrade capture failed (not treated as 0)
      expect(res1.captures.some((c) => c.status === "ok")).toBe(true);
      expect(res1.captures.some((c) => c.status === "failed")).toBe(true);

      // Verify progress lifecycle & Chinese failure remediation
      expect(streamedEvents.some((e) => e.status === "waiting")).toBe(true);
      expect(streamedEvents.some((e) => e.status === "fetching")).toBe(true);
      expect(streamedEvents.some((e) => e.status === "succeeded" && e.connectorKind === "okx")).toBe(true);
      const stFailEvent = streamedEvents.find((e) => e.status === "failed" && e.connectorKind === "snaptrade");
      expect(stFailEvent).toBeDefined();
      expect(stFailEvent?.remediation).toContain("密钥已过期");

      // Verify completion summary notification payload
      expect(notifications).toHaveLength(1);
      expect(notifications[0]?.runId).toBe(res1.runId);
      expect(notifications[0]?.succeeded).toBe(2); // OKX + Twelve Data
      expect(notifications[0]?.failed).toBe(1); // SnapTrade
      expect(notifications[0]?.summaryText).toContain("2 个来源成功");
      expect(notifications[0]?.summaryText).toContain("1 个失败");

      // Critical C12 / §8-N check: manual sync at 06:30 MUST NOT occupy today's 07:00 scheduled slot!
      clock.set("2026-03-20T23:00:05.000Z"); // 2026-03-21 07:00:05 Asia/Shanghai
      replay.setScenario({ asOf: "2026-03-20T22:55:00.000Z" });
      const scheduledRes = await engine.runScheduledSlot("daily-snapshot", "2026-03-21").completion;
      expect(scheduledRes.skipped).toBe(false);
      expect(scheduledRes.triggerKind).toBe("scheduled");
      expect(scheduledRes.slot).toBe("2026-03-21");
      expect(scheduledRes.state).toBe("succeeded");
    } finally {
      ledger.close();
    }
  });

  it("recommends default snapshot time per held markets & timezone (§8-J), including 07:00 for Asia/Shanghai US+HK+CN and intraday fallback labels", () => {
    const shanghaiAll = recommendSnapshotTime(["US", "HK", "CN"], "Asia/Shanghai");
    expect(shanghaiAll.time).toBe("07:00");
    expect(shanghaiAll.allMarketsClosed).toBe(true);
    expect(shanghaiAll.marketLabels.every((m) => m.status === "closed")).toBe(true);
    expect(shanghaiAll.marketLabels.find((m) => m.market === "US")?.label).toContain("美股");

    const nyUsOnly = recommendSnapshotTime(["US"], "America/New_York");
    expect(nyUsOnly.allMarketsClosed).toBe(true);
    expect(nyUsOnly.time).toBe("17:00");

    // When no all-markets-closed candidate exists (e.g. restricted daytime candidates while HK/CN are open),
    // falls back to post-US-close candidate and emits per-market closed vs intraday labels (§8-J).
    const fallback = recommendSnapshotTime(["US", "HK", "CN", "CRYPTO"], "Asia/Shanghai", {
      referenceDate: "2026-01-14",
      candidateTimes: ["10:00", "11:00", "14:00"],
    });
    expect(fallback.allMarketsClosed).toBe(false);
    expect(fallback.marketLabels.find((m) => m.market === "US")?.status).toBe("closed");
    expect(fallback.marketLabels.find((m) => m.market === "US")?.label).toContain("D-1 收盘");
    expect(fallback.marketLabels.find((m) => m.market === "HK")?.status).toBe("intraday");
    expect(fallback.marketLabels.find((m) => m.market === "HK")?.label).toContain("盘中");
    expect(fallback.marketLabels.find((m) => m.market === "CRYPTO")?.status).toBe("continuous");
  });
});
