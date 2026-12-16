import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { requestHost } from "@chaosland/host/protocol";
import {
  app,
  BrowserWindow,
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

const dataDirOverride = process.env.CHAOSLAND_DATA_DIR;
if (dataDirOverride) app.setPath("userData", dataDirOverride);

type Ready<T> = { proc: UtilityProcess; ready: T };

function start<T>(serviceName: string, entry: string, args: string[]): Promise<Ready<T>> {
  const proc = utilityProcess.fork(fileURLToPath(import.meta.resolve(entry)), args, { serviceName });
  return new Promise((resolve, reject) => {
    proc.once("message", (ready: T) => resolve({ proc, ready }));
    proc.once("exit", (code) => reject(new Error(`${serviceName} exited with ${code} before it was ready`)));
  });
}

const TRAY_SYMBOL = Symbol.for("chaosland.desktop.tray");

let tray: Tray | undefined;
let window: BrowserWindow | undefined;
let quitting = false;

function showWindow(): void {
  if (!window) {
    window = new BrowserWindow({
      width: 720,
      height: 480,
      title: "chaosland",
      webPreferences: {
        preload: join(import.meta.dirname, "preload.cjs"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.on("close", (event) => {
      if (quitting) return;
      event.preventDefault();
      window?.hide();
    });
    void window.loadURL(INDEX_URL);
  }
  window.show();
}

function createTray(): Tray {
  const icon = nativeImage.createFromPath(join(STATIC, "trayTemplate.png"));
  const created = new Tray(icon);
  created.setToolTip("chaosland");
  created.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open chaosland", click: showWindow },
      { type: "separator" },
      { label: "Quit", click: () => app.quit() },
    ]),
  );
  created.on("click", showWindow);
  return created;
}

async function boot(): Promise<void> {
  const dataDir = app.getPath("userData");
  const host = await start<{ socketPath: string }>("chaosland-host", "@chaosland/host/process", [dataDir]);
  const mcp = await start<{ url: string }>("chaosland-mcp", "@chaosland/mcp/process", [join(dataDir, "chaosland.db")]);

  const { port1, port2 } = new MessageChannelMain();
  host.proc.postMessage({ type: "mcp.attach", url: mcp.ready.url }, [port1]);
  mcp.proc.postMessage({ type: "host.attach" }, [port2]);

  ipcMain.handle("host:health", (event) => {
    if (event.senderFrame?.url !== INDEX_URL) throw new Error("unexpected sender");
    return requestHost(host.ready.socketPath, "health");
  });

  tray = createTray();
  (globalThis as Record<symbol, unknown>)[TRAY_SYMBOL] = tray;
  showWindow();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", showWindow);
  app.on("before-quit", () => {
    quitting = true;
    tray?.destroy();
    tray = undefined;
    delete (globalThis as Record<symbol, unknown>)[TRAY_SYMBOL];
  });
  app.on("window-all-closed", () => {
    // Stay in the menu bar.
  });
  app.whenReady().then(boot, (error: unknown) => {
    console.error(error);
    app.exit(1);
  });
}
