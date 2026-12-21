import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pragma } from "@chaosland/host/db";
import { HostCommandError } from "@chaosland/host/protocol";
import { startSocketServer } from "@chaosland/host/server";
import type { Currency } from "@chaosland/kernel";
import { openLedgerReader, warmupLedgerReader } from "@chaosland/ledger";
import { createChatReaderHandlers } from "./chat-service.js";
import { assertSafeDataLayout, ledgerLayout } from "./data-layout.js";
import type { LedgerMode, ReaderHealth } from "./desktop-protocol.js";
import { createReaderFeatureHandlers, type ReaderModeContext } from "./feature-handlers.js";
import { createPortfolioReaderService, type PortfolioReaderService } from "./portfolio-view.js";
import { validateModeOnlyParams, validatePortfolioLineageParams, validatePortfolioOverviewParams } from "./validation.js";

// Electron utilityProcess entry: `reader-entry <dataDir>`.
// Independent read-only query process using double-layer read-only handles (mode=ro + PRAGMA query_only=ON).
// Continues serving history, grouping, currency switching, and lineage even if chaosland-host crashes.

const dataDir = process.argv[2];
if (!dataDir) throw new Error("usage: reader-entry <dataDir>");
const ipcAuthToken = process.env.CHAOSLAND_IPC_TOKEN;
delete process.env.CHAOSLAND_IPC_TOKEN;
if (!ipcAuthToken) throw new Error("missing CHAOSLAND_IPC_TOKEN");

/**
 * The reader never creates folders or files: the host (the only writer) prepares the data folder and keeps the
 * ledger open in WAL mode (so its `-wal` / `-shm` companions already exist) before the reader is started. Here we only
 * check that the folders exist, are real folders (not links) and belong to the current user.
 */
function assertExistingPrivateDir(path: string): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("reader: data folder is not a plain folder");
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) throw new Error("reader: data folder belongs to another user");
}

/**
 * Opening a WAL-mode SQLite file when its `-wal` / `-shm` companions are absent causes SQLite to create them on disk,
 * even in `mode=ro`. The reader must never create database sidecars (P2-1): verify the database is a plain file and,
 * if its header specifies WAL mode (header bytes 18 or 19 === 2), verify both `-wal` and `-shm` already exist first.
 */
function assertReadOnlyDbReady(dbPath: string): void {
  const fd = openSync(dbPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink > 1) throw new Error("reader: ledger file is not a plain single-link file");
    const header = Buffer.alloc(20);
    const n = readSync(fd, header, 0, 20, 0);
    if (n === 20 && header.subarray(0, 16).toString("ascii") === "SQLite format 3\0") {
      const isWal = header[18] === 2 || header[19] === 2;
      if (isWal) {
        for (const suffix of ["-wal", "-shm"] as const) {
          const companion = `${dbPath}${suffix}`;
          if (!existsSync(companion)) {
            throw new Error(`reader: WAL companion missing (${suffix}); host must open ledger before reader`);
          }
          const cst = lstatSync(companion);
          if (cst.isSymbolicLink() || !cst.isFile() || cst.nlink > 1) {
            throw new Error(`reader: WAL companion (${suffix}) is not a plain file`);
          }
        }
      }
    }
  } finally {
    closeSync(fd);
  }
}

assertExistingPrivateDir(dataDir);
const runtimeDir = join(dataDir, "run");
assertExistingPrivateDir(runtimeDir);
assertSafeDataLayout(dataDir);

const liveLayout = ledgerLayout(dataDir, "live");
const demoLayout = ledgerLayout(dataDir, "demo");
const liveDbPath = liveLayout.dbPath;
const demoDbPath = demoLayout.dbPath;
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

assertReadOnlyDbReady(liveDbPath);
const liveReaderDb = openLedgerReader(liveDbPath);
warmupLedgerReader(liveReaderDb);
const sqliteVersion = String(liveReaderDb.prepare("SELECT sqlite_version() AS v").get()?.v);
const liveReader = createPortfolioReaderService(liveReaderDb, { ledgerMode: "live" });

let demoReaderDb: DatabaseSync | null = null;
let demoReader: PortfolioReaderService | null = null;

process.once("exit", () => {
  try {
    demoReaderDb?.close();
  } catch {
    // Ignore close errors during exit.
  }
});

// Strictly lazy-open demo ledger ONLY when demo mode is explicitly requested;
// never pre-open on boot and never let a corrupted demo-ledger.db crash the reader process.
function getReaderForMode(mode: LedgerMode): PortfolioReaderService {
  if (mode === "live") return liveReader;
  if (demoReader) return demoReader;
  if (!existsSync(demoDbPath)) {
    throw new HostCommandError("demo-not-ready", "演示账本尚未激活");
  }
  let openedDb: DatabaseSync | null = null;
  try {
    assertReadOnlyDbReady(demoDbPath);
    openedDb = openLedgerReader(demoDbPath);
    warmupLedgerReader(openedDb);
    demoReaderDb = openedDb;
    demoReader = createPortfolioReaderService(openedDb, { ledgerMode: "demo" });
    return demoReader;
  } catch {
    try {
      openedDb?.close();
    } catch {
      // Ignore close errors on corrupted file handle.
    }
    demoReaderDb = null;
    demoReader = null;
    throw new HostCommandError("demo-corrupted", "演示账本文件已损坏或无法读取，不影响您的正式账本。");
  }
}

/** Feature context per mode: the same read-only handle the portfolio views use (never a writable one). */
function featureContext(mode: LedgerMode): ReaderModeContext {
  const reader = getReaderForMode(mode);
  const db = mode === "live" ? liveReaderDb : demoReaderDb;
  if (!db) throw new HostCommandError("demo-not-ready", "演示账本尚未激活");
  return {
    mode,
    db,
    layout: mode === "live" ? liveLayout : demoLayout,
    timeZone,
    displayCurrency: () => reader.getSettings().displayCurrency as Currency,
  };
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
await startSocketServer(
  socketPath,
  {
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
    ...createReaderFeatureHandlers({ getContext: featureContext }),
    ...createChatReaderHandlers(dataDir),
  },
  {
    authToken: ipcAuthToken,
    publicCommands: new Set(["health"]),
    // The host prepared `run/`; the reader only checks it (never creates it or changes its permissions).
    verifyDirOnly: true,
  },
);

process.parentPort.postMessage({ type: "ready", socketPath });
