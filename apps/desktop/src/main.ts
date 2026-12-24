import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { HostToMain, MainToHost } from "@chaosland/host/mcp-link";
import type { McpSession } from "@chaosland/host/protocol";
import {
  app,
  BrowserWindow,
  dialog,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  MessageChannelMain,
  Notification,
  nativeImage,
  nativeTheme,
  powerMonitor,
  shell,
  Tray,
  type UtilityProcess,
  utilityProcess,
} from "electron";
import { ApplyError, type AuthorizedPlan, authorizePlan, runAuthorizedApply } from "../scripts/apply-mac-update.mjs";
import { probeProcess, requireDeveloperIdFromEnv } from "../scripts/mac-update-core.mjs";
import { ChatProgressRelay } from "./chat-progress.js";
import { stopChildrenForQuit } from "./child-shutdown.js";
import {
  type AppModeResult,
  type LedgerMode,
  type PortfolioLineageParams,
  type PortfolioOverviewParams,
  requestDesktopReader,
  requestDesktopWriter,
  type SettingsUpdateParams,
  type SyncTriggerResult,
  toFriendlyErrorMessage,
} from "./desktop-protocol.js";
import { safeExternalUrl } from "./external-link.js";
import { FEATURE_CHANNELS, requestFeature } from "./feature-protocol.js";
import { createGitHubReleaseFeed } from "./github-release-feed.js";
import { readImageFileNoFollow } from "./image-file.js";
import {
  checkWriteModeGuard,
  MODE_SWITCHED_MESSAGE,
  ModeSwitchedError,
  stripReadRoutingKeys,
  validateDroppedImage,
} from "./mode-guard.js";
import { createProxySecretStore, friendlyProxyErrorMessage, NetworkProxyService } from "./network-proxy.js";
import {
  type AssistantStatus,
  createWakeDebouncer,
  detectAssistants,
  parseSystemIpcArgs,
  SystemService,
  standardProgramDirs,
  systemSaveErrorMessage,
  wakeErrorLine,
} from "./system-service.js";
import {
  APPLY_UPDATE_SWITCH,
  helperEnvironment,
  type ProcessRunner,
  parseUpdateIpcArgs,
  resolveUpdateDir,
  UPDATE_TXN_ENV,
  type UpdateHelperHandle,
  UpdateService,
  updateErrorLine,
  updateErrorMessage,
} from "./update-service.js";

// Main owns the tray, the window and the child processes. It never opens the ledger.

const STATIC = join(import.meta.dirname, "..", "static");
const INDEX_URL = pathToFileURL(join(STATIC, "index.html")).href;
const HOST_ENTRY = join(import.meta.dirname, "host-entry.js");
const READER_ENTRY = join(import.meta.dirname, "reader-entry.js");
const CHILD_START_TIMEOUT_MS = 15_000;
const SESSION_CONTROL_TIMEOUT_MS = 5000;
/** A login check starts each assistant's own program; the slowest one may take this long. */
const AI_PROVIDERS_TIMEOUT_MS = 35_000;
/** On quit: how long each background process gets to stop on its own before it is force-stopped. */
const CHILD_STOP_TIMEOUT_MS = 3000;
/** On quit: how long a force-stopped background process is waited for before it is reported as stuck. */
const CHILD_KILL_GRACE_MS = 2000;

/** Set by the update helper on the relaunched new version only; read once, never passed on to any child. */
const updateTxn = Object.hasOwn(process.env, UPDATE_TXN_ENV) ? process.env[UPDATE_TXN_ENV] : undefined;
delete process.env[UPDATE_TXN_ENV];

type Ready<T> = { proc: UtilityProcess; ready: T };

type SessionControl = {
  openSession(options?: { readonly ttlMs?: number }): Promise<McpSession>;
  closeSession(sessionId: string): Promise<void>;
};

const TRAY_SYMBOL = Symbol.for("chaosland.desktop.tray");
const SESSIONS_SYMBOL = Symbol.for("chaosland.desktop.sessions");
const HOST_PROC_SYMBOL = Symbol.for("chaosland.desktop.hostProc");
const NAVIGATE_SYMBOL = Symbol.for("chaosland.desktop.navigate");

// Screenshot images: the renderer only ever holds an opaque token, and only bytes are ever kept behind it. A picked
// file is read right when the system file dialog returns, through one opened handle that refuses links on the way,
// hard-link aliases and swapped files (image-file.ts); a dropped picture arrives as bytes the page read itself. No
// file location is ever accepted from the window or forwarded to another process.
const MAX_PICKED_FILES = 20;
const MAX_PICKED_TOTAL_BYTES = 200 * 1024 * 1024;
/** `epoch`: the ledger generation the picture was chosen for; it can only be used while that generation is active. */
type PickedImage = { readonly bytes: Uint8Array; readonly name: string; readonly epoch: number };
const pickedFiles = new Map<string, PickedImage>();

function rememberImage(image: PickedImage): string {
  const token = randomBytes(16).toString("hex");
  pickedFiles.set(token, image);
  let total = 0;
  for (const v of pickedFiles.values()) total += v.bytes.byteLength;
  while (pickedFiles.size > MAX_PICKED_FILES || total > MAX_PICKED_TOTAL_BYTES) {
    const oldest = pickedFiles.keys().next().value;
    if (oldest === undefined || oldest === token) break;
    total -= pickedFiles.get(oldest)?.bytes.byteLength ?? 0;
    pickedFiles.delete(oldest);
  }
  return token;
}

/** Reads one file the user chose in the system dialog shown by main; returns null (skipped) when it is refused. */
function registerPickedFile(filePath: string, epoch: number): { token: string; name: string } | null {
  let bytes: Uint8Array;
  try {
    bytes = readImageFileNoFollow(filePath);
  } catch {
    return null;
  }
  const name = basename(filePath);
  return { token: rememberImage({ bytes, name, epoch }), name };
}

const children: UtilityProcess[] = [];
/** The background processes by role, for the ordered shutdown (read-only ones first, the ledger writer last). */
const roles: { host?: UtilityProcess; reader?: UtilityProcess; mcp?: UtilityProcess } = {};
let childrenStopped = false;
let childrenStopping = false;
let updateCleanupTimer: ReturnType<typeof setInterval> | undefined;
let tray: Tray | undefined;
let window: BrowserWindow | undefined;
let bootReady = false;
let quitting = false;
let activeMode: LedgerMode = process.env.CHAOSLAND_DEMO_MODE === "1" ? "demo" : "live";
/** Strictly increasing; bumped on every ledger switch. Writes from a page of an older epoch are refused. */
let activeModeEpoch = 1;
let modeSwitchInFlight = false;
/** Live progress of questions on their way (only shown, never saved). */
const chatProgress = new ChatProgressRelay();
/** One question at a time about opening a web page from an answer. */
let externalLinkAsked = false;
let systemService: SystemService | undefined;
let wakeDebouncer: ReturnType<typeof createWakeDebouncer> | undefined;
let onWake: (() => void) | undefined;
const isMac = process.platform === "darwin";
const isSmoke = process.env.CHAOSLAND_SMOKE_TEST === "1";

function modeResult(): AppModeResult {
  return activeMode === "demo"
    ? { mode: "demo", isDemo: true, label: "演示模式", modeEpoch: activeModeEpoch }
    : { mode: "live", isDemo: false, label: "正式账本", modeEpoch: activeModeEpoch };
}

/** Write guard: refuses while a switch is running, or when the page acted on a different mode / epoch. */
function guardWrite(rawParams: unknown): Record<string, unknown> {
  if (modeSwitchInFlight) throw new Error(MODE_SWITCHED_MESSAGE);
  return checkWriteModeGuard(rawParams, { mode: activeMode, epoch: activeModeEpoch });
}

/**
 * Runs one write for the ledger generation that was checked by `guardWrite`. The mode forwarded to the writer is
 * fixed before anything is awaited; if the ledger was switched while the write was on its way, its result belongs to
 * the previous ledger and is not handed to the (already switched) page.
 */
async function forActiveEpoch<T>(run: (mode: LedgerMode) => Promise<T>): Promise<T> {
  if (modeSwitchInFlight) throw new ModeSwitchedError();
  const epoch = activeModeEpoch;
  const mode = activeMode;
  const result = await run(mode);
  if (modeSwitchInFlight || activeModeEpoch !== epoch) throw new ModeSwitchedError();
  return result;
}

function start<T>(
  serviceName: string,
  entryPath: string,
  args: string[],
  options?: { readonly timeoutMs?: number; readonly extraEnv?: Readonly<Record<string, string>> },
): Promise<Ready<T>> {
  const timeoutMs = options?.timeoutMs ?? CHILD_START_TIMEOUT_MS;
  const proc = utilityProcess.fork(entryPath, args, {
    serviceName,
    ...(options?.extraEnv ? { env: { ...process.env, ...options.extraEnv } } : {}),
  });
  children.push(proc);
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      proc.removeListener("message", onMessage);
      proc.removeListener("exit", onExit);
    };
    const onMessage = (ready: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ proc, ready });
    };
    const onExit = (code: number) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`${serviceName} exited with ${code} before it was ready`));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        proc.kill();
      } catch {
        // Ignore already-exited child.
      }
      reject(new Error(`${serviceName} did not become ready within ${timeoutMs} ms`));
    }, timeoutMs);

    proc.on("message", onMessage);
    proc.on("exit", onExit);
  });
}

function createSessionControl(hostProc: UtilityProcess): SessionControl {
  const pendingOpens = new Map<string, { resolve: (session: McpSession) => void; reject: (error: Error) => void }>();
  const pendingCloses = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();

  hostProc.on("message", (message: HostToMain) => {
    if (message.type === "session.opened") {
      const pending = pendingOpens.get(message.requestId);
      if (pending) {
        pendingOpens.delete(message.requestId);
        pending.resolve(message.session);
      } else {
        hostProc.postMessage({ type: "session.cancel", requestId: message.requestId } satisfies MainToHost);
      }
    } else if (message.type === "session.closed") {
      const pending = pendingCloses.get(message.requestId);
      if (pending) {
        pendingCloses.delete(message.requestId);
        pending.resolve();
      }
    } else if (message.type === "session.error") {
      const openPending = pendingOpens.get(message.requestId);
      if (openPending) {
        pendingOpens.delete(message.requestId);
        openPending.reject(new Error(message.message));
        return;
      }
      const closePending = pendingCloses.get(message.requestId);
      if (closePending) {
        pendingCloses.delete(message.requestId);
        closePending.reject(new Error(message.message));
      }
    }
  });

  return {
    openSession(options) {
      const requestId = randomUUID();
      return new Promise<McpSession>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingOpens.delete(requestId);
          hostProc.postMessage({ type: "session.cancel", requestId } satisfies MainToHost);
          reject(new Error("host did not respond to session.open in time"));
        }, SESSION_CONTROL_TIMEOUT_MS);
        pendingOpens.set(requestId, {
          resolve: (session) => {
            clearTimeout(timer);
            resolve(session);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        const msg: MainToHost =
          options?.ttlMs === undefined
            ? { type: "session.open", requestId }
            : { type: "session.open", requestId, ttlMs: options.ttlMs };
        hostProc.postMessage(msg);
      });
    },
    closeSession(sessionId) {
      const requestId = randomUUID();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingCloses.delete(requestId);
          reject(new Error("host did not respond to session.close in time"));
        }, SESSION_CONTROL_TIMEOUT_MS);
        pendingCloses.set(requestId, {
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        hostProc.postMessage({ type: "session.close", requestId, sessionId } satisfies MainToHost);
      });
    },
  };
}

function createWindow(): BrowserWindow {
  const backgroundColor = () => (nativeTheme.shouldUseDarkColors ? "#16171a" : "#ffffff");
  const created = new BrowserWindow({
    width: 1440,
    height: 880,
    minWidth: 1120,
    minHeight: 620,
    show: false,
    title: "Chaosland",
    backgroundColor: backgroundColor(),
    // The window buttons sit inside the dedicated 34px top strip above the left-aligned Chaosland header.
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 16, y: 12 } } : {}),
    webPreferences: {
      preload: join(import.meta.dirname, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const updateBackground = () => created.setBackgroundColor(backgroundColor());
  nativeTheme.on("updated", updateBackground);
  created.once("closed", () => nativeTheme.removeListener("updated", updateBackground));
  // Nothing ever opens inside the app. A web link in an answer is offered to the default browser, after the user has
  // seen the full address (an address can carry text, so it is never opened silently).
  created.webContents.setWindowOpenHandler(({ url }) => {
    void offerExternalLink(created, url).catch(() => undefined);
    return { action: "deny" };
  });
  created.webContents.on("will-navigate", (event) => event.preventDefault());
  created.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    created.hide();
    // Stay in the menu bar only; the dock icon comes back whenever the window is opened again.
    if (systemService?.shouldHideDockOnClose()) app.dock?.hide();
  });
  return created;
}

async function offerExternalLink(owner: BrowserWindow, url: string): Promise<void> {
  const target = safeExternalUrl(url);
  if (!target || externalLinkAsked) return;
  externalLinkAsked = true;
  try {
    const { response } = await dialog.showMessageBox(owner, {
      type: "question",
      message: "用浏览器打开这个网页？",
      detail: target,
      buttons: ["打开", "取消"],
      defaultId: 1,
      cancelId: 1,
    });
    if (response === 0) await shell.openExternal(target);
  } finally {
    externalLinkAsked = false;
  }
}

function applyDockIcon(): void {
  if (!isMac || !app.dock) return;
  const icon = nativeImage.createFromPath(join(STATIC, "app-icon.png"));
  if (!icon.isEmpty()) app.dock.setIcon(icon);
}

async function showWindow(): Promise<void> {
  if (isMac && app.dock && !app.dock.isVisible()) await app.dock.show();
  applyDockIcon();
  if (!window || window.isDestroyed()) {
    window = createWindow();
    await window.loadURL(INDEX_URL);
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function requestShowWindow(): void {
  if (quitting || !bootReady) return;
  void showWindow().catch((error: unknown) => {
    console.error(error);
  });
}

function assertTrustedSender(event: IpcMainInvokeEvent): void {
  if (!window || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== INDEX_URL) {
    throw new Error("unexpected sender");
  }
}

/** Shows the main window and switches it to a tab (used by the sync-complete notification). */
async function navigateTo(tab: "sync"): Promise<void> {
  await showWindow();
  window?.webContents.send("chaosland:navigate", { tab });
}

function notifySync(title: string, body: string): void {
  if (isSmoke) return;
  if (!Notification.isSupported()) return;
  const notification = new Notification({ title, body });
  notification.on("click", () => {
    void navigateTo("sync").catch((error: unknown) => console.error(error));
  });
  notification.show();
}

function maybeNotifySyncResult(result: SyncTriggerResult): void {
  notifySync(result.isDemo ? `Chaosland · ${result.statusLabel}（演示）` : `Chaosland · ${result.statusLabel}`, result.summary);
}

/**
 * Read-only: the locked Claude adapter is installed (loaded on demand so the window opens quickly). Only install files
 * are read; no program is started here (the runtime version is checked right before a real conversation).
 */
async function detectLocalAssistants(): Promise<readonly AssistantStatus[]> {
  const [{ cliDiscoveryOptions, cliProgramDirs, sanitizePathEnv }, { isPinnedAdapterInstalled }, aiConfig] = await Promise.all([
    import("@chaosland/ai"),
    import("./ai-bridge.js"),
    import("./ai-providers-config.js"),
  ]);
  const programPaths = aiConfig.chosenProgramPaths(aiConfig.createAiProvidersConfigReader(app.getPath("userData"))().config);
  const discovery = { ...cliDiscoveryOptions(process.env), programPaths };
  return detectAssistants({
    searchPath: sanitizePathEnv(Object.hasOwn(process.env, "PATH") ? process.env.PATH : undefined),
    extraDirs: standardProgramDirs(),
    extraDirsFor: (id) => cliProgramDirs(id, discovery),
    claudeAdapterReady: () => isPinnedAdapterInstalled("claude"),
    copilotAdapterReady: () => isPinnedAdapterInstalled("copilot", { discovery }),
  });
}

function createTray(hostSocketPath: string, ipcAuthToken: string): Tray {
  const icon = nativeImage.createFromPath(join(STATIC, "trayTemplate.png"));
  icon.setTemplateImage(true);
  const created = new Tray(icon);
  created.setToolTip("Chaosland");
  created.setContextMenu(
    Menu.buildFromTemplate([
      { label: "打开 Chaosland", click: requestShowWindow },
      {
        label: "立即同步",
        click: () => {
          void requestDesktopWriter(hostSocketPath, "sync.trigger", { mode: activeMode }, 15_000, ipcAuthToken)
            .then((result) => maybeNotifySyncResult(result))
            .catch((error: unknown) => {
              console.error(error);
            });
        },
      },
      { type: "separator" },
      { label: "退出", click: () => app.quit() },
    ]),
  );
  created.on("click", requestShowWindow);
  return created;
}

/** Window, menu bar icon, wake listeners and timers (no background process is touched here). */
function cleanupUi(): void {
  if (updateCleanupTimer) {
    clearInterval(updateCleanupTimer);
    updateCleanupTimer = undefined;
  }
  if (onWake) {
    powerMonitor.removeListener("resume", onWake);
    powerMonitor.removeListener("unlock-screen", onWake);
    onWake = undefined;
  }
  wakeDebouncer?.dispose();
  wakeDebouncer = undefined;
  if (window && !window.isDestroyed()) {
    window.destroy();
  }
  window = undefined;
  tray?.destroy();
  tray = undefined;
  delete (globalThis as Record<symbol, unknown>)[TRAY_SYMBOL];
  delete (globalThis as Record<symbol, unknown>)[SESSIONS_SYMBOL];
  delete (globalThis as Record<symbol, unknown>)[HOST_PROC_SYMBOL];
  delete (globalThis as Record<symbol, unknown>)[NAVIGATE_SYMBOL];
}

/** Immediate stop of everything (only when the app could not start at all). */
function cleanupRuntime(): void {
  cleanupUi();
  while (children.length > 0) {
    const child = children.pop();
    try {
      child?.kill();
    } catch {
      // Ignore already-exited child.
    }
  }
}

/**
 * Normal quit: the read-only processes (assistant data service, reader) are stopped and waited for first, so no read
 * keeps the write-ahead log open; then the ledger writer is asked to stop (it checkpoints and closes the ledger) and
 * waited for. Each one gets CHILD_STOP_TIMEOUT_MS (3 s) before it is force-stopped, then CHILD_KILL_GRACE_MS to be
 * confirmed gone; a read-only process that is still not gone is reported (`readersStopped: false`) and the writer is
 * stopped anyway (its retried checkpoint and its `finally` close still run).
 */
async function stopChildrenGracefully(): Promise<void> {
  const readers = [roles.mcp, roles.reader].filter((p): p is UtilityProcess => p !== undefined);
  const writers = [roles.host].filter((p): p is UtilityProcess => p !== undefined);
  const others = children.filter((p) => !readers.includes(p) && !writers.includes(p));
  children.length = 0;
  // The report (readersStopped / writersStopped / forced) is logged by stopChildrenForQuit as fixed lines only.
  await stopChildrenForQuit(
    { readers, writers, others },
    {
      timeoutMs: CHILD_STOP_TIMEOUT_MS,
      graceMs: CHILD_KILL_GRACE_MS,
      forceKill: (pid) => process.kill(pid, "SIGKILL"),
      isGone: (pid) => probeProcess(pid) === "no-such-process",
    },
  );
}

function wrapIpcError(error: unknown, fallbackCode: "host-unavailable" | "reader-unavailable"): never {
  throw new Error(toFriendlyErrorMessage(error, fallbackCode));
}

/** Runs one fixed system tool with a minimal environment (no user value is ever passed on). */
const runSystemTool: ProcessRunner = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { env: { PATH: "/usr/bin:/bin" }, timeout: 300_000, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        // Only the exit status, the standard output and whether there was any error text travel on (never the text).
        const failure = new Error("system tool failed") as Error & {
          exitCode: number | null;
          stdout: string;
          stderrEmpty: boolean;
        };
        failure.exitCode = typeof error.code === "number" && !error.killed ? error.code : null;
        failure.stdout = String(stdout ?? "");
        failure.stderrEmpty = String(stderr ?? "").trim() === "";
        reject(failure);
      },
    );
  });

/**
 * Starts the new version's own program in helper mode, detached, so it outlives this app. Its environment is the
 * fixed minimal set plus CHAOSLAND_REQUIRE_DEVELOPER_ID when this app has it (the helper's final check of the copy
 * applies the same signing policy).
 */
function launchUpdateHelper(program: string, planPath: string): UpdateHelperHandle {
  const env = helperEnvironment(process.env);
  let exited = false;
  const child = spawn(program, [`${APPLY_UPDATE_SWITCH}${planPath}`], { detached: true, stdio: "ignore", env });
  child.on("error", () => {
    exited = true;
    console.error("update: helper-failed");
  });
  child.on("exit", () => {
    exited = true;
  });
  child.unref();
  return { pid: child.pid, exited: () => exited };
}

/** While an update is still finishing (its helper holds the lock), its leftovers are removed a little later. */
function scheduleUpdateCleanup(updates: UpdateService): void {
  let tries = 0;
  updateCleanupTimer = setInterval(() => {
    tries += 1;
    void updates.cleanupLeftovers().then(({ leftovers, pending }) => {
      if (!pending || tries >= 60) {
        if (updateCleanupTimer) clearInterval(updateCleanupTimer);
        updateCleanupTimer = undefined;
        if (leftovers > 0) console.error("update: cleanup-failed");
      }
    });
  }, 3000);
  updateCleanupTimer.unref();
}

async function boot(): Promise<void> {
  applyDockIcon();
  const dataDir = app.getPath("userData");
  // Per-launch ephemeral IPC auth token: lives only in main + host/reader child env, never persisted or exposed to renderer/MCP.
  const ipcAuthToken = randomBytes(32).toString("hex");
  const childAuthEnv = { CHAOSLAND_IPC_TOKEN: ipcAuthToken };

  const host = await start<{ socketPath: string }>("chaosland-host", HOST_ENTRY, [dataDir], { extraEnv: childAuthEnv });
  roles.host = host.proc;
  host.proc.on("message", (message: unknown) => {
    if (modeSwitchInFlight || !window || window.isDestroyed()) return;
    const status = chatProgress.accept(message, activeModeEpoch);
    if (status) window.webContents.send("chaosland:chat-status", status);
  });
  const reader = await start<{ socketPath: string }>("chaosland-reader", READER_ENTRY, [dataDir], { extraEnv: childAuthEnv });
  roles.reader = reader.proc;
  const mcp = await start<{ url: string }>("chaosland-mcp", fileURLToPath(import.meta.resolve("@chaosland/mcp/process")), [
    join(dataDir, "chaosland.db"),
  ]);
  roles.mcp = mcp.proc;

  const { port1, port2 } = new MessageChannelMain();
  host.proc.postMessage({ type: "mcp.attach", url: mcp.ready.url } satisfies MainToHost, [port1]);
  mcp.proc.postMessage({ type: "host.attach" }, [port2]);

  if (process.env.CHAOSLAND_SMOKE_TEST === "1") {
    (globalThis as Record<symbol, unknown>)[SESSIONS_SYMBOL] = createSessionControl(host.proc);
    (globalThis as Record<symbol, unknown>)[HOST_PROC_SYMBOL] = host.proc;
  }

  const hostSocket = host.ready.socketPath;
  const readerSocket = reader.ready.socketPath;

  // Device settings (start at login, dock icon, first-run guide) and read-only checks of this Mac.
  const system = new SystemService({
    dataDir,
    platform: process.platform,
    isPackaged: app.isPackaged,
    loginItems: app,
    assistants: detectLocalAssistants,
  });
  systemService = system;

  // Each channel accepts exactly its documented arguments (count and type); anything else is refused, never coerced.
  ipcMain.handle("system:get-status", async (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    return system.getStatus(parseSystemIpcArgs("system:get-status", args));
  });
  ipcMain.handle("system:set-login-item", (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    return system.setLoginItem(parseSystemIpcArgs("system:set-login-item", args));
  });
  ipcMain.handle("system:set-hide-dock", (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    const enabled = parseSystemIpcArgs("system:set-hide-dock", args);
    try {
      return system.setHideDockOnClose(enabled);
    } catch (error) {
      throw new Error(systemSaveErrorMessage(error));
    }
  });
  ipcMain.handle("system:set-onboarding-dismissed", (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    const dismissed = parseSystemIpcArgs("system:set-onboarding-dismissed", args);
    try {
      return system.setOnboardingDismissed(dismissed);
    } catch (error) {
      throw new Error(systemSaveErrorMessage(error));
    }
  });

  // Network proxy settings (Telegram-style): shared by update checks and live data-source connectors.
  const proxy = new NetworkProxyService({
    dataDir,
    secretStore: createProxySecretStore(process.env),
  });
  ipcMain.handle("proxy:get", (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    if (args.length > 1 || (args.length === 1 && args[0] !== undefined && typeof args[0] !== "boolean")) {
      throw new Error("参数格式不正确");
    }
    return proxy.getState(args[0] === true);
  });
  ipcMain.handle("proxy:save", async (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    if (args.length !== 1) throw new Error("参数格式不正确");
    try {
      return await proxy.saveConfig(args[0]);
    } catch (error) {
      throw new Error(friendlyProxyErrorMessage(error));
    }
  });
  ipcMain.handle("proxy:test", async (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    if (args.length > 1) throw new Error("参数格式不正确");
    return proxy.testConnection(args.length === 1 ? args[0] : undefined);
  });

  // The user's own assistants. Main checks and saves the settings; the ledger writer (the only process that starts an
  // assistant) reads them again before every use and reports the state. Loaded on demand, like the check above.
  const aiProvidersState = async (request: Record<string, unknown>): Promise<Record<string, unknown>> => {
    try {
      return await requestFeature(hostSocket, "aiProviders.state", request, AI_PROVIDERS_TIMEOUT_MS, ipcAuthToken);
    } catch (error) {
      wrapIpcError(error, "host-unavailable");
    }
  };
  ipcMain.handle("ai-providers:get", (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    if (args.length > 0) throw new Error("参数格式不正确");
    return aiProvidersState({ refresh: false });
  });
  ipcMain.handle("ai-providers:save", async (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    const { aiConfigErrorMessage, saveAiProvidersFromArgs } = await import("./ai-providers-config.js");
    try {
      saveAiProvidersFromArgs(dataDir, args);
    } catch (error) {
      throw new Error(aiConfigErrorMessage(error));
    }
    return aiProvidersState({ refresh: false });
  });
  ipcMain.handle("ai-providers:probe", async (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    const { aiConfigErrorMessage, parseProbeArgs } = await import("./ai-providers-config.js");
    let request: Record<string, unknown>;
    try {
      request = { ...parseProbeArgs(args) };
    } catch (error) {
      throw new Error(aiConfigErrorMessage(error));
    }
    return aiProvidersState(request);
  });
  ipcMain.handle("ai-providers:save-key", async (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    const { aiConfigErrorMessage, parseSaveApiKeyArgs } = await import("./ai-providers-config.js");
    let request: Record<string, unknown>;
    try {
      request = { ...parseSaveApiKeyArgs(args) };
    } catch (error) {
      throw new Error(aiConfigErrorMessage(error));
    }
    try {
      return await requestFeature(hostSocket, "aiProviders.saveKey", request, AI_PROVIDERS_TIMEOUT_MS, ipcAuthToken);
    } catch (error) {
      wrapIpcError(error, "host-unavailable");
    }
  });
  ipcMain.handle("ai-providers:test-api", async (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    const { aiConfigErrorMessage, parseTestApiProviderArgs } = await import("./ai-providers-config.js");
    let request: Record<string, unknown>;
    try {
      request = { ...parseTestApiProviderArgs(args) };
    } catch (error) {
      throw new Error(aiConfigErrorMessage(error));
    }
    try {
      return await requestFeature(hostSocket, "aiProviders.testApi", request, 30_000, ipcAuthToken);
    } catch (error) {
      wrapIpcError(error, "host-unavailable");
    }
  });

  // Version and update: checks local release folder first, then public GitHub Releases when packaged.
  const updates = new UpdateService({
    currentVersion: app.getVersion(),
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    dataDir,
    updateDir: resolveUpdateDir(dataDir, process.env),
    ...(app.isPackaged && !process.env.CHAOSLAND_UPDATE_DIR
      ? { remoteFeed: createGitHubReleaseFeed({ fetchImpl: proxy.createFetch() }) }
      : {}),
    onProgress: (progress) => {
      if (window && !window.isDestroyed()) {
        window.webContents.send("chaosland:update-progress", progress);
      }
    },
    pid: process.pid,
    run: runSystemTool,
    launchHelper: launchUpdateHelper,
    quit: () => {
      setTimeout(() => app.quit(), 300);
    },
    relaunchEnv: {
      CHAOSLAND_DATA_DIR: process.env.CHAOSLAND_DATA_DIR,
      CHAOSLAND_UPDATE_DIR: process.env.CHAOSLAND_UPDATE_DIR,
    },
    requireDeveloperId: requireDeveloperIdFromEnv(process.env),
  });
  const firstCleanup = await updates.startup();
  if (firstCleanup.leftovers > 0) console.error("update: cleanup-failed");
  if (firstCleanup.pending) scheduleUpdateCleanup(updates);
  const updateCall = async <T>(run: () => T | Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      console.error(updateErrorLine(error));
      throw new Error(updateErrorMessage(error));
    }
  };
  ipcMain.handle("update:get-state", (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    parseUpdateIpcArgs("update:get-state", args);
    return updates.getState();
  });
  ipcMain.handle("update:check", (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    parseUpdateIpcArgs("update:check", args);
    return updateCall(() => updates.checkWithRemote());
  });
  ipcMain.handle("update:install-feed", (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    parseUpdateIpcArgs("update:install-feed", args);
    return updateCall(() => updates.installFromFeed());
  });
  // The dialog is shown while the update lock is already held (a second click cannot open a second one), and any
  // error of the dialog or the install becomes one fixed line.
  ipcMain.handle("update:pick-and-install", (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    parseUpdateIpcArgs("update:pick-and-install", args);
    return updateCall(() =>
      updates.installFromPicker(async () => {
        const options = {
          title: "选择安装包",
          properties: ["openFile"] as "openFile"[],
          filters: [{ name: "安装包", extensions: ["zip"] }],
        };
        const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
        return picked.canceled ? null : (picked.filePaths[0] ?? null);
      }),
    );
  });

  // Health remains on host.sock for host readiness/PID check.
  ipcMain.handle("host:health", async (event) => {
    assertTrustedSender(event);
    try {
      return await requestDesktopWriter(hostSocket, "health", undefined, 3000);
    } catch (error) {
      wrapIpcError(error, "host-unavailable");
    }
  });

  // All read operations go directly to the independent read-only `chaosland-reader` process with per-launch IPC token.
  ipcMain.handle("reader:portfolio-overview", async (event, params?: PortfolioOverviewParams) => {
    assertTrustedSender(event);
    try {
      return await requestDesktopReader(
        readerSocket,
        "portfolio.overview",
        { ...(stripReadRoutingKeys(params) as PortfolioOverviewParams), mode: activeMode },
        10_000,
        ipcAuthToken,
      );
    } catch (error) {
      wrapIpcError(error, "reader-unavailable");
    }
  });

  ipcMain.handle("reader:portfolio-lineage", async (event, params: PortfolioLineageParams) => {
    assertTrustedSender(event);
    try {
      return await requestDesktopReader(
        readerSocket,
        "portfolio.lineage",
        { ...(stripReadRoutingKeys(params) as PortfolioLineageParams), mode: activeMode },
        10_000,
        ipcAuthToken,
      );
    } catch (error) {
      wrapIpcError(error, "reader-unavailable");
    }
  });

  ipcMain.handle("reader:sync-history", async (event) => {
    assertTrustedSender(event);
    try {
      return await requestDesktopReader(readerSocket, "sync.history", { mode: activeMode }, 10_000, ipcAuthToken);
    } catch (error) {
      wrapIpcError(error, "reader-unavailable");
    }
  });

  ipcMain.handle("reader:settings-get", async (event) => {
    assertTrustedSender(event);
    try {
      return await requestDesktopReader(readerSocket, "settings.get", { mode: activeMode }, 5_000, ipcAuthToken);
    } catch (error) {
      wrapIpcError(error, "reader-unavailable");
    }
  });

  // All write operations go strictly to the sole writer `chaosland-host` process with per-launch IPC token.
  ipcMain.handle("app:mode-state", (event): AppModeResult => {
    assertTrustedSender(event);
    return modeResult();
  });

  ipcMain.handle("host:sync-trigger", async (event, rawParams?: unknown) => {
    assertTrustedSender(event);
    guardWrite(rawParams);
    try {
      return await forActiveEpoch(async (mode) => {
        const result = await requestDesktopWriter(hostSocket, "sync.trigger", { mode }, 15_000, ipcAuthToken);
        maybeNotifySyncResult(result);
        return result;
      });
    } catch (error) {
      if (error instanceof ModeSwitchedError) throw error;
      wrapIpcError(error, "host-unavailable");
    }
  });

  ipcMain.handle("host:settings-update", async (event, rawParams: unknown) => {
    assertTrustedSender(event);
    // The renderer can never pick the ledger: any `mode` it sends is dropped and main's own mode is used.
    const params = guardWrite(rawParams) as SettingsUpdateParams;
    try {
      return await forActiveEpoch((mode) =>
        requestDesktopWriter(hostSocket, "settings.update", { ...params, mode }, 5_000, ipcAuthToken),
      );
    } catch (error) {
      if (error instanceof ModeSwitchedError) throw error;
      wrapIpcError(error, "host-unavailable");
    }
  });

  ipcMain.handle("host:demo-activate", async (event): Promise<AppModeResult> => {
    assertTrustedSender(event);
    if (modeSwitchInFlight) throw new Error("正在切换账本，请稍候");
    modeSwitchInFlight = true;
    const previousMode = activeMode;
    // Every page of the previous epoch is invalid from now on, even if the switch fails half-way.
    activeModeEpoch += 1;
    chatProgress.clear();
    roles.host?.postMessage({ type: "chat.cancel", mode: previousMode });
    try {
      await requestDesktopWriter(hostSocket, "demo.activate", undefined, 10_000, ipcAuthToken);
      activeMode = "demo";
      activeModeEpoch += 1;
      pickedFiles.clear();
      return modeResult();
    } catch (error) {
      wrapIpcError(error, "host-unavailable");
    } finally {
      modeSwitchInFlight = false;
    }
  });

  ipcMain.handle("host:demo-exit", async (event): Promise<AppModeResult> => {
    assertTrustedSender(event);
    if (modeSwitchInFlight) throw new Error("正在切换账本，请稍候");
    const previousMode = activeMode;
    activeMode = "live";
    activeModeEpoch += 1;
    chatProgress.clear();
    roles.host?.postMessage({ type: "chat.cancel", mode: previousMode });
    pickedFiles.clear();
    return modeResult();
  });

  // P7 feature commands: one fixed channel per command; params must be a plain object, the ledger mode is always
  // forced by main (the renderer cannot pick another ledger), every writer command must carry the page's
  // `{ expectedMode, modeEpoch }`, and file locations never come from the renderer.
  for (const [channel, route] of Object.entries(FEATURE_CHANNELS)) {
    ipcMain.handle(channel, async (event, rawParams?: unknown) => {
      assertTrustedSender(event);
      const params = route.target === "host" ? guardWrite(rawParams) : stripReadRoutingKeys(rawParams);
      delete params.imageBase64;
      if (route.cmd === "screenshot.file") {
        const token = params.fileToken;
        delete params.fileToken;
        const picked = typeof token === "string" ? pickedFiles.get(token) : undefined;
        if (!picked) throw new Error("找不到这张图片，请重新选择。");
        // A picture chosen for the other ledger (before a switch) can never be imported into this one.
        if (picked.epoch !== activeModeEpoch) {
          if (typeof token === "string") pickedFiles.delete(token);
          throw new ModeSwitchedError();
        }
        params.imageBase64 = Buffer.from(picked.bytes).toString("base64");
        params.name = picked.name;
      }
      const socket = route.target === "reader" ? readerSocket : hostSocket;
      const send = async (mode: LedgerMode) => {
        const result = await requestFeature(
          socket,
          route.cmd,
          { ...params, mode },
          route.timeoutMs,
          ipcAuthToken,
          route.maxResponseBytes,
        );
        if (route.cmd === "sources.futuAuthStart" && typeof result.authorizeUrl === "string") {
          const parsed = new URL(result.authorizeUrl);
          if (
            parsed.protocol !== "https:" ||
            parsed.origin !== "https://webapi.futunn.com" ||
            parsed.pathname !== "/oauth2/authorize/confirm"
          ) {
            throw new Error("富途授权链接校验失败");
          }
          try {
            await shell.openExternal(parsed.toString());
          } catch (openErr) {
            await requestFeature(
              socket,
              "sources.futuAuthCancel",
              { authSessionId: result.authSessionId, mode },
              5_000,
              ipcAuthToken,
            ).catch(() => {});
            throw openErr;
          }
          return { authSessionId: result.authSessionId, immediate: false };
        }
        return result;
      };
      const endProgress =
        route.cmd === "advisor.ask"
          ? chatProgress.begin(params.attemptId ?? params.clientId, activeMode, activeModeEpoch)
          : undefined;
      try {
        return route.target === "host" || route.cmd.startsWith("chat.") ? await forActiveEpoch(send) : await send(activeMode);
      } catch (error) {
        if (error instanceof ModeSwitchedError) throw error;
        wrapIpcError(error, route.target === "reader" ? "reader-unavailable" : "host-unavailable");
      } finally {
        endProgress?.();
      }
    });
  }

  ipcMain.handle("files:pick-screenshots", async (event, rawParams?: unknown) => {
    assertTrustedSender(event);
    // Bound to the ledger the page showed when the user clicked; refused if it was switched meanwhile.
    guardWrite(rawParams);
    const epoch = activeModeEpoch;
    const options = {
      title: "选择持仓截图",
      properties: ["openFile", "multiSelections"] as ("openFile" | "multiSelections")[],
      filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg"] }],
    };
    const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    if (modeSwitchInFlight || activeModeEpoch !== epoch) throw new ModeSwitchedError();
    if (picked.canceled) return { files: [] };
    return { files: picked.filePaths.map((p) => registerPickedFile(p, epoch)).filter((f) => f !== null) };
  });

  // Dropped images: the page reads the dropped picture's bytes itself and hands over only those bytes. There is no
  // channel that accepts a file location from the window.
  ipcMain.handle("files:drop-screenshot", async (event, payload: unknown) => {
    assertTrustedSender(event);
    // `{ name, bytes, expectedMode, modeEpoch }`: the guard is checked and removed, then only name + bytes remain.
    const image = validateDroppedImage(guardWrite(payload));
    return { token: rememberImage({ bytes: image.bytes, name: image.name, epoch: activeModeEpoch }), name: image.name };
  });

  if (process.env.CHAOSLAND_SMOKE_TEST === "1") {
    (globalThis as Record<symbol, unknown>)[NAVIGATE_SYMBOL] = navigateTo;
  }

  tray = createTray(hostSocket, ipcAuthToken);
  if (process.env.CHAOSLAND_SMOKE_TEST === "1") {
    (globalThis as Record<symbol, unknown>)[TRAY_SYMBOL] = tray;
  }
  await showWindow();
  bootReady = true;
  // Relaunched by an update: report "ready" so the helper can remove the previous version's backup.
  if (updateTxn !== undefined && !updates.confirmReady(updateTxn)) console.error("update: ready-not-saved");

  // After sleep / unlock: one merged check 10 s later (scheduled analysis, and today's snapshot only if missed).
  if (!isSmoke) {
    wakeDebouncer = createWakeDebouncer(
      async () => {
        const result = await requestDesktopWriter(hostSocket, "system.wake", undefined, 120_000, ipcAuthToken);
        if (result.catchUp === "ran" && result.statusLabel && result.summary) {
          notifySync(`Chaosland · 自动补同步：${result.statusLabel}`, result.summary);
        }
      },
      10_000,
      undefined,
      // A failed check is reported as one short line (no details of keys or settings); the next wake still runs.
      (error) => console.error(wakeErrorLine(error)),
    );
    onWake = () => wakeDebouncer?.notify();
    powerMonitor.on("resume", onWake);
    powerMonitor.on("unlock-screen", onWake);
  }
}

function startApp(): void {
  const dataDirOverride = process.env.CHAOSLAND_DATA_DIR;
  if (dataDirOverride) app.setPath("userData", dataDirOverride);
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on("second-instance", requestShowWindow);
  // Clicking the dock icon (when it is shown) opens the window again.
  app.on("activate", requestShowWindow);
  app.on("before-quit", (event) => {
    quitting = true;
    cleanupUi();
    if (childrenStopped) return;
    // Hold the quit until every background process has stopped in order (the ledger is checkpointed and closed).
    event.preventDefault();
    if (childrenStopping) return;
    childrenStopping = true;
    void stopChildrenGracefully()
      .catch(() => console.error("quit: background-process-stop-failed"))
      .finally(() => {
        childrenStopped = true;
        app.quit();
      });
  });
  app.on("window-all-closed", () => {
    // Stay in the menu bar.
  });
  app
    .whenReady()
    .then(boot)
    .catch((error: unknown) => {
      console.error(error);
      quitting = true;
      cleanupRuntime();
      app.exit(1);
    });
}

/**
 * Helper mode of an installed new version (started by the old version, which waits for this helper's acknowledgement
 * before it quits): replaces the app folder, then opens it again. No window, no ledger, no data folder of the user is
 * opened in this mode.
 *
 * Every check of the plan (its file and folder, this program being the staged new app's own, the installed app's
 * identity, the old process) runs first, synchronously, before the app is even ready — nothing is written, created,
 * copied or removed, and no folder is set from the plan, before all of them have passed.
 */
function runApplyMode(planPath: string): void {
  if (!app.isPackaged || !isMac) {
    app.exit(2);
    return;
  }
  let authorized: AuthorizedPlan;
  try {
    authorized = authorizePlan(planPath);
  } catch (error) {
    console.error(`apply: ${error instanceof ApplyError ? error.code : "refused"}`);
    app.exit(2);
    return;
  }
  try {
    app.dock?.hide();
  } catch {
    // No dock in this mode is only cosmetic.
  }
  // Nothing is drawn in this mode.
  app.disableHardwareAcceleration();
  // Only now: the helper's own runtime files go inside the checked work folder (removed by the app's next start).
  app.setPath("userData", join(authorized.plan.stageDir, "helper"));
  void runAuthorizedApply(authorized).then(
    (code) => app.exit(code),
    () => {
      console.error("apply: failed");
      app.exit(1);
    },
  );
}

const applySwitch = process.argv.find((arg) => arg.startsWith(APPLY_UPDATE_SWITCH));
if (applySwitch !== undefined) runApplyMode(applySwitch.slice(APPLY_UPDATE_SWITCH.length));
else startApp();
