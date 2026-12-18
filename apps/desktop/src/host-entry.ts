import { join } from "node:path";
import { pragma } from "@chaosland/host/db";
import { createSessionCoordinator, type HostToMain, type MainToHost, type McpToHost } from "@chaosland/host/mcp-link";
import { type Health, HostCommandError } from "@chaosland/host/protocol";
import { ensurePrivateDir, startHostServer } from "@chaosland/host/server";
import { type OpenedLedgerWriter, openLedgerWriter } from "@chaosland/ledger";
import type { MessagePortMain } from "electron";
import type { DemoActivateResult } from "./desktop-protocol.js";
import { createPortfolioWriterService, ensureDemoLedgerSeeded, type PortfolioWriterService } from "./portfolio-view.js";
import { validateEmptyParams, validateModeOnlyParams, validateSettingsUpdateParams } from "./validation.js";

// Electron utilityProcess entry: `host-entry <dataDir>`.
// The sole writer process for live (`chaosland.db`) and isolated demo (`demo-ledger.db`) ledgers.

const dataDirArg = process.argv[2];
if (!dataDirArg) throw new Error("usage: host-entry <dataDir>");
const dataDir: string = dataDirArg;
const ipcAuthToken = process.env.CHAOSLAND_IPC_TOKEN;
delete process.env.CHAOSLAND_IPC_TOKEN;
if (!ipcAuthToken) throw new Error("missing CHAOSLAND_IPC_TOKEN");

ensurePrivateDir(dataDir);

const runtimeDir = join(dataDir, "run");
ensurePrivateDir(runtimeDir);

// Blocker 1: NEVER seed demo data or overwrite settings in the real ledger `chaosland.db`.
const liveDbPath = join(dataDir, "chaosland.db");
const liveHandle = await openLedgerWriter(liveDbPath);
const liveDb = liveHandle.db;
const sqliteVersion = String(liveDb.prepare("SELECT sqlite_version() AS v").get()?.v);
const liveWriter = createPortfolioWriterService(liveDb, { ledgerMode: "live" });

let demoHandle: OpenedLedgerWriter | null = null;
let demoWriter: PortfolioWriterService | null = null;

process.once("exit", () => {
  try {
    demoHandle?.db.close();
  } catch {
    // Ignore close errors during exit.
  }
});

async function ensureDemoWriter(): Promise<PortfolioWriterService> {
  if (demoWriter) return demoWriter;
  const demoDbPath = join(dataDir, "demo-ledger.db");
  let opened: OpenedLedgerWriter | null = null;
  try {
    opened = await openLedgerWriter(demoDbPath);
    ensureDemoLedgerSeeded(opened.db);
    demoHandle = opened;
    demoWriter = createPortfolioWriterService(opened.db, { ledgerMode: "demo" });
    return demoWriter;
  } catch {
    try {
      opened?.db.close();
    } catch {
      // Ignore close errors on corrupted demo ledger.
    }
    demoHandle = null;
    demoWriter = null;
    throw new HostCommandError("demo-corrupted", "演示账本文件已损坏或无法读取，不影响您的正式账本。");
  }
}

if (process.env.CHAOSLAND_DEMO_MODE === "1") {
  try {
    await ensureDemoWriter();
  } catch {
    // Corrupted demo ledger must never crash host startup or block live ledger.
  }
}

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
    db: { journalMode: String(pragma(liveDb, "journal_mode")), sqliteVersion },
    mcp: sessions.isAttached() ? "attached" : "detached",
  };
}

const socketPath = join(runtimeDir, "host.sock");
await startHostServer(
  socketPath,
  {
    health,
    "demo.activate": async (params): Promise<DemoActivateResult> => {
      validateEmptyParams(params);
      await ensureDemoWriter();
      return {
        mode: "demo",
        ready: true,
        message: "已进入演示模式（独立模拟账本，不影响您的正式数据）",
      };
    },
    "settings.update": (params) => {
      const validated = validateSettingsUpdateParams(params);
      if (validated.mode === "demo") {
        if (!demoWriter) throw new HostCommandError("demo-not-ready", "演示账本尚未激活");
        return demoWriter.updateSettings(validated);
      }
      return liveWriter.updateSettings(validated);
    },
    "sync.trigger": (params) => {
      const { mode } = validateModeOnlyParams(params);
      if (mode === "demo") {
        if (!demoWriter) throw new HostCommandError("demo-not-ready", "演示账本尚未激活");
        return demoWriter.triggerSync();
      }
      return liveWriter.triggerSync();
    },
  },
  {
    authToken: ipcAuthToken,
    publicCommands: new Set(["health"]),
  },
);

replyToMain({ type: "ready", socketPath });
