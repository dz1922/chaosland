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
  Tray,
  type UtilityProcess,
  utilityProcess,
} from "electron";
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
import { FEATURE_CHANNELS, requestFeature } from "./feature-protocol.js";
import { readImageFileNoFollow } from "./image-file.js";
import {
  checkWriteModeGuard,
  MODE_SWITCHED_MESSAGE,
  ModeSwitchedError,
  stripReadRoutingKeys,
  validateDroppedImage,
} from "./mode-guard.js";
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

// Main owns the tray, the window and the child processes. It never opens the ledger.

const STATIC = join(import.meta.dirname, "..", "static");
const INDEX_URL = pathToFileURL(join(STATIC, "index.html")).href;
const HOST_ENTRY = join(import.meta.dirname, "host-entry.js");
const READER_ENTRY = join(import.meta.dirname, "reader-entry.js");
const CHILD_START_TIMEOUT_MS = 15_000;
const SESSION_CONTROL_TIMEOUT_MS = 5000;

const dataDirOverride = process.env.CHAOSLAND_DATA_DIR;
if (dataDirOverride) app.setPath("userData", dataDirOverride);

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
let tray: Tray | undefined;
let window: BrowserWindow | undefined;
let bootReady = false;
let quitting = false;
let activeMode: LedgerMode = process.env.CHAOSLAND_DEMO_MODE === "1" ? "demo" : "live";
/** Strictly increasing; bumped on every ledger switch. Writes from a page of an older epoch are refused. */
let activeModeEpoch = 1;
let modeSwitchInFlight = false;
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
  const backgroundColor = () => (nativeTheme.shouldUseDarkColors ? "#0b0b0c" : "#f2f2f4");
  const created = new BrowserWindow({
    width: 1440,
    height: 880,
    minWidth: 1120,
    minHeight: 620,
    show: false,
    title: "chaosland",
    backgroundColor: backgroundColor(),
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" } : {}),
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
  created.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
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

async function showWindow(): Promise<void> {
  if (isMac && app.dock && !app.dock.isVisible()) await app.dock.show();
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
  notifySync(result.isDemo ? `chaosland · ${result.statusLabel}（演示）` : `chaosland · ${result.statusLabel}`, result.summary);
}

/**
 * Read-only: the locked Claude adapter is installed (loaded on demand so the window opens quickly). Only install files
 * are read; no program is started here (the runtime version is checked right before a real conversation).
 */
async function detectLocalAssistants(): Promise<readonly AssistantStatus[]> {
  const [{ sanitizePathEnv }, { isPinnedAdapterInstalled }] = await Promise.all([
    import("@chaosland/ai"),
    import("./ai-bridge.js"),
  ]);
  return detectAssistants({
    searchPath: sanitizePathEnv(Object.hasOwn(process.env, "PATH") ? process.env.PATH : undefined),
    extraDirs: standardProgramDirs(),
    claudeAdapterReady: () => isPinnedAdapterInstalled("claude"),
  });
}

function createTray(hostSocketPath: string, ipcAuthToken: string): Tray {
  const icon = nativeImage.createFromPath(join(STATIC, "trayTemplate.png"));
  const created = new Tray(icon);
  created.setToolTip("chaosland");
  created.setContextMenu(
    Menu.buildFromTemplate([
      { label: "打开 chaosland", click: requestShowWindow },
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

function cleanupRuntime(): void {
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
  while (children.length > 0) {
    const child = children.pop();
    try {
      child?.kill();
    } catch {
      // Ignore already-exited child.
    }
  }
}

function wrapIpcError(error: unknown, fallbackCode: "host-unavailable" | "reader-unavailable"): never {
  throw new Error(toFriendlyErrorMessage(error, fallbackCode));
}

async function boot(): Promise<void> {
  const dataDir = app.getPath("userData");
  // Per-launch ephemeral IPC auth token: lives only in main + host/reader child env, never persisted or exposed to renderer/MCP.
  const ipcAuthToken = randomBytes(32).toString("hex");
  const childAuthEnv = { CHAOSLAND_IPC_TOKEN: ipcAuthToken };

  const host = await start<{ socketPath: string }>("chaosland-host", HOST_ENTRY, [dataDir], { extraEnv: childAuthEnv });
  const reader = await start<{ socketPath: string }>("chaosland-reader", READER_ENTRY, [dataDir], { extraEnv: childAuthEnv });
  const mcp = await start<{ url: string }>("chaosland-mcp", fileURLToPath(import.meta.resolve("@chaosland/mcp/process")), [
    join(dataDir, "chaosland.db"),
  ]);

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
    // Every page of the previous epoch is invalid from now on, even if the switch fails half-way.
    activeModeEpoch += 1;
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
    activeMode = "live";
    activeModeEpoch += 1;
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
      const send = (mode: LedgerMode) =>
        requestFeature(socket, route.cmd, { ...params, mode }, route.timeoutMs, ipcAuthToken, route.maxResponseBytes);
      try {
        return route.target === "host" || route.cmd.startsWith("chat.") ? await forActiveEpoch(send) : await send(activeMode);
      } catch (error) {
        if (error instanceof ModeSwitchedError) throw error;
        wrapIpcError(error, route.target === "reader" ? "reader-unavailable" : "host-unavailable");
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

  // After sleep / unlock: one merged check 10 s later (scheduled analysis, and today's snapshot only if missed).
  if (!isSmoke) {
    wakeDebouncer = createWakeDebouncer(
      async () => {
        const result = await requestDesktopWriter(hostSocket, "system.wake", undefined, 120_000, ipcAuthToken);
        if (result.catchUp === "ran" && result.statusLabel && result.summary) {
          notifySync(`chaosland · 自动补同步：${result.statusLabel}`, result.summary);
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

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", requestShowWindow);
  // Clicking the dock icon (when it is shown) opens the window again.
  app.on("activate", requestShowWindow);
  app.on("before-quit", () => {
    quitting = true;
    cleanupRuntime();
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
