import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { asUntrusted, type Currency, type Decimal, type Instant } from "@chaosland/kernel";
import { openLedgerWriter } from "@chaosland/ledger";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFutuOpenDConnector,
  createOkxConnector,
  createSnapTradeConnector,
  createTwelveDataConnector,
  describeMarketsAtSnapshotTime,
  InMemorySecretStore,
  OutboundNetworkGuard,
  PriceSourceRouter,
  type ReadOnlyConnector,
  type ReplayServerHandle,
  recommendSnapshotTime,
  resolveLocalWallTime,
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
      expect(res1.state).toBe("partial");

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

    // Important 5: 12:00 Asia/Shanghai is HK/CN midday lunch break — MUST NOT be treated as final close!
    const middayLabels = describeMarketsAtSnapshotTime(["US", "HK", "CN"], "12:00", "Asia/Shanghai", "2026-01-14");
    expect(middayLabels.find((m) => m.market === "HK")?.status).toBe("intraday");
    expect(middayLabels.find((m) => m.market === "HK")?.label).toContain("午休");
    expect(middayLabels.find((m) => m.market === "CN")?.status).toBe("intraday");
    expect(middayLabels.find((m) => m.market === "CN")?.label).toContain("午休");

    const middayCandidateFirst = recommendSnapshotTime(["US", "HK", "CN"], "Asia/Shanghai", {
      referenceDate: "2026-01-14",
      candidateTimes: ["12:00", "12:30", "07:00"],
    });
    expect(middayCandidateFirst.time).toBe("07:00");
    expect(middayCandidateFirst.allMarketsClosed).toBe(true);

    // Important 5: DST spring-forward skipped time advances to next valid minute; fall-back picks first occurrence
    const springForward = resolveLocalWallTime("2026-03-08", "02:30", "America/New_York");
    expect(springForward.dstTransition).toBe("spring-forward-adjusted");
    expect(springForward.effectiveTime).toBe("03:00");
    expect(springForward.instant).toBe("2026-03-08T07:00:00.000Z");

    const fallBack = resolveLocalWallTime("2026-11-01", "01:30", "America/New_York");
    expect(fallBack.dstTransition).toBe("fall-back-first");
    expect(fallBack.effectiveTime).toBe("01:30");
    // First 01:30 on 2026-11-01 in America/New_York is EDT (UTC-4) => 05:30Z (second would be 06:30Z)
    expect(fallBack.instant).toBe("2026-11-01T05:30:00.000Z");

    // Nit: recommendation explanation dynamically inserts actual chosen time and actual anchor market name
    expect(nyUsOnly.reason).toContain("17:00");
    expect(nyUsOnly.reason).not.toContain("07:00");

    const hkCnOnly = recommendSnapshotTime(["HK", "CN"], "Asia/Shanghai", {
      referenceDate: "2026-01-14",
      candidateTimes: ["10:30", "11:30"],
    });
    expect(hkCnOnly.allMarketsClosed).toBe(false);
    expect(hkCnOnly.reason).toContain(hkCnOnly.time);
    expect(hkCnOnly.reason).not.toContain("07:00");
    expect(hkCnOnly.reason).not.toContain("美股");
    expect(hkCnOnly.reason).not.toContain("港股收盘后");

    // Nit: when fallback candidate lands in HK/CN midday lunch break, picks the candidate closest to final close (12:30 > 12:00)
    // and truthfully explains not-yet-closed / lunch break
    const hkCnLunch = recommendSnapshotTime(["HK", "CN"], "Asia/Shanghai", {
      referenceDate: "2026-01-14",
      candidateTimes: ["12:00", "12:30"],
    });
    expect(hkCnLunch.allMarketsClosed).toBe(false);
    expect(hkCnLunch.time).toBe("12:30");
    expect(hkCnLunch.reason).toContain("未最终收盘");
    expect(hkCnLunch.reason).toContain("午休");
    expect(hkCnLunch.reason).toContain("12:30");
    expect(hkCnLunch.reason).not.toContain("港股收盘后");

    // Round-3 Nit: fallback ranks by most closed markets first, then closest to the latest still-open market's final close.
    // On 2026-01-14 Asia/Shanghai for HK+CN, 15:55 has CN closed & is 5 min before HK 16:00 close, beating 12:00 lunch break!
    const hkCnNearClose = recommendSnapshotTime(["HK", "CN"], "Asia/Shanghai", {
      referenceDate: "2026-01-14",
      candidateTimes: ["12:00", "15:55"],
    });
    expect(hkCnNearClose.allMarketsClosed).toBe(false);
    expect(hkCnNearClose.time).toBe("15:55");
    expect(hkCnNearClose.marketLabels.find((m) => m.market === "CN")?.status).toBe("closed");
    expect(hkCnNearClose.marketLabels.find((m) => m.market === "HK")?.status).toBe("intraday");
    expect(hkCnNearClose.reason).toContain("15:55");
    expect(hkCnNearClose.reason).toContain("最接近收盘窗口");

    // Tie on closed market count (both have CN closed, HK still open) -> prefers 15:55 (5 min before HK 16:00) over 15:10 (50 min before)
    const hkCnCloserToHkClose = recommendSnapshotTime(["HK", "CN"], "Asia/Shanghai", {
      referenceDate: "2026-01-14",
      candidateTimes: ["15:10", "15:55"],
    });
    expect(hkCnCloserToHkClose.allMarketsClosed).toBe(false);
    expect(hkCnCloserToHkClose.time).toBe("15:55");
  });

  it("isolates duplicate-account responses & single-source write errors, guarantees terminal run state, and allows subsequent manual sync (Blocker 3)", async () => {
    const replay = await startReplayServer({ asOf: "2026-03-22T22:00:00.000Z" });
    serversToClose.push(replay);

    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-blocker3.db"));

    try {
      const redactor = new SecretRedactor();
      const secrets = new InMemorySecretStore({ redactor });
      await seedSecrets(secrets);
      const clock = createFakeClock("2026-03-22T23:00:00.000Z");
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

      // Custom connector returning duplicate accountId entries (which would trigger UNIQUE(run_id, account_id) without per-account dedup)
      // plus a second account that throws an unexpected write/data error
      const duplicateAndFlakyConnector: ReadOnlyConnector = {
        id: 99,
        kind: "snaptrade",
        name: "DuplicateFlaky",
        readOnly: true,
        transportMode: "replay",
        capabilities: ["holdings"],
        probe: async () => ({
          ok: true,
          connectorKind: "snaptrade",
          checkedAt: clock.now(),
          permissionAudit: {
            connectorKind: "snaptrade",
            status: "verified_readonly",
            safe: true,
            detectedPermissions: ["read"],
            dangerousPermissions: [],
            warnings: [],
          },
        }),
        fetchHoldings: async () => ({
          accounts: [
            {
              externalKey: "dup-acc-1",
              label: "重复账户测试",
              asOf: "2026-03-22T22:00:00.000Z" as Instant,
              sourceAsOf: "2026-03-22T22:00:00.000Z" as Instant,
              status: "ok",
              lines: [
                {
                  rawKey: "dup:USD",
                  symbol: "USD",
                  instrumentClass: "cash",
                  market: "US",
                  currency: "USD" as Currency,
                  bucket: "cash",
                  qty: "100" as Decimal,
                },
              ],
            },
            {
              externalKey: "dup-acc-1",
              label: "重复账户测试（重复条）",
              asOf: "2026-03-22T22:00:00.000Z" as Instant,
              sourceAsOf: "2026-03-22T22:00:00.000Z" as Instant,
              status: "ok",
              lines: [],
            },
            {
              externalKey: "bad-acc-2",
              label: "坏数据账户",
              asOf: "not-a-valid-instant" as unknown as Instant,
              sourceAsOf: null,
              status: "ok",
              lines: [],
            },
          ],
        }),
      };

      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector: duplicateAndFlakyConnector }, { connector: okx }],
        redactor,
        clock,
      });

      const h1 = engine.runManualSync();
      const res1 = await h1.completion;

      // Run landed in terminal state (never stuck in `running`), OKX completed cleanly despite DuplicateFlaky issues
      expect(res1.state).toBe("partial");
      const dbRun1 = ledger.db.prepare("SELECT state FROM run WHERE id = ?").get(res1.runId) as { readonly state: string };
      expect(dbRun1.state).not.toBe("running");

      // Duplicate account wrote exactly 1 ok capture; bad-acc-2 fell back to 1 failed capture; OKX wrote ok capture
      const capturesForRun1 = ledger.db.prepare("SELECT account_id, status FROM capture WHERE run_id = ?").all(res1.runId) as {
        readonly account_id: number;
        readonly status: string;
      }[];
      expect(capturesForRun1.filter((c) => c.status === "ok").length).toBeGreaterThanOrEqual(2);
      expect(capturesForRun1.filter((c) => c.status === "failed")).toHaveLength(1);

      // Subsequent manual sync MUST NOT be blocked by a leaked lock!
      const h2 = engine.runManualSync();
      expect(h2.reused).toBe(false);
      expect(h2.runId).not.toBe(h1.runId);
      const res2 = await h2.completion;
      expect(res2.state).toBe("partial");

      // Unexpected throw in onProgress / subscriber or unrecoverable connector throw still settles run & releases lock
      const explodingConnector: ReadOnlyConnector = {
        id: 100,
        kind: "binance",
        name: "ExplodingSource",
        readOnly: true,
        transportMode: "replay",
        capabilities: ["holdings"],
        probe: async () => {
          throw new Error("boom");
        },
        fetchHoldings: async () => {
          throw new Error("unexpected fatal throw");
        },
      };
      const engine2 = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector: explodingConnector }],
        redactor,
        clock,
      });
      const h3 = engine2.runManualSync();
      const h3Dup = engine2.runManualSync();
      expect(h3Dup.reused).toBe(true);
      const [r3a, r3b] = await Promise.all([h3.completion, h3Dup.completion]);
      expect(r3a.state).toBe("failed");
      expect(r3b.runId).toBe(r3a.runId);
      const dbRun3 = ledger.db.prepare("SELECT state, error_json FROM run WHERE id = ?").get(r3a.runId) as {
        readonly state: string;
        readonly error_json: string | null;
      };
      expect(dbRun3.state).toBe("failed");
      expect(dbRun3.error_json).toContain("binance");

      // Follow-up manual sync starts cleanly after failure
      const h4 = engine2.runManualSync();
      expect(h4.reused).toBe(false);
      await h4.completion;
    } finally {
      ledger.close();
    }
  });

  it("preserves live runs owned by other active PIDs, claims scheduled slots atomically across instances, and keeps manual/scheduled handles independent (Important 3)", async () => {
    const replay = await startReplayServer({ asOf: "2026-03-25T22:00:00.000Z", delayMs: 60 });
    serversToClose.push(replay);

    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const dbPath = join(dir, "v10-multi-instance.db");
    const ledgerA = await openLedgerWriter(dbPath);
    const ledgerB = await openLedgerWriter(dbPath);

    try {
      const redactor = new SecretRedactor();
      const secrets = new InMemorySecretStore({ redactor });
      await seedSecrets(secrets);
      const clock = createFakeClock("2026-03-25T23:00:05.000Z");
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

      // 1) Simulate a running run owned by another live process (pid 42424)
      const foreignRun = ledgerA.repo.insertRun({
        scheduleId: "daily-snapshot",
        slot: "2026-03-24",
        attempt: 1,
        triggerKind: "scheduled",
        state: "running",
        startedAt: "2026-03-24T23:00:00.000Z" as Instant,
        bootId: "pid:42424:foreign-boot-1",
      });

      let foreignPidAlive = true;
      const engineA = new SyncEngine({
        db: ledgerA.db,
        repo: ledgerA.repo,
        sources: [{ connector: okx }],
        redactor,
        clock,
        ownerPid: 10001,
        bootId: "boot-A",
        isProcessAlive: (pid) => (pid === 42424 ? foreignPidAlive : pid === 10001 || pid === 10002),
      });
      const engineB = new SyncEngine({
        db: ledgerB.db,
        repo: ledgerB.repo,
        sources: [{ connector: okx }],
        redactor,
        clock,
        ownerPid: 10002,
        bootId: "boot-B",
        isProcessAlive: (pid) => (pid === 42424 ? foreignPidAlive : pid === 10001 || pid === 10002),
      });

      // While pid 42424 is alive, recovery MUST NOT mark foreignRun as abandoned
      expect(engineB.recoverInterruptedRuns()).toEqual([]);
      const stillRunning = ledgerB.db.prepare("SELECT state FROM run WHERE id = ?").get(foreignRun.id) as {
        readonly state: string;
      };
      expect(stillRunning.state).toBe("running");

      // Once pid 42424 exits, recovery marks it abandoned
      foreignPidAlive = false;
      expect(engineB.recoverInterruptedRuns()).toEqual([foreignRun.id]);
      const abandoned = ledgerB.db.prepare("SELECT state FROM run WHERE id = ?").get(foreignRun.id) as {
        readonly state: string;
      };
      expect(abandoned.state).toBe("abandoned");

      // 2) Two live instances concurrently claim the exact same (scheduleId, slot) via BEGIN IMMEDIATE
      const claimA = engineA.runScheduledSlot("daily-snapshot", "2026-03-25");
      const claimB = engineB.runScheduledSlot("daily-snapshot", "2026-03-25");
      const [resA, resB] = await Promise.all([claimA.completion, claimB.completion]);

      // Exactly one instance claimed & executed the slot; the other detected the live foreign run without double-writing
      expect(claimA.runId).toBe(claimB.runId);
      const owners = [resA, resB].filter((r) => !r.reused);
      const followers = [resA, resB].filter((r) => r.reused);
      expect(owners).toHaveLength(1);
      expect(owners[0]?.state).toBe("succeeded");
      expect(followers).toHaveLength(1);
      expect(followers[0]?.state).toBe("running");

      const slotRunCount = ledgerA.db
        .prepare("SELECT COUNT(*) AS cnt FROM run WHERE schedule_id = 'daily-snapshot' AND slot = '2026-03-25'")
        .get() as { readonly cnt: number };
      expect(slotRunCount.cnt).toBe(1);

      // 3) Interleaved manual + scheduled runs keep independent active handles (scheduled MUST NOT overwrite manual)
      const manualHandle = engineA.runManualSync();
      const scheduledHandle = engineA.runScheduledSlot("daily-snapshot", "2026-03-26");
      const manualReuse = engineA.runManualSync();

      expect(manualHandle.runId).not.toBe(scheduledHandle.runId);
      expect(manualReuse.reused).toBe(true);
      expect(manualReuse.runId).toBe(manualHandle.runId);

      const [manRes, schedRes] = await Promise.all([manualHandle.completion, scheduledHandle.completion]);
      expect(manRes.triggerKind).toBe("manual");
      expect(manRes.state).toBe("succeeded");
      expect(schedRes.triggerKind).toBe("scheduled");
      expect(schedRes.slot).toBe("2026-03-26");
      expect(schedRes.state).toBe("succeeded");
    } finally {
      ledgerB.close();
      ledgerA.close();
    }
  });

  it("retries only failed/missing accounts on partial scheduled slots, enforces unified missed rules, and bounds backfill window (Important 4)", async () => {
    const replay = await startReplayServer({
      asOf: "2026-03-25T22:00:00.000Z",
      faults: { snapTradeHoldings: { status: 503, body: "temporary outage" } },
    });
    serversToClose.push(replay);

    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-important4.db"));

    try {
      const redactor = new SecretRedactor();
      const secrets = new InMemorySecretStore({ redactor });
      await seedSecrets(secrets);
      const clock = createFakeClock("2026-03-25T23:00:05.000Z"); // 2026-03-26 07:00:05 Asia/Shanghai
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

      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector: okx }, { connector: snaptrade }],
        redactor,
        clock,
        maxBackfillDays: 7,
      });

      // Attempt 1: OKX succeeds, SnapTrade fails (even with zero pre-existing SnapTrade accounts in DB!)
      const attempt1 = await engine.runScheduledSlot("daily-snapshot", "2026-03-26").completion;
      expect(attempt1.state).toBe("partial");
      const run1Row = ledger.db.prepare("SELECT attempt, state, error_json FROM run WHERE id = ?").get(attempt1.runId) as {
        readonly attempt: number;
        readonly state: string;
        readonly error_json: string | null;
      };
      expect(run1Row.attempt).toBe(1);
      expect(run1Row.state).toBe("failed");
      expect(run1Row.error_json).toContain("snaptrade");

      // Attempt 2: heal SnapTrade, re-trigger same slot -> attempt increments to 2, OKX is SKIPPED (already ok in attempt 1)!
      replay.setScenario({ asOf: "2026-03-25T22:30:00.000Z", faults: {} });
      replay.clearRequests();
      const attempt2 = await engine.runScheduledSlot("daily-snapshot", "2026-03-26").completion;
      expect(attempt2.state).toBe("succeeded");
      const run2Row = ledger.db.prepare("SELECT attempt, state FROM run WHERE id = ?").get(attempt2.runId) as {
        readonly attempt: number;
        readonly state: string;
      };
      expect(run2Row.attempt).toBe(2);
      expect(run2Row.state).toBe("succeeded");
      // Confirm OKX was NOT re-fetched on attempt 2, while SnapTrade WAS fetched
      const attempt2Paths = replay.requests.map((r) => r.pathname);
      expect(attempt2Paths.some((p) => p.startsWith("/api/v5/"))).toBe(false);
      expect(attempt2Paths).toContain("/api/v1/holdings");

      // Slot is now sealed: re-trigger returns already-succeeded
      const attempt3 = await engine.runScheduledSlot("daily-snapshot", "2026-03-26").completion;
      expect(attempt3.skipped).toBe(true);
      expect(attempt3.skipReason).toBe("already-succeeded");

      // Reconcile over a 10-day gap starting 2026-03-16 while 2026-03-26 already succeeded:
      // - Does NOT skip unsettled slots earlier than MAX(slot) (2026-03-26)
      // - Marks all older unsettled slots (2026-03-16..2026-03-24) permanently `missed`
      // - Backfills ONLY the latest eligible unsettled slot inside the 7-day window (2026-03-25) once
      const reconciled = await engine.reconcileMissedSlots(
        {
          scheduleId: "daily-snapshot",
          time: "07:00",
          timeZone: "Asia/Shanghai",
          maxBackfillDays: 7,
        },
        { fromDate: "2026-03-16" },
      );

      const missedRows = ledger.db
        .prepare("SELECT slot FROM run WHERE schedule_id = 'daily-snapshot' AND state = 'missed' ORDER BY slot ASC")
        .all() as { readonly slot: string }[];
      expect(missedRows.map((r) => r.slot)).toEqual([
        "2026-03-16",
        "2026-03-17",
        "2026-03-18",
        "2026-03-19",
        "2026-03-20",
        "2026-03-21",
        "2026-03-22",
        "2026-03-23",
        "2026-03-24",
      ]);
      expect(reconciled.missedSlots.map((m) => m.slot)).toEqual(missedRows.map((r) => r.slot));
      expect(reconciled.executedRuns).toHaveLength(1);
      expect(reconciled.executedRuns[0]?.slot).toBe("2026-03-25");
      expect(reconciled.executedRuns[0]?.state).toBe("succeeded");
      expect(reconciled.executedRuns[0]?.backfill).toBe(true);

      // Pure out-of-window check: when EVERY unsettled slot is older than maxBackfillDays (7d),
      // reconcileMissedSlots marks them permanently `missed` and executes ZERO backfills (never attributing today's snapshot to ancient slots).
      for (const recentSlot of [
        "2026-03-19",
        "2026-03-20",
        "2026-03-21",
        "2026-03-22",
        "2026-03-23",
        "2026-03-24",
        "2026-03-25",
        "2026-03-26",
      ]) {
        ledger.repo.insertRun({
          scheduleId: "old-window-check",
          slot: recentSlot,
          attempt: 1,
          triggerKind: "scheduled",
          state: "succeeded",
          startedAt: "2026-03-25T23:00:00.000Z" as Instant,
          endedAt: "2026-03-25T23:00:01.000Z" as Instant,
          bootId: "seed",
        });
      }
      const ancientReconciled = await engine.reconcileMissedSlots(
        {
          scheduleId: "old-window-check",
          time: "07:00",
          timeZone: "Asia/Shanghai",
          maxBackfillDays: 7,
        },
        { fromDate: "2026-03-16" },
      );
      expect(ancientReconciled.missedSlots.map((m) => m.slot)).toEqual(["2026-03-16", "2026-03-17", "2026-03-18"]);
      expect(ancientReconciled.executedRuns).toEqual([]);

      // Unified missed rule: direct trigger on a permanently missed slot MUST be rejected with already-missed
      const directMissed = await engine.runScheduledSlot("daily-snapshot", "2026-03-16").completion;
      expect(directMissed.skipped).toBe(true);
      expect(directMissed.skipReason).toBe("already-missed");
      // Even with allowMissedBackfill=true, an ancient slot outside maxBackfillDays is still rejected!
      const directAncientBackfill = await engine.runScheduledSlot("daily-snapshot", "2026-03-16", {
        allowMissedBackfill: true,
        maxBackfillDays: 7,
      }).completion;
      expect(directAncientBackfill.skipped).toBe(true);
      expect(directAncientBackfill.skipReason).toBe("outside-backfill-window");
    } finally {
      ledger.close();
    }
  });

  it("marks 0-quote price_fetch as failed (never ok/got=0) and fetches unadjusted prices & splits for manual/screenshot-only accounts (Important 6)", async () => {
    const replay = await startReplayServer({
      asOf: "2026-03-20T22:00:00.000Z",
      openDEmptyQuotes: true,
    });
    serversToClose.push(replay);

    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-important6.db"));

    try {
      const redactor = new SecretRedactor();
      const secrets = new InMemorySecretStore({ redactor });
      await seedSecrets(secrets);
      const clock = createFakeClock("2026-03-20T23:00:00.000Z");
      const guard = new OutboundNetworkGuard({
        allowLoopback: true,
        allowedOrigins: [replay.origin],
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

      // Seed ONLY a manual / screenshot account holding AAPL (no API holdings connector configured at all!)
      const manualAccount = ledger.repo.insertAccount({
        source: { kind: "manual", manualKind: "screenshot" },
        label: "券商截图手动账户",
        createdAt: "2026-03-01T00:00:00.000Z" as Instant,
      });
      const aapl = ledger.repo.insertInstrument({
        class: "equity",
        symbol: "AAPL",
        venue: "NASDAQ",
        market: "US",
        currency: "USD" as Currency,
        name: "Apple Inc.",
      });
      const alias = ledger.repo.insertAlias({
        scope: { kind: "account", ref: String(manualAccount.id) },
        rawKey: "manual:AAPL",
        rawName: asUntrusted("Apple Inc."),
      });
      ledger.repo.insertAliasBinding({
        aliasId: alias.id,
        recordedAt: "2026-03-01T00:00:00.000Z" as Instant,
        instrumentId: aapl.id,
        by: { kind: "user" },
      });
      ledger.repo.insertCapture({
        accountId: manualAccount.id,
        asOf: "2026-03-20T21:00:00.000Z" as Instant,
        recordedAt: "2026-03-20T21:05:00.000Z" as Instant,
        slot: null,
        sourceAsOf: "2026-03-20T21:00:00.000Z" as Instant,
        origin: { kind: "import", draftId: "screenshot-draft-001" },
        outcome: {
          status: "ok",
          lines: [
            {
              aliasId: alias.id,
              bucket: "brokerage",
              qty: "15" as Decimal,
            },
          ],
        },
      });

      // 1) Direct PriceSourceRouter check: OpenD returning 0 quotes MUST persist price_fetch.status = 'failed' (never 'ok' with got=0)
      const router = new PriceSourceRouter({
        db: ledger.db,
        repo: ledger.repo,
        connectors: [futu, twelveData],
        redactor,
        clock,
      });
      const directPriceRes = await router.fetchAndRecordPrices({
        requests: [
          {
            instrumentId: aapl.id,
            symbol: "AAPL",
            market: "US",
            currency: "USD" as Currency,
            instrumentClass: "equity",
          },
        ],
      });
      expect(directPriceRes.fetches[0]?.connectorId).toBe(4);
      expect(directPriceRes.fetches[0]?.outcome.status).toBe("failed");
      expect(directPriceRes.fetches[1]?.connectorId).toBe(5);
      expect(directPriceRes.fetches[1]?.outcome.status).toBe("ok");

      // 2) Full SyncEngine with NO holdings connectors — only Twelve Data price/split source — MUST still fetch AAPL unadjusted prices & splits!
      replay.clearRequests();
      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector: twelveData, pricePriority: 1 }],
        redactor,
        clock,
      });
      const syncRes = await engine.runManualSync().completion;
      expect(syncRes.state).toBe("succeeded");
      expect(syncRes.priceResult?.points.some((p) => p.instrumentId === aapl.id && p.price.amount === "200")).toBe(true);
      expect(syncRes.corporateActions.some((ca) => ca.instrumentId === aapl.id && ca.kind === "split")).toBe(true);

      const tdQuoteReq = replay.requests.find((r) => r.pathname === "/quote");
      expect(tdQuoteReq?.query.symbol).toContain("AAPL");
      expect(tdQuoteReq?.query.adjust).toBe("none");
      expect(replay.requests.some((r) => r.pathname === "/splits")).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it("isolates persistent per-account capture & fallback write failures without interrupting sibling accounts or later sources, and recovers cleanly after finishRun() persistence failure (Blocker 2)", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-blocker2-isolation.db"));

    try {
      const redactor = new SecretRedactor();
      const clock = createFakeClock("2026-03-26T01:00:00.000Z");

      // Pre-create source 1 accounts (acc1 will persistently fail EVERY insertCapture including fallback; acc2 must succeed!)
      const acc1 = ledger.repo.insertAccount({
        source: { kind: "connector", connectorId: 101, externalKey: "s1-acc-1" },
        label: "来源一账户一",
        createdAt: "2026-03-01T00:00:00.000Z" as Instant,
      });
      const acc2 = ledger.repo.insertAccount({
        source: { kind: "connector", connectorId: 101, externalKey: "s1-acc-2" },
        label: "来源一账户二",
        createdAt: "2026-03-01T00:00:00.000Z" as Instant,
      });
      const acc3 = ledger.repo.insertAccount({
        source: { kind: "connector", connectorId: 102, externalKey: "s2-acc-1" },
        label: "来源二账户一",
        createdAt: "2026-03-01T00:00:00.000Z" as Instant,
      });

      const makeAccountPayload = (externalKey: string, label: string) => ({
        externalKey,
        label,
        asOf: "2026-03-26T00:55:00.000Z" as Instant,
        sourceAsOf: "2026-03-26T00:55:00.000Z" as Instant,
        status: "ok" as const,
        lines: [
          {
            rawKey: `k:${externalKey}:USD`,
            symbol: "USD",
            instrumentClass: "cash" as const,
            market: "US" as const,
            currency: "USD" as Currency,
            bucket: "cash",
            qty: "500" as Decimal,
          },
        ],
      });

      const source1: ReadOnlyConnector = {
        id: 101,
        kind: "snaptrade",
        name: "SourceOne",
        readOnly: true,
        transportMode: "replay",
        allowedOrigins: ["https://api.snaptrade.com"],
        capabilities: ["holdings"],
        probe: async () => ({
          ok: true,
          connectorId: 101,
          kind: "snaptrade",
          capabilities: ["holdings"],
          permissionAudit: {
            status: "verified_readonly",
            safe: true,
            grantedPermissions: ["read"],
            dangerousPermissions: [],
            warnings: [],
          },
          checkedAt: clock.now(),
        }),
        fetchHoldings: async () => ({
          accounts: [makeAccountPayload("s1-acc-1", "来源一账户一"), makeAccountPayload("s1-acc-2", "来源一账户二")],
        }),
      };

      const source2: ReadOnlyConnector = {
        id: 102,
        kind: "okx",
        name: "SourceTwo",
        readOnly: true,
        transportMode: "replay",
        allowedOrigins: ["https://www.okx.com"],
        capabilities: ["holdings"],
        probe: async () => ({
          ok: true,
          connectorId: 102,
          kind: "okx",
          capabilities: ["holdings"],
          permissionAudit: {
            status: "verified_readonly",
            safe: true,
            grantedPermissions: ["read_only"],
            dangerousPermissions: [],
            warnings: [],
          },
          checkedAt: clock.now(),
        }),
        fetchHoldings: async () => ({
          accounts: [makeAccountPayload("s2-acc-1", "来源二账户一")],
        }),
      };

      let failFinishRunIds = new Set<number>();
      let finishCallCount = 0;

      const faultyRepo: typeof ledger.repo = {
        ...ledger.repo,
        insertCapture: (input) => {
          if (input.accountId === acc1.id) {
            throw new Error("SQLITE_IOERR: persistent write failure on acc1");
          }
          return ledger.repo.insertCapture(input);
        },
        finishRun: (input) => {
          finishCallCount += 1;
          if (failFinishRunIds.has(input.id)) {
            throw new Error(`SQLITE_BUSY: injected finishRun failure for run ${input.id}`);
          }
          return ledger.repo.finishRun(input);
        },
      };

      // 1) Persistent write failure on acc1 (both primary and fallback capture) MUST NOT block acc2 or source2!
      const engine = new SyncEngine({
        db: ledger.db,
        repo: faultyRepo,
        sources: [{ connector: source1 }, { connector: source2 }],
        redactor,
        clock,
      });

      const res1 = await engine.runManualSync().completion;
      expect(res1.state).toBe("partial");
      expect(res1.runPersisted).toBe(true);
      const writtenAccountIds = res1.captures.map((c) => c.accountId);
      expect(writtenAccountIds).not.toContain(acc1.id);
      expect(writtenAccountIds).toContain(acc2.id);
      expect(writtenAccountIds).toContain(acc3.id);
      expect(res1.captures.filter((c) => c.status === "ok")).toHaveLength(2);

      // 2) Inject persistent finishRun() failure on a clean run -> retried once, honestly reported as failed with persistenceError
      const cleanEngine = new SyncEngine({
        db: ledger.db,
        repo: faultyRepo,
        sources: [{ connector: source2 }],
        redactor,
        clock,
      });

      // Predict next runId (res1.runId + 1) and fail finishRun for it
      const nextExpectedRunId = res1.runId + 1;
      failFinishRunIds = new Set([nextExpectedRunId]);
      finishCallCount = 0;

      const failFinishRes = await cleanEngine.runManualSync().completion;
      expect(failFinishRes.runId).toBe(nextExpectedRunId);
      expect(finishCallCount).toBe(2); // Initial attempt + 1 safe retry
      expect(failFinishRes.runPersisted).toBe(false);
      expect(failFinishRes.state).toBe("failed");
      expect(failFinishRes.persistenceError).toBeDefined();
      expect(failFinishRes.notification?.state).toBe("failed");
      expect(failFinishRes.notification?.summaryText).toContain("终态落库失败");
      expect(failFinishRes.notification?.persistenceError).toBeDefined();

      // DB still holds run in `running` because finishRun failed both attempts
      const stuckRow = ledger.db.prepare("SELECT state FROM run WHERE id = ?").get(nextExpectedRunId) as {
        readonly state: string;
      };
      expect(stuckRow.state).toBe("running");

      // Insert a second dead stale run so we can verify per-row recovery isolation when one historical run still fails finishRun
      const anotherDeadRun = ledger.repo.insertRun({
        scheduleId: "daily-snapshot",
        slot: "2026-03-25",
        attempt: 1,
        triggerKind: "scheduled",
        state: "running",
        startedAt: clock.now(),
        bootId: "pid:999999:dead-boot",
      });

      // Even while nextExpectedRunId STILL fails finishRun(), recoverInterruptedRuns() does NOT throw and STILL recovers anotherDeadRun,
      // AND a new runManualSync() STILL succeeds without wedging!
      const partialRecovered = cleanEngine.recoverInterruptedRuns();
      expect(partialRecovered).toEqual([anotherDeadRun.id]);

      const unblockedManual = await cleanEngine.runManualSync().completion;
      expect(unblockedManual.runId).not.toBe(nextExpectedRunId);
      expect(unblockedManual.state).toBe("succeeded");
      expect(unblockedManual.runPersisted).toBe(true);

      // Once DB write heals, recoverInterruptedRuns() cleanly transitions nextExpectedRunId to abandoned!
      failFinishRunIds.clear();
      const healedRecovered = cleanEngine.recoverInterruptedRuns();
      expect(healedRecovered).toContain(nextExpectedRunId);
      const abandonedRow = ledger.db.prepare("SELECT state FROM run WHERE id = ?").get(nextExpectedRunId) as {
        readonly state: string;
      };
      expect(abandonedRow.state).toBe("abandoned");
    } finally {
      ledger.close();
    }
  });

  it("protects concurrent same-PID SyncEngine instances from abandoning/double-claiming active runs and returns full terminal handle on re-entrant runManualSync inside onProgress (Important 2)", async () => {
    const replay = await startReplayServer({ asOf: "2026-03-26T22:00:00.000Z", delayMs: 60 });
    serversToClose.push(replay);

    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const dbPath = join(dir, "v10-same-pid.db");
    const ledgerA = await openLedgerWriter(dbPath);
    const ledgerB = await openLedgerWriter(dbPath);

    try {
      const redactor = new SecretRedactor();
      const secrets = new InMemorySecretStore({ redactor });
      await seedSecrets(secrets);
      const clock = createFakeClock("2026-03-26T23:00:05.000Z");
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

      // 1) Two SyncEngine instances inside the SAME Node process (default ownerPid === process.pid, distinct bootIds)
      const engineA = new SyncEngine({
        db: ledgerA.db,
        repo: ledgerA.repo,
        sources: [{ connector: okx }],
        redactor,
        clock,
        bootId: "same-pid-boot-A",
      });
      const engineB = new SyncEngine({
        db: ledgerB.db,
        repo: ledgerB.repo,
        sources: [{ connector: okx }],
        redactor,
        clock,
        bootId: "same-pid-boot-B",
      });

      const slotHandleA = engineA.runScheduledSlot("daily-snapshot", "2026-03-27");
      // While engineA is actively running in the same PID, engineB MUST NOT mark it abandoned or double-claim the slot!
      expect(engineB.recoverInterruptedRuns()).toEqual([]);
      const slotHandleB = engineB.runScheduledSlot("daily-snapshot", "2026-03-27");
      expect(slotHandleB.reused).toBe(true);
      expect(slotHandleB.runId).toBe(slotHandleA.runId);

      const [slotResA, slotResB] = await Promise.all([slotHandleA.completion, slotHandleB.completion]);
      expect(slotResA.state).toBe("succeeded");
      expect(slotResB.reused).toBe(true);
      expect(slotResB.runId).toBe(slotResA.runId);

      const slotRuns = ledgerA.db
        .prepare("SELECT id, state FROM run WHERE schedule_id = 'daily-snapshot' AND slot = '2026-03-27'")
        .all() as { readonly id: number; readonly state: string }[];
      expect(slotRuns).toHaveLength(1);
      expect(slotRuns[0]?.state).toBe("succeeded");

      // After engineA is disposed, an orphaned row with engineA's bootId IS cleanly recovered by engineB
      engineA.dispose();
      const orphanAfterDispose = ledgerA.repo.insertRun({
        scheduleId: "daily-snapshot",
        slot: "2026-03-28",
        attempt: 1,
        triggerKind: "scheduled",
        state: "running",
        startedAt: clock.now(),
        bootId: `pid:${process.pid}:same-pid-boot-A`,
      });
      expect(engineB.recoverInterruptedRuns()).toEqual([orphanAfterDispose.id]);

      // 2) Re-entrant runManualSync() invoked synchronously inside the very first "waiting" onProgress callback
      let reentrantHandle: ReturnType<SyncEngine["runManualSync"]> | null = null;
      const reentrantEngine = new SyncEngine({
        db: ledgerA.db,
        repo: ledgerA.repo,
        sources: [{ connector: okx }],
        redactor,
        clock,
        bootId: "reentrant-boot",
        onProgress: (ev) => {
          if (ev.status === "waiting" && reentrantHandle === null) {
            reentrantHandle = reentrantEngine.runManualSync();
          }
        },
      });

      const primaryHandle = reentrantEngine.runManualSync();
      if (reentrantHandle === null) {
        throw new Error("Expected re-entrant runManualSync() to be captured inside waiting callback");
      }
      const capturedReentrant: ReturnType<SyncEngine["runManualSync"]> = reentrantHandle;
      expect(capturedReentrant.reused).toBe(true);
      expect(capturedReentrant.runId).toBe(primaryHandle.runId);

      const [primaryResult, reentrantResult] = await Promise.all([primaryHandle.completion, capturedReentrant.completion]);
      expect(primaryResult.state).toBe("succeeded");
      expect(reentrantResult.reused).toBe(true);
      expect(reentrantResult.runId).toBe(primaryResult.runId);
      expect(reentrantResult.state).toBe("succeeded");
      expect(reentrantResult.captures.length).toBeGreaterThanOrEqual(1);
      expect(reentrantResult.notification?.runId).toBe(primaryResult.runId);

      engineB.dispose();
      reentrantEngine.dispose();
    } finally {
      ledgerB.close();
      ledgerA.close();
    }
  });

  it("never seals a retried scheduled slot as succeeded when a pending retry account is omitted from the connector response (Important 3)", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-important3-omitted.db"));

    try {
      const redactor = new SecretRedactor();
      const clock = createFakeClock("2026-03-26T23:00:05.000Z");

      let callNo = 0;
      const multiAccConnector: ReadOnlyConnector = {
        id: 105,
        kind: "snaptrade",
        name: "MultiAccBroker",
        readOnly: true,
        transportMode: "replay",
        allowedOrigins: ["https://api.snaptrade.com"],
        capabilities: ["holdings"],
        probe: async () => ({
          ok: true,
          connectorId: 105,
          kind: "snaptrade",
          capabilities: ["holdings"],
          permissionAudit: {
            status: "verified_readonly",
            safe: true,
            grantedPermissions: ["read"],
            dangerousPermissions: [],
            warnings: [],
          },
          checkedAt: clock.now(),
        }),
        fetchHoldings: async () => {
          callNo += 1;
          const accA = {
            externalKey: "broker-A",
            label: "账户 A",
            asOf: clock.now(),
            sourceAsOf: clock.now(),
            status: "ok" as const,
            lines: [
              {
                rawKey: "broker:A:USD",
                symbol: "USD",
                instrumentClass: "cash" as const,
                market: "US" as const,
                currency: "USD" as Currency,
                bucket: "cash",
                qty: "1000" as Decimal,
              },
            ],
          };
          if (callNo === 1) {
            // Attempt 1: A ok, B failed
            return {
              accounts: [
                accA,
                {
                  externalKey: "broker-B",
                  label: "账户 B",
                  asOf: clock.now(),
                  sourceAsOf: null,
                  status: "failed" as const,
                  lines: [],
                  error: { code: "connector-http-503", message: "账户 B 临时不可用" },
                },
              ],
            };
          }
          if (callNo === 2) {
            // Attempt 2: response OMITS pending account B and only returns already-succeeded A!
            return { accounts: [accA] };
          }
          // Attempt 3: B finally returns ok
          return {
            accounts: [
              accA,
              {
                externalKey: "broker-B",
                label: "账户 B",
                asOf: clock.now(),
                sourceAsOf: clock.now(),
                status: "ok" as const,
                lines: [
                  {
                    rawKey: "broker:B:USD",
                    symbol: "USD",
                    instrumentClass: "cash" as const,
                    market: "US" as const,
                    currency: "USD" as Currency,
                    bucket: "cash",
                    qty: "2000" as Decimal,
                  },
                ],
              },
            ],
          };
        },
      };

      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector: multiAccConnector }],
        redactor,
        clock,
      });

      const att1 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att1.attempt).toBe(1);
      expect(att1.state).toBe("partial");

      // Attempt 2 omits B -> MUST NOT seal slot as succeeded; MUST record failed capture for omitted B!
      const att2 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att2.attempt).toBe(2);
      expect(att2.state).toBe("partial");
      const att2Row = ledger.db.prepare("SELECT state, error_json FROM run WHERE id = ?").get(att2.runId) as {
        readonly state: string;
        readonly error_json: string | null;
      };
      expect(att2Row.state).toBe("failed");
      expect(att2Row.error_json).toContain("missing-retry-account");
      expect(att2.captures.some((c) => c.status === "failed")).toBe(true);

      // Attempt 3 recovers B -> now seals the slot as succeeded
      const att3 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att3.attempt).toBe(3);
      expect(att3.state).toBe("succeeded");
      const att3Row = ledger.db.prepare("SELECT state FROM run WHERE id = ?").get(att3.runId) as { readonly state: string };
      expect(att3Row.state).toBe("succeeded");
    } finally {
      ledger.close();
    }
  });

  it("enforces maxBackfillDays on direct runScheduledSlot without prior missed record, scans >366-day gaps without truncation, and never marks an active running slot as missed (Important 4)", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-important4-gaps.db"));

    try {
      const redactor = new SecretRedactor();
      // Today is 2026-03-26 07:30 Asia/Shanghai == 2026-03-25T23:30:00.000Z
      const clock = createFakeClock("2026-03-25T23:30:00.000Z");

      let fetchCalls = 0;
      const simpleConnector: ReadOnlyConnector = {
        id: 106,
        kind: "okx",
        name: "SimpleSource",
        readOnly: true,
        transportMode: "replay",
        allowedOrigins: ["https://www.okx.com"],
        capabilities: ["holdings"],
        probe: async () => ({
          ok: true,
          connectorId: 106,
          kind: "okx",
          capabilities: ["holdings"],
          permissionAudit: {
            status: "verified_readonly",
            safe: true,
            grantedPermissions: ["read_only"],
            dangerousPermissions: [],
            warnings: [],
          },
          checkedAt: clock.now(),
        }),
        fetchHoldings: async () => {
          fetchCalls += 1;
          return {
            accounts: [
              {
                externalKey: "simple-1",
                label: "简单测试账户",
                asOf: clock.now(),
                sourceAsOf: clock.now(),
                status: "ok",
                lines: [],
              },
            ],
          };
        },
      };

      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector: simpleConnector }],
        redactor,
        clock,
        maxBackfillDays: 7,
        isProcessAlive: (pid) => pid === 77777,
      });

      // 1) Direct runScheduledSlot on a 25-day-old slot with NO existing missed record -> rejected & recorded as `missed`!
      const ancientDirect = await engine.runScheduledSlot("direct-ancient", "2026-03-01", {
        maxBackfillDays: 7,
        timeZone: "Asia/Shanghai",
      }).completion;
      expect(ancientDirect.skipped).toBe(true);
      expect(ancientDirect.skipReason).toBe("outside-backfill-window");
      expect(fetchCalls).toBe(0);
      const recordedMissed = ledger.db
        .prepare("SELECT state FROM run WHERE schedule_id = 'direct-ancient' AND slot = '2026-03-01'")
        .get() as { readonly state: string } | undefined;
      expect(recordedMissed?.state).toBe("missed");

      // 2) >366-day gap (~450 days from 2024-12-31 to 2026-03-26): reconcileMissedSlots MUST NOT truncate at 366 days!
      // Also plant an active live `running` run owned by live PID 77777 on 2026-03-24 -> MUST NOT be marked `missed`!
      ledger.repo.insertRun({
        scheduleId: "long-gap",
        slot: "2026-03-24",
        attempt: 1,
        triggerKind: "catch-up",
        state: "running",
        startedAt: "2026-03-25T23:25:00.000Z" as Instant,
        bootId: "pid:77777:live-foreign-boot",
      });

      const longGapRes = await engine.reconcileMissedSlots(
        {
          scheduleId: "long-gap",
          time: "07:00",
          timeZone: "Asia/Shanghai",
          maxBackfillDays: 7,
        },
        { fromDate: "2024-12-31" },
      );

      // Total days from 2024-12-31 to 2026-03-26 inclusive = 451 days.
      // 2026-03-26 executed (1), 2026-03-24 skipped because live running (1) => 449 slots marked missed!
      expect(longGapRes.missedSlots).toHaveLength(449);
      expect(longGapRes.missedSlots.some((m) => m.slot === "2025-01-01")).toBe(true);
      expect(longGapRes.missedSlots.some((m) => m.slot === "2026-02-15")).toBe(true); // past 366-day mark!
      expect(longGapRes.missedSlots.some((m) => m.slot === "2026-03-25")).toBe(true);
      expect(longGapRes.missedSlots.some((m) => m.slot === "2026-03-24")).toBe(false); // active running slot protected!
      expect(longGapRes.executedRuns).toHaveLength(1);
      expect(longGapRes.executedRuns[0]?.slot).toBe("2026-03-26");
      expect(longGapRes.executedRuns[0]?.state).toBe("succeeded");

      // Confirm 2026-03-24 still has ONLY the live `running` row and ZERO `missed` rows!
      const activeSlotRows = ledger.db
        .prepare("SELECT state FROM run WHERE schedule_id = 'long-gap' AND slot = '2026-03-24'")
        .all() as { readonly state: string }[];
      expect(activeSlotRows).toEqual([{ state: "running" }]);
    } finally {
      ledger.close();
    }
  });

  it("carries forward equity positions from prior good capture when a manual/screenshot account's latest capture is partial and missing the equity bucket (Important 5)", async () => {
    const replay = await startReplayServer({ asOf: "2026-03-21T22:00:00.000Z" });
    serversToClose.push(replay);

    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-important5-carryforward.db"));

    try {
      const redactor = new SecretRedactor();
      const secrets = new InMemorySecretStore({ redactor });
      await seedSecrets(secrets);
      const clock = createFakeClock("2026-03-21T23:00:00.000Z");
      const guard = new OutboundNetworkGuard({
        allowLoopback: true,
        allowedOrigins: [replay.origin],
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

      const manualAccount = ledger.repo.insertAccount({
        source: { kind: "manual", manualKind: "screenshot" },
        label: "截图分桶沿用测试账户",
        createdAt: "2026-03-01T00:00:00.000Z" as Instant,
      });
      const aapl = ledger.repo.insertInstrument({
        class: "equity",
        symbol: "AAPL",
        venue: "NASDAQ",
        market: "US",
        currency: "USD" as Currency,
        name: "Apple Inc.",
      });
      const usd = ledger.repo.insertInstrument({
        class: "cash",
        symbol: "USD",
        venue: "",
        market: "US",
        currency: "USD" as Currency,
        name: "USD Cash",
      });
      const aaplAlias = ledger.repo.insertAlias({
        scope: { kind: "account", ref: String(manualAccount.id) },
        rawKey: "shot:AAPL",
        rawName: asUntrusted("Apple Inc."),
      });
      const usdAlias = ledger.repo.insertAlias({
        scope: { kind: "account", ref: String(manualAccount.id) },
        rawKey: "shot:USD",
        rawName: asUntrusted("USD Cash"),
      });
      ledger.repo.insertAliasBinding({
        aliasId: aaplAlias.id,
        recordedAt: "2026-03-01T00:00:00.000Z" as Instant,
        instrumentId: aapl.id,
        by: { kind: "user" },
      });
      ledger.repo.insertAliasBinding({
        aliasId: usdAlias.id,
        recordedAt: "2026-03-01T00:00:00.000Z" as Instant,
        instrumentId: usd.id,
        by: { kind: "user" },
      });

      // Capture 1 (ok): has BOTH brokerage (AAPL) and cash (USD) buckets
      ledger.repo.insertCapture({
        accountId: manualAccount.id,
        asOf: "2026-03-20T21:00:00.000Z" as Instant,
        recordedAt: "2026-03-20T21:05:00.000Z" as Instant,
        slot: null,
        sourceAsOf: "2026-03-20T21:00:00.000Z" as Instant,
        origin: { kind: "import", draftId: "shot-good-1" },
        outcome: {
          status: "ok",
          lines: [
            { aliasId: aaplAlias.id, bucket: "brokerage", qty: "15" as Decimal },
            { aliasId: usdAlias.id, bucket: "cash", qty: "1000" as Decimal },
          ],
        },
      });

      // Capture 2 (partial): has ONLY cash bucket; brokerage (equity) bucket is MISSING!
      ledger.repo.insertCapture({
        accountId: manualAccount.id,
        asOf: "2026-03-21T21:00:00.000Z" as Instant,
        recordedAt: "2026-03-21T21:05:00.000Z" as Instant,
        slot: null,
        sourceAsOf: "2026-03-21T21:00:00.000Z" as Instant,
        origin: { kind: "import", draftId: "shot-partial-2" },
        outcome: {
          status: "partial",
          lines: [{ aliasId: usdAlias.id, bucket: "cash", qty: "1200" as Decimal }],
          missing: [
            {
              bucket: "brokerage",
              error: { code: "capture-partial", message: "本次截图缺少股票分桶" },
            },
          ],
        },
      });

      replay.clearRequests();
      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector: twelveData, pricePriority: 1 }],
        redactor,
        clock,
      });

      const syncRes = await engine.runManualSync().completion;
      expect(syncRes.state).toBe("succeeded");
      // AAPL carried forward from Capture 1 MUST still trigger unadjusted price & split fetches!
      expect(syncRes.priceResult?.points.some((p) => p.instrumentId === aapl.id && p.price.amount === "200")).toBe(true);
      expect(syncRes.corporateActions.some((ca) => ca.instrumentId === aapl.id && ca.kind === "split")).toBe(true);

      const tdQuoteReq = replay.requests.find((r) => r.pathname === "/quote");
      expect(tdQuoteReq?.query.symbol).toContain("AAPL");
      expect(tdQuoteReq?.query.adjust).toBe("none");
      expect(replay.requests.some((r) => r.pathname === "/splits")).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it("separates recovery and claim transactions so a failed insertRun rollback never corrupts in-memory state or leaves an exited same-PID run wedged in running (Round-3 Blocker 2)", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const dbPath = join(dir, "v10-round3-blocker2.db");
    const ledgerA = await openLedgerWriter(dbPath);
    const ledgerB = await openLedgerWriter(dbPath);

    try {
      const redactor = new SecretRedactor();
      const clock = createFakeClock("2026-03-27T00:00:00.000Z");

      const okConnector: ReadOnlyConnector = {
        id: 201,
        kind: "okx",
        name: "Blocker2Source",
        readOnly: true,
        transportMode: "replay",
        allowedOrigins: ["https://www.okx.com"],
        capabilities: ["holdings"],
        probe: async () => ({
          ok: true,
          connectorId: 201,
          kind: "okx",
          capabilities: ["holdings"],
          permissionAudit: {
            status: "verified_readonly",
            safe: true,
            grantedPermissions: ["read_only"],
            dangerousPermissions: [],
            warnings: [],
          },
          checkedAt: clock.now(),
        }),
        fetchHoldings: async () => ({
          accounts: [
            {
              externalKey: "b2-acc-1",
              label: "恢复边界账户",
              asOf: clock.now(),
              sourceAsOf: clock.now(),
              status: "ok",
              lines: [],
            },
          ],
        }),
      };

      let failFinishA = true;
      const faultyRepoA: typeof ledgerA.repo = {
        ...ledgerA.repo,
        finishRun: (input) => {
          if (failFinishA) {
            throw new Error("SQLITE_BUSY: injected engineA finishRun failure");
          }
          return ledgerA.repo.finishRun(input);
        },
      };

      let failInsertRunB = false;
      let failFinishRunB = false;
      const faultyRepoB: typeof ledgerB.repo = {
        ...ledgerB.repo,
        insertRun: (input) => {
          if (failInsertRunB) {
            throw new Error("SQLITE_IOERR: injected engineB insertRun rollback");
          }
          return ledgerB.repo.insertRun(input);
        },
        finishRun: (input) => {
          if (failFinishRunB) {
            throw new Error("SQLITE_BUSY: injected engineB finishRun failure");
          }
          return ledgerB.repo.finishRun(input);
        },
      };

      const engineA = new SyncEngine({
        db: ledgerA.db,
        repo: faultyRepoA,
        sources: [{ connector: okConnector }],
        redactor,
        clock,
        bootId: "r3-b2-boot-A",
      });
      const engineB = new SyncEngine({
        db: ledgerB.db,
        repo: faultyRepoB,
        sources: [{ connector: okConnector }],
        redactor,
        clock,
        bootId: "r3-b2-boot-B",
      });

      // Step 1: Engine A's finishRun() fails twice and exits (without calling engineA.dispose()).
      // DB row remains `running`, but Engine A's JS execution has ended and deregistered the run.
      const resA1 = await engineA.runManualSync().completion;
      expect(resA1.runPersisted).toBe(false);
      expect(resA1.state).toBe("failed");
      const stuckA1 = ledgerA.db.prepare("SELECT state FROM run WHERE id = ?").get(resA1.runId) as { readonly state: string };
      expect(stuckA1.state).toBe("running");

      // Step 2a: Same-PID Engine B attempts to start a new manual sync while BOTH finishRun and insertRun fail -> rolls back.
      failFinishRunB = true;
      failInsertRunB = true;
      expect(() => engineB.runManualSync()).toThrow("SQLITE_IOERR");
      // DB still holds resA1.runId in `running`
      const stillRunningA1 = ledgerB.db.prepare("SELECT state FROM run WHERE id = ?").get(resA1.runId) as {
        readonly state: string;
      };
      expect(stillRunningA1.state).toBe("running");

      // Step 2b: Now heal finishRun ONLY while insertRun STILL fails -> Phase 1 commits abandoning resA1.runId,
      // and Phase 2's insertRun rollback MUST NOT revert the already-committed abandonment!
      failFinishRunB = false;
      failInsertRunB = true;
      expect(() => engineB.runManualSync()).toThrow("SQLITE_IOERR");
      const abandonedAfterInsertRollback = ledgerB.db.prepare("SELECT state FROM run WHERE id = ?").get(resA1.runId) as {
        readonly state: string;
      };
      expect(abandonedAfterInsertRollback.state).toBe("abandoned");

      // Step 3: Repeat Engine A unfinalized run + Engine B total rollback -> heal DB -> Engine B recoverInterruptedRuns & runManualSync
      // MUST recover Engine A's stale run and create a brand-new succeeded run (never reusing dead runId stuck in running)!
      const resA2 = await engineA.runManualSync().completion;
      expect(resA2.runPersisted).toBe(false);
      expect(resA2.runId).not.toBe(resA1.runId);

      failFinishRunB = true;
      failInsertRunB = true;
      expect(() => engineB.runManualSync()).toThrow("SQLITE_IOERR");

      // Heal DB faults
      failFinishA = false;
      failFinishRunB = false;
      failInsertRunB = false;

      const recoveredIds = engineB.recoverInterruptedRuns();
      expect(recoveredIds).toEqual([resA2.runId]);
      const abandonedA2 = ledgerB.db.prepare("SELECT state FROM run WHERE id = ?").get(resA2.runId) as {
        readonly state: string;
      };
      expect(abandonedA2.state).toBe("abandoned");

      const resB = await engineB.runManualSync().completion;
      expect(resB.reused).toBe(false);
      expect(resB.runId).not.toBe(resA2.runId);
      expect(resB.state).toBe("succeeded");
      expect(resB.runPersisted).toBe(true);
    } finally {
      ledgerB.close();
      ledgerA.close();
    }
  });

  it("re-runs a source on scheduled retry when an earlier attempt failed during INSERT account instead of falsely sealing succeeded (Round-3 Important 2)", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-round3-important2-insert-account.db"));

    try {
      const redactor = new SecretRedactor();
      const clock = createFakeClock("2026-03-27T01:00:00.000Z");

      let fetchCalls = 0;
      let omitAccountB = false;
      const dualAccountConnector: ReadOnlyConnector = {
        id: 205,
        kind: "snaptrade",
        name: "InsertAccountRetryBroker",
        readOnly: true,
        transportMode: "replay",
        allowedOrigins: ["https://api.snaptrade.com"],
        capabilities: ["holdings"],
        probe: async () => ({
          ok: true,
          connectorId: 205,
          kind: "snaptrade",
          capabilities: ["holdings"],
          permissionAudit: {
            status: "verified_readonly",
            safe: true,
            grantedPermissions: ["read"],
            dangerousPermissions: [],
            warnings: [],
          },
          checkedAt: clock.now(),
        }),
        fetchHoldings: async () => {
          fetchCalls += 1;
          const accA = {
            externalKey: "ia-broker-A",
            label: "首发账户 A",
            asOf: clock.now(),
            sourceAsOf: clock.now(),
            status: "ok" as const,
            lines: [
              {
                rawKey: "ia:A:USD",
                symbol: "USD",
                instrumentClass: "cash" as const,
                market: "US" as const,
                currency: "USD" as Currency,
                bucket: "cash",
                qty: "500" as Decimal,
              },
            ],
          };
          const accB = {
            externalKey: "ia-broker-B",
            label: "首发账户 B",
            asOf: clock.now(),
            sourceAsOf: clock.now(),
            status: "ok" as const,
            lines: [
              {
                rawKey: "ia:B:USD",
                symbol: "USD",
                instrumentClass: "cash" as const,
                market: "US" as const,
                currency: "USD" as Currency,
                bucket: "cash",
                qty: "1500" as Decimal,
              },
            ],
          };
          return { accounts: omitAccountB ? [accA] : [accA, accB] };
        },
      };

      let failInsertAccountB = true;
      const faultyRepo: typeof ledger.repo = {
        ...ledger.repo,
        insertAccount: (input, recordedAt) => {
          if (failInsertAccountB && input.source.kind === "connector" && input.source.externalKey === "ia-broker-B") {
            throw new Error("SQLITE_BUSY: injected INSERT account failure for account B");
          }
          return ledger.repo.insertAccount(input, recordedAt);
        },
      };

      const engine = new SyncEngine({
        db: ledger.db,
        repo: faultyRepo,
        sources: [{ connector: dualAccountConnector }],
        redactor,
        clock,
      });

      // Attempt 1: Account A inserts & captures ok; Account B fails during INSERT account (so DB `account` only has A!).
      const att1 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(fetchCalls).toBe(1);
      expect(att1.attempt).toBe(1);
      expect(att1.state).toBe("partial");

      const accountsAfterAtt1 = ledger.db.prepare("SELECT external_key FROM account WHERE connector_id = 205").all() as {
        readonly external_key: string;
      }[];
      expect(accountsAfterAtt1.map((r) => r.external_key)).toEqual(["ia-broker-A"]);

      const att1RunRow = ledger.db.prepare("SELECT state, error_json FROM run WHERE id = ?").get(att1.runId) as {
        readonly state: string;
        readonly error_json: string | null;
      };
      expect(att1RunRow.state).toBe("failed");
      expect(att1RunRow.error_json).toContain("failedSourceIds=khx");
      expect(att1RunRow.error_json).toMatch(/failedAccountHashes=khx:(?:[a-p]{4}\.){7}[a-p]{4}/);
      // Verify §8-G purge discipline: no account-level PII (externalKey / label) in run.error_json
      expect(att1RunRow.error_json).not.toContain("ia-broker-B");
      expect(att1RunRow.error_json).not.toContain("首发账户 B");

      // Attempt 2: Even if connector response omits Account B, retry MUST re-invoke connector (NOT skip it!)
      // and MUST NOT falsely seal the slot as succeeded!
      failInsertAccountB = false;
      omitAccountB = true;
      const att2 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(fetchCalls).toBe(2);
      expect(att2.attempt).toBe(2);
      expect(att2.state).toBe("partial");
      const att2RunRow = ledger.db.prepare("SELECT state FROM run WHERE id = ?").get(att2.runId) as { readonly state: string };
      expect(att2RunRow.state).toBe("failed");

      // Attempt 3: Connector returns both A and B -> skips already-ok A, inserts missing B + ok capture, seals slot succeeded!
      omitAccountB = false;
      const att3 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(fetchCalls).toBe(3);
      expect(att3.attempt).toBe(3);
      expect(att3.state).toBe("succeeded");

      const accountsAfterAtt3 = ledger.db
        .prepare("SELECT id, external_key FROM account WHERE connector_id = 205 ORDER BY external_key ASC")
        .all() as { readonly id: number; readonly external_key: string }[];
      expect(accountsAfterAtt3.map((r) => r.external_key)).toEqual(["ia-broker-A", "ia-broker-B"]);

      // Account A was NOT duplicated; Account B now has 1 ok capture for this slot
      const okCaptures = ledger.db
        .prepare(
          `SELECT c.account_id, COUNT(*) AS cnt
             FROM capture c
             JOIN run r ON r.id = c.run_id
            WHERE r.schedule_id = 'daily-snapshot'
              AND r.slot = '2026-03-27'
              AND c.status = 'ok'
            GROUP BY c.account_id`,
        )
        .all() as { readonly account_id: number; readonly cnt: number }[];
      expect(okCaptures).toHaveLength(2);
      expect(okCaptures.every((row) => row.cnt === 1)).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it("preserves an active main-thread running Run when a same-PID worker_threads Worker runs recoverInterruptedRuns() on the same SQLite DB (Round-3 Important 3)", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const dbPath = join(dir, "v10-round3-worker-threads.db");
    const ledger = await openLedgerWriter(dbPath);

    let releaseFetch!: () => void;
    let fetchStartedResolve!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      fetchStartedResolve = resolve;
    });
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    try {
      const redactor = new SecretRedactor();
      const clock = createFakeClock("2026-03-27T02:00:00.000Z");

      const pausedConnector: ReadOnlyConnector = {
        id: 210,
        kind: "okx",
        name: "PausedMainThreadSource",
        readOnly: true,
        transportMode: "replay",
        allowedOrigins: ["https://www.okx.com"],
        capabilities: ["holdings"],
        probe: async () => ({
          ok: true,
          connectorId: 210,
          kind: "okx",
          capabilities: ["holdings"],
          permissionAudit: {
            status: "verified_readonly",
            safe: true,
            grantedPermissions: ["read_only"],
            dangerousPermissions: [],
            warnings: [],
          },
          checkedAt: clock.now(),
        }),
        fetchHoldings: async () => {
          fetchStartedResolve();
          await fetchGate;
          return {
            accounts: [
              {
                externalKey: "wt-acc-1",
                label: "跨线程保护账户",
                asOf: clock.now(),
                sourceAsOf: clock.now(),
                status: "ok",
                lines: [],
              },
            ],
          };
        },
      };

      const mainEngine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector: pausedConnector }],
        redactor,
        clock,
        bootId: "main-thread-boot",
      });

      const handle = mainEngine.runManualSync();
      await fetchStarted;

      // Confirm DB records `pid:<pid>:tid:<mainThreadId>:main-thread-boot` and state === 'running'
      const beforeWorkerRow = ledger.db.prepare("SELECT state, boot_id FROM run WHERE id = ?").get(handle.runId) as {
        readonly state: string;
        readonly boot_id: string | null;
      };
      expect(beforeWorkerRow.state).toBe("running");
      expect(beforeWorkerRow.boot_id).toBe(`pid:${process.pid}:tid:${mainEngine.ownerThreadId}:main-thread-boot`);

      // Spawn a real same-PID node:worker_threads Worker that opens the same SQLite DB and invokes recoverInterruptedRuns().
      const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
      const workerCode = `
        import { existsSync } from "node:fs";
        import { registerHooks } from "node:module";
        import { fileURLToPath, pathToFileURL } from "node:url";
        import { parentPort, threadId, workerData } from "node:worker_threads";

        const pkgMap = {
          "@chaosland/kernel": pathToFileURL(workerData.repoRoot + "packages/kernel/src/index.ts").href,
          "@chaosland/ledger": pathToFileURL(workerData.repoRoot + "packages/ledger/src/index.ts").href,
          "@chaosland/connectors": pathToFileURL(workerData.repoRoot + "packages/connectors/src/index.ts").href,
          "@chaosland/host/db": pathToFileURL(workerData.repoRoot + "packages/host/src/db.ts").href,
        };

        registerHooks({
          resolve(specifier, context, nextResolve) {
            if (Object.hasOwn(pkgMap, specifier)) {
              return { url: pkgMap[specifier], shortCircuit: true };
            }
            if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
              const tsCandidate = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
              if (existsSync(fileURLToPath(tsCandidate))) {
                return { url: tsCandidate.href, shortCircuit: true };
              }
            }
            return nextResolve(specifier, context);
          },
        });

        const { openLedgerWriter } = await import("@chaosland/ledger");
        const { SyncEngine } = await import("@chaosland/connectors");

        const workerLedger = await openLedgerWriter(workerData.dbPath);
        try {
          const workerEngine = new SyncEngine({
            db: workerLedger.db,
            repo: workerLedger.repo,
            sources: [],
            bootId: "worker-thread-boot",
          });
          const recovered = workerEngine.recoverInterruptedRuns();
          const row = workerLedger.db.prepare("SELECT state FROM run WHERE id = ?").get(workerData.activeRunId);
          parentPort.postMessage({ workerThreadId: threadId, recovered, observedState: row?.state ?? null });
        } finally {
          workerLedger.close();
        }
      `;

      const workerResult = await new Promise<{
        readonly workerThreadId: number;
        readonly recovered: readonly number[];
        readonly observedState: string | null;
      }>((resolve, reject) => {
        const worker = new Worker(workerCode, {
          eval: true,
          workerData: { dbPath, repoRoot, activeRunId: handle.runId },
        });
        worker.once("message", (msg) => {
          resolve(msg as { workerThreadId: number; recovered: readonly number[]; observedState: string | null });
        });
        worker.once("error", reject);
        worker.once("exit", (code) => {
          if (code !== 0) reject(new Error(`Worker exited with non-zero code ${code}`));
        });
      });

      expect(workerResult.workerThreadId).not.toBe(mainEngine.ownerThreadId);
      expect(workerResult.recovered).toEqual([]);
      expect(workerResult.observedState).toBe("running");

      // Main-thread active Run MUST still be `running` and finish cleanly once released!
      const afterWorkerRow = ledger.db.prepare("SELECT state FROM run WHERE id = ?").get(handle.runId) as {
        readonly state: string;
      };
      expect(afterWorkerRow.state).toBe("running");

      releaseFetch();
      const finished = await handle.completion;
      expect(finished.state).toBe("succeeded");
      expect(finished.runPersisted).toBe(true);
    } finally {
      releaseFetch();
      ledger.close();
    }
  });

  it("keeps slot unsealed when unpersisted failed account B is omitted on retry even if a different new account C succeeds (Round-4 Bug 1)", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-round4-unpersisted-b-omitted-c-added.db"));
    try {
      const redactor = new SecretRedactor();
      const clock = createFakeClock("2026-03-27T02:00:00.000Z");

      // Block INSERT into account ONLY for external_key = 'acct-B' on attempt 1.
      ledger.db.exec(`
        CREATE TRIGGER block_acct_b_insert
        BEFORE INSERT ON account
        WHEN NEW.external_key = 'acct-B'
        BEGIN
          SELECT RAISE(ABORT, 'simulated account B insert failure');
        END;
      `);

      let fetchCallCount = 0;
      const connector: ReadOnlyConnector = {
        id: 211,
        kind: "snaptrade",
        name: "MultiAcctSource",
        readOnly: true,
        transportMode: "replay",
        allowedOrigins: ["https://api.snaptrade.com"],
        capabilities: ["holdings"],
        probe: async () => ({
          ok: true,
          connectorId: 211,
          kind: "snaptrade",
          capabilities: ["holdings"],
          permissionAudit: {
            status: "verified_readonly",
            safe: true,
            grantedPermissions: ["read_only"],
            dangerousPermissions: [],
            warnings: [],
          },
          checkedAt: clock.now(),
        }),
        fetchHoldings: async () => {
          fetchCallCount += 1;
          const baseA = {
            externalKey: "acct-A",
            label: "账户 A",
            asOf: clock.now(),
            sourceAsOf: clock.now(),
            status: "ok" as const,
            lines: [],
          };
          const baseB = {
            externalKey: "acct-B",
            label: "账户 B",
            asOf: clock.now(),
            sourceAsOf: clock.now(),
            status: "ok" as const,
            lines: [],
          };
          const baseC = {
            externalKey: "acct-C",
            label: "账户 C",
            asOf: clock.now(),
            sourceAsOf: clock.now(),
            status: "ok" as const,
            lines: [],
          };

          if (fetchCallCount === 1) {
            return { accounts: [baseA, baseB] };
          }
          if (fetchCallCount === 2) {
            // Retry omits B and returns brand-new account C instead — MUST NOT seal slot succeeded!
            return { accounts: [baseA, baseC] };
          }
          return { accounts: [baseA, baseB, baseC] };
        },
      };

      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector }],
        redactor,
        clock,
      });

      // Attempt 1: A succeeds, B fails INSERT account -> partial (persisted failed)
      const first = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(first.state).toBe("partial");
      expect(fetchCallCount).toBe(1);

      // Remove write fault before Attempt 2
      ledger.db.exec("DROP TRIGGER block_acct_b_insert");

      // Attempt 2: returns A + brand-new C (still missing B!) -> MUST remain partial & unsealed!
      const second = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(second.state).toBe("partial");
      expect(second.skipped).toBe(false);
      expect(fetchCallCount).toBe(2);

      const secondRunRow = ledger.db.prepare("SELECT state FROM run WHERE id = ?").get(second.runId) as {
        readonly state: string;
      };
      expect(secondRunRow.state).toBe("failed");

      // Attempt 3: finally returns A + B + C -> recovers B and seals slot as succeeded!
      const third = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(third.state).toBe("succeeded");
      expect(third.skipped).toBe(false);
      expect(fetchCallCount).toBe(3);

      const thirdRunRow = ledger.db.prepare("SELECT state FROM run WHERE id = ?").get(third.runId) as {
        readonly state: string;
      };
      expect(thirdRunRow.state).toBe("succeeded");

      // Verify all 3 accounts (A, B, C) are persisted with exactly one ok capture each in this slot.
      const accounts = ledger.db
        .prepare("SELECT external_key FROM account WHERE connector_id = 211 ORDER BY external_key ASC")
        .all() as { readonly external_key: string }[];
      expect(accounts.map((a) => a.external_key)).toEqual(["acct-A", "acct-B", "acct-C"]);
    } finally {
      ledger.close();
    }
  });

  it("recovers stale running Run left by an exited same-PID worker_threads Worker and allows fresh manual sync (Round-4 Bug 2)", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const dbPath = join(dir, "v10-round4-exited-worker-recovery.db");
    const ledger = await openLedgerWriter(dbPath);

    try {
      const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
      const workerCode = `
        import { existsSync } from "node:fs";
        import { registerHooks } from "node:module";
        import { fileURLToPath, pathToFileURL } from "node:url";
        import { parentPort, threadId, workerData } from "node:worker_threads";

        const pkgMap = {
          "@chaosland/kernel": pathToFileURL(workerData.repoRoot + "packages/kernel/src/index.ts").href,
          "@chaosland/ledger": pathToFileURL(workerData.repoRoot + "packages/ledger/src/index.ts").href,
          "@chaosland/connectors": pathToFileURL(workerData.repoRoot + "packages/connectors/src/index.ts").href,
          "@chaosland/host/db": pathToFileURL(workerData.repoRoot + "packages/host/src/db.ts").href,
        };

        registerHooks({
          resolve(specifier, context, nextResolve) {
            if (Object.hasOwn(pkgMap, specifier)) {
              return { url: pkgMap[specifier], shortCircuit: true };
            }
            if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
              const tsCandidate = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
              if (existsSync(fileURLToPath(tsCandidate))) {
                return { url: tsCandidate.href, shortCircuit: true };
              }
            }
            return nextResolve(specifier, context);
          },
        });

        const { openLedgerWriter } = await import("@chaosland/ledger");
        const { SyncEngine } = await import("@chaosland/connectors");

        const workerLedger = await openLedgerWriter(workerData.dbPath);
        const neverEndingConnector = {
          id: 212,
          kind: "okx",
          name: "StuckWorkerSource",
          readOnly: true,
          transportMode: "replay",
          allowedOrigins: ["https://www.okx.com"],
          capabilities: ["holdings"],
          probe: async () => ({
            ok: true,
            connectorId: 212,
            kind: "okx",
            capabilities: ["holdings"],
            permissionAudit: { status: "verified_readonly", safe: true, grantedPermissions: ["read_only"], dangerousPermissions: [], warnings: [] },
            checkedAt: "2026-03-27T02:00:00.000Z",
          }),
          fetchHoldings: async () => {
            const row = workerLedger.db.prepare("SELECT id FROM run WHERE state = 'running' ORDER BY id DESC LIMIT 1").get();
            parentPort.postMessage({ type: "started", runId: row.id, workerThreadId: threadId });
            await new Promise((resolve) => setTimeout(resolve, 60_000));
            return { accounts: [] };
          },
        };

        const workerEngine = new SyncEngine({
          db: workerLedger.db,
          repo: workerLedger.repo,
          sources: [{ connector: neverEndingConnector }],
          bootId: "exited-worker-boot",
        });
        const handle = workerEngine.runManualSync();
        await handle.completion;
      `;

      const worker = new Worker(workerCode, {
        eval: true,
        workerData: { dbPath, repoRoot },
      });

      const started = await new Promise<{ readonly runId: number; readonly workerThreadId: number }>((resolve, reject) => {
        worker.once("message", (msg) => {
          resolve(msg as { runId: number; workerThreadId: number });
        });
        worker.once("error", reject);
      });

      // While worker is STILL ALIVE and paused mid-fetch, main engine MUST NOT abandon its run.
      const clock = createFakeClock("2026-03-27T02:05:00.000Z");
      const freshConnector: ReadOnlyConnector = {
        id: 212,
        kind: "okx",
        name: "RecoveredMainSource",
        readOnly: true,
        transportMode: "replay",
        allowedOrigins: ["https://www.okx.com"],
        capabilities: ["holdings"],
        probe: async () => ({
          ok: true,
          connectorId: 212,
          kind: "okx",
          capabilities: ["holdings"],
          permissionAudit: {
            status: "verified_readonly",
            safe: true,
            grantedPermissions: ["read_only"],
            dangerousPermissions: [],
            warnings: [],
          },
          checkedAt: clock.now(),
        }),
        fetchHoldings: async () => ({
          accounts: [
            {
              externalKey: "recovered-acc-1",
              label: "恢复后账户",
              asOf: clock.now(),
              sourceAsOf: clock.now(),
              status: "ok",
              lines: [],
            },
          ],
        }),
      };

      const mainEngine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector: freshConnector }],
        clock,
        bootId: "main-recovery-boot",
      });

      expect(started.workerThreadId).not.toBe(mainEngine.ownerThreadId);
      expect(mainEngine.recoverInterruptedRuns()).toEqual([]);

      // Now terminate the worker abruptly (leaving the DB row stuck in `running`)!
      await worker.terminate();

      const stuckRow = ledger.db.prepare("SELECT state FROM run WHERE id = ?").get(started.runId) as {
        readonly state: string;
      };
      expect(stuckRow.state).toBe("running");

      // After worker exit, recoverInterruptedRuns() MUST abandon the dead worker's Run!
      const recovered = mainEngine.recoverInterruptedRuns();
      expect(recovered).toEqual([started.runId]);

      const abandonedRow = ledger.db.prepare("SELECT state FROM run WHERE id = ?").get(started.runId) as {
        readonly state: string;
      };
      expect(abandonedRow.state).toBe("abandoned");

      // Subsequent manual sync MUST create a brand-new Run and succeed (not reuse dead worker's Run).
      const freshHandle = mainEngine.runManualSync();
      expect(freshHandle.runId).not.toBe(started.runId);
      expect(freshHandle.reused).toBe(false);
      const freshResult = await freshHandle.completion;
      expect(freshResult.state).toBe("succeeded");
      expect(freshResult.runPersisted).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it("handles 25+ unpersisted failed accounts without 500-char sanitizeError truncation sealing slot prematurely", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-round5-25-unpersisted-accounts.db"));
    try {
      const redactor = new SecretRedactor();
      const clock = createFakeClock("2026-03-27T02:00:00.000Z");

      // Block INSERT into account for all 25 B-accounts on attempt 1.
      ledger.db.exec(`
        CREATE TRIGGER block_many_b_inserts
        BEFORE INSERT ON account
        WHEN NEW.external_key LIKE 'acct-B%'
        BEGIN
          SELECT RAISE(ABORT, 'simulated batch account insert failure');
        END;
      `);

      const makeAcc = (externalKey: string, label: string) => ({
        externalKey,
        label,
        asOf: clock.now(),
        sourceAsOf: clock.now(),
        status: "ok" as const,
        lines: [],
      });

      const accA = makeAcc("acct-A", "账户 A");
      const accC = makeAcc("acct-C", "账户 C");
      const accBs = Array.from({ length: 25 }, (_, i) => makeAcc(`acct-B${String(i + 1).padStart(2, "0")}`, `账户 B${i + 1}`));

      let fetchCalls = 0;
      const connector: ReadOnlyConnector = {
        id: 213,
        kind: "snaptrade",
        name: "BatchAcctSource",
        readOnly: true,
        transportMode: "replay",
        allowedOrigins: ["https://api.snaptrade.com"],
        capabilities: ["holdings"],
        probe: async () => ({
          ok: true,
          connectorId: 213,
          kind: "snaptrade",
          capabilities: ["holdings"],
          permissionAudit: {
            status: "verified_readonly",
            safe: true,
            grantedPermissions: ["read_only"],
            dangerousPermissions: [],
            warnings: [],
          },
          checkedAt: clock.now(),
        }),
        fetchHoldings: async () => {
          fetchCalls += 1;
          if (fetchCalls === 1) return { accounts: [accA, ...accBs] };
          if (fetchCalls === 2) return { accounts: [accA, accC] };
          if (fetchCalls === 3) return { accounts: [accA, ...accBs.slice(0, 20), accC] };
          return { accounts: [accA, ...accBs, accC] };
        },
      };

      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector }],
        redactor,
        clock,
      });

      // Attempt 1: A succeeds, 25 B-accounts fail INSERT account -> partial
      const att1 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att1.state).toBe("partial");
      const att1Row = ledger.db.prepare("SELECT error_json FROM run WHERE id = ?").get(att1.runId) as {
        readonly error_json: string;
      };
      expect(att1Row.error_json).toContain("failedAccountCounts=");
      expect(att1Row.error_json).not.toContain("[redacted]");
      expect(att1Row.error_json).not.toContain("acct-B");

      ledger.db.exec("DROP TRIGGER block_many_b_inserts");

      // Attempt 2: returns only A + C (all 25 B-accounts omitted) -> MUST stay partial (NOT succeeded!)
      const att2 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att2.state).toBe("partial");
      expect(att2.skipped).toBe(false);

      // Attempt 3: recovers 20 of 25 B-accounts -> still missing 5 -> MUST stay partial!
      const att3 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att3.state).toBe("partial");
      expect(att3.skipped).toBe(false);

      // Attempt 4: returns all 25 B-accounts -> recovers remaining 5 and seals succeeded!
      const att4 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att4.state).toBe("succeeded");
      expect(att4.skipped).toBe(false);
      expect(fetchCalls).toBe(4);
    } finally {
      ledger.close();
    }
  });

  it("recovers terminated same-PID Worker even when Worker starts before main thread imports SyncEngine and leaves zero lock files", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const dbPath = join(dir, "v10-round5-worker-before-import.db");
    const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
    const { execFileSync } = await import("node:child_process");
    const { readdirSync: fsReaddirSync } = await import("node:fs");
    const { dirname: pathDirname } = await import("node:path");

    const script = `
      import { existsSync, readdirSync } from "node:fs";
      import { registerHooks } from "node:module";
      import { dirname } from "node:path";
      import { fileURLToPath, pathToFileURL } from "node:url";
      import { Worker } from "node:worker_threads";

      const repoRoot = process.env.REPO_ROOT;
      const dbPath = process.env.DB_PATH;
      const pkgMap = {
        "@chaosland/kernel": pathToFileURL(repoRoot + "packages/kernel/src/index.ts").href,
        "@chaosland/ledger": pathToFileURL(repoRoot + "packages/ledger/src/index.ts").href,
        "@chaosland/connectors": pathToFileURL(repoRoot + "packages/connectors/src/index.ts").href,
        "@chaosland/host/db": pathToFileURL(repoRoot + "packages/host/src/db.ts").href,
      };
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (Object.hasOwn(pkgMap, specifier)) return { url: pkgMap[specifier], shortCircuit: true };
          if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
            const tsCandidate = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
            if (existsSync(fileURLToPath(tsCandidate))) return { url: tsCandidate.href, shortCircuit: true };
          }
          return nextResolve(specifier, context);
        },
      });

      // Spawn Worker BEFORE main thread ever imports @chaosland/connectors!
      const workerCode = \`
        import { existsSync } from "node:fs";
        import { registerHooks } from "node:module";
        import { fileURLToPath, pathToFileURL } from "node:url";
        import { parentPort, threadId, workerData } from "node:worker_threads";
        const pkgMap = {
          "@chaosland/kernel": pathToFileURL(workerData.repoRoot + "packages/kernel/src/index.ts").href,
          "@chaosland/ledger": pathToFileURL(workerData.repoRoot + "packages/ledger/src/index.ts").href,
          "@chaosland/connectors": pathToFileURL(workerData.repoRoot + "packages/connectors/src/index.ts").href,
          "@chaosland/host/db": pathToFileURL(workerData.repoRoot + "packages/host/src/db.ts").href,
        };
        registerHooks({
          resolve(specifier, context, nextResolve) {
            if (Object.hasOwn(pkgMap, specifier)) return { url: pkgMap[specifier], shortCircuit: true };
            if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
              const tsCandidate = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
              if (existsSync(fileURLToPath(tsCandidate))) return { url: tsCandidate.href, shortCircuit: true };
            }
            return nextResolve(specifier, context);
          },
        });
        const { openLedgerWriter } = await import("@chaosland/ledger");
        const { SyncEngine } = await import("@chaosland/connectors");
        const ledger = await openLedgerWriter(workerData.dbPath);
        const conn = {
          id: 214, kind: "okx", name: "EarlyWorker", readOnly: true, transportMode: "replay",
          allowedOrigins: ["https://www.okx.com"], capabilities: ["holdings"],
          probe: async () => ({ ok: true, connectorId: 214, kind: "okx", capabilities: ["holdings"], permissionAudit: { status: "verified_readonly", safe: true, grantedPermissions: ["read_only"], dangerousPermissions: [], warnings: [] }, checkedAt: "2026-03-27T02:00:00.000Z" }),
          fetchHoldings: async () => {
            const row = ledger.db.prepare("SELECT id FROM run WHERE state = 'running' ORDER BY id DESC LIMIT 1").get();
            parentPort.postMessage({ runId: row.id, tid: threadId });
            await new Promise((r) => setTimeout(r, 60000));
            return { accounts: [] };
          },
        };
        const eng = new SyncEngine({ db: ledger.db, repo: ledger.repo, sources: [{ connector: conn }], bootId: "early-worker" });
        await eng.runManualSync().completion;
      \`;

      const worker = new Worker(workerCode, { eval: true, workerData: { dbPath, repoRoot } });
      const started = await new Promise((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
      });

      // ONLY NOW does main thread import @chaosland/connectors!
      const { openLedgerWriter } = await import("@chaosland/ledger");
      const { SyncEngine } = await import("@chaosland/connectors");
      const mainLedger = await openLedgerWriter(dbPath);
      const okConn = {
        id: 214, kind: "okx", name: "MainRecovered", readOnly: true, transportMode: "replay",
        allowedOrigins: ["https://www.okx.com"], capabilities: ["holdings"],
        probe: async () => ({ ok: true, connectorId: 214, kind: "okx", capabilities: ["holdings"], permissionAudit: { status: "verified_readonly", safe: true, grantedPermissions: ["read_only"], dangerousPermissions: [], warnings: [] }, checkedAt: "2026-03-27T02:05:00.000Z" }),
        fetchHoldings: async () => ({ accounts: [] }),
      };
      const mainEngine = new SyncEngine({ db: mainLedger.db, repo: mainLedger.repo, sources: [{ connector: okConn }], bootId: "late-main" });

      const recoveredWhileAlive = mainEngine.recoverInterruptedRuns();
      await worker.terminate();
      const recoveredAfterTerminate = mainEngine.recoverInterruptedRuns();
      const fresh = mainEngine.runManualSync();
      const freshRes = await fresh.completion;
      mainLedger.close();

      const dbDir = dirname(dbPath);
      const remaining = existsSync(dbDir) ? readdirSync(dbDir).filter((f) => f.includes(".sync-lock-")) : [];
      console.log(JSON.stringify({
        workerRunId: started.runId,
        recoveredWhileAlive,
        recoveredAfterTerminate,
        freshRunId: fresh.runId,
        freshState: freshRes.state,
        remainingLocks: remaining,
      }));
    `;

    const rawOut = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, REPO_ROOT: repoRoot, DB_PATH: dbPath },
      encoding: "utf8",
      timeout: 30_000,
    });
    const lastLine = rawOut.trim().split("\n").pop() ?? "";
    const parsed = JSON.parse(lastLine) as {
      readonly workerRunId: number;
      readonly recoveredWhileAlive: readonly number[];
      readonly recoveredAfterTerminate: readonly number[];
      readonly freshRunId: number;
      readonly freshState: string;
      readonly remainingLocks: readonly string[];
    };

    expect(parsed.recoveredWhileAlive).toEqual([]);
    expect(parsed.recoveredAfterTerminate).toEqual([parsed.workerRunId]);
    expect(parsed.freshRunId).not.toBe(parsed.workerRunId);
    expect(parsed.freshState).toBe("succeeded");
    expect(parsed.remainingLocks).toEqual([]);
    expect(fsReaddirSync(pathDirname(dbPath)).filter((f) => f.includes(".sync-lock-"))).toEqual([]);
  });

  it("handles 8-digit sourceId (10000000) with 25 unpersisted accounts without redacting retry markers", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-round6-8digit-sourceid.db"));
    try {
      const redactor = new SecretRedactor();
      const clock = createFakeClock("2026-03-27T02:00:00.000Z");

      ledger.db.exec(`
        CREATE TRIGGER block_8digit_b_inserts
        BEFORE INSERT ON account
        WHEN NEW.external_key LIKE 'acct-B%'
        BEGIN
          SELECT RAISE(ABORT, 'simulated 8-digit source account insert failure');
        END;
      `);

      const makeAcc = (externalKey: string, label: string) => ({
        externalKey,
        label,
        asOf: clock.now(),
        sourceAsOf: clock.now(),
        status: "ok" as const,
        lines: [],
      });

      const accA = makeAcc("acct-A", "账户 A");
      const accC = makeAcc("acct-C", "账户 C");
      const accBs = Array.from({ length: 25 }, (_, i) => makeAcc(`acct-B${String(i + 1).padStart(2, "0")}`, `账户 B${i + 1}`));

      const largeSourceId = 10_000_000;
      let fetchCalls = 0;
      const connector: ReadOnlyConnector = {
        id: largeSourceId,
        kind: "snaptrade",
        name: "LargeIdSource",
        readOnly: true,
        transportMode: "replay",
        allowedOrigins: ["https://api.snaptrade.com"],
        capabilities: ["holdings"],
        probe: async () => ({
          ok: true,
          connectorId: largeSourceId,
          kind: "snaptrade",
          capabilities: ["holdings"],
          permissionAudit: {
            status: "verified_readonly",
            safe: true,
            grantedPermissions: ["read_only"],
            dangerousPermissions: [],
            warnings: [],
          },
          checkedAt: clock.now(),
        }),
        fetchHoldings: async () => {
          fetchCalls += 1;
          if (fetchCalls === 1) return { accounts: [accA, ...accBs] };
          if (fetchCalls === 2) return { accounts: [accA, accC] };
          return { accounts: [accA, ...accBs, accC] };
        },
      };

      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector }],
        redactor,
        clock,
      });

      const att1 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att1.state).toBe("partial");
      const att1Row = ledger.db.prepare("SELECT error_json FROM run WHERE id = ?").get(att1.runId) as {
        readonly error_json: string;
      };
      expect(att1Row.error_json).not.toContain("[redacted]");
      expect(att1Row.error_json).not.toContain("acct-B");

      ledger.db.exec("DROP TRIGGER block_8digit_b_inserts");

      // Retry returning only A + C MUST stay partial (not succeeded).
      const att2 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att2.state).toBe("partial");
      expect(att2.skipped).toBe(false);

      // Final retry returning all 25 B-accounts seals succeeded.
      const att3 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att3.state).toBe("succeeded");
      expect(fetchCalls).toBe(3);
    } finally {
      ledger.close();
    }
  });

  it("tracks all 120 unpersisted failed accounts without overflow so omitting 1 and adding unrelated account X never seals succeeded", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-round6-120-unpersisted-accounts.db"));
    try {
      const redactor = new SecretRedactor();
      const clock = createFakeClock("2026-03-27T02:00:00.000Z");

      ledger.db.exec(`
        CREATE TRIGGER block_120_b_inserts
        BEFORE INSERT ON account
        WHEN NEW.external_key LIKE 'acct-B%'
        BEGIN
          SELECT RAISE(ABORT, 'simulated 120 account insert failure');
        END;
      `);

      const makeAcc = (externalKey: string, label: string) => ({
        externalKey,
        label,
        asOf: clock.now(),
        sourceAsOf: clock.now(),
        status: "ok" as const,
        lines: [],
      });

      const accA = makeAcc("acct-A", "账户 A");
      const accX = makeAcc("acct-X", "无关新账户 X");
      const accBs = Array.from({ length: 120 }, (_, i) => makeAcc(`acct-B${String(i + 1).padStart(3, "0")}`, `账户 B${i + 1}`));

      let fetchCalls = 0;
      const connector: ReadOnlyConnector = {
        id: 215,
        kind: "snaptrade",
        name: "HugeBatchSource",
        readOnly: true,
        transportMode: "replay",
        allowedOrigins: ["https://api.snaptrade.com"],
        capabilities: ["holdings"],
        probe: async () => ({
          ok: true,
          connectorId: 215,
          kind: "snaptrade",
          capabilities: ["holdings"],
          permissionAudit: {
            status: "verified_readonly",
            safe: true,
            grantedPermissions: ["read_only"],
            dangerousPermissions: [],
            warnings: [],
          },
          checkedAt: clock.now(),
        }),
        fetchHoldings: async () => {
          fetchCalls += 1;
          if (fetchCalls === 1) return { accounts: [accA, ...accBs] };
          // Attempt 2: recovers 119 of the 120 (omitting the 120th overflowed account!) + adds unrelated accX
          if (fetchCalls === 2) return { accounts: [accA, ...accBs.slice(0, 119), accX] };
          // Attempt 3: finally returns the omitted 120th account
          return { accounts: [accA, ...accBs, accX] };
        },
      };

      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector }],
        redactor,
        clock,
      });

      const att1 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att1.state).toBe("partial");

      // Verify setting stores non-PII fingerprints only (zero raw external_key strings)
      const settingRaw = ledger.repo.getSetting(`sync.retry.unpersisted.run.${att1.runId}`);
      expect(settingRaw).not.toBeNull();
      expect(settingRaw).not.toContain("acct-B");

      ledger.db.exec("DROP TRIGGER block_120_b_inserts");

      // Attempt 2 omits 1 of the 120 failed accounts and substitutes unrelated accX -> MUST stay partial!
      const att2 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att2.state).toBe("partial");
      expect(att2.skipped).toBe(false);

      // Attempt 3 recovers the missing 120th account -> seals succeeded!
      const att3 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att3.state).toBe("succeeded");
      expect(fetchCalls).toBe(3);
    } finally {
      ledger.close();
    }
  });

  it("preserves cross-Worker liveness and cleans all lock files even when main thread and Worker have different TMPDIR", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const workerTmpDir = createTempDir();
    dirsToCleanup.push(workerTmpDir);
    const dbPath = join(dir, "v10-round6-diff-tmpdir.db");
    const ledger = await openLedgerWriter(dbPath);
    const { readdirSync: fsReaddirSync } = await import("node:fs");

    try {
      const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
      const workerCode = `
        import { existsSync } from "node:fs";
        import { registerHooks } from "node:module";
        import { fileURLToPath, pathToFileURL } from "node:url";
        import { parentPort, threadId, workerData } from "node:worker_threads";

        const pkgMap = {
          "@chaosland/kernel": pathToFileURL(workerData.repoRoot + "packages/kernel/src/index.ts").href,
          "@chaosland/ledger": pathToFileURL(workerData.repoRoot + "packages/ledger/src/index.ts").href,
          "@chaosland/connectors": pathToFileURL(workerData.repoRoot + "packages/connectors/src/index.ts").href,
          "@chaosland/host/db": pathToFileURL(workerData.repoRoot + "packages/host/src/db.ts").href,
        };
        registerHooks({
          resolve(specifier, context, nextResolve) {
            if (Object.hasOwn(pkgMap, specifier)) return { url: pkgMap[specifier], shortCircuit: true };
            if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
              const tsCandidate = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
              if (existsSync(fileURLToPath(tsCandidate))) return { url: tsCandidate.href, shortCircuit: true };
            }
            return nextResolve(specifier, context);
          },
        });

        const { openLedgerWriter } = await import("@chaosland/ledger");
        const { SyncEngine } = await import("@chaosland/connectors");
        const wLedger = await openLedgerWriter(workerData.dbPath);
        const conn = {
          id: 216, kind: "okx", name: "DiffTmpdirWorker", readOnly: true, transportMode: "replay",
          allowedOrigins: ["https://www.okx.com"], capabilities: ["holdings"],
          probe: async () => ({ ok: true, connectorId: 216, kind: "okx", capabilities: ["holdings"], permissionAudit: { status: "verified_readonly", safe: true, grantedPermissions: ["read_only"], dangerousPermissions: [], warnings: [] }, checkedAt: "2026-03-27T02:00:00.000Z" }),
          fetchHoldings: async () => {
            const row = wLedger.db.prepare("SELECT id FROM run WHERE state = 'running' ORDER BY id DESC LIMIT 1").get();
            parentPort.postMessage({ runId: row.id, tid: threadId });
            await new Promise((r) => setTimeout(r, 60_000));
            return { accounts: [] };
          },
        };
        const eng = new SyncEngine({ db: wLedger.db, repo: wLedger.repo, sources: [{ connector: conn }], bootId: "diff-tmpdir-worker" });
        await eng.runManualSync().completion;
      `;

      const worker = new Worker(workerCode, {
        eval: true,
        env: { ...process.env, TMPDIR: workerTmpDir },
        workerData: { dbPath, repoRoot },
      });

      const started = await new Promise<{ readonly runId: number; readonly tid: number }>((resolve, reject) => {
        worker.once("message", (msg) => resolve(msg as { runId: number; tid: number }));
        worker.once("error", reject);
      });

      const mainEngine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [],
        bootId: "diff-tmpdir-main",
      });

      // Live Worker with different TMPDIR MUST NOT be falsely abandoned!
      expect(mainEngine.recoverInterruptedRuns()).toEqual([]);

      await worker.terminate();

      // After terminate, recovery marks it abandoned AND leaves zero lock files anywhere.
      expect(mainEngine.recoverInterruptedRuns()).toEqual([started.runId]);
      expect(fsReaddirSync(dir).filter((f) => f.includes(".sync-lock-"))).toEqual([]);
      expect(fsReaddirSync(workerTmpDir).filter((f) => f.endsWith(".lock"))).toEqual([]);
    } finally {
      ledger.close();
    }
  });

  it("fails closed without committing a running Run row when lock file creation fails", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const dbPath = join(dir, "v10-round6-lock-fail-closed.db");
    const ledger = await openLedgerWriter(dbPath);
    const { chmodSync } = await import("node:fs");

    try {
      // Trigger WAL creation while directory is writable so SQLite itself can still write to WAL,
      // then make the directory read-only so creating a new `.sync-lock-*` file fails with EACCES/SQLITE_CANTOPEN.
      ledger.repo.setSetting("preflight.wal", "ok");
      chmodSync(dir, 0o500);

      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [],
        clock: createFakeClock("2026-03-27T02:00:00.000Z"),
        bootId: "fail-closed-lock-test",
      });

      expect(() => engine.runManualSync()).toThrow(/无法创建同步运行锁文件/);
      expect(() => engine.runScheduledSlot("daily-snapshot", "2026-03-27")).toThrow(/无法创建同步运行锁文件/);

      const runningCount = (
        ledger.db.prepare("SELECT COUNT(*) AS cnt FROM run WHERE state = 'running'").get() as { readonly cnt: number }
      ).cnt;
      expect(runningCount).toBe(0);
    } finally {
      chmodSync(dir, 0o700);
      ledger.close();
    }
  });

  it("fails closed on retry instead of sealing succeeded when setting write fails on 120+ unpersisted failed accounts", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-round7-setting-write-fail-overflow.db"));
    try {
      const redactor = new SecretRedactor();
      const clock = createFakeClock("2026-03-27T02:00:00.000Z");

      ledger.db.exec(`
        CREATE TRIGGER block_120_b_inserts_r7
        BEFORE INSERT ON account
        WHEN NEW.external_key LIKE 'acct-B%'
        BEGIN
          SELECT RAISE(ABORT, 'simulated 120 account insert failure');
        END;
        CREATE TRIGGER block_setting_retry_meta_r7
        BEFORE INSERT ON setting
        WHEN NEW.key LIKE 'sync.retry.unpersisted.run.%'
        BEGIN
          SELECT RAISE(ABORT, 'simulated setting write failure');
        END;
      `);

      const makeAcc = (externalKey: string, label: string) => ({
        externalKey,
        label,
        asOf: clock.now(),
        sourceAsOf: clock.now(),
        status: "ok" as const,
        lines: [],
      });

      const accA = makeAcc("acct-A", "账户 A");
      const accX = makeAcc("acct-X", "无关新账户 X");
      const accBs = Array.from({ length: 120 }, (_, i) => makeAcc(`acct-B${String(i + 1).padStart(3, "0")}`, `账户 B${i + 1}`));

      let fetchCalls = 0;
      const connector: ReadOnlyConnector = {
        id: 217,
        kind: "snaptrade",
        name: "SettingFailSource",
        readOnly: true,
        transportMode: "replay",
        allowedOrigins: ["https://api.snaptrade.com"],
        capabilities: ["holdings"],
        probe: async () => ({
          ok: true,
          connectorId: 217,
          kind: "snaptrade",
          capabilities: ["holdings"],
          permissionAudit: {
            status: "verified_readonly",
            safe: true,
            grantedPermissions: ["read_only"],
            dangerousPermissions: [],
            warnings: [],
          },
          checkedAt: clock.now(),
        }),
        fetchHoldings: async () => {
          fetchCalls += 1;
          if (fetchCalls === 1) return { accounts: [accA, ...accBs] };
          return { accounts: [accA, ...accBs.slice(0, 119), accX] };
        },
      };

      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector }],
        redactor,
        clock,
      });

      const att1 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att1.state).toBe("partial");
      const att1Row = ledger.db.prepare("SELECT error_json FROM run WHERE id = ?").get(att1.runId) as {
        readonly error_json: string;
      };
      expect(att1Row.error_json).toContain("failedAccountOverflow=");
      expect(att1Row.error_json).not.toContain("[redacted]");

      ledger.db.exec("DROP TRIGGER block_120_b_inserts_r7; DROP TRIGGER block_setting_retry_meta_r7;");

      // Retry omitting 1 of the 120 accounts + substituting unrelated accX MUST NOT seal succeeded!
      const att2 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att2.state).toBe("partial");
      expect(att2.skipped).toBe(false);
    } finally {
      ledger.close();
    }
  });

  it("enforces unpersisted fingerprints stored in latest abandoned Run's own setting after finishRun() failure", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-round7-abandoned-own-setting.db"));
    try {
      const redactor = new SecretRedactor();
      const clock = createFakeClock("2026-03-27T02:00:00.000Z");

      ledger.db.exec(`
        CREATE TRIGGER block_120_b_inserts_abandoned
        BEFORE INSERT ON account
        WHEN NEW.external_key LIKE 'acct-B%'
        BEGIN
          SELECT RAISE(ABORT, 'simulated 120 account insert failure');
        END;
        CREATE TRIGGER block_finish_run_failed_r7
        BEFORE UPDATE OF state ON run
        WHEN NEW.state = 'failed'
        BEGIN
          SELECT RAISE(ABORT, 'simulated finishRun failure');
        END;
      `);

      const makeAcc = (externalKey: string, label: string) => ({
        externalKey,
        label,
        asOf: clock.now(),
        sourceAsOf: clock.now(),
        status: "ok" as const,
        lines: [],
      });

      const accA = makeAcc("acct-A", "账户 A");
      const accX = makeAcc("acct-X", "无关新账户 X");
      const accBs = Array.from({ length: 120 }, (_, i) => makeAcc(`acct-B${String(i + 1).padStart(3, "0")}`, `账户 B${i + 1}`));

      let fetchCalls = 0;
      const connector: ReadOnlyConnector = {
        id: 218,
        kind: "snaptrade",
        name: "AbandonedSettingSource",
        readOnly: true,
        transportMode: "replay",
        allowedOrigins: ["https://api.snaptrade.com"],
        capabilities: ["holdings"],
        probe: async () => ({
          ok: true,
          connectorId: 218,
          kind: "snaptrade",
          capabilities: ["holdings"],
          permissionAudit: {
            status: "verified_readonly",
            safe: true,
            grantedPermissions: ["read_only"],
            dangerousPermissions: [],
            warnings: [],
          },
          checkedAt: clock.now(),
        }),
        fetchHoldings: async () => {
          fetchCalls += 1;
          if (fetchCalls === 1) return { accounts: [accA, ...accBs] };
          if (fetchCalls === 2) return { accounts: [accA, ...accBs.slice(0, 119), accX] };
          return { accounts: [accA, ...accBs, accX] };
        },
      };

      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector }],
        redactor,
        clock,
      });

      // Attempt 1: setting written with all 120 128-bit fingerprints, then finishRun() fails -> row stays `running`
      const att1 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att1.runPersisted).toBe(false);
      expect(ledger.repo.getSetting(`sync.retry.unpersisted.run.${att1.runId}`)).not.toBeNull();

      ledger.db.exec("DROP TRIGGER block_120_b_inserts_abandoned; DROP TRIGGER block_finish_run_failed_r7;");

      // Recover Attempt 1 -> transitions to `abandoned`
      expect(engine.recoverInterruptedRuns()).toEqual([att1.runId]);

      // Attempt 2 omits the 120th account and substitutes unrelated accX -> MUST read abandoned Attempt 1's own setting and stay partial!
      const att2 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att2.state).toBe("partial");
      expect(att2.skipped).toBe(false);

      // Attempt 3 recovers the omitted 120th account -> seals succeeded!
      const att3 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att3.state).toBe("succeeded");
      expect(fetchCalls).toBe(3);
    } finally {
      ledger.close();
    }
  });

  it("cleans up .lock and .lock-journal files when recovering a Run left behind by a SIGKILLed child process", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const dbPath = join(dir, "v10-round7-cross-pid-sigkill.db");
    const ledger = await openLedgerWriter(dbPath);
    const { spawn } = await import("node:child_process");
    const { readdirSync: fsReaddirSync } = await import("node:fs");
    const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

    try {
      const childScript = `
        import { existsSync } from "node:fs";
        import { registerHooks } from "node:module";
        import { fileURLToPath, pathToFileURL } from "node:url";
        const repoRoot = process.env.REPO_ROOT;
        const dbPath = process.env.DB_PATH;
        const pkgMap = {
          "@chaosland/kernel": pathToFileURL(repoRoot + "packages/kernel/src/index.ts").href,
          "@chaosland/ledger": pathToFileURL(repoRoot + "packages/ledger/src/index.ts").href,
          "@chaosland/connectors": pathToFileURL(repoRoot + "packages/connectors/src/index.ts").href,
          "@chaosland/host/db": pathToFileURL(repoRoot + "packages/host/src/db.ts").href,
        };
        registerHooks({
          resolve(specifier, context, nextResolve) {
            if (Object.hasOwn(pkgMap, specifier)) return { url: pkgMap[specifier], shortCircuit: true };
            if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
              const tsCandidate = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
              if (existsSync(fileURLToPath(tsCandidate))) return { url: tsCandidate.href, shortCircuit: true };
            }
            return nextResolve(specifier, context);
          },
        });
        const { openLedgerWriter } = await import("@chaosland/ledger");
        const { SyncEngine } = await import("@chaosland/connectors");
        const cLedger = await openLedgerWriter(dbPath);
        const conn = {
          id: 219, kind: "okx", name: "SigkillChild", readOnly: true, transportMode: "replay",
          allowedOrigins: ["https://www.okx.com"], capabilities: ["holdings"],
          probe: async () => ({ ok: true, connectorId: 219, kind: "okx", capabilities: ["holdings"], permissionAudit: { status: "verified_readonly", safe: true, grantedPermissions: ["read_only"], dangerousPermissions: [], warnings: [] }, checkedAt: "2026-03-27T02:00:00.000Z" }),
          fetchHoldings: async () => {
            const row = cLedger.db.prepare("SELECT id FROM run WHERE state = 'running' ORDER BY id DESC LIMIT 1").get();
            process.stdout.write(JSON.stringify({ runId: row.id, pid: process.pid }) + "\\n");
            await new Promise((r) => setTimeout(r, 60_000));
            return { accounts: [] };
          },
        };
        const eng = new SyncEngine({ db: cLedger.db, repo: cLedger.repo, sources: [{ connector: conn }], bootId: "sigkill-child" });
        await eng.runManualSync().completion;
      `;

      const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
        env: { ...process.env, REPO_ROOT: repoRoot, DB_PATH: dbPath },
        stdio: ["ignore", "pipe", "pipe"],
      });

      const started = await new Promise<{ readonly runId: number; readonly pid: number }>((resolve, reject) => {
        let buf = "";
        child.stdout.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl !== -1) {
            try {
              resolve(JSON.parse(buf.slice(0, nl)) as { runId: number; pid: number });
            } catch (e) {
              reject(e);
            }
          }
        });
        child.once("error", reject);
        child.once("exit", (code) => {
          reject(new Error(`child exited prematurely with ${code}`));
        });
      });

      // Abruptly SIGKILL the child process so its process exit handler cannot run and `.lock` / `.lock-journal` stay on disk.
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
      });

      // Confirm lock artifacts exist before recovery, then vanish completely after recoverInterruptedRuns().
      const beforeLocks = fsReaddirSync(dir).filter((f) => f.includes(".sync-lock-"));
      expect(beforeLocks.length).toBeGreaterThan(0);

      const mainEngine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [],
        bootId: "sigkill-parent",
      });
      expect(mainEngine.recoverInterruptedRuns()).toEqual([started.runId]);

      const afterLocks = fsReaddirSync(dir).filter((f) => f.includes(".sync-lock-"));
      expect(afterLocks).toEqual([]);
    } finally {
      ledger.close();
    }
  });

  it("propagates prior overflow across failed -> abandoned (with own setting) -> retry without falsely sealing succeeded", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-round8-failed-abandoned-overflow.db"));
    try {
      const redactor = new SecretRedactor();
      const clock = createFakeClock("2026-03-27T02:00:00.000Z");

      ledger.db.exec(`
        CREATE TRIGGER block_120_b_r8
        BEFORE INSERT ON account
        WHEN NEW.external_key LIKE 'acct-B%'
        BEGIN
          SELECT RAISE(ABORT, 'simulated 120 account insert failure');
        END;
        CREATE TRIGGER block_setting_r8
        BEFORE INSERT ON setting
        WHEN NEW.key LIKE 'sync.retry.unpersisted.run.%'
        BEGIN
          SELECT RAISE(ABORT, 'simulated setting write failure');
        END;
      `);

      const makeAcc = (externalKey: string, label: string) => ({
        externalKey,
        label,
        asOf: clock.now(),
        sourceAsOf: clock.now(),
        status: "ok" as const,
        lines: [],
      });

      const accA = makeAcc("acct-A", "账户 A");
      const accX = makeAcc("acct-X", "无关账户 X");
      const accBs = Array.from({ length: 120 }, (_, i) => makeAcc(`acct-B${String(i + 1).padStart(3, "0")}`, `账户 B${i + 1}`));

      let fetchCalls = 0;
      const connector: ReadOnlyConnector = {
        id: 220,
        kind: "snaptrade",
        name: "OverflowChainSource",
        readOnly: true,
        transportMode: "replay",
        allowedOrigins: ["https://api.snaptrade.com"],
        capabilities: ["holdings"],
        probe: async () => ({
          ok: true,
          connectorId: 220,
          kind: "snaptrade",
          capabilities: ["holdings"],
          permissionAudit: {
            status: "verified_readonly",
            safe: true,
            grantedPermissions: ["read_only"],
            dangerousPermissions: [],
            warnings: [],
          },
          checkedAt: clock.now(),
        }),
        fetchHoldings: async () => {
          fetchCalls += 1;
          if (fetchCalls === 1) return { accounts: [accA, ...accBs] };
          // Attempt 2: recovers 119 accounts, omits the 120th (whose hash overflowed Attempt 1's error_json)
          if (fetchCalls === 2) return { accounts: [accA, ...accBs.slice(0, 119)] };
          // Attempt 3: substitutes unrelated accX for the omitted 120th account
          return { accounts: [accA, ...accBs.slice(0, 119), accX] };
        },
      };

      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector }],
        redactor,
        clock,
      });

      // Attempt 1: 120 accounts fail + setting write blocked -> failed with overflow marker
      const att1 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att1.state).toBe("partial");

      // Attempt 2: allow account inserts + setting write, but block finishRun -> later recovered as abandoned
      ledger.db.exec(`
        DROP TRIGGER block_120_b_r8;
        DROP TRIGGER block_setting_r8;
        CREATE TRIGGER block_finish_run_r8
        BEFORE UPDATE OF state ON run
        WHEN NEW.state = 'failed'
        BEGIN
          SELECT RAISE(ABORT, 'simulated finishRun failure');
        END;
      `);
      const att2 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att2.runPersisted).toBe(false);
      expect(ledger.repo.getSetting(`sync.retry.unpersisted.run.${att2.runId}`)).not.toBeNull();

      ledger.db.exec("DROP TRIGGER block_finish_run_r8;");
      expect(engine.recoverInterruptedRuns()).toEqual([att2.runId]);

      // Attempt 3: substitutes unrelated accX -> MUST remain partial (persisted failed), NEVER succeeded!
      const att3 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att3.state).toBe("partial");

      const states = (
        ledger.db
          .prepare("SELECT state FROM run WHERE schedule_id = 'daily-snapshot' AND slot = '2026-03-27' ORDER BY attempt ASC")
          .all() as { readonly state: string }[]
      ).map((r) => r.state);
      expect(states).toEqual(["failed", "abandoned", "failed"]);
    } finally {
      ledger.close();
    }
  });

  it("places retryOverflow=y at byte 0 of Frame 0 when 48 sources fail unpersisted accounts with setting write blocked", async () => {
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const ledger = await openLedgerWriter(join(dir, "v10-round8-48-sources-overflow.db"));
    try {
      const redactor = new SecretRedactor();
      const clock = createFakeClock("2026-03-27T02:00:00.000Z");

      ledger.db.exec(`
        CREATE TRIGGER block_48_fail_r8
        BEFORE INSERT ON account
        WHEN NEW.external_key LIKE 'fail-%'
        BEGIN
          SELECT RAISE(ABORT, 'simulated 48-source account insert failure');
        END;
        CREATE TRIGGER block_setting_48_r8
        BEFORE INSERT ON setting
        WHEN NEW.key LIKE 'sync.retry.unpersisted.run.%'
        BEGIN
          SELECT RAISE(ABORT, 'simulated setting write failure');
        END;
      `);

      let round = 0;
      const sources = Array.from({ length: 48 }, (_, idx) => {
        const connectorId = 300 + idx;
        const okKey = `ok-${idx}`;
        const failKey = `fail-${idx}`;
        const connector: ReadOnlyConnector = {
          id: connectorId,
          kind: "snaptrade",
          name: `Source-${idx}`,
          readOnly: true,
          transportMode: "replay",
          allowedOrigins: ["https://api.snaptrade.com"],
          capabilities: ["holdings"],
          probe: async () => ({
            ok: true,
            connectorId,
            kind: "snaptrade",
            capabilities: ["holdings"],
            permissionAudit: {
              status: "verified_readonly",
              safe: true,
              grantedPermissions: ["read_only"],
              dangerousPermissions: [],
              warnings: [],
            },
            checkedAt: clock.now(),
          }),
          fetchHoldings: async () => {
            const okAcc = {
              externalKey: okKey,
              label: `OK ${idx}`,
              asOf: clock.now(),
              sourceAsOf: clock.now(),
              status: "ok" as const,
              lines: [],
            };
            const targetKey = round === 2 && idx === 47 ? "unrelated-X" : failKey;
            const secondAcc = {
              externalKey: targetKey,
              label: targetKey,
              asOf: clock.now(),
              sourceAsOf: clock.now(),
              status: "ok" as const,
              lines: [],
            };
            return { accounts: [okAcc, secondAcc] };
          },
        };
        return { connector };
      });

      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources,
        redactor,
        clock,
      });

      // Attempt 1: 48 sources each fail 1 account + setting write blocked -> retryOverflow=y must survive 500-char cap!
      round = 1;
      const att1 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att1.state).toBe("partial");
      const att1Row = ledger.db.prepare("SELECT error_json FROM run WHERE id = ?").get(att1.runId) as {
        readonly error_json: string;
      };
      expect(att1Row.error_json).toContain("retryOverflow=y;");

      ledger.db.exec("DROP TRIGGER block_48_fail_r8; DROP TRIGGER block_setting_48_r8;");

      // Attempt 2: 47 sources return original account, 48th substitutes unrelated-X -> MUST NOT seal succeeded!
      round = 2;
      const att2 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
      expect(att2.state).toBe("partial");
      expect(att2.skipped).toBe(false);
    } finally {
      ledger.close();
    }
  });

  it("handles RAISE(IGNORE) on setting write and SecretRedactor colliding with 'Overflow' or 'unpersisted' without sealing succeeded or leaking raw bytes", async () => {
    const variants = [
      { name: "raise-ignore", secret: null },
      { name: "redacted-overflow", secret: "Overflow" },
      { name: "redacted-setting-key", secret: "unpersisted" },
    ] as const;
    let secretAssertionsRan = 0;

    for (const { name: variant, secret } of variants) {
      const dir = createTempDir();
      dirsToCleanup.push(dir);
      const dbPath = join(dir, `v10-round9-${variant}.db`);
      const ledger = await openLedgerWriter(dbPath);
      try {
        const redactor = new SecretRedactor();
        if (secret !== null) {
          redactor.register(secret);
        }
        const clock = createFakeClock("2026-03-27T02:00:00.000Z");

        const assertNoSecretResidue = (needle: string): void => {
          secretAssertionsRan += 1;
          const allRuns = ledger.db.prepare("SELECT error_json FROM run").all() as Array<{
            error_json: string | null;
          }>;
          for (const r of allRuns) {
            expect(r.error_json ?? "").not.toContain(needle);
          }
          const allSettings = ledger.db.prepare("SELECT key, value FROM setting").all() as Array<{
            key: string;
            value: string;
          }>;
          for (const s of allSettings) {
            expect(s.key).not.toContain(needle);
            expect(s.value).not.toContain(needle);
          }
          const walPath = `${dbPath}-wal`;
          if (existsSync(walPath)) {
            expect(readFileSync(walPath).includes(Buffer.from(needle, "utf8"))).toBe(false);
          }
          ledger.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          expect(readFileSync(dbPath).includes(Buffer.from(needle, "utf8"))).toBe(false);
        };

        const hasSettingTrigger = variant !== "redacted-setting-key";
        const settingAction =
          variant === "raise-ignore" ? "SELECT RAISE(IGNORE);" : "SELECT RAISE(ABORT, 'simulated setting write failure');";
        ledger.db.exec(`
          CREATE TRIGGER block_48_fail_r9
          BEFORE INSERT ON account
          WHEN NEW.external_key LIKE 'fail-%'
          BEGIN
            SELECT RAISE(ABORT, 'simulated 48-source account insert failure');
          END;
          ${
            hasSettingTrigger
              ? `CREATE TRIGGER block_setting_48_r9
          BEFORE INSERT ON setting
          WHEN NEW.key LIKE 'sync.retry.%'
          BEGIN
            ${settingAction}
          END;`
              : ""
          }
        `);

        let round = 0;
        const sources = Array.from({ length: 48 }, (_, idx) => {
          const connectorId = 400 + idx;
          const okKey = `ok-${idx}`;
          const failKey = `fail-${idx}`;
          const connector: ReadOnlyConnector = {
            id: connectorId,
            kind: "snaptrade",
            name: `Source-${idx}`,
            readOnly: true,
            transportMode: "replay",
            allowedOrigins: ["https://api.snaptrade.com"],
            capabilities: ["holdings"],
            probe: async () => ({
              ok: true,
              connectorId,
              kind: "snaptrade",
              capabilities: ["holdings"],
              permissionAudit: {
                status: "verified_readonly",
                safe: true,
                grantedPermissions: ["read_only"],
                dangerousPermissions: [],
                warnings: [],
              },
              checkedAt: clock.now(),
            }),
            fetchHoldings: async () => {
              const okAcc = {
                externalKey: okKey,
                label: `OK ${idx}`,
                asOf: clock.now(),
                sourceAsOf: clock.now(),
                status: "ok" as const,
                lines: [],
              };
              const targetKey = round >= 2 && idx === 47 ? "unrelated-X" : failKey;
              return {
                accounts: [
                  okAcc,
                  {
                    externalKey: targetKey,
                    label: targetKey,
                    asOf: clock.now(),
                    sourceAsOf: clock.now(),
                    status: "ok" as const,
                    lines: [],
                  },
                ],
              };
            },
          };
          return { connector };
        });

        const engine = new SyncEngine({
          db: ledger.db,
          repo: ledger.repo,
          sources,
          redactor,
          clock,
        });

        round = 1;
        const att1 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
        expect(att1.state).toBe("partial");
        const att1Row = ledger.db.prepare("SELECT error_json FROM run WHERE id = ?").get(att1.runId) as {
          readonly error_json: string;
        };
        if (variant === "redacted-overflow") {
          expect(att1Row.error_json).not.toContain("Overflow");
          expect(att1Row.error_json).toContain("[redacted]");
        } else {
          expect(att1Row.error_json).toContain("retryOverflow=y;");
        }
        if (variant === "redacted-setting-key") {
          const retrySettingCount = ledger.db
            .prepare("SELECT COUNT(*) AS c FROM setting WHERE key LIKE 'sync.retry.unpersisted.run.%'")
            .get() as { readonly c: number };
          expect(retrySettingCount.c).toBe(0);
        }
        if (secret !== null) {
          assertNoSecretResidue(secret);
        }

        ledger.db.exec("DROP TRIGGER block_48_fail_r9; DROP TRIGGER IF EXISTS block_setting_48_r9;");

        round = 2;
        const att2 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
        expect(att2.state).toBe("partial");
        expect(att2.skipped).toBe(false);
        const att2Row = ledger.db.prepare("SELECT state FROM run WHERE id = ?").get(att2.runId) as {
          readonly state: string;
        };
        expect(att2Row.state).toBe("failed");
        if (variant === "redacted-setting-key") {
          const retrySettingCount = ledger.db
            .prepare("SELECT COUNT(*) AS c FROM setting WHERE key LIKE 'sync.retry.unpersisted.run.%'")
            .get() as { readonly c: number };
          expect(retrySettingCount.c).toBe(0);
        }
        if (secret !== null) {
          assertNoSecretResidue(secret);
        }

        round = 3;
        const att3 = await engine.runScheduledSlot("daily-snapshot", "2026-03-27").completion;
        expect(att3.state).toBe("partial");
        expect(att3.skipped).toBe(false);
        const att3Row = ledger.db.prepare("SELECT state FROM run WHERE id = ?").get(att3.runId) as {
          readonly state: string;
        };
        expect(att3Row.state).toBe("failed");
        if (variant === "redacted-setting-key") {
          const retrySettingCount = ledger.db
            .prepare("SELECT COUNT(*) AS c FROM setting WHERE key LIKE 'sync.retry.unpersisted.run.%'")
            .get() as { readonly c: number };
          expect(retrySettingCount.c).toBe(0);
        }
        if (secret !== null) {
          assertNoSecretResidue(secret);
        }
      } finally {
        ledger.close();
      }
    }

    expect(secretAssertionsRan).toBe(6);
  });
});
