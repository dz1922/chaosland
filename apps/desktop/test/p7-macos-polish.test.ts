import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseInstant } from "@chaosland/kernel";
import { createLedgerRepository, openLedgerWriter } from "@chaosland/ledger";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertSafeDataLayout, systemPrefsPath } from "../src/data-layout.js";
import { FEATURE_CHANNELS } from "../src/feature-protocol.js";
import { readSnapshotCatchUpFacts } from "../src/portfolio-view.js";
import {
  ASSISTANT_LABELS,
  type AssistantStatus,
  createWakeDebouncer,
  DEFAULT_SYSTEM_PREFS,
  DISK_ENCRYPTION_LABELS,
  decideWakeCatchUp,
  detectAssistants,
  detectDiskEncryption,
  type ExecFileText,
  findProgram,
  isSystemPrefs,
  LOGIN_ITEM_TEXT,
  type LoginItemApi,
  loginItemState,
  parseFdesetupStatus,
  readSystemPrefs,
  requireBoolean,
  SystemService,
  setLoginItem,
  type WakeCatchUpInput,
  writeSystemPrefs,
  zonedSlotMs,
} from "../src/system-service.js";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";

const APP_DIR = join(import.meta.dirname, "..");
const src = (...parts: string[]) => readFileSync(join(APP_DIR, ...parts), "utf8");

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "chaosland-mac-polish-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function fakeLoginItems(initial = false, opts: { refuse?: boolean; throwOnSet?: boolean; throwOnGet?: boolean } = {}) {
  let openAtLogin = initial;
  const calls: boolean[] = [];
  const api: LoginItemApi = {
    getLoginItemSettings: () => {
      if (opts.throwOnGet) throw new Error("denied");
      return { openAtLogin };
    },
    setLoginItemSettings: ({ openAtLogin: next }) => {
      calls.push(next);
      if (opts.throwOnSet) throw new Error("denied");
      if (!opts.refuse) openAtLogin = next;
    },
  };
  return { api, calls };
}

/** Source text that contains a template placeholder (written as `#{` so it is not interpolated here). */
const tpl = (text: string): string => text.replaceAll("#{", "${");
describe("device preferences file (system-prefs.json)", () => {
  it("defaults when missing, round-trips through the anchored writer, and keeps a strict white-list", () => {
    expect(readSystemPrefs(root)).toEqual(DEFAULT_SYSTEM_PREFS);
    expect(DEFAULT_SYSTEM_PREFS).toEqual({ version: 1, hideDockOnClose: true, onboardingDismissed: false });
    writeSystemPrefs(root, { version: 1, hideDockOnClose: false, onboardingDismissed: true });
    expect(readSystemPrefs(root)).toEqual({ version: 1, hideDockOnClose: false, onboardingDismissed: true });
    expect(JSON.parse(readFileSync(systemPrefsPath(root), "utf8"))).toEqual({
      version: 1,
      hideDockOnClose: false,
      onboardingDismissed: true,
    });

    expect(isSystemPrefs({ version: 1, hideDockOnClose: true, onboardingDismissed: false })).toBe(true);
    expect(isSystemPrefs({ version: 2, hideDockOnClose: true, onboardingDismissed: false })).toBe(false);
    expect(isSystemPrefs({ version: 1, hideDockOnClose: "yes", onboardingDismissed: false })).toBe(false);
    expect(isSystemPrefs({ version: 1, hideDockOnClose: true })).toBe(false);
    expect(isSystemPrefs({ version: 1, hideDockOnClose: true, onboardingDismissed: false, extra: 1 })).toBe(false);
    expect(isSystemPrefs([1, true, false])).toBe(false);
    expect(isSystemPrefs(null)).toBe(false);

    // An extra key on disk is treated as damaged: defaults, never partially trusted.
    writeFileSync(systemPrefsPath(root), JSON.stringify({ version: 1, hideDockOnClose: false, onboardingDismissed: true, x: 1 }));
    expect(readSystemPrefs(root)).toEqual(DEFAULT_SYSTEM_PREFS);
    writeFileSync(systemPrefsPath(root), "{破损");
    expect(readSystemPrefs(root)).toEqual(DEFAULT_SYSTEM_PREFS);
  });

  it("refuses a planted symlink: reads defaults, never writes through it, and the data-folder check stops", () => {
    const outside = mkdtempSync(join(tmpdir(), "chaosland-mac-outside-"));
    try {
      const target = join(outside, "target.json");
      const original = JSON.stringify({ version: 1, hideDockOnClose: false, onboardingDismissed: true });
      writeFileSync(target, original);
      symlinkSync(target, systemPrefsPath(root));
      expect(readSystemPrefs(root)).toEqual(DEFAULT_SYSTEM_PREFS);
      expect(() => writeSystemPrefs(root, { version: 1, hideDockOnClose: true, onboardingDismissed: false })).toThrow();
      expect(readFileSync(target, "utf8")).toBe(original);
      expect(() => assertSafeDataLayout(root)).toThrow();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses a planted hard link (second name) for both reading and writing", () => {
    const other = join(root, "other.json");
    const original = JSON.stringify({ version: 1, hideDockOnClose: false, onboardingDismissed: true });
    writeFileSync(other, original);
    linkSync(other, systemPrefsPath(root));
    expect(readSystemPrefs(root)).toEqual(DEFAULT_SYSTEM_PREFS);
    expect(() => writeSystemPrefs(root, { version: 1, hideDockOnClose: true, onboardingDismissed: false })).toThrow();
    expect(readFileSync(other, "utf8")).toBe(original);
    expect(() => assertSafeDataLayout(root)).toThrow();
  });

  it.skipIf(process.platform === "win32")("refuses a planted FIFO without blocking", () => {
    execFileSync("mkfifo", [systemPrefsPath(root)]);
    const started = Date.now();
    expect(readSystemPrefs(root)).toEqual(DEFAULT_SYSTEM_PREFS);
    expect(() => writeSystemPrefs(root, { version: 1, hideDockOnClose: true, onboardingDismissed: false })).toThrow();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(() => assertSafeDataLayout(root)).toThrow();
  });

  it("a plain prefs file passes the data-folder check", () => {
    writeSystemPrefs(root, DEFAULT_SYSTEM_PREFS);
    expect(() => assertSafeDataLayout(root)).not.toThrow();
  });
});

describe("start at login and dock icon", () => {
  it("reports unsupported outside a Mac and outside the installed app, without touching the system setting", () => {
    const { api, calls } = fakeLoginItems();
    expect(loginItemState(api, "linux", true)).toEqual({ supported: false, enabled: false, note: LOGIN_ITEM_TEXT.notMac });
    expect(setLoginItem(api, "linux", true, true)).toEqual({ supported: false, enabled: false, note: LOGIN_ITEM_TEXT.notMac });
    expect(setLoginItem(api, "darwin", false, true)).toEqual({
      supported: false,
      enabled: false,
      note: LOGIN_ITEM_TEXT.notInstalled,
    });
    expect(calls).toEqual([]);
  });

  it("turns start at login on and off, and says so when the system refuses", () => {
    const ok = fakeLoginItems(false);
    expect(setLoginItem(ok.api, "darwin", true, true)).toEqual({ supported: true, enabled: true, note: null });
    expect(loginItemState(ok.api, "darwin", true).enabled).toBe(true);
    expect(setLoginItem(ok.api, "darwin", true, false)).toEqual({ supported: true, enabled: false, note: null });
    expect(ok.calls).toEqual([true, false]);

    const refused = fakeLoginItems(false, { refuse: true });
    expect(setLoginItem(refused.api, "darwin", true, true)).toEqual({
      supported: true,
      enabled: false,
      note: LOGIN_ITEM_TEXT.refused,
    });
    const throws = fakeLoginItems(false, { throwOnSet: true });
    expect(setLoginItem(throws.api, "darwin", true, true)).toEqual({
      supported: true,
      enabled: false,
      note: LOGIN_ITEM_TEXT.refused,
    });
    const unreadable = fakeLoginItems(false, { throwOnGet: true });
    expect(loginItemState(unreadable.api, "darwin", true)).toEqual({
      supported: true,
      enabled: false,
      note: LOGIN_ITEM_TEXT.refused,
    });
  });

  it("hides the dock icon on close by default (Mac only) and persists the choice", async () => {
    const { api } = fakeLoginItems();
    const mac = new SystemService({
      dataDir: root,
      platform: "darwin",
      isPackaged: true,
      loginItems: api,
      exec: async () => "FileVault is On.\n",
      assistants: async () => [],
    });
    expect(mac.shouldHideDockOnClose()).toBe(true);
    mac.setHideDockOnClose(false);
    expect(mac.shouldHideDockOnClose()).toBe(false);
    // A fresh service (next launch) reads the saved choice.
    const again = new SystemService({
      dataDir: root,
      platform: "darwin",
      isPackaged: true,
      loginItems: api,
      assistants: async () => [],
    });
    expect(again.shouldHideDockOnClose()).toBe(false);
    again.setOnboardingDismissed(true);
    expect(readSystemPrefs(root)).toEqual({ version: 1, hideDockOnClose: false, onboardingDismissed: true });
    const status = await again.getStatus();
    expect(status.onboardingDismissed).toBe(true);
    expect(status.hideDockOnClose).toBe(false);

    const linux = new SystemService({
      dataDir: root,
      platform: "linux",
      isPackaged: true,
      loginItems: api,
      assistants: async () => [],
    });
    linux.setHideDockOnClose(true);
    expect(linux.shouldHideDockOnClose()).toBe(false);
  });

  it("only accepts plain true / false from the window", () => {
    expect(requireBoolean(true)).toBe(true);
    expect(requireBoolean(false)).toBe(false);
    for (const bad of ["true", 1, null, undefined, {}, []]) expect(() => requireBoolean(bad)).toThrow();
  });

  it("main hides the dock on close, shows it before reopening, and every system channel checks the sender", () => {
    const main = src("src", "main.ts");
    expect(main).toMatch(
      /created\.hide\(\);\s*\/\/[^\n]*\n\s*if \(systemService\?\.shouldHideDockOnClose\(\)\) app\.dock\?\.hide\(\);/,
    );
    expect(main).toMatch(
      /async function showWindow\(\): Promise<void> \{\s*if \(isMac && app\.dock && !app\.dock\.isVisible\(\)\) await app\.dock\.show\(\);/,
    );
    // Tray, tray menu, notifications and second launch all reopen through showWindow.
    expect(main).toContain('app.on("second-instance", requestShowWindow);');
    expect(main).toContain('app.on("activate", requestShowWindow);');
    expect(main).toMatch(/async function navigateTo\(tab: "sync"\): Promise<void> \{\s*await showWindow\(\);/);
    for (const channel of [
      "system:get-status",
      "system:set-login-item",
      "system:set-hide-dock",
      "system:set-onboarding-dismissed",
    ]) {
      expect(main).toMatch(
        new RegExp(`ipcMain\\.handle\\("${channel}", (?:async )?\\(event[^)]*\\) => \\{\\s*assertTrustedSender\\(event\\);`),
      );
    }
    const preload = src("src", "preload.cts");
    expect(preload).toContain('invoke("system:set-login-item", enabled === true)');
    expect(preload).toContain('invoke("system:set-hide-dock", enabled === true)');
    expect(preload).toContain('invoke("system:set-onboarding-dismissed", dismissed === true)');
  });
});

describe("wake from sleep", () => {
  function manualTimers() {
    let next = 1;
    const pending = new Map<number, { fn: () => void; ms: number }>();
    return {
      api: {
        set: (fn: () => void, ms: number) => {
          const id = next++;
          pending.set(id, { fn, ms });
          return id;
        },
        clear: (h: unknown) => {
          pending.delete(h as number);
        },
      },
      pending,
      fireAll() {
        const all = [...pending.entries()];
        pending.clear();
        for (const [, t] of all) t.fn();
      },
    };
  }

  it("merges a burst of wake / unlock events into one run after 10 seconds", async () => {
    const timers = manualTimers();
    const run = vi.fn(async () => {});
    const d = createWakeDebouncer(run, 10_000, timers.api);
    d.notify();
    d.notify();
    d.notify();
    expect(timers.pending.size).toBe(1);
    expect([...timers.pending.values()][0]?.ms).toBe(10_000);
    expect(run).not.toHaveBeenCalled();
    timers.fireAll();
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    d.dispose();
    d.notify();
    expect(timers.pending.size).toBe(0);
  });

  it("events during a run lead to at most one follow-up run; dispose cancels everything", async () => {
    const timers = manualTimers();
    let release!: () => void;
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const d = createWakeDebouncer(run, 10_000, timers.api);
    d.notify();
    timers.fireAll();
    expect(run).toHaveBeenCalledTimes(1);
    d.notify();
    timers.fireAll();
    d.notify();
    timers.fireAll();
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(timers.pending.size).toBe(1);
    timers.fireAll();
    expect(run).toHaveBeenCalledTimes(2);
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(timers.pending.size).toBe(0);
    d.notify();
    d.dispose();
    expect(timers.pending.size).toBe(0);
  });

  const tz = "Asia/Shanghai";
  const slot = zonedSlotMs("2026-12-21", "16:30", tz);
  const base: WakeCatchUpInput = {
    nowMs: slot + 3 * 60 * 60 * 1000,
    timeZone: tz,
    snapshotTime: "16:30",
    hasSources: true,
    syncInFlight: false,
    succeededStartsMs: [],
    attempted: new Set(),
  };

  it("computes the local snapshot time in the user's time zone", () => {
    expect(new Date(slot).toISOString()).toBe("2026-12-21T08:30:00.000Z");
    expect(new Date(zonedSlotMs("2026-07-01", "07:00", "America/New_York")).toISOString()).toBe("2026-07-01T11:00:00.000Z");
    expect(new Date(zonedSlotMs("2026-12-01", "07:00", "America/New_York")).toISOString()).toBe("2026-12-01T12:00:00.000Z");
  });

  it("catches up only when today's snapshot was really missed, and only once per slot", () => {
    expect(decideWakeCatchUp(base)).toEqual({ run: true, slotKey: "2026-12-21@16:30" });
    expect(decideWakeCatchUp({ ...base, hasSources: false })).toEqual({ run: false, reason: "no-sources" });
    expect(decideWakeCatchUp({ ...base, syncInFlight: true })).toEqual({ run: false, reason: "in-flight" });
    expect(decideWakeCatchUp({ ...base, nowMs: slot - 60_000 })).toEqual({ run: false, reason: "before-time" });
    expect(decideWakeCatchUp({ ...base, succeededStartsMs: [slot + 1000] })).toEqual({ run: false, reason: "already-done" });
    // A sync earlier today (before the snapshot time) does not count as today's snapshot.
    expect(decideWakeCatchUp({ ...base, succeededStartsMs: [slot - 60 * 60 * 1000] })).toEqual({
      run: true,
      slotKey: "2026-12-21@16:30",
    });
    expect(decideWakeCatchUp({ ...base, attempted: new Set(["2026-12-21@16:30"]) })).toEqual({
      run: false,
      reason: "already-tried",
    });
    expect(decideWakeCatchUp({ ...base, snapshotTime: "25:00" })).toEqual({ run: false, reason: "bad-time" });
  });

  it("reads the snapshot time and successful sync starts from a real ledger (read-only)", async () => {
    const dbPath = join(root, "chaosland.db");
    const { db } = await openLedgerWriter(dbPath);
    try {
      const repo = createLedgerRepository(db);
      const inst = (v: string) => {
        const r = parseInstant(v);
        if (!r.ok) throw new Error(v);
        return r.value;
      };
      db.prepare("INSERT INTO setting (key, value) VALUES ('ui.daily_snapshot_time', '16:30')").run();
      const ok = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: inst("2026-12-21T09:00:00.000Z") });
      repo.finishRun({ id: ok.id, state: "succeeded", endedAt: inst("2026-12-21T09:01:00.000Z") });
      const failed = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: inst("2026-12-21T10:00:00.000Z") });
      repo.finishRun({
        id: failed.id,
        state: "failed",
        endedAt: inst("2026-12-21T10:01:00.000Z"),
        error: { code: "x", message: "x" },
      });
      const before = db.prepare("SELECT COUNT(*) AS n FROM run").get() as { n: number };
      const facts = readSnapshotCatchUpFacts(db, tz, inst("2026-12-21T12:00:00.000Z"));
      expect(facts.snapshotTime).toBe("16:30");
      expect(facts.succeededStartsMs).toEqual([Date.parse("2026-12-21T09:00:00.000Z")]);
      expect((db.prepare("SELECT COUNT(*) AS n FROM run").get() as { n: number }).n).toBe(before.n);
      // 09:00Z = 17:00 Shanghai, after 16:30: today's snapshot is already done.
      expect(
        decideWakeCatchUp({ ...base, nowMs: Date.parse("2026-12-21T12:00:00.000Z"), succeededStartsMs: facts.succeededStartsMs }),
      ).toEqual({ run: false, reason: "already-done" });
    } finally {
      db.close();
    }
  });

  it("the wake command is internal: host-only with the launch password, never a window channel, never during smoke runs", () => {
    expect(Object.values(FEATURE_CHANNELS).some((r) => (r as { cmd: string }).cmd === "system.wake")).toBe(false);
    expect(Object.keys(FEATURE_CHANNELS).some((c) => c.includes("wake"))).toBe(false);
    expect(src("src", "preload.cts")).not.toContain("wake");
    const host = src("src", "host-entry.ts");
    expect(host).toMatch(/"system\.wake": \(params\) => \{\s*validateEmptyParams\(params\);\s*return handleWake\(\);/);
    expect(host).toMatch(/async function handleWake\(\): Promise<WakeResult> \{\s*if \(isSmoke\) return/);
    expect(host).toContain("wakeAttempted.add(decision.slotKey);");
    expect(host).toContain('publicCommands: new Set(["health"])');
    const main = src("src", "main.ts");
    expect(main).toMatch(/requestDesktopWriter\(hostSocket, "system\.wake", undefined, 120_000, ipcAuthToken\)/);
    expect(main).toMatch(/if \(!isSmoke\) \{\s*wakeDebouncer = createWakeDebouncer\(/);
    expect(main).toContain('powerMonitor.on("resume", onWake);');
    expect(main).toContain('powerMonitor.on("unlock-screen", onWake);');
    expect(main).toContain('powerMonitor.removeListener("resume", onWake);');
    expect(main).toContain('powerMonitor.removeListener("unlock-screen", onWake);');
    expect(main).toContain("wakeDebouncer?.dispose();");
  });
});

describe("read-only checks of this Mac", () => {
  it("parses full-disk encryption status and runs only `fdesetup status` with a minimal environment", async () => {
    expect(parseFdesetupStatus("FileVault is On.\n")).toBe("on");
    expect(parseFdesetupStatus("FileVault is Off.\n")).toBe("off");
    expect(parseFdesetupStatus("FileVault is On.\nDeferred enablement appears to be active\n")).toBe("on");
    expect(parseFdesetupStatus("")).toBe("unknown");
    const calls: { file: string; args: readonly string[]; options: { timeout: number; env: Record<string, string> } }[] = [];
    const exec: ExecFileText = async (file, args, options) => {
      calls.push({ file, args, options });
      return "FileVault is Off.\n";
    };
    expect(await detectDiskEncryption("darwin", exec)).toBe("off");
    expect(calls).toEqual([
      { file: "/usr/bin/fdesetup", args: ["status"], options: { timeout: 3000, env: { PATH: "/usr/bin:/bin" } } },
    ]);
    expect(await detectDiskEncryption("linux", exec)).toBe("unknown");
    expect(calls).toHaveLength(1);
    expect(
      await detectDiskEncryption("darwin", async () => {
        throw new Error("timeout");
      }),
    ).toBe("unknown");
  });

  it.skipIf(process.platform !== "darwin")("reads the real full-disk encryption status on this Mac", async () => {
    expect(["on", "off", "unknown"]).toContain(await detectDiskEncryption());
  });

  it("detects assistants only by checking that a program exists; Claude also needs the locked adapter", async () => {
    const present = new Set(["/opt/homebrew/bin/claude", "/usr/local/bin/codex"]);
    const looked: string[] = [];
    const isExecutable = (p: string) => {
      looked.push(p);
      return present.has(p);
    };
    const statuses = await detectAssistants({
      searchPath: "/usr/bin:/bin:/Users/me/.claude/local",
      extraDirs: ["/opt/homebrew/bin", "/usr/local/bin"],
      claudeAdapterReady: () => true,
      isExecutable,
    });
    expect(statuses).toEqual([
      { id: "claude", name: "Claude", presence: "ready", label: "已就绪" },
      { id: "codex", name: "Codex", presence: "installed", label: "已安装 · 暂未开放" },
      { id: "copilot", name: "Copilot", presence: "missing", label: "未检测到" },
    ] satisfies AssistantStatus[]);
    // Never looks inside the assistant's own sign-in folder.
    expect(looked.some((p) => p.includes("/.claude/"))).toBe(false);

    const noAdapter = await detectAssistants({
      searchPath: "/usr/bin",
      extraDirs: ["/opt/homebrew/bin"],
      claudeAdapterReady: () => false,
      isExecutable,
    });
    expect(noAdapter[0]).toMatchObject({ id: "claude", presence: "missing", label: "未检测到" });
    const throwing = await detectAssistants({
      searchPath: "/usr/bin",
      extraDirs: ["/opt/homebrew/bin"],
      claudeAdapterReady: () => {
        throw new Error("boom");
      },
      isExecutable,
    });
    expect(throwing[0]).toMatchObject({ presence: "missing" });
    expect(findProgram("claude", "relative/bin:/opt/homebrew/bin", [], isExecutable)).toBe("/opt/homebrew/bin/claude");
  });

  it("never touches sign-in data, launch switches or environment printing", () => {
    const system = src("src", "system-service.ts");
    expect(system).not.toContain("hide-claude-auth");
    expect(system).not.toMatch(/readFileSync|readdirSync|createReadStream/);
    expect(system).not.toMatch(/process\.env/);
    expect(system).not.toMatch(/from "electron"/);
    expect(system).toContain('exec("/usr/bin/fdesetup", ["status"]');
    const main = src("src", "main.ts");
    expect(main).not.toContain("hide-claude-auth");
    expect(main).toContain('claudeAdapterReady: () => locatePinnedAdapter("claude") !== null');
  });

  it("caches environment checks and refreshes on request", async () => {
    let fde = 0;
    let ai = 0;
    const { api } = fakeLoginItems();
    let now = 0;
    const svc = new SystemService({
      dataDir: root,
      platform: "darwin",
      isPackaged: false,
      loginItems: api,
      exec: async () => {
        fde += 1;
        return "FileVault is On.";
      },
      assistants: async () => {
        ai += 1;
        return [];
      },
      cacheMs: 1000,
      now: () => now,
    });
    const s1 = await svc.getStatus();
    expect(s1).toMatchObject({
      isMac: true,
      diskEncryption: "on",
      diskEncryptionLabel: "已开启",
      loginItem: { supported: false, note: LOGIN_ITEM_TEXT.notInstalled },
      hideDockOnClose: true,
      onboardingDismissed: false,
    });
    await svc.getStatus();
    expect([fde, ai]).toEqual([1, 1]);
    await svc.getStatus(true);
    expect([fde, ai]).toEqual([2, 2]);
    now = 5000;
    await svc.getStatus();
    expect([fde, ai]).toEqual([3, 3]);
    expect(existsSync(systemPrefsPath(root))).toBe(false);
  });
});

describe("plain, short interface text", () => {
  // Visible length: separators and spaces do not count (「未开启 · 建议在系统设置中打开」 is 13).
  const visibleLength = (text: string) => text.replace(/[\s·]/g, "").length;
  const literalsOf = (source: string) =>
    Array.from(source.matchAll(/"([^"\n]*)"|`([^`]*)`/g), (m) => m[1] ?? m[2] ?? "").filter((s) => /[一-鿿]/.test(s));

  it("new system labels and the new screen text use no technical terms and stay short", () => {
    const labels = [
      ...Object.values(LOGIN_ITEM_TEXT),
      ...Object.values(DISK_ENCRYPTION_LABELS),
      ...Object.values(ASSISTANT_LABELS),
    ];
    for (const label of labels) {
      expect(findP7ForbiddenTerms(label)).toEqual([]);
      expect(visibleLength(label)).toBeLessThanOrEqual(15);
    }
    const systemJs = literalsOf(src("static", "system.js"));
    expect(systemJs.length).toBeGreaterThan(0);
    for (const text of systemJs) {
      expect(findP7ForbiddenTerms(text)).toEqual([]);
      expect(visibleLength(text.replace(/\$\{[^}]*\}/g, ""))).toBeLessThanOrEqual(15);
    }
    for (const text of literalsOf(src("src", "system-service.ts"))) expect(findP7ForbiddenTerms(text)).toEqual([]);
    const html = src("static", "index.html");
    const card = html.slice(html.indexOf('id="system-card"'), html.indexOf("</section>", html.indexOf('id="system-card"')));
    const guide = html.slice(html.indexOf('id="empty-live-state"'), html.indexOf('id="portfolio-populated"'));
    for (const block of [card, guide]) {
      const text = block.replace(/<[^>]+>/g, "\n");
      expect(findP7ForbiddenTerms(text)).toEqual([]);
      for (const line of text
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => /[一-鿿]/.test(l))) {
        expect(visibleLength(line)).toBeLessThanOrEqual(15);
      }
    }
    expect(card).toContain("程序坞");
    expect(card).toContain("全盘加密");
    expect(card).not.toMatch(/Dock|FileVault|Keychain/);
    expect(guide).not.toMatch(/FileVault/);
  });

  it("uses the agreed short copy across the workbench", () => {
    const html = src("static", "index.html");
    expect(html).toContain("<span>模拟数据，不影响正式账本</span>");
    expect(html).toContain('<button type="button" id="exit-demo-btn" class="secondary-btn">退出演示</button>');
    expect(html).toContain('placeholder="提问或下指令..."');
    expect(html).toContain('<p class="section-desc">点击数字看来源</p>');
    expect(html).toContain('<h2 class="gaps-title">数据缺口</h2>');
    expect(html).not.toContain("所有操作与您的正式账本完全隔离");
    expect(html).not.toContain("即可按需查看");
    const renderer = src("static", "renderer.js");
    expect(renderer).toContain('s.displayFxNote ?? "美元汇总"');
    expect(renderer).toContain(tpl("`#{gap.reason} · #{gap.suggestion}`"));
    const workbench = src("static", "workbench.js");
    expect(workbench).toContain(tpl("text: `已切到#{route.label}`"));
    expect(workbench).toContain('"数字出处核对未通过，未显示。"');
    expect(workbench).toContain('"刷新演示账本"');
    expect(workbench).toContain('"同步已连接来源"');
    expect(workbench).toContain(tpl("`保存当前林奇报告：#{previous.name}`"));
    expect(workbench).not.toContain("已替你切换视图");
    expect(src("static", "workbench-routing.js")).toContain('message: "不支持交易，仅用于研究和记账。"');
    expect(src("src", "advisor-engine.ts")).toContain('"暂不支持，试试："');
    expect(src("src", "portfolio-view.ts")).not.toContain("请在完成数据源配置后执行同步");
    // Every visible script still builds its text without injecting markup.
    expect(src("static", "system.js")).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
  });
});
