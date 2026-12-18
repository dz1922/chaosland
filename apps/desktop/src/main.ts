import { randomBytes, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { basename, extname, isAbsolute, join } from "node:path";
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

// Picked / dropped screenshot files: the renderer only ever holds an opaque token, never a file path.
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg"]);
const MAX_PICKED_FILES = 200;
const pickedFiles = new Map<string, string>();

function registerPickedFile(filePath: string): { token: string; name: string } | null {
  if (typeof filePath !== "string" || !isAbsolute(filePath) || !IMAGE_EXTENSIONS.has(extname(filePath).toLowerCase()))
    return null;
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > 20 * 1024 * 1024) return null;
  } catch {
    return null;
  }
  const token = randomBytes(16).toString("hex");
  pickedFiles.set(token, filePath);
  while (pickedFiles.size > MAX_PICKED_FILES) {
    const oldest = pickedFiles.keys().next().value;
    if (oldest === undefined) break;
    pickedFiles.delete(oldest);
  }
  return { token, name: basename(filePath) };
}

function isPlainParams(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
  );
}

const children: UtilityProcess[] = [];
let tray: Tray | undefined;
let window: BrowserWindow | undefined;
let bootReady = false;
let quitting = false;
let activeMode: LedgerMode = process.env.CHAOSLAND_DEMO_MODE === "1" ? "demo" : "live";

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
  const created = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 920,
    minHeight: 620,
    title: "chaosland",
    webPreferences: {
      preload: join(import.meta.dirname, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  created.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  created.webContents.on("will-navigate", (event) => event.preventDefault());
  created.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    created.hide();
  });
  return created;
}

async function showWindow(): Promise<void> {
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

function maybeNotifySyncResult(result: SyncTriggerResult): void {
  if (process.env.CHAOSLAND_SMOKE_TEST === "1") return;
  if (!Notification.isSupported()) return;
  const title = result.isDemo ? `chaosland · ${result.statusLabel}（演示）` : `chaosland · ${result.statusLabel}`;
  const notification = new Notification({ title, body: result.summary });
  notification.on("click", () => {
    void navigateTo("sync").catch((error: unknown) => console.error(error));
  });
  notification.show();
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
        { ...params, mode: params?.mode ?? activeMode },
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
        { ...params, mode: params?.mode ?? activeMode },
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
  ipcMain.handle("host:sync-trigger", async (event) => {
    assertTrustedSender(event);
    try {
      const result = await requestDesktopWriter(hostSocket, "sync.trigger", { mode: activeMode }, 15_000, ipcAuthToken);
      maybeNotifySyncResult(result);
      return result;
    } catch (error) {
      wrapIpcError(error, "host-unavailable");
    }
  });

  ipcMain.handle("host:settings-update", async (event, params: SettingsUpdateParams) => {
    assertTrustedSender(event);
    try {
      return await requestDesktopWriter(
        hostSocket,
        "settings.update",
        { ...params, mode: params?.mode ?? activeMode },
        5_000,
        ipcAuthToken,
      );
    } catch (error) {
      wrapIpcError(error, "host-unavailable");
    }
  });

  ipcMain.handle("host:demo-activate", async (event): Promise<AppModeResult> => {
    assertTrustedSender(event);
    try {
      await requestDesktopWriter(hostSocket, "demo.activate", undefined, 10_000, ipcAuthToken);
      activeMode = "demo";
      return { mode: "demo", isDemo: true, label: "演示模式（模拟数据）" };
    } catch (error) {
      wrapIpcError(error, "host-unavailable");
    }
  });

  ipcMain.handle("host:demo-exit", async (event): Promise<AppModeResult> => {
    assertTrustedSender(event);
    activeMode = "live";
    return { mode: "live", isDemo: false, label: "正式账本" };
  });

  // P7 feature commands: one fixed channel per command; params must be a plain object, the ledger mode is always
  // forced by main (the renderer cannot pick another ledger), and file paths never come from the renderer.
  for (const [channel, route] of Object.entries(FEATURE_CHANNELS)) {
    ipcMain.handle(channel, async (event, rawParams?: unknown) => {
      assertTrustedSender(event);
      if (rawParams !== undefined && !isPlainParams(rawParams)) throw new Error("请求内容格式不正确，请重新操作。");
      const params: Record<string, unknown> = { ...(rawParams ?? {}) };
      delete params.mode;
      delete params.path;
      if (route.cmd === "screenshot.file") {
        const token = params.fileToken;
        delete params.fileToken;
        const filePath = typeof token === "string" ? pickedFiles.get(token) : undefined;
        if (!filePath) throw new Error("找不到这张图片，请重新选择。");
        params.path = filePath;
      }
      try {
        return await requestFeature(
          route.target === "reader" ? readerSocket : hostSocket,
          route.cmd,
          { ...params, mode: activeMode },
          route.timeoutMs,
          ipcAuthToken,
        );
      } catch (error) {
        wrapIpcError(error, route.target === "reader" ? "reader-unavailable" : "host-unavailable");
      }
    });
  }

  ipcMain.handle("files:pick-screenshots", async (event) => {
    assertTrustedSender(event);
    const options = {
      title: "选择持仓截图",
      properties: ["openFile", "multiSelections"] as ("openFile" | "multiSelections")[],
      filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg"] }],
    };
    const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    if (picked.canceled) return { files: [] };
    return { files: picked.filePaths.map(registerPickedFile).filter((f) => f !== null) };
  });

  ipcMain.handle("files:register-dropped", async (event, filePath: unknown) => {
    assertTrustedSender(event);
    const registered = typeof filePath === "string" ? registerPickedFile(filePath) : null;
    if (!registered) throw new Error("只能导入 PNG 或 JPG 格式的截图（单张不超过 20MB）。");
    return registered;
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
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", requestShowWindow);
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
