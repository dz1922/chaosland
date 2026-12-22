import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Instant } from "@chaosland/kernel";
import { openLedgerWriter, scanFilesForSensitiveNeedles } from "@chaosland/ledger";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditKeyPermissions,
  createBinanceConnector,
  createOkxConnector,
  createSnapTradeConnector,
  createTwelveDataConnector,
  InMemorySecretStore,
  MacKeychainSecretStore,
  OutboundNetworkGuard,
  type ReplayServerHandle,
  SecretRedactor,
  SecretStoreError,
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

    // Hostile server echoes back raw, URL-encoded, and Base64 canary secrets + raw body sentinel in error responses!
    const rawBodySentinel = "HOSTILE_RAW_ERROR_BODY_SHOULD_NEVER_APPEAR";
    const hostileOkxError = JSON.stringify({
      code: "50111",
      msg: `${rawBodySentinel} Invalid key=${canaries.okxKey} enc=${encodeURIComponent(canaries.okxSecret)} b64=${Buffer.from(canaries.okxPass, "utf8").toString("base64")}`,
    });
    const hostileTwelveError = JSON.stringify({
      status: "error",
      message: `${rawBodySentinel} Bad apikey ${canaries.twelveKey} url=${encodeURIComponent(canaries.twelveKey)}`,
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
      expect(runResult.state).toBe("partial");

      // Collect derived HMAC signatures actually sent on the wire to verify ephemeral signature redaction too!
      const derivedSignatures = new Set<string>();
      for (const req of replay.requests) {
        if (req.headers["ok-access-sign"]) derivedSignatures.add(req.headers["ok-access-sign"]);
        if (req.headers.signature) derivedSignatures.add(req.headers.signature);
        if (req.query.signature) derivedSignatures.add(req.query.signature);
      }
      expect(derivedSignatures.size).toBeGreaterThanOrEqual(2);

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
      // HTTP non-2xx raw body must NEVER be embedded in error messages or persisted objects
      expect(serializedArtifacts).not.toContain(rawBodySentinel);
      for (const variant of allCanaryVariants) {
        expect(serializedArtifacts).not.toContain(variant);
      }
      for (const sig of derivedSignatures) {
        expect(serializedArtifacts).not.toContain(sig);
      }

      // 2) Scan raw bytes of SQLite DB, WAL, and SHM files (before and after close)
      const dbFiles = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].filter((f) => existsSync(f));
      expect(dbFiles.length).toBeGreaterThanOrEqual(1);

      const scan = scanFilesForSensitiveNeedles(dbFiles, [...allCanaryVariants, ...derivedSignatures, rawBodySentinel]);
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

  it("redacts short secrets, URL/Base64 variants, unknown query params, shared/cyclic object graphs, and nested Error.cause while dropping stack (Blocker 2)", async () => {
    const redactor = new SecretRedactor();
    const shortSecret = "K9+!";
    const fullSecret = "SEC_CANARY+/%TestValue_42";
    const derivedSig = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
    redactor.register(shortSecret);
    redactor.register(fullSecret);
    redactor.registerEphemeral(derivedSig);

    // 1) Short secret + lowercase/uppercase percent-encoded URL variants + Base64 + derived signature
    const upperUrl = encodeURIComponent(fullSecret);
    const lowerUrl = upperUrl.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
    expect(lowerUrl).not.toBe(upperUrl);
    const b64 = Buffer.from(fullSecret, "utf8").toString("base64");
    const dirty = `k=${shortSecret} l=${lowerUrl} u=${upperUrl} b=${b64} sig=${derivedSig.toUpperCase()}`;
    const cleaned = redactor.redactText(dirty);
    expect(cleaned).not.toContain(shortSecret);
    expect(cleaned).not.toContain(lowerUrl);
    expect(cleaned).not.toContain(upperUrl);
    expect(cleaned).not.toContain(b64);
    expect(cleaned).not.toContain(derivedSig);
    expect(cleaned).not.toContain(derivedSig.toUpperCase());

    // 2) Unknown query params with secrets are masked in outbound logs
    const replay = await startReplayServer();
    serversToClose.push(replay);
    const guard = new OutboundNetworkGuard({
      allowLoopback: true,
      allowedOrigins: [replay.origin],
      redactor,
    });
    await guard.fetch(`${replay.origin}/api_usage?mystery_token=${encodeURIComponent(fullSecret)}&symbol=AAPL`);
    const log = guard.getLogs()[0];
    expect(log?.redactedQuery).toBe("?mystery_token=<redacted>&symbol=AAPL");
    expect(JSON.stringify(log)).not.toContain(fullSecret);

    // 3) Shared object references & cyclic object references MUST return redacted copy everywhere (WeakMap cache)
    const sharedLeaf: Record<string, unknown> = { token: fullSecret, note: `derived:${derivedSig}` };
    const cyclicNode: Record<string, unknown> = { label: `outer:${shortSecret}`, first: sharedLeaf, second: sharedLeaf };
    cyclicNode.self = cyclicNode;

    const redactedGraph = redactor.redactValue(cyclicNode) as Record<string, unknown>;
    expect(redactedGraph).not.toBe(cyclicNode);
    expect(redactedGraph.first).not.toBe(sharedLeaf);
    expect(redactedGraph.second).not.toBe(sharedLeaf);
    // Repeated ref returns the SAME cached redacted copy (not raw original!)
    expect(redactedGraph.first).toBe(redactedGraph.second);
    expect(redactedGraph.self).toBe(redactedGraph);
    expect((redactedGraph.first as Record<string, unknown>).token).toBe("[redacted]");
    expect((redactedGraph.second as Record<string, unknown>).note).not.toContain(derivedSig);
    expect(String(redactedGraph.label)).not.toContain(shortSecret);

    // 4) Nested Error.cause recursion + raw stack dropped completely
    const rootErr = new Error(`inner leak ${fullSecret} sig=${derivedSig}`);
    rootErr.stack = `Error: stack leak ${fullSecret}\n    at secretFn (/tmp/secret.ts:1:1)`;
    const midErr = new Error(`middle leak ${shortSecret}`, { cause: rootErr });
    midErr.stack = `Error: mid stack ${shortSecret}`;
    const topErr = new Error(`top leak ${lowerUrl}`, { cause: midErr });
    topErr.stack = `Error: top stack ${fullSecret}`;

    const redactedErr = redactor.redactValue(topErr) as Record<string, unknown>;
    const errJson = JSON.stringify(redactedErr);
    expect(errJson).not.toContain(fullSecret);
    expect(errJson).not.toContain(shortSecret);
    expect(errJson).not.toContain(lowerUrl);
    expect(errJson).not.toContain(derivedSig);
    expect(errJson).not.toContain("secretFn");
    expect("stack" in redactedErr).toBe(false);
    const midOut = redactedErr.cause as Record<string, unknown>;
    expect("stack" in midOut).toBe(false);
    const rootOut = midOut.cause as Record<string, unknown>;
    expect("stack" in rootOut).toBe(false);
    expect(String(rootOut.message)).not.toContain(fullSecret);
  });

  it("validates MacKeychainSecretStore inputs, enforces <4096-byte security -i line limit, preserves special chars, and throws on listRefs() failure (Important 1)", async () => {
    // 1) Reject newline / control chars in service, account, secret
    expect(() => new MacKeychainSecretStore({ platform: "darwin", service: "com.evil\nadd-generic-password" })).toThrow(
      SecretStoreError,
    );
    expect(() => new MacKeychainSecretStore({ platform: "darwin", service: "com.evil\rservice" })).toThrow(SecretStoreError);
    expect(() => new MacKeychainSecretStore({ platform: "darwin", service: 'com.evil"quote' })).toThrow(SecretStoreError);

    const memory = new Map<string, string>();
    const unescapeSecurityDoubleQuoted = (quoted: string): string => quoted.replace(/\\(.)/g, (_m, ch: string) => ch);

    const store = new MacKeychainSecretStore({
      platform: "darwin",
      service: "com.chaosland.strict",
      runner: async (args, stdin) => {
        if (args[0] === "-i" && stdin) {
          // Verify every line is strictly below 4096 UTF-8 bytes
          const bytes = Buffer.byteLength(stdin, "utf8");
          expect(bytes).toBeLessThan(4096);
          const m = /-a\s+"((?:\\.|[^"\\])*)"\s+-w\s+"((?:\\.|[^"\\])*)"/.exec(stdin);
          if (m?.[1] && m[2] !== undefined) {
            memory.set(unescapeSecurityDoubleQuoted(m[1]), unescapeSecurityDoubleQuoted(m[2]));
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "find-generic-password") {
          const acct = args[args.indexOf("-a") + 1] ?? "";
          const found = memory.get(acct);
          return found !== undefined
            ? { exitCode: 0, stdout: `${found}\n`, stderr: "" }
            : { exitCode: 44, stdout: "", stderr: "not found" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    await expect(store.set("okx:bad\nref", "valid")).rejects.toThrow(SecretStoreError);
    await expect(store.set("okx:bad\0ref", "valid")).rejects.toThrow(SecretStoreError);
    await expect(store.set("okx:apiKey", "secret\nwith\nnewline")).rejects.toThrow(SecretStoreError);
    await expect(store.set("okx:apiKey", "secret\0with\0null")).rejects.toThrow(SecretStoreError);

    // 2) Reject secrets whose escaped `security -i` line reaches/exceeds 4096 bytes (never silently truncate)
    const oversizedSecret = "A".repeat(4080);
    await expect(store.set("okx:oversized", oversizedSecret)).rejects.toThrow(SecretStoreError);
    const heavilyEscapedSecret = '"'.repeat(2100);
    await expect(store.set("okx:escaped-oversized", heavilyEscapedSecret)).rejects.toThrow(SecretStoreError);

    // 3) Round-trip special characters safely (quotes, backslashes, $, spaces, symbols)
    const trickySecret = String.raw`p@ss"word\with$special'chars & 100%!`;
    await store.set("okx:tricky_ref-1.0", trickySecret);
    expect(await store.get("okx:tricky_ref-1.0")).toBe(trickySecret);

    // 4) listRefs() MUST throw SecretStoreError when `security dump-keychain` exits non-zero or throws
    const failingListStore = new MacKeychainSecretStore({
      platform: "darwin",
      service: "com.chaosland.strict",
      runner: async () => ({ exitCode: 36, stdout: "", stderr: "User interaction is not allowed." }),
    });
    await expect(failingListStore.listRefs()).rejects.toThrow(SecretStoreError);

    const throwingListStore = new MacKeychainSecretStore({
      platform: "darwin",
      service: "com.chaosland.strict",
      runner: async () => {
        throw new Error("spawn security ENOENT");
      },
    });
    await expect(throwingListStore.listRefs()).rejects.toThrow(SecretStoreError);
  });

  it("classifies missing permissions as unverified (never safe) and inspects SnapTrade connection authorizations in probe() (Important 2)", async () => {
    // Direct 3-state unit checks
    const verified = auditKeyPermissions("okx", ["read_only"]);
    expect(verified.status).toBe("verified_readonly");
    expect(verified.safe).toBe(true);
    expect(verified.warnings).toEqual([]);

    const unverifiedEmpty = auditKeyPermissions("okx", []);
    expect(unverifiedEmpty.status).toBe("unverified");
    expect(unverifiedEmpty.safe).toBe(false);
    expect(unverifiedEmpty.warnings[0]?.code).toBe("UNVERIFIED_KEY_PERMISSIONS");

    const unverifiedUnknown = auditKeyPermissions("binance", ["custom_opaque_flag"]);
    expect(unverifiedUnknown.status).toBe("unverified");
    expect(unverifiedUnknown.safe).toBe(false);

    // Live replay probe with omitted permission evidence on OKX, Binance, and SnapTrade
    const replay = await startReplayServer({
      permissions: {
        okxPerm: null,
        binanceRestrictions: null,
        snapTradePermissions: null,
        snapTradeConnections: [],
      },
    });
    serversToClose.push(replay);

    const redactor = new SecretRedactor();
    const secrets = new InMemorySecretStore({ redactor });
    await secrets.set("okx:k", "u-okx-k");
    await secrets.set("okx:s", "u-okx-s");
    await secrets.set("okx:p", "u-okx-p");
    await secrets.set("bn:k", "u-bn-k");
    await secrets.set("bn:s", "u-bn-s");
    await secrets.set("st:c", "u-st-c");
    await secrets.set("st:k", "u-st-k");
    await secrets.set("st:u", "u-st-u");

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
      expect(probe.permissionAudit.status).toBe("unverified");
      expect(probe.permissionAudit.safe).toBe(false);
      expect(probe.permissionAudit.warnings.some((w) => w.code === "UNVERIFIED_KEY_PERMISSIONS")).toBe(true);
    }

    // SnapTrade probe inspects connection-level authorization fields when top-level permissions are absent
    replay.setScenario({
      permissions: {
        snapTradePermissions: null,
        snapTradeConnections: [{ id: "conn-1", brokerage_authorization: { type: "trade" } }],
      },
    });
    const stConnDangerous = await snaptrade.probe();
    expect(stConnDangerous.permissionAudit.status).toBe("dangerous");
    expect(stConnDangerous.permissionAudit.safe).toBe(false);
    expect(stConnDangerous.permissionAudit.dangerousPermissions).toContain("trade");

    replay.setScenario({
      permissions: {
        snapTradePermissions: null,
        snapTradeConnections: [{ id: "conn-1", brokerage_authorization: { type: "read" } }],
      },
    });
    const stConnSafe = await snaptrade.probe();
    expect(stConnSafe.permissionAudit.status).toBe("verified_readonly");
    expect(stConnSafe.permissionAudit.safe).toBe(true);

    // Important 1: SnapTrade audits every connection independently and aggregates by strictest status.
    // Connection 1 is read-only, Connection 2 omits permission fields => MUST be unverified (safe: false) with Chinese reminder!
    replay.setScenario({
      permissions: {
        snapTradePermissions: null,
        snapTradeConnections: [{ id: "conn-read", brokerage_authorization: { type: "read" } }, { id: "conn-missing" }],
      },
    });
    const stMixedMissing = await snaptrade.probe();
    expect(stMixedMissing.permissionAudit.status).toBe("unverified");
    expect(stMixedMissing.permissionAudit.safe).toBe(false);
    expect(stMixedMissing.permissionAudit.warnings.some((w) => w.code === "UNVERIFIED_KEY_PERMISSIONS")).toBe(true);
    expect(stMixedMissing.permissionAudit.warnings[0]?.message).toContain("未返回明确的只读权限信息");

    // Even when top-level permissions says ["read"], a connection missing permission fields still forces unverified!
    replay.setScenario({
      permissions: {
        snapTradePermissions: ["read"],
        snapTradeConnections: [{ id: "conn-read", brokerage_authorization: { type: "read" } }, { id: "conn-missing" }],
      },
    });
    const stTopReadConnMissing = await snaptrade.probe();
    expect(stTopReadConnMissing.permissionAudit.status).toBe("unverified");
    expect(stTopReadConnMissing.permissionAudit.safe).toBe(false);

    // One read-only + one dangerous connection => aggregate dangerous!
    replay.setScenario({
      permissions: {
        snapTradePermissions: null,
        snapTradeConnections: [
          { id: "conn-read", brokerage_authorization: { type: "read" } },
          { id: "conn-trade", brokerage_authorization: { type: "trade" } },
        ],
      },
    });
    const stMixedDangerous = await snaptrade.probe();
    expect(stMixedDangerous.permissionAudit.status).toBe("dangerous");
    expect(stMixedDangerous.permissionAudit.safe).toBe(false);
    expect(stMixedDangerous.permissionAudit.dangerousPermissions).toContain("trade");

    // Both connections explicitly verified read-only => verified_readonly!
    replay.setScenario({
      permissions: {
        snapTradePermissions: null,
        snapTradeConnections: [
          { id: "conn-read-1", brokerage_authorization: { type: "read" } },
          { id: "conn-read-2", readOnly: true },
        ],
      },
    });
    const stAllRead = await snaptrade.probe();
    expect(stAllRead.permissionAudit.status).toBe("verified_readonly");
    expect(stAllRead.permissionAudit.safe).toBe(true);
  });

  it("redacts 1-3 character secrets accepted by SecretStore and redacts object property names across capture.error_json, progress events, and structured payloads (Blocker 1)", async () => {
    const redactor = new SecretRedactor();
    const secrets = new InMemorySecretStore({ redactor });

    const threeCharSecret = "K9!";
    const threeCharUrl = encodeURIComponent(threeCharSecret); // K9%21
    const threeCharB64 = Buffer.from(threeCharSecret, "utf8").toString("base64"); // Szkh
    await secrets.set("short:s3", threeCharSecret);
    expect(redactor.registeredCount).toBe(1);

    // 1) Object property names (keys) and values (including nested objects and custom Error enumerable keys)
    const objWithSecretKeys = {
      [`hdr_${threeCharSecret}`]: `val_${threeCharSecret}`,
      nested: {
        [`enc_${threeCharUrl}`]: `b64_${threeCharB64}`,
      },
    };
    const redactedObj = redactor.redactValue(objWithSecretKeys);
    const redactedObjJson = JSON.stringify(redactedObj);
    expect(redactedObjJson).not.toContain(threeCharSecret);
    expect(redactedObjJson).not.toContain(threeCharUrl);
    expect(redactedObjJson).not.toContain(threeCharB64);
    expect(Object.keys(redactedObj)).toContain("hdr_[redacted]");
    expect(Object.keys(redactedObj.nested)).toContain("enc_[redacted]");

    const customErr = Object.assign(new Error(`err with ${threeCharSecret}`), {
      [`meta_${threeCharSecret}`]: `payload_${threeCharB64}`,
    });
    const redactedCustomErr = redactor.redactValue(customErr) as unknown as Record<string, unknown>;
    const errJson = JSON.stringify(redactedCustomErr);
    expect(errJson).not.toContain(threeCharSecret);
    expect(errJson).not.toContain(threeCharB64);
    expect("meta_[redacted]" in redactedCustomErr).toBe(true);

    // 2) End-to-end SyncEngine check: 3-char secret in connector failure leaves ZERO remnants in capture.error_json, DB/WAL, or progress events
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const dbPath = join(dir, "v11-short-secret.db");
    const ledger = await openLedgerWriter(dbPath);

    try {
      ledger.repo.insertAccount({
        source: { kind: "connector", connectorId: 77, externalKey: "short-secret-acc" },
        label: "短密钥测试账户",
        createdAt: "2026-03-01T00:00:00.000Z" as Instant,
      });

      const leakingConnector = {
        id: 77,
        kind: "snaptrade" as const,
        name: `ShortSecretSource_${threeCharSecret}`,
        readOnly: true as const,
        transportMode: "replay" as const,
        allowedOrigins: ["https://api.snaptrade.com"],
        capabilities: ["holdings" as const],
        probe: async () => ({
          ok: true,
          connectorId: 77,
          kind: "snaptrade" as const,
          capabilities: ["holdings" as const],
          permissionAudit: auditKeyPermissions("snaptrade", ["read"]),
          checkedAt: "2026-03-20T00:00:00.000Z" as Instant,
        }),
        fetchHoldings: async () => {
          throw new Error(`upstream rejected token=${threeCharSecret} enc=${threeCharUrl} b64=${threeCharB64}`);
        },
      };

      const progressEvents: SyncProgressEvent[] = [];
      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector: leakingConnector }],
        redactor,
        clock: { now: () => "2026-03-20T00:00:01.000Z" as Instant },
        onProgress: (ev) => progressEvents.push(ev),
      });

      const runRes = await engine.runManualSync().completion;
      expect(runRes.state).toBe("failed");

      const capRow = ledger.db.prepare("SELECT error_json FROM capture WHERE run_id = ?").get(runRes.runId) as
        | { readonly error_json: string | null }
        | undefined;
      expect(capRow?.error_json).toBeTruthy();

      const combined = JSON.stringify({
        errorJson: capRow?.error_json,
        progressEvents,
        runRes,
      });
      expect(combined).not.toContain(threeCharSecret);
      expect(combined).not.toContain(threeCharUrl);
      expect(combined).not.toContain(threeCharB64);
      expect(redactor.containsAnySecret(combined)).toBe(false);

      const dbFiles = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].filter((f) => existsSync(f));
      const scan = scanFilesForSensitiveNeedles(dbFiles, [threeCharSecret, threeCharUrl, threeCharB64]);
      expect(scan.matches).toEqual([]);
    } finally {
      ledger.close();
    }
  });

  it("redacts err.code in redactSafeError/redactError so a secret like '503' leaves zero remnants in capture.error_json.code (Round-3 Blocker 1)", async () => {
    const redactor = new SecretRedactor();
    const secrets = new InMemorySecretStore({ redactor });
    const numericSecret = "503";
    const numericSecretB64 = Buffer.from(numericSecret, "utf8").toString("base64");
    await secrets.set("numeric:code", numericSecret);

    // 1) Direct unit check: before persistence, connector-http-503 becomes connector-http-[redacted]
    const directSafe = redactor.redactSafeError({
      code: "connector-http-503",
      message: "HTTP 503 upstream unavailable",
    });
    expect(directSafe.code).toBe("connector-http-[redacted]");
    expect(directSafe.message).not.toContain(numericSecret);

    const errWithCode = Object.assign(new Error("Upstream returned 503"), {
      code: "connector-http-503",
      cause: Object.assign(new Error("inner 503"), { code: "http-503" }),
    });
    const directFromError = redactor.redactError(errWithCode);
    expect(directFromError.code).toBe("connector-http-[redacted]");
    expect(directFromError.message).not.toContain(numericSecret);
    expect(directFromError.cause?.code).toBe("http-[redacted]");
    expect(directFromError.cause?.message).not.toContain(numericSecret);

    // 2) End-to-end SyncEngine + SQLite persistence check: capture.error_json.code has zero '503' remnants
    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const dbPath = join(dir, "v11-code-redaction.db");
    const ledger = await openLedgerWriter(dbPath);

    try {
      ledger.repo.insertAccount({
        source: { kind: "connector", connectorId: 78, externalKey: "code-redact-acc" },
        label: "错误码脱敏测试账户",
        createdAt: "2026-03-01T00:00:00.000Z" as Instant,
      });

      const http503Connector = {
        id: 78,
        kind: "snaptrade" as const,
        name: "HttpCodeSource",
        readOnly: true as const,
        transportMode: "replay" as const,
        allowedOrigins: ["https://api.snaptrade.com"],
        capabilities: ["holdings" as const],
        probe: async () => ({
          ok: true,
          connectorId: 78,
          kind: "snaptrade" as const,
          capabilities: ["holdings" as const],
          permissionAudit: auditKeyPermissions("snaptrade", ["read"]),
          checkedAt: "2026-03-20T00:00:00.000Z" as Instant,
        }),
        fetchHoldings: async () => ({
          accounts: [
            {
              externalKey: "code-redact-acc",
              label: "错误码脱敏测试账户",
              asOf: "2026-03-20T00:00:01.000Z" as Instant,
              sourceAsOf: null,
              status: "failed" as const,
              lines: [],
              error: { code: "connector-http-503", message: "HTTP 503 service unavailable" },
            },
          ],
        }),
      };

      const progressEvents: SyncProgressEvent[] = [];
      const notifications: SyncNotificationPayload[] = [];
      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector: http503Connector }],
        redactor,
        bootId: "test-boot-deterministic",
        ownerPid: 42000,
        clock: { now: () => "2026-03-20T00:00:01.000Z" as Instant },
        onProgress: (ev) => progressEvents.push(ev),
        onComplete: (n) => notifications.push(n),
      });

      const runRes = await engine.runManualSync().completion;
      expect(runRes.state).toBe("failed");

      const capRow = ledger.db.prepare("SELECT error_json FROM capture WHERE run_id = ?").get(runRes.runId) as
        | { readonly error_json: string | null }
        | undefined;
      expect(capRow?.error_json).toBeTruthy();
      const parsedCapErr = JSON.parse(capRow?.error_json ?? "{}") as { readonly code?: string; readonly message?: string };
      expect(parsedCapErr.code).toBeTruthy();
      expect(parsedCapErr.code).not.toContain(numericSecret);
      expect(parsedCapErr.message).not.toContain(numericSecret);

      const failedEvent = progressEvents.find((ev) => ev.status === "failed");
      expect(failedEvent?.error?.code).toBe("connector-http-[redacted]");

      const combined = JSON.stringify({
        capErrorJson: capRow?.error_json,
        progressEvents,
        notifications,
        runRes,
      });
      expect(combined).not.toContain(numericSecret);
      expect(combined).not.toContain(numericSecretB64);

      const dbFiles = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].filter((f) => existsSync(f));
      const scan = scanFilesForSensitiveNeedles(dbFiles, [numericSecret, numericSecretB64]);
      expect(scan.matches).toEqual([]);
    } finally {
      ledger.close();
    }
  });

  it("preserves fixed protocol property names (such as runId) on progress events and notifications even when 'run' is registered as a secret (Round-3 Important 1)", async () => {
    const redactor = new SecretRedactor();
    const secrets = new InMemorySecretStore({ redactor });
    const keywordSecret = "run";
    await secrets.set("kw:run", keywordSecret);

    const dir = createTempDir();
    dirsToCleanup.push(dir);
    const dbPath = join(dir, "v11-protocol-keys.db");
    const ledger = await openLedgerWriter(dbPath);

    try {
      ledger.repo.insertAccount({
        source: { kind: "connector", connectorId: 79, externalKey: "proto-key-acc" },
        label: "协议字段保留测试账户",
        createdAt: "2026-03-01T00:00:00.000Z" as Instant,
      });

      const connectorWithKeyword = {
        id: 79,
        kind: "snaptrade" as const,
        name: "Source_run_alpha",
        readOnly: true as const,
        transportMode: "replay" as const,
        allowedOrigins: ["https://api.snaptrade.com"],
        capabilities: ["holdings" as const],
        probe: async () => ({
          ok: true,
          connectorId: 79,
          kind: "snaptrade" as const,
          capabilities: ["holdings" as const],
          permissionAudit: auditKeyPermissions("snaptrade", ["read"]),
          checkedAt: "2026-03-20T00:00:00.000Z" as Instant,
        }),
        fetchHoldings: async () => {
          throw new Error("remote run endpoint rejected token=run");
        },
      };

      const progressEvents: SyncProgressEvent[] = [];
      const notifications: SyncNotificationPayload[] = [];
      const engine = new SyncEngine({
        db: ledger.db,
        repo: ledger.repo,
        sources: [{ connector: connectorWithKeyword }],
        redactor,
        clock: { now: () => "2026-03-20T00:00:01.000Z" as Instant },
        onProgress: (ev) => progressEvents.push(ev),
        onComplete: (n) => notifications.push(n),
      });

      const runRes = await engine.runManualSync().completion;
      expect(runRes.state).toBe("failed");
      expect(progressEvents.length).toBeGreaterThanOrEqual(3);
      expect(notifications).toHaveLength(1);

      // Fixed protocol property names must remain intact (never renamed to `[redacted]Id`)
      for (const ev of progressEvents) {
        expect("runId" in ev).toBe(true);
        expect("[redacted]Id" in (ev as Record<string, unknown>)).toBe(false);
        expect(ev.runId).toBe(runRes.runId);
        expect(ev.connectorName).toBe("Source_[redacted]_alpha");
        expect(ev.connectorName).not.toContain(keywordSecret);
        expect(ev.message).not.toContain(keywordSecret);
        if (ev.remediation) expect(ev.remediation).not.toContain(keywordSecret);
        if (ev.error) {
          expect(ev.error.code).not.toContain(keywordSecret);
          expect(ev.error.message).not.toContain(keywordSecret);
        }
      }

      const notif = notifications[0];
      expect(notif).toBeDefined();
      expect("runId" in (notif as Record<string, unknown>)).toBe(true);
      expect("[redacted]Id" in (notif as Record<string, unknown>)).toBe(false);
      expect(notif?.runId).toBe(runRes.runId);
      expect(notif?.state).toBe("failed");
      expect(notif?.summaryText).not.toContain(keywordSecret);

      // Persisted capture.error_json must also have zero secret value remnants
      const capRow = ledger.db.prepare("SELECT error_json FROM capture WHERE run_id = ?").get(runRes.runId) as
        | { readonly error_json: string | null }
        | undefined;
      expect(capRow?.error_json).toBeTruthy();
      expect(capRow?.error_json).not.toContain(keywordSecret);
    } finally {
      ledger.close();
    }
  });
});
