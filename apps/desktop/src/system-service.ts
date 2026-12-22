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

export const SYSTEM_PREFS_DAMAGED_MESSAGE = "设置文件已损坏，未保存。";
const SYSTEM_SAVE_FAILED_MESSAGE = "设置未保存，请重试。";

/** The preferences file on disk is damaged (or is not a plain file): it is left exactly as it is. */
export class SystemPrefsDamagedError extends Error {
  constructor() {
    super(SYSTEM_PREFS_DAMAGED_MESSAGE);
    this.name = "SystemPrefsDamagedError";
  }
}

/** Short message shown when saving a device setting failed. */
export function systemSaveErrorMessage(error: unknown): string {
  return error instanceof SystemPrefsDamagedError ? SYSTEM_PREFS_DAMAGED_MESSAGE : SYSTEM_SAVE_FAILED_MESSAGE;
}

/**
 * Writes the device preferences atomically inside the data folder (refuses links, second names and pipes). The file
 * already on disk is first read strictly: a damaged one (bad JSON, unknown keys, wrong types) is never overwritten.
 */
export function writeSystemPrefs(dataDir: string, prefs: SystemPrefs): SystemPrefs {
  const clean: SystemPrefs = {
    version: 1,
    hideDockOnClose: prefs.hideDockOnClose === true,
    onboardingDismissed: prefs.onboardingDismissed === true,
  };
  try {
    readStructuredFileInside(dataDir, systemPrefsPath(dataDir), DEFAULT_SYSTEM_PREFS, isSystemPrefs, {
      strict: true,
      maxBytes: MAX_PREFS_BYTES,
    });
  } catch {
    throw new SystemPrefsDamagedError();
  }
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
  ready: "已安装",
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
  /** Optional provider-specific extra directories (checked with 0 child processes). */
  readonly extraDirsFor?: (id: AssistantId) => readonly string[];
  /** True when the pinned, locked Claude adapter and a clean runtime are available. */
  readonly claudeAdapterReady: () => boolean | Promise<boolean>;
  /** True when the pinned, locked Copilot CLI binary is installed on this machine. */
  readonly copilotAdapterReady?: () => boolean | Promise<boolean>;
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
    const dirs = deps.extraDirsFor ? [...deps.extraDirs, ...deps.extraDirsFor(id)] : deps.extraDirs;
    const found = findProgram(ASSISTANT_PROGRAMS[id], deps.searchPath, dirs, exists) !== null;
    let presence: AssistantPresence;
    if (id === "claude") {
      let adapter = false;
      try {
        adapter = found && (await deps.claudeAdapterReady()) === true;
      } catch {
        adapter = false;
      }
      presence = adapter ? "ready" : "missing";
    } else if (id === "copilot") {
      let copilotReady = false;
      if (deps.copilotAdapterReady) {
        try {
          copilotReady = (await deps.copilotAdapterReady()) === true;
        } catch {
          copilotReady = false;
        }
      }
      presence = copilotReady ? "ready" : found ? "installed" : "missing";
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

const BAD_REQUEST_MESSAGE = "请求内容格式不正确，请重新操作。";

/** The window may only pass a plain `true` / `false`. */
export function requireBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error(BAD_REQUEST_MESSAGE);
  return value;
}

export type SystemIpcChannel =
  "system:get-status" | "system:set-login-item" | "system:set-hide-dock" | "system:set-onboarding-dismissed";

/**
 * Strict argument check for the four device-setting channels (all arguments after the sender event):
 * - `system:get-status`: no argument, or exactly one that is `undefined` / `true` / `false` (refresh);
 * - the three setters: exactly one plain `true` / `false`.
 * Any other type, count, or extra argument is refused; nothing is ever coerced.
 */
export function parseSystemIpcArgs(channel: SystemIpcChannel, args: readonly unknown[]): boolean {
  if (!Array.isArray(args)) throw new Error(BAD_REQUEST_MESSAGE);
  if (channel === "system:get-status") {
    if (args.length === 0) return false;
    if (args.length === 1 && args[0] === undefined) return false;
    if (args.length === 1 && typeof args[0] === "boolean") return args[0];
    throw new Error(BAD_REQUEST_MESSAGE);
  }
  if (
    channel !== "system:set-login-item" &&
    channel !== "system:set-hide-dock" &&
    channel !== "system:set-onboarding-dismissed"
  ) {
    throw new Error(BAD_REQUEST_MESSAGE);
  }
  if (args.length !== 1) throw new Error(BAD_REQUEST_MESSAGE);
  return requireBoolean(args[0]);
}

// ---------------------------------------------------------------------------------------------------------------
// Wake from sleep: merge bursts of wake events (the missed daily snapshot itself is decided by the ledger's own
// per-day records, see `ConnectorHostService.reconcileMissedSnapshot`)
// ---------------------------------------------------------------------------------------------------------------

export type TimerApi = {
  readonly set: (fn: () => void, ms: number) => unknown;
  readonly clear: (handle: unknown) => void;
};

// Fixed allowlists only: no caller-supplied string (even a letters-only secret in `name` or `code`) can ever appear.
const ALLOWED_ERROR_NAMES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "URIError",
  "AbortError",
  "HostCommandError",
  "SystemPrefsDamagedError",
]);
const ALLOWED_ERROR_CODES = new Set([
  "busy",
  "bad-request",
  "unauthorized",
  "not-found",
  "conflict",
  "timeout",
  "failed",
  "demo-not-ready",
  "unknown-command",
  "ENOENT",
  "EACCES",
  "EPERM",
  "EEXIST",
  "EISDIR",
  "ENOTDIR",
  "EPIPE",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "SQLITE_READONLY",
  "SQLITE_CORRUPT",
]);

/**
 * Structured, leak-free label of an error for default logs: only a fixed allowlisted class name and (when present) an
 * allowlisted error code, e.g. `HostCommandError:busy`. Dynamic strings — message, stack, paths, or arbitrary values
 * placed in `name` or `code` (including letters-only tokens) — are never emitted.
 */
export function safeErrorKind(error: unknown): string {
  if (!(error instanceof Error)) return "Error";
  let rawName: unknown;
  let rawCode: unknown;
  try {
    rawName = error.name;
    rawCode = (error as { code?: unknown }).code;
  } catch {
    return "Error";
  }
  const name = typeof rawName === "string" && ALLOWED_ERROR_NAMES.has(rawName) ? rawName : "Error";
  return typeof rawCode === "string" && ALLOWED_ERROR_CODES.has(rawCode) ? `${name}:${rawCode}` : name;
}

/** One fixed-format line: only the structured error kind, never the message, stack, paths or environment. */
export function wakeErrorLine(error: unknown): string {
  return `[chaosland] wake check failed (${safeErrorKind(error)})`;
}

function reportWakeError(error: unknown): void {
  console.error(wakeErrorLine(error));
}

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
 * runs exactly once. While a job runs, further events are merged into at most one follow-up run: a timer that came
 * due during the run and a new event during the run share the same single follow-up (never two).
 * A failed job is reported through `onError` (default: one short console line) and never stops later events.
 */
export function createWakeDebouncer(
  run: () => Promise<void>,
  delayMs = 10_000,
  timers: TimerApi = realTimers,
  onError: (error: unknown) => void = reportWakeError,
) {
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
    let job: Promise<void>;
    try {
      job = run();
    } catch (error) {
      job = Promise.reject(error);
    }
    void job
      .catch((error: unknown) => {
        try {
          onError(error);
        } catch {
          // A failing reporter must never stop the next wake check.
        }
      })
      .finally(() => {
        running = false;
        const wanted = again;
        again = false;
        // A pending timer (an event that arrived during the run) already is the one follow-up: never add a second.
        if (wanted && !disposed && handle === null) handle = timers.set(fire, delayMs);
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

export type WakeResult = {
  readonly advisorRuns: number;
  readonly catchUp: "ran" | "skipped";
  readonly reason: string | null;
  /** Short line for the system notification when a catch-up sync ran. */
  readonly statusLabel: string | null;
  readonly summary: string | null;
};
