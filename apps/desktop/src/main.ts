import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { HostToMain, MainToHost } from "@chaosland/host/mcp-link";
import {
  MAX_RESPONSE_FRAME_BYTES,
  type McpSession,
  type PortfolioOverviewParams,
  requestHost,
  type SettingsUpdateParams,
} from "@chaosland/host/protocol";
import {
  app,
  BrowserWindow,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  MessageChannelMain,
  nativeImage,
  Tray,
  type UtilityProcess,
  utilityProcess,
} from "electron";

// Main owns the tray, the window and the child processes. It never opens the ledger.

const STATIC = join(import.meta.dirname, "..", "static");
const INDEX_URL = pathToFileURL(join(STATIC, "index.html")).href;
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

const children: UtilityProcess[] = [];
let tray: Tray | undefined;
let window: BrowserWindow | undefined;
let bootReady = false;
let quitting = false;

function start<T>(serviceName: string, entry: string, args: string[], timeoutMs = CHILD_START_TIMEOUT_MS): Promise<Ready<T>> {
  const proc = utilityProcess.fork(fileURLToPath(import.meta.resolve(entry)), args, { serviceName });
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
        // Late session.opened after timeout: ensure host revokes it immediately.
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
    width: 1160,
    height: 760,
    minWidth: 900,
    minHeight: 600,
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

function createTray(socketPath: string): Tray {
  const icon = nativeImage.createFromPath(join(STATIC, "trayTemplate.png"));
  const created = new Tray(icon);
  created.setToolTip("chaosland");
  created.setContextMenu(
    Menu.buildFromTemplate([
      { label: "打开 chaosland", click: requestShowWindow },
      {
        label: "立即同步",
        click: () => {
          void requestHost(socketPath, "sync.trigger", 15_000, MAX_RESPONSE_FRAME_BYTES).catch((error: unknown) => {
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
  while (children.length > 0) {
    const child = children.pop();
    try {
      child?.kill();
    } catch {
      // Ignore already-exited child.
    }
  }
}

async function boot(): Promise<void> {
  const dataDir = app.getPath("userData");
  const host = await start<{ socketPath: string }>("chaosland-host", "@chaosland/host/process", [dataDir]);
  const mcp = await start<{ url: string }>("chaosland-mcp", "@chaosland/mcp/process", [join(dataDir, "chaosland.db")]);

  const { port1, port2 } = new MessageChannelMain();
  host.proc.postMessage({ type: "mcp.attach", url: mcp.ready.url } satisfies MainToHost, [port1]);
  mcp.proc.postMessage({ type: "host.attach" }, [port2]);

  if (process.env.CHAOSLAND_SMOKE_TEST === "1") {
    (globalThis as Record<symbol, unknown>)[SESSIONS_SYMBOL] = createSessionControl(host.proc);
  }

  ipcMain.handle("host:health", (event) => {
    assertTrustedSender(event);
    return requestHost(host.ready.socketPath, "health");
  });

  ipcMain.handle("host:portfolio-overview", (event, params?: PortfolioOverviewParams) => {
    assertTrustedSender(event);
    return requestHost(host.ready.socketPath, "portfolio.overview", 10_000, MAX_RESPONSE_FRAME_BYTES, params);
  });

  ipcMain.handle("host:sync-history", (event) => {
    assertTrustedSender(event);
    return requestHost(host.ready.socketPath, "sync.history", 10_000, MAX_RESPONSE_FRAME_BYTES);
  });

  ipcMain.handle("host:sync-trigger", (event) => {
    assertTrustedSender(event);
    return requestHost(host.ready.socketPath, "sync.trigger", 15_000, MAX_RESPONSE_FRAME_BYTES);
  });

  ipcMain.handle("host:settings-get", (event) => {
    assertTrustedSender(event);
    return requestHost(host.ready.socketPath, "settings.get", 5_000, MAX_RESPONSE_FRAME_BYTES);
  });

  ipcMain.handle("host:settings-update", (event, params: SettingsUpdateParams) => {
    assertTrustedSender(event);
    return requestHost(host.ready.socketPath, "settings.update", 5_000, MAX_RESPONSE_FRAME_BYTES, params);
  });

  tray = createTray(host.ready.socketPath);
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
