import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Instant } from "@chaosland/kernel";
import { openLedgerWriter, scanFilesForSensitiveNeedles } from "@chaosland/ledger";
import { afterEach, describe, expect, it } from "vitest";
import {
  createBinanceConnector,
  createOkxConnector,
  createSnapTradeConnector,
  createTwelveDataConnector,
  InMemorySecretStore,
  MacKeychainSecretStore,
  OutboundNetworkGuard,
  type ReplayServerHandle,
  SecretRedactor,
  SyncEngine,
  type SyncNotificationPayload,
  type SyncProgressEvent,
  startReplayServer,
} from "../src/index.js";

function createTempDir(): string {
  return mkdtempSync(join(tmpdir(), "chaosland-v11-"));
}

describe("[V11] canary secret leak prevention, Keychain boundary & dangerous key permission warnings", () => {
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

  it("leaves zero canary secret remnants across SQLite DB, WAL, SHM, outbound logs, progress events, and error objects", async () => {
    // Plant unique canary secrets with special characters so raw, URL-encoded, and Base64 forms are all distinct.
    const canaries = {
      okxKey: "CANARY_OKX_KEY_9f8a7b6c+special/1",
      okxSecret: "CANARY_OKX_SECRET_3d2e1f0a+special/2",
      okxPass: "CANARY_OKX_PASS_77aa88bb!",
      binanceKey: "CANARY_BN_KEY_55cc66dd+special/3",
      binanceSecret: "CANARY_BN_SECRET_11ee22ff+special/4",
      snapClient: "CANARY_ST_CLIENT_9900aabb",
      snapConsumer: "CANARY_ST_CONSUMER_ccdd1122",
      snapUser: "CANARY_ST_USER_3344eeff+special/5",
      twelveKey: "CANARY_TD_APIKEY_778899aa+special/6",
    };

    const allCanaryValues = Object.values(canaries);
    const allCanaryVariants = new Set<string>();
    for (const c of allCanaryValues) {
      allCanaryVariants.add(c);
      allCanaryVariants.add(encodeURIComponent(c));
      allCanaryVariants.add(Buffer.from(c, "utf8").toString("base64"));
      allCanaryVariants.add(Buffer.from(c, "utf8").toString("base64url"));
    }

    // Hostile server echoes back raw, URL-encoded, and Base64 canary secrets in error responses!
    const hostileOkxError = JSON.stringify({
      code: "50111",
      msg: `Invalid key=${canaries.okxKey} enc=${encodeURIComponent(canaries.okxSecret)} b64=${Buffer.from(canaries.okxPass, "utf8").toString("base64")}`,
    });
    const hostileTwelveError = JSON.stringify({
      status: "error",
      message: `Bad apikey ${canaries.twelveKey} url=${encodeURIComponent(canaries.twelveKey)}`,
    });

    const replay = await startReplayServer({
      asOf: "2026-03-18T22:00:00.000Z",
      faults: {
        okxConfig: { status: 401, body: hostileOkxError },
        okxEarn: { status: 500, body: hostileOkxError },
        twelveDataUsage: { status: 401, body: hostileTwelveError },
      },
    });
    serversToClose.push(replay);

    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const dbPath = join(dir, "v11-ledger.db");
    const ledger = await openLedgerWriter(dbPath);

    try {
      const redactor = new SecretRedactor();
      const secrets = new InMemorySecretStore({ redactor });
      await secrets.set("okx:apiKey", canaries.okxKey);
      await secrets.set("okx:secretKey", canaries.okxSecret);
      await secrets.set("okx:passphrase", canaries.okxPass);
      await secrets.set("binance:apiKey", canaries.binanceKey);
      await secrets.set("binance:secretKey", canaries.binanceSecret);
      await secrets.set("snaptrade:clientId", canaries.snapClient);
      await secrets.set("snaptrade:consumerKey", canaries.snapConsumer);
      await secrets.set("snaptrade:userSecret", canaries.snapUser);
      await secrets.set("twelvedata:apiKey", canaries.twelveKey);

      // Verify store serialization / inspection never reveals plaintext secrets
      expect(redactor.containsAnySecret(JSON.stringify(secrets))).toBe(false);

      let tick = Date.parse("2026-03-18T23:00:00.000Z");
      const clock = {
        now: () => {
          const out = new Date(tick).toISOString() as Instant;
          tick += 1000;
          return out;
        },
      };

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
      const twelveData = createTwelveDataConnector({
        id: 5,
        baseUrl: replay.origin,
        secretStore: secrets,
        secretRefs: { apiKeyRef: "twelvedata:apiKey" },
        networkGuard: guard,
        redactor,
        clock,
      });

      // Run probes (OKX and Twelve Data fail with hostile echoed canaries)
      const okxProbe = await okx.probe();
      const tdProbe = await twelveData.probe();
      expect(okxProbe.ok).toBe(false);
      expect(tdProbe.ok).toBe(false);

      // Run full sync with partial failure (OKX earn fails with hostile echoed canary) + Twelve Data quotes (?apikey=...)
      const progressEvents: SyncProgressEvent[] = [];
      const notifications: SyncNotificationPayload[] = [];
      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [
          { connector: okx },
          { connector: binance },
          { connector: snaptrade },
          { connector: twelveData, pricePriority: 1 },
        ],
        redactor,
        clock,
        onProgress: (ev) => progressEvents.push(ev),
        onComplete: (n) => notifications.push(n),
      });

      const runResult = await engine.runManualSync().completion;
      expect(runResult.state).toBe("succeeded");

      // 1) Check in-memory probe results, progress events, notifications, and outbound network logs
      const serializedArtifacts = JSON.stringify({
        okxProbe,
        tdProbe,
        progressEvents,
        notifications,
        outboundLogs: guard.getLogs(),
        runResult,
      });
      expect(redactor.containsAnySecret(serializedArtifacts)).toBe(false);
      for (const variant of allCanaryVariants) {
        expect(serializedArtifacts).not.toContain(variant);
      }

      // 2) Scan raw bytes of SQLite DB, WAL, and SHM files (before and after close)
      const dbFiles = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].filter((f) => existsSync(f));
      expect(dbFiles.length).toBeGreaterThanOrEqual(1);

      const scan = scanFilesForSensitiveNeedles(dbFiles, [...allCanaryVariants]);
      expect(scan.matches).toEqual([]);

      for (const filePath of dbFiles) {
        const rawBytes = readFileSync(filePath);
        expect(redactor.containsAnySecret(rawBytes)).toBe(false);
      }
    } finally {
      ledger.close();
    }
  });

  it("raises DANGEROUS_KEY_PERMISSIONS Chinese security warnings when OKX, Binance, or SnapTrade keys carry trade/withdraw permissions", async () => {
    const replay = await startReplayServer({
      permissions: {
        okxPerm: "read_only,trade,withdraw",
        binanceRestrictions: {
          enableReading: true,
          enableSpotAndMarginTrading: true,
          enableWithdrawals: true,
        },
        snapTradePermissions: ["read", "trade"],
      },
    });
    serversToClose.push(replay);

    const redactor = new SecretRedactor();
    const secrets = new InMemorySecretStore({ redactor });
    await secrets.set("okx:k", "perm-okx-k");
    await secrets.set("okx:s", "perm-okx-s");
    await secrets.set("okx:p", "perm-okx-p");
    await secrets.set("bn:k", "perm-bn-k");
    await secrets.set("bn:s", "perm-bn-s");
    await secrets.set("st:c", "perm-st-c");
    await secrets.set("st:k", "perm-st-k");
    await secrets.set("st:u", "perm-st-u");

    const guard = new OutboundNetworkGuard({ allowLoopback: true, allowedOrigins: [replay.origin], redactor });

    const okx = createOkxConnector({
      id: 1,
      baseUrl: replay.origin,
      secretStore: secrets,
      secretRefs: { apiKeyRef: "okx:k", secretKeyRef: "okx:s", passphraseRef: "okx:p" },
      networkGuard: guard,
      redactor,
    });
    const binance = createBinanceConnector({
      id: 2,
      baseUrl: replay.origin,
      secretStore: secrets,
      secretRefs: { apiKeyRef: "bn:k", secretKeyRef: "bn:s" },
      networkGuard: guard,
      redactor,
    });
    const snaptrade = createSnapTradeConnector({
      id: 3,
      baseUrl: replay.origin,
      secretStore: secrets,
      secretRefs: { clientIdRef: "st:c", consumerKeyRef: "st:k", userSecretRef: "st:u" },
      networkGuard: guard,
      redactor,
    });

    const [okxProbe, bnProbe, stProbe] = await Promise.all([okx.probe(), binance.probe(), snaptrade.probe()]);

    for (const probe of [okxProbe, bnProbe, stProbe]) {
      expect(probe.ok).toBe(true);
      expect(probe.permissionAudit.safe).toBe(false);
      expect(probe.permissionAudit.warnings).toHaveLength(1);
      const warning = probe.permissionAudit.warnings[0];
      expect(warning?.level).toBe("warning");
      expect(warning?.code).toBe("DANGEROUS_KEY_PERMISSIONS");
      expect(warning?.message).toContain("没有任何下单");
      expect(warning?.message).toContain("只读权限");
    }

    expect(okxProbe.permissionAudit.dangerousPermissions).toEqual(expect.arrayContaining(["trade", "withdraw"]));
    expect(bnProbe.permissionAudit.dangerousPermissions).toEqual(
      expect.arrayContaining(["enableSpotAndMarginTrading", "enableWithdrawals"]),
    );
    expect(stProbe.permissionAudit.dangerousPermissions).toContain("trade");
  });

  it("enforces MacKeychainSecretStore darwin-only guard and feeds secrets over stdin (never argv)", async () => {
    const linuxStore = new MacKeychainSecretStore({ platform: "linux" });
    await expect(linuxStore.get("okx:apiKey")).rejects.toThrow("darwin");

    const calls: { readonly args: readonly string[]; readonly stdin: string | undefined }[] = [];
    const memory = new Map<string, string>();
    const redactor = new SecretRedactor();
    const canary = "KEYCHAIN_CANARY_SECRET_XYZ_98765";

    const mockDarwinStore = new MacKeychainSecretStore({
      platform: "darwin",
      service: "com.chaosland.test",
      redactor,
      runner: async (args, stdin) => {
        calls.push({ args, stdin });
        if (args[0] === "-i" && stdin) {
          const acctMatch = /-a\s+"([^"]+)"/.exec(stdin);
          const valMatch = /-w\s+"([^"]+)"/.exec(stdin);
          if (acctMatch?.[1] && valMatch?.[1]) {
            memory.set(acctMatch[1], valMatch[1]);
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "find-generic-password") {
          const acct = args[args.indexOf("-a") + 1] ?? "";
          const found = memory.get(acct);
          return found ? { exitCode: 0, stdout: `${found}\n`, stderr: "" } : { exitCode: 44, stdout: "", stderr: "not found" };
        }
        if (args[0] === "delete-generic-password") {
          const acct = args[args.indexOf("-a") + 1] ?? "";
          const existed = memory.delete(acct);
          return existed ? { exitCode: 0, stdout: "", stderr: "" } : { exitCode: 44, stdout: "", stderr: "not found" };
        }
        if (args[0] === "dump-keychain") {
          const blocks = [...memory.keys()]
            .map((acct) => `keychain: "login.keychain-db"\n    "svce"<blob>="com.chaosland.test"\n    "acct"<blob>="${acct}"`)
            .join("\n");
          return { exitCode: 0, stdout: blocks, stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unknown" };
      },
    });

    await mockDarwinStore.set("okx:apiKey", canary);
    // Secret must NEVER appear in process argv!
    const setCall = calls[0];
    expect(setCall?.args).toEqual(["-i"]);
    expect(setCall?.args.join(" ")).not.toContain(canary);
    expect(setCall?.stdin).toContain("add-generic-password");

    expect(await mockDarwinStore.get("okx:apiKey")).toBe(canary);
    expect(await mockDarwinStore.listRefs("okx:")).toEqual(["okx:apiKey"]);
    expect(await mockDarwinStore.delete("okx:apiKey")).toBe(true);
    expect(await mockDarwinStore.get("okx:apiKey")).toBeNull();
  });
});
