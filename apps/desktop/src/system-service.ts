import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { readStructuredFileInside, systemPrefsPath, writeStructuredFileInside } from "./data-layout.js";

// Device-level system integration for the Mac shell (P7-b2). Nothing here touches either ledger.
//
// - Start at login wraps Electron's login item settings; the dock / first-run guide preferences live in one small
//   device file (`system-prefs.json`) that is read and written only through the anchored, link-refusing helpers.
// - Every environment check is read-only: whether an assistant program exists on this Mac (never its sign-in data,
//   never `~/.claude`, never a launch switch), and whether full-disk encryption is on (`fdesetup status`).
// - No Electron import: the shell passes its own APIs in, so every rule here is unit-tested without a window.

export type SystemPrefs = {
  readonly version: 1;
  readonly hideDockOnClose: boolean;
  readonly onboardingDismissed: boolean;
};

export const DEFAULT_SYSTEM_PREFS: SystemPrefs = Object.freeze({
  version: 1,
  hideDockOnClose: true,
  onboardingDismissed: false,
});

const PREFS_KEYS = ["version", "hideDockOnClose", "onboardingDismissed"] as const;
const MAX_PREFS_BYTES = 4096;

export function isSystemPrefs(value: unknown): value is SystemPrefs {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (Object.getPrototypeOf(value) !== Object.prototype) return false;
  const keys = Object.keys(value);
  if (keys.length !== PREFS_KEYS.length || keys.some((k) => !(PREFS_KEYS as readonly string[]).includes(k))) return false;
  const v = value as Record<string, unknown>;
  return v.version === 1 && typeof v.hideDockOnClose === "boolean" && typeof v.onboardingDismissed === "boolean";
}

/** Reads the device preferences; a missing or damaged file (or a planted link / alias / pipe) gives the defaults. */
export function readSystemPrefs(dataDir: string): SystemPrefs {
  return readStructuredFileInside(dataDir, systemPrefsPath(dataDir), DEFAULT_SYSTEM_PREFS, isSystemPrefs, {
    strict: false,
    maxBytes: MAX_PREFS_BYTES,
  });
}

/** Writes the device preferences atomically inside the data folder (refuses links, second names and pipes). */
export function writeSystemPrefs(dataDir: string, prefs: SystemPrefs): SystemPrefs {
  const clean: SystemPrefs = {
    version: 1,
    hideDockOnClose: prefs.hideDockOnClose === true,
    onboardingDismissed: prefs.onboardingDismissed === true,
  };
  writeStructuredFileInside(dataDir, systemPrefsPath(dataDir), clean);
  return clean;
}

// ---------------------------------------------------------------------------------------------------------------
// Start at login
// ---------------------------------------------------------------------------------------------------------------

export type LoginItemApi = {
  getLoginItemSettings(): { readonly openAtLogin: boolean };
  setLoginItemSettings(settings: { openAtLogin: boolean }): void;
};

export type LoginItemState = {
  readonly supported: boolean;
  readonly enabled: boolean;
  /** One short line shown under the switch, or null. */
  readonly note: string | null;
};

export const LOGIN_ITEM_TEXT = Object.freeze({
  notMac: "仅支持 Mac",
  notInstalled: "安装正式版后可用",
  refused: "系统未允许，请在系统设置中打开",
});

export function loginItemState(api: LoginItemApi, platform: NodeJS.Platform, isPackaged: boolean): LoginItemState {
  if (platform !== "darwin") return { supported: false, enabled: false, note: LOGIN_ITEM_TEXT.notMac };
  if (!isPackaged) return { supported: false, enabled: false, note: LOGIN_ITEM_TEXT.notInstalled };
  try {
    return { supported: true, enabled: api.getLoginItemSettings().openAtLogin === true, note: null };
  } catch {
    return { supported: true, enabled: false, note: LOGIN_ITEM_TEXT.refused };
  }
}

export function setLoginItem(
  api: LoginItemApi,
  platform: NodeJS.Platform,
  isPackaged: boolean,
  enabled: boolean,
): LoginItemState {
  const before = loginItemState(api, platform, isPackaged);
  if (!before.supported) return before;
  try {
    api.setLoginItemSettings({ openAtLogin: enabled });
    const after = api.getLoginItemSettings().openAtLogin === true;
    return after === enabled
      ? { supported: true, enabled: after, note: null }
      : { supported: true, enabled: after, note: LOGIN_ITEM_TEXT.refused };
  } catch {
    return { supported: true, enabled: before.enabled, note: LOGIN_ITEM_TEXT.refused };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Read-only environment checks
// ---------------------------------------------------------------------------------------------------------------

export type DiskEncryptionState = "on" | "off" | "unknown";

export const DISK_ENCRYPTION_LABELS: Readonly<Record<DiskEncryptionState, string>> = Object.freeze({
  on: "已开启",
  off: "未开启 · 建议在系统设置中打开",
  unknown: "未知",
});

export type ExecFileText = (
  file: string,
  args: readonly string[],
  options: { readonly timeout: number; readonly env: Record<string, string> },
) => Promise<string>;

const defaultExecFileText: ExecFileText = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: options.timeout, env: options.env, encoding: "utf8" }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });

export function parseFdesetupStatus(output: string): DiskEncryptionState {
  if (/FileVault is On\b/.test(output)) return "on";
  if (/FileVault is Off\b/.test(output)) return "off";
  return "unknown";
}

/** `fdesetup status` only reports; it never changes anything and needs no extra rights. Minimal environment. */
export async function detectDiskEncryption(
  platform: NodeJS.Platform = process.platform,
  exec: ExecFileText = defaultExecFileText,
): Promise<DiskEncryptionState> {
  if (platform !== "darwin") return "unknown";
  try {
    return parseFdesetupStatus(await exec("/usr/bin/fdesetup", ["status"], { timeout: 3000, env: { PATH: "/usr/bin:/bin" } }));
  } catch {
    return "unknown";
  }
}

export type AssistantId = "claude" | "codex" | "copilot";
export type AssistantPresence = "ready" | "missing" | "installed";

export type AssistantStatus = {
  readonly id: AssistantId;
  readonly name: string;
  readonly presence: AssistantPresence;
  readonly label: string;
};

export const ASSISTANT_LABELS: Readonly<Record<AssistantPresence, string>> = Object.freeze({
  ready: "已就绪",
  missing: "未检测到",
  installed: "已安装 · 暂未开放",
});

const ASSISTANT_NAMES: Readonly<Record<AssistantId, string>> = Object.freeze({
  claude: "Claude",
  codex: "Codex",
  copilot: "Copilot",
});

const ASSISTANT_PROGRAMS: Readonly<Record<AssistantId, string>> = Object.freeze({
  claude: "claude",
  codex: "codex",
  copilot: "copilot",
});

/** Standard install folders checked besides the cleaned search path (never a folder holding sign-in data). */
export function standardProgramDirs(home: string = homedir()): readonly string[] {
  return ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", join(home, ".local", "bin"), join(home, ".npm-global", "bin")];
}

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export type AssistantProbeDeps = {
  /** Cleaned search path (canonical absolute folders only). */
  readonly searchPath: string;
  readonly extraDirs: readonly string[];
  /** True when the pinned, locked Claude adapter and a clean runtime are available. */
  readonly claudeAdapterReady: () => boolean | Promise<boolean>;
  readonly isExecutable?: (path: string) => boolean;
};

/** Looks for a program by name; only checks that an executable file exists (it is never started or read). */
export function findProgram(
  name: string,
  searchPath: string,
  extraDirs: readonly string[],
  exists = isExecutable,
): string | null {
  const dirs = [...searchPath.split(":"), ...extraDirs].filter((d, i, all) => isAbsolute(d) && all.indexOf(d) === i);
  for (const dir of dirs) {
    if (dir.split("/").includes(".claude")) continue;
    const candidate = join(dir, name);
    if (exists(candidate)) return candidate;
  }
  return null;
}

export async function detectAssistants(deps: AssistantProbeDeps): Promise<readonly AssistantStatus[]> {
  const exists = deps.isExecutable ?? isExecutable;
  const out: AssistantStatus[] = [];
  for (const id of ["claude", "codex", "copilot"] as const) {
    const found = findProgram(ASSISTANT_PROGRAMS[id], deps.searchPath, deps.extraDirs, exists) !== null;
    let presence: AssistantPresence;
    if (id === "claude") {
      let adapter = false;
      try {
        adapter = found && (await deps.claudeAdapterReady()) === true;
      } catch {
        adapter = false;
      }
      presence = adapter ? "ready" : "missing";
    } else {
      presence = found ? "installed" : "missing";
    }
    out.push({ id, name: ASSISTANT_NAMES[id], presence, label: ASSISTANT_LABELS[presence] });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Status shown in Settings and in the first-run guide
// ---------------------------------------------------------------------------------------------------------------

export type SystemStatus = {
  readonly isMac: boolean;
  readonly loginItem: LoginItemState;
  readonly hideDockOnClose: boolean;
  readonly onboardingDismissed: boolean;
  readonly diskEncryption: DiskEncryptionState;
  readonly diskEncryptionLabel: string;
  readonly assistants: readonly AssistantStatus[];
};

export type SystemServiceDeps = {
  readonly dataDir: string;
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly loginItems: LoginItemApi;
  readonly exec?: ExecFileText;
  readonly assistants: () => Promise<readonly AssistantStatus[]>;
  /** How long an environment check stays fresh (the user can always refresh). */
  readonly cacheMs?: number;
  readonly now?: () => number;
};

export class SystemService {
  readonly #d: SystemServiceDeps;
  #prefs: SystemPrefs;
  #env: { at: number; disk: DiskEncryptionState; assistants: readonly AssistantStatus[] } | null = null;

  constructor(deps: SystemServiceDeps) {
    this.#d = deps;
    this.#prefs = readSystemPrefs(deps.dataDir);
  }

  get prefs(): SystemPrefs {
    return this.#prefs;
  }

  /** Dock icon is hidden on close only on a Mac and only when the user keeps that option on (the default). */
  shouldHideDockOnClose(): boolean {
    return this.#d.platform === "darwin" && this.#prefs.hideDockOnClose;
  }

  async getStatus(refresh = false): Promise<SystemStatus> {
    const now = (this.#d.now ?? Date.now)();
    if (refresh || this.#env === null || now - this.#env.at > (this.#d.cacheMs ?? 60_000)) {
      const [disk, assistants] = await Promise.all([
        detectDiskEncryption(this.#d.platform, this.#d.exec),
        this.#d.assistants().catch(() => [] as readonly AssistantStatus[]),
      ]);
      this.#env = { at: now, disk, assistants };
    }
    return {
      isMac: this.#d.platform === "darwin",
      loginItem: loginItemState(this.#d.loginItems, this.#d.platform, this.#d.isPackaged),
      hideDockOnClose: this.#prefs.hideDockOnClose,
      onboardingDismissed: this.#prefs.onboardingDismissed,
      diskEncryption: this.#env.disk,
      diskEncryptionLabel: DISK_ENCRYPTION_LABELS[this.#env.disk],
      assistants: this.#env.assistants,
    };
  }

  setLoginItem(enabled: boolean): LoginItemState {
    return setLoginItem(this.#d.loginItems, this.#d.platform, this.#d.isPackaged, enabled);
  }

  setHideDockOnClose(enabled: boolean): SystemPrefs {
    this.#prefs = writeSystemPrefs(this.#d.dataDir, { ...this.#prefs, hideDockOnClose: enabled });
    return this.#prefs;
  }

  setOnboardingDismissed(dismissed: boolean): SystemPrefs {
    this.#prefs = writeSystemPrefs(this.#d.dataDir, { ...this.#prefs, onboardingDismissed: dismissed });
    return this.#prefs;
  }
}

/** The window may only pass a plain `true` / `false`. */
export function requireBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("请求内容格式不正确，请重新操作。");
  return value;
}

// ---------------------------------------------------------------------------------------------------------------
// Wake from sleep: merge bursts of wake events, then decide whether the daily snapshot was missed
// ---------------------------------------------------------------------------------------------------------------

export type TimerApi = {
  readonly set: (fn: () => void, ms: number) => unknown;
  readonly clear: (handle: unknown) => void;
};

const realTimers: TimerApi = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Trailing debounce: every wake / unlock event restarts the wait; once things have been quiet for `delayMs` the job
 * runs exactly once. While a job runs, further events are merged into at most one follow-up run.
 */
export function createWakeDebouncer(run: () => Promise<void>, delayMs = 10_000, timers: TimerApi = realTimers) {
  let handle: unknown = null;
  let running = false;
  let again = false;
  let disposed = false;
  const fire = () => {
    handle = null;
    if (disposed) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    void run()
      .catch(() => undefined)
      .finally(() => {
        running = false;
        if (again && !disposed) {
          again = false;
          handle = timers.set(fire, delayMs);
        }
      });
  };
  return {
    notify(): void {
      if (disposed) return;
      if (handle !== null) timers.clear(handle);
      handle = timers.set(fire, delayMs);
    },
    dispose(): void {
      disposed = true;
      if (handle !== null) timers.clear(handle);
      handle = null;
    },
    get pending(): boolean {
      return handle !== null;
    },
  };
}

/** Milliseconds of `date` (YYYY-MM-DD) at `hhmm` local time in `timeZone`. */
export function zonedSlotMs(date: string, hhmm: string, timeZone: string): number {
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const [h, mi] = hhmm.split(":").map(Number) as [number, number];
  const target = Date.UTC(y, mo - 1, d, h, mi);
  let guess = target;
  for (let i = 0; i < 3; i += 1) {
    const local = zonedParts(guess, timeZone);
    const asUtc = Date.UTC(local.y, local.mo - 1, local.d, local.h, local.mi);
    guess += target - asUtc;
  }
  return guess;
}

function zonedParts(ms: number, timeZone: string): { y: number; mo: number; d: number; h: number; mi: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return { y: get("year"), mo: get("month"), d: get("day"), h: get("hour"), mi: get("minute") };
}

export function zonedDate(ms: number, timeZone: string): string {
  const p = zonedParts(ms, timeZone);
  return `${String(p.y).padStart(4, "0")}-${String(p.mo).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

export type WakeCatchUpInput = {
  readonly nowMs: number;
  readonly timeZone: string;
  /** Daily snapshot time (HH:MM, local). */
  readonly snapshotTime: string;
  readonly hasSources: boolean;
  readonly syncInFlight: boolean;
  /** Start times of every successful sync of the formal ledger. */
  readonly succeededStartsMs: readonly number[];
  /** Slot keys (`YYYY-MM-DD@HH:MM`) this process already tried to catch up (at most once each). */
  readonly attempted: ReadonlySet<string>;
};

export type WakeCatchUpDecision =
  | { readonly run: true; readonly slotKey: string }
  | {
      readonly run: false;
      readonly reason: "no-sources" | "in-flight" | "before-time" | "already-done" | "already-tried" | "bad-time";
    };

/**
 * Catch up today's snapshot only when it was really missed: sources are set up, today's snapshot time has passed, no
 * sync is running, no successful sync started at or after today's snapshot time, and this slot was not already tried.
 */
export function decideWakeCatchUp(input: WakeCatchUpInput): WakeCatchUpDecision {
  if (!input.hasSources) return { run: false, reason: "no-sources" };
  if (input.syncInFlight) return { run: false, reason: "in-flight" };
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.snapshotTime)) return { run: false, reason: "bad-time" };
  const today = zonedDate(input.nowMs, input.timeZone);
  const slotMs = zonedSlotMs(today, input.snapshotTime, input.timeZone);
  if (input.nowMs < slotMs) return { run: false, reason: "before-time" };
  if (input.succeededStartsMs.some((t) => t >= slotMs)) return { run: false, reason: "already-done" };
  const slotKey = `${today}@${input.snapshotTime}`;
  if (input.attempted.has(slotKey)) return { run: false, reason: "already-tried" };
  return { run: true, slotKey };
}

export type WakeResult = {
  readonly advisorRuns: number;
  readonly catchUp: "ran" | "skipped";
  readonly reason: string | null;
  /** Short line for the system notification when a catch-up sync ran. */
  readonly statusLabel: string | null;
  readonly summary: string | null;
};
