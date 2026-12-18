import { join } from "node:path";
import type { MessagePortMain } from "electron";
import { openReader, openWriter, pragma } from "./db.js";
import { createSessionCoordinator, type HostToMain, type MainToHost, type McpToHost } from "./mcp-link.js";
import { createHostPortfolioService } from "./portfolio-view.js";
import type { Health } from "./protocol.js";
import { ensurePrivateDir, startHostServer } from "./server.js";

// Electron utilityProcess entry: `host <dataDir>`. The only process that writes the ledger.

const dataDir = process.argv[2];
if (!dataDir) throw new Error("usage: host <dataDir>");
ensurePrivateDir(dataDir);

const runtimeDir = join(dataDir, "run");
ensurePrivateDir(runtimeDir);

const dbPath = join(dataDir, "chaosland.db");
const db = openWriter(dbPath);
const readerDb = openReader(dbPath);
const sqliteVersion = String(db.prepare("SELECT sqlite_version() AS v").get()?.v);

const portfolioService = await createHostPortfolioService(db, readerDb);
const sessions = createSessionCoordinator();

function replyToMain(message: HostToMain): void {
  process.parentPort.postMessage(message);
}

process.parentPort.on("message", ({ data, ports }: { data: MainToHost; ports: MessagePortMain[] }) => {
  if (data.type === "mcp.attach") {
    const [port] = ports;
    if (!port) return;
    port.on("message", ({ data: reply }: { data: McpToHost }) => sessions.handleMcpMessage(reply));
    port.start();
    sessions.attach(data.url, port);
    return;
  }

  if (data.type === "session.open") {
    void sessions
      .openSession(data.ttlMs === undefined ? { requestId: data.requestId } : { requestId: data.requestId, ttlMs: data.ttlMs })
      .then((session) => replyToMain({ type: "session.opened", requestId: data.requestId, session }))
      .catch((error: unknown) =>
        replyToMain({
          type: "session.error",
          requestId: data.requestId,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    return;
  }

  if (data.type === "session.cancel") {
    sessions.cancelOpen(data.requestId);
    return;
  }

  if (data.type === "session.close") {
    void sessions
      .closeSession(data.sessionId)
      .then(() => replyToMain({ type: "session.closed", requestId: data.requestId, sessionId: data.sessionId }))
      .catch((error: unknown) =>
        replyToMain({
          type: "session.error",
          requestId: data.requestId,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
  }
});

function health(): Health {
  return {
    status: "ok",
    pid: process.pid,
    db: { journalMode: String(pragma(db, "journal_mode")), sqliteVersion },
    mcp: sessions.isAttached() ? "attached" : "detached",
  };
}

const socketPath = join(runtimeDir, "host.sock");
await startHostServer(socketPath, {
  health,
  "portfolio.overview": (params) => portfolioService.getPortfolioOverview(params),
  "sync.history": () => portfolioService.getSyncHistory(),
  "sync.trigger": () => portfolioService.triggerSync(),
  "settings.get": () => portfolioService.getSettings(),
  "settings.update": (params) => portfolioService.updateSettings(params),
});
replyToMain({ type: "ready", socketPath });
