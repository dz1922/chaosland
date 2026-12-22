import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import { LOCKED_ADAPTER_VERSIONS, sanitizePathEnv } from "@chaosland/ai";
import { type ReadOnlyConnector, SyncEngine } from "@chaosland/connectors";
import { HostCommandError } from "@chaosland/host/protocol";
import { type Currency, type Decimal, type Instant, parseInstant } from "@chaosland/kernel";
import { openLedgerWriter } from "@chaosland/ledger";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProcessTracker, type PsRow, parsePsRows, takeOverSignals } from "../scripts/process-tracker.mjs";
import { hasSystemNodeFile, isPinnedAdapterInstalled, locateSystemNode } from "../src/ai-bridge.js";
import { DAILY_SNAPSHOT_SCHEDULE_ID, type MissedSnapshotResult, reconcileMissedSnapshotSlot } from "../src/connector-service.js";
import { assertSafeDataLayout, systemPrefsPath } from "../src/data-layout.js";
import { toFriendlyErrorMessage } from "../src/desktop-protocol.js";
import { FEATURE_CHANNELS } from "../src/feature-protocol.js";
import { CATCH_UP_BUSY_MESSAGE, catchUpErrorLine, createLiveSyncGate, runWakeCheck } from "../src/live-sync-gate.js";
import { readEffectiveSnapshotTime } from "../src/portfolio-view.js";
import {
  ASSISTANT_LABELS,
  type AssistantStatus,
  createWakeDebouncer,
  DEFAULT_SYSTEM_PREFS,
  DISK_ENCRYPTION_LABELS,
  detectAssistants,
  detectDiskEncryption,
  type ExecFileText,
  findProgram,
  isSystemPrefs,
  LOGIN_ITEM_TEXT,
  type LoginItemApi,
  loginItemState,
  parseFdesetupStatus,
  parseSystemIpcArgs,
  readSystemPrefs,
  requireBoolean,
  SYSTEM_PREFS_DAMAGED_MESSAGE,
  SystemPrefsDamagedError,
  SystemService,
  setLoginItem,
  standardProgramDirs,
  systemSaveErrorMessage,
  wakeErrorLine,
  writeSystemPrefs,
} from "../src/system-service.js";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";

// Counts every attempt to start a program (all kinds of child process), passing the real call through.
const childProcessCalls = vi.hoisted(() => ({ count: 0, names: [] as string[] }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const counted = <K extends "exec" | "execFile" | "execFileSync" | "execSync" | "fork" | "spawn" | "spawnSync">(name: K) =>
    ((...args: unknown[]) => {
      childProcessCalls.count += 1;
      childProcessCalls.names.push(name);
      return (actual[name] as (...a: unknown[]) => unknown)(...args);
    }) as (typeof actual)[K];
  const wrapped = {
    exec: counted("exec"),
    execFile: counted("execFile"),
    execFileSync: counted("execFileSync"),
    execSync: counted("execSync"),
    fork: counted("fork"),
    spawn: counted("spawn"),
    spawnSync: counted("spawnSync"),
  };
  return { ...actual, ...wrapped, default: { ...actual, ...wrapped } };
});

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

type FakeNode = {
  id: string;
  checked: boolean;
  disabled: boolean;
  hidden: boolean;
  textContent: string;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  listeners: Record<string, (() => unknown)[]>;
  setAttribute(k: string, v: string): void;
  addEventListener(type: string, fn: () => unknown): void;
  appendChild(child: unknown): void;
  click(): void;
};

/** Runs `static/system.js` in a tiny stand-in page and flips the start-at-login switch. */
async function runSystemScriptToggle(
  answer: { supported: boolean; enabled: boolean; note: string | null },
  wanted: boolean,
): Promise<{ feedback: string; checked: boolean }> {
  const nodes = new Map<string, FakeNode>();
  const node = (id: string): FakeNode => {
    let n = nodes.get(id);
    if (!n) {
      n = {
        id,
        checked: false,
        disabled: false,
        hidden: false,
        textContent: "",
        dataset: {},
        attrs: {},
        listeners: {},
        setAttribute(k, v) {
          this.attrs[k] = v;
        },
        addEventListener(type, fn) {
          const list = this.listeners[type] ?? [];
          list.push(fn);
          this.listeners[type] = list;
        },
        appendChild() {},
        click() {},
      };
      nodes.set(id, n);
    }
    return n;
  };
  const status = {
    isMac: true,
    loginItem: { supported: true, enabled: !wanted, note: null },
    hideDockOnClose: true,
    onboardingDismissed: true,
    diskEncryption: "on",
    diskEncryptionLabel: "已开启",
    assistants: [],
  };
  let settle!: () => void;
  const settled = new Promise<void>((r) => {
    settle = r;
  });
  const system = {
    getStatus: async () => status,
    setLoginItem: async (value: unknown) => {
      if (value !== wanted) throw new Error("unexpected value");
      setTimeout(settle, 0);
      return answer;
    },
    setHideDockOnClose: async () => ({ hideDockOnClose: true }),
    setOnboardingDismissed: async () => ({ onboardingDismissed: true }),
  };
  runInNewContext(src("static", "system.js"), {
    window: { chaosland: { system } },
    document: { addEventListener() {} },
    state: { ledgerMode: "live", modeSwitching: false, overview: { isEmpty: false } },
    el: node,
    create: (_tag: string, _cls: string, text: string) => ({ textContent: text, dataset: {} }),
    clear: () => {},
    extractFriendlyError: (e: unknown) => String(e),
    showErrorBanner: () => {},
    switchTab: () => {},
  });
  await new Promise((r) => setTimeout(r, 0));
  const login = node("system-login-item");
  login.checked = wanted;
  for (const fn of login.listeners.change ?? []) fn();
  await settled;
  await new Promise((r) => setTimeout(r, 0));
  return { feedback: node("system-feedback").textContent, checked: login.checked };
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

  it("never overwrites a damaged prefs file: the bytes stay as they were and saving says so (display uses defaults)", () => {
    const damaged = [
      "{破损",
      JSON.stringify({ version: 1, hideDockOnClose: false, onboardingDismissed: true, extra: 1 }),
      JSON.stringify({ version: 2, hideDockOnClose: false, onboardingDismissed: true }),
      JSON.stringify({ version: 1, hideDockOnClose: "no", onboardingDismissed: true }),
      "[]",
      "",
    ];
    const { api } = fakeLoginItems();
    for (const text of damaged) {
      writeFileSync(systemPrefsPath(root), text);
      const before = readFileSync(systemPrefsPath(root));
      // Reading for display falls back to the defaults and leaves the file alone.
      expect(readSystemPrefs(root)).toEqual(DEFAULT_SYSTEM_PREFS);
      expect(() => writeSystemPrefs(root, { version: 1, hideDockOnClose: true, onboardingDismissed: false })).toThrow(
        SystemPrefsDamagedError,
      );
      const svc = new SystemService({
        dataDir: root,
        platform: "darwin",
        isPackaged: true,
        loginItems: api,
        assistants: async () => [],
      });
      let caught: unknown = null;
      try {
        svc.setHideDockOnClose(false);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SystemPrefsDamagedError);
      expect(systemSaveErrorMessage(caught)).toBe(SYSTEM_PREFS_DAMAGED_MESSAGE);
      expect(() => svc.setOnboardingDismissed(true)).toThrow(SYSTEM_PREFS_DAMAGED_MESSAGE);
      // Nothing changed on disk and nothing changed in memory.
      expect(readFileSync(systemPrefsPath(root)).equals(before)).toBe(true);
      expect(svc.prefs).toEqual(DEFAULT_SYSTEM_PREFS);
    }
    expect(SYSTEM_PREFS_DAMAGED_MESSAGE.length).toBeLessThanOrEqual(15);
    expect(findP7ForbiddenTerms(SYSTEM_PREFS_DAMAGED_MESSAGE)).toEqual([]);
    expect(systemSaveErrorMessage(new Error("disk full"))).toBe("设置未保存，请重试。");
    // A good file is still updated normally.
    writeFileSync(systemPrefsPath(root), JSON.stringify(DEFAULT_SYSTEM_PREFS));
    writeSystemPrefs(root, { version: 1, hideDockOnClose: false, onboardingDismissed: false });
    expect(readSystemPrefs(root)).toEqual({ version: 1, hideDockOnClose: false, onboardingDismissed: false });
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

  it("each system channel refuses wrong types, objects and extra arguments (nothing is coerced)", () => {
    const bad: unknown[] = ["true", "false", 1, 0, null, {}, { refresh: true }, [], [true], () => true, Number.NaN];
    // Status: no argument, or one undefined / true / false.
    expect(parseSystemIpcArgs("system:get-status", [])).toBe(false);
    expect(parseSystemIpcArgs("system:get-status", [undefined])).toBe(false);
    expect(parseSystemIpcArgs("system:get-status", [true])).toBe(true);
    expect(parseSystemIpcArgs("system:get-status", [false])).toBe(false);
    for (const value of bad) expect(() => parseSystemIpcArgs("system:get-status", [value])).toThrow();
    expect(() => parseSystemIpcArgs("system:get-status", [true, true])).toThrow();
    expect(() => parseSystemIpcArgs("system:get-status", [undefined, undefined])).toThrow();
    expect(() => parseSystemIpcArgs("system:get-status", [false, "x"])).toThrow();
    // Setters: exactly one plain true / false.
    for (const channel of ["system:set-login-item", "system:set-hide-dock", "system:set-onboarding-dismissed"] as const) {
      expect(parseSystemIpcArgs(channel, [true])).toBe(true);
      expect(parseSystemIpcArgs(channel, [false])).toBe(false);
      expect(() => parseSystemIpcArgs(channel, [])).toThrow();
      expect(() => parseSystemIpcArgs(channel, [undefined])).toThrow();
      for (const value of bad) expect(() => parseSystemIpcArgs(channel, [value])).toThrow();
      expect(() => parseSystemIpcArgs(channel, [true, true])).toThrow();
      expect(() => parseSystemIpcArgs(channel, [false, {}])).toThrow();
      expect(() => parseSystemIpcArgs(channel, [true, undefined])).toThrow();
    }
    expect(() => parseSystemIpcArgs("system:unknown" as never, [true])).toThrow();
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
    // Main reads every argument after the sender event and validates count and type before doing anything.
    for (const channel of [
      "system:get-status",
      "system:set-login-item",
      "system:set-hide-dock",
      "system:set-onboarding-dismissed",
    ]) {
      const start = main.indexOf(`ipcMain.handle("${channel}", `);
      expect(start).toBeGreaterThan(0);
      const handler = main.slice(start, main.indexOf("\n  });", start));
      expect(handler).toMatch(
        /^ipcMain\.handle\("[^"]+", (?:async )?\(event, \.\.\.args: unknown\[\]\) => \{\s*assertTrustedSender\(event\);/,
      );
      expect(handler).toContain(`parseSystemIpcArgs("${channel}", args)`);
    }
    expect(main).not.toContain("refresh === true");
    // The window bridge passes arguments through unchanged: an invalid call fails loudly instead of becoming false.
    const preload = src("src", "preload.cts");
    const bridge = preload.slice(preload.indexOf("  system: {"), preload.indexOf("  sources: {"));
    for (const channel of [
      "system:get-status",
      "system:set-login-item",
      "system:set-hide-dock",
      "system:set-onboarding-dismissed",
    ]) {
      expect(bridge).toContain(`invoke("${channel}", ...args)`);
    }
    expect(bridge).not.toMatch(/=== true|Boolean\(|!!/);
  });

  it("start at login: a refused change snaps the switch back and never says 已保存", async () => {
    const shown = await runSystemScriptToggle({ supported: true, enabled: false, note: LOGIN_ITEM_TEXT.refused }, true);
    expect(shown.feedback).toBe(LOGIN_ITEM_TEXT.refused);
    expect(shown.feedback).not.toContain("已保存");
    expect(shown.checked).toBe(false);
    const noNote = await runSystemScriptToggle({ supported: true, enabled: false, note: null }, true);
    expect(noNote.feedback).toBe("系统未允许");
    expect(noNote.checked).toBe(false);
    const notInstalled = await runSystemScriptToggle(
      { supported: false, enabled: false, note: LOGIN_ITEM_TEXT.notInstalled },
      true,
    );
    expect(notInstalled.feedback).toBe(LOGIN_ITEM_TEXT.notInstalled);
    expect(notInstalled.checked).toBe(false);
    const ok = await runSystemScriptToggle({ supported: true, enabled: true, note: null }, true);
    expect(ok.feedback).toBe("已保存");
    expect(ok.checked).toBe(true);
    const off = await runSystemScriptToggle({ supported: true, enabled: false, note: null }, false);
    expect(off.feedback).toBe("已保存");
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

  it("a timer that came due during a run plus a new event during the run give exactly one follow-up (fake timers)", async () => {
    vi.useFakeTimers();
    try {
      const realLike = {
        set: (fn: () => void, ms: number) => setTimeout(fn, ms),
        clear: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
      };
      let release!: () => void;
      const run = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const d = createWakeDebouncer(run, 10_000, realLike);
      d.notify();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(run).toHaveBeenCalledTimes(1);
      // During the run: one event whose timer comes due (marks "again") ...
      d.notify();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(run).toHaveBeenCalledTimes(1);
      // ... and one more event whose timer is still waiting when the run ends.
      d.notify();
      expect(vi.getTimerCount()).toBe(1);
      release();
      await vi.advanceTimersByTimeAsync(0);
      // Still exactly one timer waiting: the follow-up is shared, never doubled.
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(run).toHaveBeenCalledTimes(2);
      release();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(run).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
      d.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a failing wake check is reported through onError and never stops the next event", async () => {
    const timers = manualTimers();
    const errors: unknown[] = [];
    let calls = 0;
    const run = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("host did not answer");
    });
    const d = createWakeDebouncer(run, 10_000, timers.api, (error) => errors.push(error));
    d.notify();
    timers.fireAll();
    await new Promise((r) => setTimeout(r, 0));
    expect(run).toHaveBeenCalledTimes(1);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("host did not answer");
    // The next wake event still schedules and runs normally.
    d.notify();
    expect(timers.pending.size).toBe(1);
    timers.fireAll();
    await new Promise((r) => setTimeout(r, 0));
    expect(run).toHaveBeenCalledTimes(2);
    expect(errors).toHaveLength(1);
    // A job that throws before returning a promise is reported the same way.
    const sync = createWakeDebouncer(
      () => {
        throw new Error("boom");
      },
      10_000,
      timers.api,
      (error) => errors.push(error),
    );
    sync.notify();
    timers.fireAll();
    await new Promise((r) => setTimeout(r, 0));
    expect(errors).toHaveLength(2);
    d.dispose();
    sync.dispose();
    // The default report is one fixed line with the structured error kind only: no message, no stack.
    const line = wakeErrorLine(new Error("a\nb\n    at secret (/Users/x/y.js:1:1)"));
    expect(line).toBe("[chaosland] wake check failed (Error)");
    expect(wakeErrorLine({ token: "x" })).toBe("[chaosland] wake check failed (Error)");
    expect(wakeErrorLine(new HostCommandError("busy", "x"))).toBe("[chaosland] wake check failed (HostCommandError:busy)");
  });

  it("default error logs (wake check and deferred catch-up) never print a key or a path from the error", async () => {
    const SECRET = "sk-test-secret-12345";
    const PATH = "/Users/example/private/secret.db";
    const logged: unknown[][] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args);
    });
    try {
      // 1) The wake debouncer with its default reporter.
      const timers = manualTimers();
      const d = createWakeDebouncer(
        async () => {
          throw new Error(`could not open ${PATH} with key ${SECRET}`);
        },
        10,
        timers.api,
      );
      d.notify();
      timers.fireAll();
      await vi.waitFor(() => expect(logged).toHaveLength(1));
      d.dispose();
      // 2) The sync gate with its default reporter: a deferred catch-up that fails after a manual sync.
      let finish!: () => void;
      const gate = createLiveSyncGate({
        manualSync: () =>
          new Promise<void>((r) => {
            finish = r;
          }),
        catchUp: async () => {
          throw new HostCommandError("failed", `key ${SECRET} rejected for ${PATH}`);
        },
        activeRunId: () => null,
      });
      const manual = gate.manual();
      expect(await gate.wake()).toEqual({ kind: "deferred" });
      finish();
      await manual;
      await vi.waitFor(() => expect(logged).toHaveLength(2));
      expect(logged).toEqual([
        ["[chaosland] wake check failed (Error)"],
        ["[chaosland] wake catch-up failed (HostCommandError:failed)"],
      ]);
      const out = logged.flat().map(String).join("\n");
      for (const leak of [SECRET, PATH, "/Users/", "secret.db", "private"]) expect(out).not.toContain(leak);
      // Nor through the error's name or code — even an all-letters secret is rejected because only fixed allowlists pass.
      const ALPHA_SECRET = "SyntheticSecretToken";
      const named = new Error("x");
      named.name = `${SECRET} ${PATH}`;
      expect(wakeErrorLine(named)).toBe("[chaosland] wake check failed (Error)");
      const alphaNamed = new Error("x");
      alphaNamed.name = ALPHA_SECRET;
      expect(wakeErrorLine(alphaNamed)).toBe("[chaosland] wake check failed (Error)");
      expect(catchUpErrorLine(alphaNamed)).toBe("[chaosland] wake catch-up failed (Error)");
      expect(wakeErrorLine(Object.assign(new Error("x"), { code: ALPHA_SECRET }))).toBe("[chaosland] wake check failed (Error)");
      expect(catchUpErrorLine(Object.assign(new Error("x"), { code: ALPHA_SECRET }))).toBe(
        "[chaosland] wake catch-up failed (Error)",
      );
      expect(catchUpErrorLine(Object.assign(new Error("x"), { code: PATH }))).toBe("[chaosland] wake catch-up failed (Error)");
      expect(catchUpErrorLine(Object.assign(new Error("x"), { code: SECRET }))).toBe("[chaosland] wake catch-up failed (Error)");
      expect(catchUpErrorLine(Object.assign(new Error("x"), { code: "ENOENT" }))).toBe(
        "[chaosland] wake catch-up failed (Error:ENOENT)",
      );
      expect(catchUpErrorLine(`${SECRET} ${PATH}`)).toBe("[chaosland] wake catch-up failed (Error)");
      // A hostile getter on `name` or `code` is read at most once (no TOCTOU bypass) and throwing getters degrade safely.
      let nameReads = 0;
      const toctouName = new Error("x");
      Object.defineProperty(toctouName, "name", {
        get() {
          nameReads += 1;
          return nameReads <= 2 ? "Error" : ALPHA_SECRET;
        },
      });
      expect(wakeErrorLine(toctouName)).toBe("[chaosland] wake check failed (Error)");
      expect(nameReads).toBe(1);
      const throwingGetter = new Error("x");
      Object.defineProperty(throwingGetter, "name", {
        get() {
          throw new Error(ALPHA_SECRET);
        },
      });
      expect(catchUpErrorLine(throwingGetter)).toBe("[chaosland] wake catch-up failed (Error)");
    } finally {
      spy.mockRestore();
    }
  });

  // ------------------------------------------------------------------------------------------------------------
  // Missed daily snapshot after a wake: decided only by the ledger's durable per-day slot records (in-memory SQLite).
  // ------------------------------------------------------------------------------------------------------------
  const tz = "Asia/Shanghai";
  const inst = (v: string): Instant => {
    const r = parseInstant(v);
    if (!r.ok) throw new Error(v);
    return r.value;
  };
  function fixedClock(iso: string) {
    let ms = Date.parse(iso);
    return {
      now: () => {
        const v = new Date(ms).toISOString() as Instant;
        ms += 10;
        return v;
      },
      set: (next: string) => {
        ms = Date.parse(next);
      },
    };
  }
  function fakeSource(
    id: number,
    kind: "okx" | "snaptrade",
    clock: { now: () => Instant },
    state: { fail: boolean; calls: number },
  ) {
    const account = (externalKey: string) => ({
      externalKey,
      label: `账户${id}`,
      asOf: clock.now(),
      sourceAsOf: clock.now(),
      status: "ok" as const,
      lines: [
        {
          rawKey: `k:${externalKey}:USD`,
          symbol: "USD",
          instrumentClass: "cash" as const,
          market: "US" as const,
          currency: "USD" as Currency,
          bucket: "cash",
          qty: "100" as Decimal,
        },
      ],
    });
    const connector: ReadOnlyConnector = {
      id,
      kind,
      name: `来源${id}`,
      readOnly: true,
      transportMode: "replay",
      allowedOrigins: ["https://example.invalid"],
      capabilities: ["holdings"],
      probe: async () => {
        throw new Error("not used");
      },
      fetchHoldings: async () => {
        state.calls += 1;
        if (state.fail) throw new Error("temporary outage");
        return { accounts: [account(`acc-${id}`)] };
      },
    };
    return { connector };
  }
  const slotRows = (db: DatabaseSync) =>
    db
      .prepare("SELECT slot, attempt, state, trigger_kind FROM run WHERE schedule_id = ? ORDER BY id")
      .all(DAILY_SNAPSHOT_SCHEDULE_ID) as { slot: string; attempt: number; state: string; trigger_kind: string }[];

  it("skips without sources, with a bad time, or before today's snapshot time (no run is written)", async () => {
    const { db, repo } = await openLedgerWriter(":memory:");
    try {
      const clock = fixedClock("2026-12-21T08:00:00.000Z"); // 16:00 Shanghai, before 16:30
      const a = { fail: false, calls: 0 };
      const common = { db, repo, timeZone: tz, clock };
      expect(await reconcileMissedSnapshotSlot({ ...common, sources: [], snapshotTime: "16:30" })).toEqual({
        ran: false,
        reason: "no-sources",
      });
      const sources = [fakeSource(1, "okx", clock, a)];
      expect(await reconcileMissedSnapshotSlot({ ...common, sources, snapshotTime: "25:00" })).toEqual({
        ran: false,
        reason: "bad-time",
      });
      expect(await reconcileMissedSnapshotSlot({ ...common, sources, snapshotTime: "16:30" })).toEqual({
        ran: false,
        reason: "nothing-due",
      });
      expect(a.calls).toBe(0);
      expect(slotRows(db)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("after a partial success and an app restart, waking again retries only the failed source", async () => {
    const { db, repo } = await openLedgerWriter(":memory:");
    try {
      const clock = fixedClock("2026-12-21T10:00:00.000Z"); // 18:00 Shanghai, after 16:30
      const a = { fail: false, calls: 0 };
      const b = { fail: true, calls: 0 };
      const wake = (bootId: string) =>
        reconcileMissedSnapshotSlot({
          db,
          repo,
          sources: [fakeSource(1, "okx", clock, a), fakeSource(2, "snaptrade", clock, b)],
          snapshotTime: "16:30",
          timeZone: tz,
          clock,
          bootId,
        });
      const first = await wake("launch-1");
      expect(first).toMatchObject({ ran: true, slot: "2026-12-21", outcome: { state: "partial" } });
      expect([a.calls, b.calls]).toEqual([1, 1]);

      // "Restart": a brand-new engine (new launch id, nothing kept in memory). Source 2 is healthy again.
      b.fail = false;
      clock.set("2026-12-21T11:00:00.000Z");
      const second = await wake("launch-2");
      expect(second).toMatchObject({ ran: true, slot: "2026-12-21", outcome: { state: "ok" } });
      // Source 1 already succeeded for this day: it is not fetched again.
      expect([a.calls, b.calls]).toEqual([1, 2]);
      expect(slotRows(db).map((r) => [r.slot, r.attempt, r.state])).toEqual([
        ["2026-12-21", 1, "failed"],
        ["2026-12-21", 2, "succeeded"],
      ]);

      // Same day, third wake (another restart): already done, nothing is fetched or written.
      clock.set("2026-12-21T12:00:00.000Z");
      const third = await wake("launch-3");
      expect(third.ran).toBe(false);
      expect([a.calls, b.calls]).toEqual([1, 2]);
      expect(slotRows(db)).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("yesterday's slot finishing after today's snapshot time never counts as today's snapshot", async () => {
    const { db, repo } = await openLedgerWriter(":memory:");
    try {
      const a = { fail: false, calls: 0 };
      // Yesterday (2026-12-20) is caught up late: it succeeds today at 17:00 Shanghai, after today's 16:30.
      const clock = fixedClock("2026-12-21T09:00:00.000Z");
      const late = new SyncEngine({ db, repo, sources: [fakeSource(1, "okx", clock, a)], clock, bootId: "late" });
      const lateRun = await late.runScheduledSlot(DAILY_SNAPSHOT_SCHEDULE_ID, "2026-12-20", {
        backfill: true,
        timeZone: tz,
      }).completion;
      late.dispose();
      expect(lateRun.state).toBe("succeeded");
      expect(Date.parse(lateRun.notification?.finishedAt ?? "")).toBeGreaterThan(Date.parse("2026-12-21T08:30:00.000Z"));
      expect(a.calls).toBe(1);

      // Wake at 18:00 Shanghai: today's own slot has not run yet, so it runs now.
      clock.set("2026-12-21T10:00:00.000Z");
      const wake = (bootId: string) =>
        reconcileMissedSnapshotSlot({
          db,
          repo,
          sources: [fakeSource(1, "okx", clock, a)],
          snapshotTime: "16:30",
          timeZone: tz,
          clock,
          bootId,
        });
      expect(await wake("launch-2")).toMatchObject({ ran: true, slot: "2026-12-21", outcome: { state: "ok" } });
      expect(a.calls).toBe(2);
      expect(slotRows(db).map((r) => [r.slot, r.state])).toEqual([
        ["2026-12-20", "succeeded"],
        ["2026-12-21", "succeeded"],
      ]);

      // A second wake the same day (today's slot already done) does not run again.
      clock.set("2026-12-21T13:00:00.000Z");
      expect((await wake("launch-3")).ran).toBe(false);
      expect(a.calls).toBe(2);
      expect(slotRows(db)).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("a manual sync after the snapshot time does not occupy the day's slot; the time comes from settings", async () => {
    const { db, repo } = await openLedgerWriter(":memory:");
    try {
      db.prepare("INSERT INTO setting (key, value) VALUES ('ui.daily_snapshot_time', '16:30')").run();
      expect(readEffectiveSnapshotTime(db, tz, inst("2026-12-21T12:00:00.000Z"))).toBe("16:30");
      const ok = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: inst("2026-12-21T09:00:00.000Z") });
      repo.finishRun({ id: ok.id, state: "succeeded", endedAt: inst("2026-12-21T09:01:00.000Z") });
      const a = { fail: false, calls: 0 };
      const clock = fixedClock("2026-12-21T10:00:00.000Z");
      const wake = await reconcileMissedSnapshotSlot({
        db,
        repo,
        sources: [fakeSource(1, "okx", clock, a)],
        snapshotTime: readEffectiveSnapshotTime(db, tz, inst("2026-12-21T10:00:00.000Z")),
        timeZone: tz,
        clock,
        bootId: "launch-1",
      });
      expect(wake).toMatchObject({ ran: true, slot: "2026-12-21" });
      expect(a.calls).toBe(1);
    } finally {
      db.close();
    }
  });

  // The live sync gate as wired in host-entry: a real in-memory ledger and the durable per-day slot records.
  function gateFixture(sourceState: { fail: boolean; calls: number }, opts: { blockFetch?: Promise<void> } = {}) {
    return openLedgerWriter(":memory:").then(({ db, repo }) => {
      const clock = fixedClock("2026-12-21T10:00:00.000Z"); // 18:00 Shanghai, after 16:30
      const source = fakeSource(1, "okx", clock, sourceState);
      if (opts.blockFetch) {
        const original = source.connector.fetchHoldings;
        const block = opts.blockFetch;
        if (!original) throw new Error("fake source has no fetch");
        source.connector = {
          ...source.connector,
          fetchHoldings: async (signal?: AbortSignal) => {
            await block;
            return original(signal);
          },
        };
      }
      const catchUp = vi.fn(() =>
        reconcileMissedSnapshotSlot({
          db,
          repo,
          sources: [source],
          snapshotTime: "16:30",
          timeZone: tz,
          clock,
          bootId: "launch-1",
        }),
      );
      return { db, catchUp };
    });
  }

  it("a single wake during a manual sync is kept and caught up right after it (today's slot goes from 0 to 1)", async () => {
    const a = { fail: false, calls: 0 };
    const { db, catchUp } = await gateFixture(a);
    try {
      let finishManual!: () => void;
      const manualSync = vi.fn(
        () =>
          new Promise<string>((resolve) => {
            finishManual = () => resolve("manual-done");
          }),
      );
      const deferred: unknown[] = [];
      const gate = createLiveSyncGate({
        manualSync,
        catchUp,
        activeRunId: () => null,
        onDeferredCatchUp: (r) => deferred.push(r),
        onError: (e) => {
          throw e;
        },
      });
      const manual = gate.manual();
      expect(gate.inFlight).toBe(1);
      // The only wake of the day arrives while the manual sync runs: it is kept, not dropped.
      expect(await gate.wake()).toEqual({ kind: "deferred" });
      expect(gate.wakePending).toBe(true);
      expect(catchUp).not.toHaveBeenCalled();
      expect(slotRows(db)).toHaveLength(0);
      finishManual();
      expect(await manual).toBe("manual-done");
      // Started synchronously as the manual sync ended: a new manual sync is now refused until it finishes.
      expect(catchUp).toHaveBeenCalledTimes(1);
      expect(gate.catchUpRunning).toBe(true);
      await vi.waitFor(() => expect(deferred).toHaveLength(1));
      expect(deferred[0]).toMatchObject({ ran: true, slot: "2026-12-21", outcome: { state: "ok" } });
      expect(slotRows(db).map((r) => [r.slot, r.state, r.trigger_kind])).toEqual([["2026-12-21", "succeeded", "catch-up"]]);
      expect(a.calls).toBe(1);
      expect(gate.wakePending).toBe(false);
      expect(gate.inFlight).toBe(0);
      // Only once: the next manual sync does not start another catch-up.
      const again = gate.manual();
      finishManual();
      await again;
      expect(catchUp).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it("a manual sync during a wake catch-up is refused at once (busy) and no sync starts after the catch-up ends", async () => {
    let releaseFetch!: () => void;
    const blockFetch = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const a = { fail: false, calls: 0 };
    const { db, catchUp } = await gateFixture(a, { blockFetch });
    try {
      const manualSync = vi.fn(async () => "manual-done");
      const gate = createLiveSyncGate({ manualSync, catchUp, activeRunId: () => null });
      const wake = gate.wake();
      expect(gate.catchUpRunning).toBe(true);
      // Refused immediately with a clear reason: nothing waits in a queue.
      const refused = await gate.manual().then(
        () => null,
        (e: unknown) => e,
      );
      expect(refused).toMatchObject({ code: "busy", message: CATCH_UP_BUSY_MESSAGE });
      expect(CATCH_UP_BUSY_MESSAGE).toBe("正在补跑每日快照，请稍后再试");
      // The window shows the same short reason (not the generic "cannot save" text).
      expect(toFriendlyErrorMessage(refused, "host-unavailable")).toBe("正在补跑每日快照，请稍后再试。");
      // A second wake while it runs does not start a second catch-up either.
      expect(await gate.wake()).toEqual({ kind: "in-flight" });
      releaseFetch();
      expect(await wake).toMatchObject({ kind: "ran", result: { ran: true, slot: "2026-12-21" } });
      await new Promise((r) => setTimeout(r, 20));
      // The caller that was refused (and may have left) never gets a late "ghost" sync.
      expect(manualSync).not.toHaveBeenCalled();
      expect(catchUp).toHaveBeenCalledTimes(1);
      expect(gate.inFlight).toBe(0);
      expect(slotRows(db)).toHaveLength(1);
      // Afterwards a manual sync runs normally.
      expect(await gate.manual()).toBe("manual-done");
      expect(manualSync).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it("a deferred catch-up that fails is reported, never an unhandled rejection", async () => {
    const errors: unknown[] = [];
    let finish!: () => void;
    const gate = createLiveSyncGate({
      manualSync: () =>
        new Promise<void>((r) => {
          finish = r;
        }),
      catchUp: async () => {
        throw new Error("ledger busy");
      },
      activeRunId: () => null,
      onError: (e) => errors.push(e),
    });
    const manual = gate.manual();
    expect(await gate.wake()).toEqual({ kind: "deferred" });
    finish();
    await manual;
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(gate.catchUpRunning).toBe(false);
    expect(gate.inFlight).toBe(0);
  });

  it("a wake while a scheduled analysis blocks and a manual sync runs is deferred at once and caught up as soon as the manual sync ends", async () => {
    let finishManual!: () => void;
    let releaseAdvisor!: (runs: number) => void;
    let finishCatchUp!: () => void;
    const catchUp = vi.fn(
      () =>
        new Promise<MissedSnapshotResult>((resolve) => {
          finishCatchUp = () => resolve({ ran: false, reason: "already-done" });
        }),
    );
    const deferred: unknown[] = [];
    const gate = createLiveSyncGate({
      manualSync: () =>
        new Promise<string>((resolve) => {
          finishManual = () => resolve("manual-done");
        }),
      catchUp,
      activeRunId: () => null,
      onDeferredCatchUp: (r) => deferred.push(r),
      onError: (e) => {
        throw e;
      },
    });
    const manual = gate.manual();
    const runAdvisors = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          releaseAdvisor = resolve;
        }),
    );
    const wake = runWakeCheck({ gate, hasSources: () => true, runAdvisors });
    // Recorded synchronously and replies `deferred` right away, without waiting for the blocked analysis.
    expect(runAdvisors).toHaveBeenCalledTimes(1);
    expect(gate.wakePending).toBe(true);
    expect(catchUp).not.toHaveBeenCalled();
    expect(await wake).toEqual({ advisorRuns: 0, catchUp: "skipped", reason: "deferred", statusLabel: null, summary: null });
    // The manual sync ends while the analysis is still blocked: the catch-up starts right away, not after the analysis.
    finishManual();
    expect(await manual).toBe("manual-done");
    expect(catchUp).toHaveBeenCalledTimes(1);
    expect(gate.catchUpRunning).toBe(true);
    expect(gate.wakePending).toBe(false);
    finishCatchUp();
    await vi.waitFor(() => expect(deferred).toHaveLength(1));
    releaseAdvisor(2);
    expect(catchUp).toHaveBeenCalledTimes(1);
    expect(gate.inFlight).toBe(0);
    // Without any data source the gate is never touched; the analysis still runs.
    const idleGate = { wake: vi.fn(async () => ({ kind: "in-flight" }) as const) };
    expect(await runWakeCheck({ gate: idleGate, hasSources: () => false, runAdvisors: async () => 1 })).toEqual({
      advisorRuns: 1,
      catchUp: "skipped",
      reason: "no-sources",
      statusLabel: null,
      summary: null,
    });
    expect(idleGate.wake).not.toHaveBeenCalled();
  });

  it("the wake command is internal: host-only with the launch password, never a window channel, never during smoke runs", () => {
    expect(Object.values(FEATURE_CHANNELS).some((r) => (r as { cmd: string }).cmd === "system.wake")).toBe(false);
    expect(Object.keys(FEATURE_CHANNELS).some((c) => c.includes("wake"))).toBe(false);
    expect(src("src", "preload.cts")).not.toContain("wake");
    const host = src("src", "host-entry.ts");
    expect(host).toMatch(/"system\.wake": \(params\) => \{\s*validateEmptyParams\(params\);\s*return handleWake\(\);/);
    expect(host).toMatch(/function handleWake\(\): Promise<WakeResult> \{\s*if \(isSmoke\) return/);
    // The catch-up goes through the durable per-day slot records, never an in-memory list or a manual sync.
    expect(host).not.toMatch(/wakeAttempted|new Set<string>\(\)/);
    expect(host).toMatch(/liveServices\.connectors\.reconcileMissedSnapshot\(\{/);
    const wakeBody = host.slice(host.indexOf("function handleWake()"), host.indexOf("const socketPath"));
    expect(wakeBody).not.toContain("triggerSync(");
    // The gate decision is taken by `runWakeCheck` before any analysis task is awaited (behaviour tested above).
    expect(wakeBody).toContain("return runWakeCheck({");
    expect(wakeBody).toContain("gate: liveGate,");
    expect(wakeBody).toContain("hasSources: () => liveServices.connectors.syncableSources().length > 0,");
    expect(wakeBody).not.toMatch(/await liveServices\.advisor\.runDueTasks\(\)[\s\S]*liveGate\.wake\(\)/);
    // Every formal manual sync goes through the gate (refused with `busy` during a catch-up, never queued).
    expect(host).toContain("return liveGate.manual();");
    expect(host).not.toMatch(/while \(wakeCatchUp/);
    expect(host).not.toMatch(/liveSyncsInFlight/);
    expect(host).toContain('publicCommands: new Set(["health"])');
    const main = src("src", "main.ts");
    expect(main).toMatch(/requestDesktopWriter\(hostSocket, "system\.wake", undefined, 120_000, ipcAuthToken\)/);
    expect(main).toMatch(/if \(!isSmoke\) \{\s*wakeDebouncer = createWakeDebouncer\(/);
    // A failed wake check is reported (one short line), never swallowed.
    expect(main).toContain("(error) => console.error(wakeErrorLine(error)),");
    expect(src("src", "system-service.ts")).not.toContain(".catch(() => undefined)");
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

  it("reads the real full-disk encryption status on this host", async () => {
    const status = await detectDiskEncryption();
    if (process.platform === "darwin") {
      expect(["on", "off", "unknown"]).toContain(status);
    } else {
      expect(status).toBe("unknown");
    }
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

    const withCopilot = await detectAssistants({
      searchPath: "/usr/bin",
      extraDirs: ["/opt/homebrew/bin"],
      claudeAdapterReady: () => true,
      copilotAdapterReady: () => true,
      isExecutable,
    });
    expect(withCopilot[2]).toEqual({ id: "copilot", name: "Copilot", presence: "ready", label: "已就绪" });

    const noAdapter = await detectAssistants({
      searchPath: "/usr/bin",
      extraDirs: ["/opt/homebrew/bin"],
      claudeAdapterReady: () => false,
      copilotAdapterReady: () => false,
      isExecutable,
    });
    expect(noAdapter[0]).toMatchObject({ id: "claude", presence: "missing", label: "未检测到" });
    expect(noAdapter[2]).toMatchObject({ id: "copilot", presence: "missing", label: "未检测到" });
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
    expect(main).toContain('claudeAdapterReady: () => isPinnedAdapterInstalled("claude")');
    expect(main).not.toMatch(/locatePinnedAdapter|locateSystemNode/);
  });

  it("checks the local assistant without starting any program (0 child processes)", async () => {
    const fakePkgDir = mkdtempSync(join(tmpdir(), "chaosland-adapter-pkg-"));
    try {
      mkdirSync(join(fakePkgDir, "dist"));
      writeFileSync(join(fakePkgDir, "dist", "index.js"), "");
      const pinned = LOCKED_ADAPTER_VERSIONS.claude;
      const good = { name: pinned.packageOrBinary, version: pinned.exactVersion, bin: { "claude-agent-acp": "dist/index.js" } };
      const lookup = { resolve: () => join(fakePkgDir, "package.json") };

      childProcessCalls.count = 0;
      childProcessCalls.names.length = 0;
      // The real check used by Settings (installed package + system runtime file on this computer).
      const statuses = await detectAssistants({
        searchPath: sanitizePathEnv(process.env.PATH),
        extraDirs: standardProgramDirs(),
        claudeAdapterReady: () => isPinnedAdapterInstalled("claude"),
      });
      expect(statuses.map((x) => x.id)).toEqual(["claude", "codex", "copilot"]);
      isPinnedAdapterInstalled("claude");
      const nodeFile = hasSystemNodeFile();
      // Install data only: the pinned version, the entry file, and whether a runtime file exists.
      writeFileSync(join(fakePkgDir, "package.json"), JSON.stringify(good));
      expect(isPinnedAdapterInstalled("claude", { ...lookup, hasNodeFile: () => true })).toBe(true);
      expect(isPinnedAdapterInstalled("claude", { ...lookup, hasNodeFile: () => false })).toBe(false);
      expect(isPinnedAdapterInstalled("claude", { ...lookup, hasNodeFile: () => hasSystemNodeFile() })).toBe(nodeFile);
      writeFileSync(join(fakePkgDir, "package.json"), JSON.stringify({ ...good, version: "0.0.1" }));
      expect(isPinnedAdapterInstalled("claude", { ...lookup, hasNodeFile: () => true })).toBe(false);
      writeFileSync(join(fakePkgDir, "package.json"), JSON.stringify({ ...good, bin: { "claude-agent-acp": "../x.js" } }));
      expect(isPinnedAdapterInstalled("claude", { ...lookup, hasNodeFile: () => true })).toBe(false);
      expect(isPinnedAdapterInstalled("codex", { ...lookup, hasNodeFile: () => true })).toBe(false);
      expect(childProcessCalls.names).toEqual([]);
      expect(childProcessCalls.count).toBe(0);

      // Control: the counter does see programs being started (the runtime check kept for real conversations does).
      if (nodeFile) {
        locateSystemNode();
        expect(childProcessCalls.count).toBeGreaterThan(0);
      }
    } finally {
      rmSync(fakePkgDir, { recursive: true, force: true });
    }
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
    expect(renderer).toContain(tpl("`#{gap.reason} · `"));
    expect(renderer).toContain("gap-link");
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

describe("pre-release Mac check: process identity and signals (verify:mac)", () => {
  const ELECTRON = "/Applications/Electron.app/Contents/MacOS/Electron /x/apps/desktop";
  const HELPER =
    "/Applications/Electron.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper --type=utility";
  const row = (pid: number, ppid: number, lstart: string, command: string, stat = "S"): PsRow => ({
    pid,
    ppid,
    stat,
    lstart,
    command,
  });

  it("parses ps rows with their start time and full command", () => {
    const rows = parsePsRows(
      [
        "  4242     1 S    Mon Dec 21 10:00:00 2026     /Applications/Electron.app/Contents/MacOS/Electron /x",
        "  4243  4242 Ss   Mon Dec  7 9:05:01 2026 /bin/zsh -l",
        "garbage line",
      ].join("\n"),
    );
    expect(rows).toEqual([
      row(4242, 1, "Mon Dec 21 10:00:00 2026", "/Applications/Electron.app/Contents/MacOS/Electron /x"),
      row(4243, 4242, "Mon Dec 7 9:05:01 2026", "/bin/zsh -l", "Ss"),
    ]);
  });

  it("a reused process id (same number, other start time / program) never gets a signal", async () => {
    let table: PsRow[] = [
      row(9000, 1, "Mon Dec 21 10:00:00 2026", "node verify-mac-readiness.mjs"),
      row(4242, 9000, "Mon Dec 21 10:00:01 2026", ELECTRON),
      row(4243, 4242, "Mon Dec 21 10:00:02 2026", HELPER),
    ];
    const ps = (pids?: number[]) => (pids ? table.filter((r) => pids.includes(r.pid)) : table);
    const kills: [number, string][] = [];
    const tracker = createProcessTracker({
      ps,
      kill: (pid, sig) => kills.push([pid, sig]),
      selfPid: 9000,
      sleep: async () => {},
    });
    tracker.trackTree(4242);
    expect([...tracker.tracked.keys()].sort()).toEqual([4242, 4243]);

    // Both exit; their ids are handed to unrelated programs (one even a child of ours by number only).
    table = [
      row(9000, 1, "Mon Dec 21 10:00:00 2026", "node verify-mac-readiness.mjs"),
      row(4242, 1, "Mon Dec 21 11:30:00 2026", "/usr/bin/vim notes.txt"),
      row(4243, 4242, "Mon Dec 21 10:00:02 2026", "/bin/zsh -l"),
    ];
    expect(tracker.signal([4242, 4243], "SIGTERM")).toBe(0);
    expect(await tracker.waitGone([4242, 4243], 1_000)).toEqual([]);
    expect(await tracker.reap({ termWaitMs: 10, killWaitMs: 10 })).toEqual([]);
    expect(kills).toEqual([]);
    expect(tracker.tracked.size).toBe(0);
  });

  it("only the process with the remembered identity is stopped; an unreadable table sends nothing", async () => {
    let table: PsRow[] = [row(4242, 9000, "Mon Dec 21 10:00:01 2026", ELECTRON)];
    let psWorks = true;
    const ps = (pids?: number[]) => (psWorks ? (pids ? table.filter((r) => pids.includes(r.pid)) : table) : null);
    const kills: [number, string][] = [];
    const tracker = createProcessTracker({
      ps,
      kill: (pid, sig) => {
        kills.push([pid, sig]);
        if (sig === "SIGTERM") table = [];
      },
      selfPid: 9000,
      sleep: async () => {},
    });
    tracker.trackTree(4242);
    psWorks = false;
    expect(tracker.signal([4242], "SIGTERM")).toBe(0);
    expect(tracker.check([4242])).toEqual({ alive: [], unknown: [4242] });
    psWorks = true;
    expect(await tracker.reap({ termWaitMs: 100, killWaitMs: 100 })).toEqual([]);
    expect(kills).toEqual([[4242, "SIGTERM"]]);
  });

  it("a direct child gets a signal only after its own fresh ps identity check: ps failing sends 0 signals", () => {
    const table: PsRow[] = [row(4242, 9000, "Mon Dec 21 10:00:01 2026", ELECTRON)];
    let psWorks = true;
    const psCalls: (number[] | undefined)[] = [];
    const ps = (pids?: number[]) => {
      psCalls.push(pids);
      if (!psWorks) return null;
      return pids ? table.filter((r) => pids.includes(r.pid)) : table;
    };
    const kills: [number, string][] = [];
    const tracker = createProcessTracker({
      ps,
      kill: (pid, sig) => kills.push([pid, sig]),
      selfPid: 9000,
      sleep: async () => {},
    });
    const child = { pid: 4242, exitCode: null, signalCode: null, kill: vi.fn((_sig?: string) => true) };
    tracker.trackChild(child);
    // Its identity is read when it is tracked.
    expect(tracker.tracked.get(4242)).toMatchObject({ lstart: "Mon Dec 21 10:00:01 2026", command: ELECTRON });
    psWorks = false;
    psCalls.length = 0;
    expect(tracker.signal([4242], "SIGTERM")).toBe(0);
    expect(tracker.signal([4242], "SIGKILL")).toBe(0);
    expect(psCalls).toEqual([[4242], [4242]]);
    expect(child.kill).not.toHaveBeenCalled();
    expect(kills).toEqual([]);
    // Kept (unknown, never counted as gone).
    expect(tracker.tracked.has(4242)).toBe(true);
    // A child tracked while ps fails is never signalled either, until ps reads its identity.
    const late = { pid: 4250, exitCode: null, signalCode: null, kill: vi.fn((_sig?: string) => true) };
    tracker.trackChild(late);
    expect(tracker.signal([4250], "SIGTERM")).toBe(0);
    expect(late.kill).not.toHaveBeenCalled();
    // A zombie row (exited, not yet collected) gets nothing.
    psWorks = true;
    table.push(row(4250, 9000, "Mon Dec 21 10:00:05 2026", "/usr/bin/node -e probe", "Z"));
    expect(tracker.signal([4250], "SIGTERM")).toBe(0);
    expect(late.kill).not.toHaveBeenCalled();
    // Once ps answers with the same identity, exactly one signal goes out.
    expect(tracker.signal([4242], "SIGTERM")).toBe(1);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("a batch re-reads each id right before its own signal: an id reused after the first signal gets 0 signals", () => {
    let table: PsRow[] = [
      row(4242, 9000, "Mon Dec 21 10:00:01 2026", ELECTRON),
      row(4243, 4242, "Mon Dec 21 10:00:02 2026", HELPER),
    ];
    const psCalls: (number[] | undefined)[] = [];
    const ps = (pids?: number[]) => {
      psCalls.push(pids);
      return pids ? table.filter((r) => pids.includes(r.pid)) : table;
    };
    const kills: [number, string][] = [];
    const tracker = createProcessTracker({
      ps,
      kill: (pid, sig) => {
        kills.push([pid, sig]);
        // Right after the first signal, both exit and 4243 is handed to an unrelated program.
        if (pid === 4242) table = [row(4243, 1, "Mon Dec 21 11:30:00 2026", "/usr/bin/vim notes.txt")];
      },
      selfPid: 9000,
      sleep: async () => {},
    });
    tracker.trackTree(4242);
    expect([...tracker.tracked.keys()].sort()).toEqual([4242, 4243]);
    psCalls.length = 0;
    expect(tracker.signal([4242, 4243], "SIGTERM")).toBe(1);
    expect(kills).toEqual([[4242, "SIGTERM"]]);
    // One fresh ps per id, the second read after the first signal (never a shared snapshot).
    expect(psCalls).toEqual([[4242], [4243]]);
    expect(tracker.tracked.has(4243)).toBe(false);
  });

  it("this script is the only signal handler: a handler added later (Playwright's) is removed before a signal arrives", async () => {
    const proc = new EventEmitter();
    const ours = vi.fn();
    const strip = takeOverSignals(proc as unknown as Parameters<typeof takeOverSignals>[0], { SIGINT: ours, SIGTERM: vi.fn() });
    const foreignEarly = vi.fn();
    proc.on("SIGINT", foreignEarly);
    const foreignLater = vi.fn();
    proc.once("SIGINT", foreignLater);
    await new Promise((r) => process.nextTick(r));
    proc.emit("SIGINT");
    expect(ours).toHaveBeenCalledTimes(1);
    expect(foreignEarly).not.toHaveBeenCalled();
    expect(foreignLater).not.toHaveBeenCalled();
    expect(proc.listeners("SIGINT")).toEqual([ours]);
    expect(typeof strip).toBe("function");
  });

  it("the script uses identity tracking, takes over signals, and keeps a synchronous last cleanup on exit", () => {
    const script = src("scripts", "verify-mac-readiness.mjs");
    expect(script).toContain('import { createProcessTracker, takeOverSignals } from "./process-tracker.mjs";');
    expect(script).not.toMatch(/process\.kill\(/);
    expect(script).not.toMatch(/trackedPids|new Set\(\);\s*$/m);
    expect(script).toMatch(/takeOverSignals\(process, \{\s*SIGINT: onSignal\(130\),/);
    expect(script).toContain('process.on("exit", () => {');
    expect(script).toContain("stripForeignSignalHandlers();");
    // Playwright's own temp folders go into a private folder that is cleaned with the others: TMPDIR is set before
    // Playwright is loaded (it reads the temp root when it loads), and the app keeps the original TMPDIR.
    expect(script).not.toMatch(/^import .*from "playwright-core";$/m);
    const made = script.indexOf('const playwrightTmpDir = mkdtempSync(join(BASE_TMP, "cl-pw-"));');
    const pushed = script.indexOf("tempDirs.push(playwrightTmpDir);");
    const pointed = script.indexOf("process.env.TMPDIR = playwrightTmpDir;");
    const loaded = script.indexOf('const { _electron } = await import("playwright-core");');
    const exitHook = script.indexOf('process.on("exit", () => {');
    expect(Math.min(made, pushed, pointed, loaded, exitHook)).toBeGreaterThan(-1);
    expect(exitHook).toBeLessThan(made);
    expect(made).toBeLessThan(pushed);
    expect(pushed).toBeLessThan(pointed);
    expect(pointed).toBeLessThan(loaded);
    expect(script.indexOf("const BASE_TMP = tmpdir();")).toBeLessThan(pointed);
    expect(script).toContain('mkdtempSync(join(BASE_TMP, "chaosland-verify-mac-"))');
    expect(script).not.toMatch(/mkdtempSync\(join\(tmpdir\(\)/);
    expect(script).toMatch(/if \(ORIGINAL_TMPDIR === undefined\) delete env\.TMPDIR;\s*else env\.TMPDIR = ORIGINAL_TMPDIR;/);
  });
});
