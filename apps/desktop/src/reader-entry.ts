import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pragma } from "@chaosland/host/db";
import { HostCommandError } from "@chaosland/host/protocol";
import { ensurePrivateDir, startSocketServer } from "@chaosland/host/server";
import { openLedgerReader, warmupLedgerReader } from "@chaosland/ledger";
import type { LedgerMode, ReaderHealth } from "./desktop-protocol.js";
import { createPortfolioReaderService, type PortfolioReaderService } from "./portfolio-view.js";
import { validateModeOnlyParams, validatePortfolioLineageParams, validatePortfolioOverviewParams } from "./validation.js";

// Electron utilityProcess entry: `reader-entry <dataDir>`.
// Independent read-only query process using double-layer read-only handles (mode=ro + PRAGMA query_only=ON).
// Continues serving history, grouping, currency switching, and lineage even if chaosland-host crashes.

const dataDir = process.argv[2];
if (!dataDir) throw new Error("usage: reader-entry <dataDir>");
ensurePrivateDir(dataDir);

const runtimeDir = join(dataDir, "run");
ensurePrivateDir(runtimeDir);

const liveDbPath = join(dataDir, "chaosland.db");
const demoDbPath = join(dataDir, "demo-ledger.db");

const liveReaderDb = openLedgerReader(liveDbPath);
warmupLedgerReader(liveReaderDb);
const sqliteVersion = String(liveReaderDb.prepare("SELECT sqlite_version() AS v").get()?.v);
const liveReader = createPortfolioReaderService(liveReaderDb, { ledgerMode: "live" });

let demoReaderDb: DatabaseSync | null = null;
let demoReader: PortfolioReaderService | null = null;

function getReaderForMode(mode: LedgerMode): PortfolioReaderService {
  if (mode === "live") return liveReader;
  if (demoReader) return demoReader;
  if (!existsSync(demoDbPath)) {
    throw new HostCommandError("demo-not-ready", "演示账本尚未激活");
  }
  demoReaderDb = openLedgerReader(demoDbPath);
  warmupLedgerReader(demoReaderDb);
  demoReader = createPortfolioReaderService(demoReaderDb, { ledgerMode: "demo" });
  return demoReader;
}

if (existsSync(demoDbPath)) {
  getReaderForMode("demo");
}

function health(): ReaderHealth {
  return {
    status: "ok",
    pid: process.pid,
    role: "reader",
    readOnly: true,
    db: { journalMode: String(pragma(liveReaderDb, "journal_mode")), sqliteVersion },
  };
}

const socketPath = join(runtimeDir, "reader.sock");
await startSocketServer(socketPath, {
  health,
  "portfolio.overview": (params) => {
    const validated = validatePortfolioOverviewParams(params);
    return getReaderForMode(validated.mode ?? "live").getPortfolioOverview(validated);
  },
  "portfolio.lineage": (params) => {
    const validated = validatePortfolioLineageParams(params);
    return getReaderForMode(validated.mode ?? "live").getPortfolioLineage(validated);
  },
  "sync.history": (params) => {
    const { mode } = validateModeOnlyParams(params);
    return getReaderForMode(mode).getSyncHistory();
  },
  "settings.get": (params) => {
    const { mode } = validateModeOnlyParams(params);
    return getReaderForMode(mode).getSettings();
  },
});

process.parentPort.postMessage({ type: "ready", socketPath });
