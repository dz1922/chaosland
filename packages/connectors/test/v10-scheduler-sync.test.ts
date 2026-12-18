import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
});
