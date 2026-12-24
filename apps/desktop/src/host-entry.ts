import { join } from "node:path";
import { pragma } from "@chaosland/host/db";
import { createSessionCoordinator, type HostToMain, type MainToHost, type McpToHost } from "@chaosland/host/mcp-link";
import { type Health, HostCommandError } from "@chaosland/host/protocol";
import { ensurePrivateDir, startHostServer } from "@chaosland/host/server";
import type { Currency } from "@chaosland/kernel";
import { type OpenedLedgerWriter, openLedgerReader, openLedgerWriter } from "@chaosland/ledger";
import type { MessagePortMain } from "electron";
import { detectProviders } from "./advisor-engine.js";
import { AdvisorHostService } from "./advisor-service.js";
import { AssistantBridge } from "./ai-bridge.js";
import {
  AI_PROVIDER_IDS,
  API_PROVIDER_IDS,
  chosenProgramPaths,
  createAiProvidersConfigReader,
  isApiProviderReady,
} from "./ai-providers-config.js";
import { createChatHostHandlers } from "./chat-service.js";
import { CognitionHostService } from "./cognition-service.js";
import { ConnectorHostService, createRealProbeFactory, createSecretStoreForMode, demoProbeFactory } from "./connector-service.js";
import { assertSafeDataLayout, ledgerLayout } from "./data-layout.js";
import { seedDemoContent, seedDemoLedgerFeatures } from "./demo-features.js";
import type { DemoActivateResult, LedgerMode } from "./desktop-protocol.js";
import { createHostFeatureHandlers, type HostModeServices } from "./feature-handlers.js";
import { MAX_HOST_REQUEST_BYTES } from "./feature-protocol.js";
import { createAiSecretStore, createHttpLlmInvoker, readAllApiKeyMeta } from "./http-llm-client.js";
import { closeLedgersCleanly } from "./ledger-shutdown.js";
import { createLiveSyncGate, runWakeCheck } from "./live-sync-gate.js";
import { createProxySecretStore, NetworkProxyService } from "./network-proxy.js";
import {
  createPortfolioWriterService,
  ensureDemoLedgerSeeded,
  type PortfolioWriterService,
  readEffectiveSnapshotTime,
} from "./portfolio-view.js";
import { ScreenshotHostService } from "./screenshot-service.js";
import type { WakeResult } from "./system-service.js";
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

// Refuse links inside the data folder and any live/demo overlap before anything is opened.
assertSafeDataLayout(dataDir);

const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const isSmoke = process.env.CHAOSLAND_SMOKE_TEST === "1";
const liveProxyFetch = !isSmoke
  ? new NetworkProxyService({ dataDir, secretStore: createProxySecretStore(process.env) }).createFetch()
  : undefined;

/** Which assistants may be used (saved by main); read again whenever the file changed, so a change counts at once. */
const readAiSettings = createAiProvidersConfigReader(dataDir);
/** Keychain-backed store exclusively for online model service keys (never written to ai-providers.json or SQLite). */
const aiSecretStore = createAiSecretStore(process.env);

// Blocker 1: NEVER seed demo data or overwrite settings in the real ledger `chaosland.db`.
const liveLayout = ledgerLayout(dataDir, "live");
const demoLayout = ledgerLayout(dataDir, "demo");
const liveHandle = await openLedgerWriter(liveLayout.dbPath);
const liveDb = liveHandle.db;
const sqliteVersion = String(liveDb.prepare("SELECT sqlite_version() AS v").get()?.v);
// Touch schema table once on the writer so WAL companions (`-wal` / `-shm`) exist before the read-only reader opens.
liveDb.prepare("SELECT COUNT(*) FROM sqlite_master").get();

function displayCurrencyOf(db: OpenedLedgerWriter["db"]): () => Currency {
  return () => {
    try {
      const row = db.prepare("SELECT value FROM setting WHERE key = 'ui.display_currency'").get() as
        | { value: string }
        | undefined;
      return (row?.value && /^[A-Z]{3}$/.test(row.value) ? row.value : "USD") as Currency;
    } catch {
      return "USD" as Currency;
    }
  };
}

function buildServices(mode: LedgerMode, handle: OpenedLedgerWriter): HostModeServices {
  const layout = mode === "demo" ? demoLayout : liveLayout;
  const ledger = { db: handle.db, repo: handle.repo };
  const cognition = new CognitionHostService({ mode, ledger, notesDir: layout.notesDir, timeZone });
  cognition.startupCheck();
  // The locked local assistant only ever reads the formal ledger; the demo ledger always uses the offline rules.
  const assistant =
    mode === "live" && !isSmoke
      ? new AssistantBridge({
          mode,
          ledgerPath: layout.dbPath,
          workDir: assistantWorkDir(),
          timeZone,
          displayCurrency: displayCurrencyOf(handle.db),
          sourceEnv: process.env,
          getConfig: () => readAiSettings().config,
          httpInvoker: createHttpLlmInvoker({
            secretStore: aiSecretStore,
            ...(liveProxyFetch ? { fetchImpl: liveProxyFetch } : {}),
          }),
        })
      : null;
  return {
    mode,
    cognition,
    // No automatic picture reader is bundled in v1: pictures are kept as evidence and transcribed by the user.
    screenshot: new ScreenshotHostService({ mode, db: handle.db, repo: handle.repo, screenshotsDir: layout.screenshotsDir }),
    advisor: new AdvisorHostService({
      mode,
      db: handle.db,
      openReadOnly: () => openLedgerReader(layout.dbPath),
      reportsDir: layout.reportsDir,
      tasksFile: layout.tasksFile,
      taskRunsFile: layout.taskRunsFile,
      timeZone,
      displayCurrency: displayCurrencyOf(handle.db),
      ...(assistant
        ? {
            aiPortfolioNarrative: async (input) => {
              const settings = readAiSettings();
              if (settings.damaged) return null;
              const config = settings.config;
              const disabled = AI_PROVIDER_IDS.filter((id) => !config.providers[id].enabled);
              const [detections, keyMeta] = await Promise.all([
                detectProviders({
                  stub: isSmoke,
                  disabled,
                  programPaths: chosenProgramPaths(config),
                }),
                readAllApiKeyMeta(aiSecretStore),
              ]);
              const localReady = detections.filter((d) => d.statusCode === "logged_in").map((d) => d.provider);
              const onlineReady = API_PROVIDER_IDS.filter((id) => isApiProviderReady(id, config.apiProviders[id], keyMeta[id].hasKey));
              if (!assistant.available([...localReady, ...onlineReady])) return null;
              return assistant.reviewPortfolio(input);
            },
          }
        : {}),
    }),
    connectors: new ConnectorHostService({
      mode,
      connectorsFile: layout.connectorsFile,
      ledgerDb: handle.db,
      secretStore: createSecretStoreForMode(mode, process.env),
      probeFactory: mode === "demo" ? demoProbeFactory : createRealProbeFactory(liveProxyFetch),
      ...(mode === "live" && liveProxyFetch ? { fetchImpl: liveProxyFetch } : {}),
      timeZone,
    }),
    assistant,
  };
}

/** Empty private working folder for the assistant (it has no file tools; this only satisfies the session setup). */
function assistantWorkDir(): string {
  const dir = join(runtimeDir, "assistant");
  ensurePrivateDir(dir);
  return dir;
}

const liveServices = buildServices("live", liveHandle);

function makeLiveWriter(): PortfolioWriterService {
  const executor = liveServices.connectors.syncExecutor(liveHandle.repo);
  return createPortfolioWriterService(liveDb, { ledgerMode: "live", ...(executor ? { syncExecutor: executor } : {}) });
}

let liveWriter = makeLiveWriter();
let liveWriterStale = false;

/**
 * Every formal sync goes through this gate: a wake during a manual sync is remembered and caught up right after
 * it; a manual sync during a wake catch-up is refused at once (never queued, so no sync starts after the caller left).
 */
const liveGate = createLiveSyncGate({
  beforeManual: () => {
    if (liveWriterStale) refreshLiveWriter();
  },
  manualSync: () => liveWriter.triggerSync(),
  catchUp: () =>
    liveServices.connectors.reconcileMissedSnapshot({
      db: liveDb,
      repo: liveHandle.repo,
      snapshotTime: readEffectiveSnapshotTime(liveDb, timeZone),
      timeZone,
    }),
  activeRunId: () => liveWriter.getActiveRunId(),
});

/** Rebuilds the live writer after the source list changed, but never while a sync is running. */
function refreshLiveWriter(): void {
  if (liveGate.inFlight > 0 || liveWriter.getActiveRunId() !== null) {
    liveWriterStale = true;
    return;
  }
  liveWriter = makeLiveWriter();
  liveWriterStale = false;
}

let demoHandle: OpenedLedgerWriter | null = null;
let demoWriter: PortfolioWriterService | null = null;
let demoServices: HostModeServices | null = null;

process.once("exit", () => {
  try {
    demoHandle?.db.close();
  } catch {
    // Ignore close errors during exit.
  }
});

// Normal quit (including the quit right before an in-app update) ends this process with SIGTERM, after main has
// already stopped (and waited for) the read-only processes. Here: stop accepting requests, then for every open ledger
// fold the write-ahead log back with a checked `PRAGMA wal_checkpoint(TRUNCATE)` (a still-busy result is retried for
// up to 500 ms) and close it — each ledger on its own, a failed checkpoint never skips the close — so the next start
// (possibly a new version) opens complete files. Failures are reported as fixed lines; the log itself stays valid and
// is replayed on the next open.
let hostServer: { close(): unknown } | null = null;
process.once("SIGTERM", () => {
  try {
    hostServer?.close();
  } catch {
    // already closed
  }
  closeLedgersCleanly([demoHandle?.db, liveDb], { maxWaitMs: 500 });
  demoHandle = null;
  process.exit(0);
});

async function ensureDemoWriter(): Promise<PortfolioWriterService> {
  if (demoWriter) return demoWriter;
  const demoDbPath = demoLayout.dbPath;
  let opened: OpenedLedgerWriter | null = null;
  // Checked again right before opening: the demo files must never be links to (or the same file as) live data.
  try {
    assertSafeDataLayout(dataDir);
  } catch {
    throw new HostCommandError("demo-corrupted", "演示数据和正式数据的文件位置有冲突，为保护正式账本已停止打开演示账本。");
  }
  try {
    opened = await openLedgerWriter(demoDbPath);
    ensureDemoLedgerSeeded(opened.db);
    seedDemoLedgerFeatures(opened.db, opened.repo);
    const services = buildServices("demo", opened);
    seedDemoContent({
      db: opened.db,
      cognition: services.cognition,
      advisor: services.advisor,
      connectorsFile: demoLayout.connectorsFile,
      now: () => new Date(),
    });
    demoHandle = opened;
    demoServices = services;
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
    demoServices = null;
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

let aiProvidersState: ((params: unknown) => Promise<unknown>) | null = null;
let aiProvidersSaveKey: ((params: unknown) => Promise<unknown>) | null = null;
let aiProvidersTestApi: ((params: unknown) => Promise<unknown>) | null = null;
let cancelAskingForMode: ((mode: LedgerMode) => void) | null = null;

process.parentPort.on(
  "message",
  ({ data, ports }: { data: MainToHost | { type: "chat.cancel"; mode?: unknown }; ports: MessagePortMain[] }) => {
    if (data.type === "chat.cancel") {
      if (data.mode === "live" || data.mode === "demo") cancelAskingForMode?.(data.mode);
      return;
    }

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
  },
);

function health(): Health {
  return {
    status: "ok",
    pid: process.pid,
    db: { journalMode: String(pragma(liveDb, "journal_mode")), sqliteVersion },
    mcp: sessions.isAttached() ? "attached" : "detached",
  };
}

async function triggerSync(mode: LedgerMode) {
  if (mode === "demo") {
    if (!demoWriter) throw new HostCommandError("demo-not-ready", "演示账本尚未激活");
    return demoWriter.triggerSync();
  }
  // Never two syncs of the formal ledger at once: refused with `busy` while a wake catch-up runs.
  return liveGate.manual();
}

const featureHandlers = createHostFeatureHandlers({
  getServices: async (mode) => {
    if (mode === "live") return liveServices;
    if (!demoServices) throw new HostCommandError("demo-not-ready", "演示账本尚未激活");
    return demoServices;
  },
  onSourcesChanged: (mode) => {
    if (mode === "live") refreshLiveWriter();
  },
  stubProviders: isSmoke,
  getAiConfig: readAiSettings,
  aiSecretStore,
  ...(liveProxyFetch ? { aiFetchImpl: liveProxyFetch } : {}),
  timeZone,
  onChatProgress: (message) => process.parentPort.postMessage(message),
  onRegisterCancelAsking: (fn) => {
    cancelAskingForMode = fn;
  },
  onRegisterAiState: (fn) => {
    aiProvidersState = fn;
  },
  onRegisterAiSaveKey: (fn) => {
    aiProvidersSaveKey = fn;
  },
  onRegisterAiTestApi: (fn) => {
    aiProvidersTestApi = fn;
  },
});
const chatHandlers = createChatHostHandlers(dataDir, async (command, params, context) => {
  if (command === "sync.trigger") return triggerSync(validateModeOnlyParams(params).mode);
  const handler = featureHandlers[command];
  if (!handler) throw new HostCommandError("failed", "找不到这项操作");
  return handler(params, context);
});

/**
 * Internal command sent by main (with the launch password) after the Mac wakes or is unlocked: runs any scheduled
 * analysis that is due (each planned run at most once, keeping its planned time), and catches up the formal daily
 * snapshot only when it was really missed. "Missed" is decided by the ledger's durable per-day slot records (so a
 * restart never re-runs a finished day and a partly successful day retries only its failed sources), never by
 * memory. Skipped when no source is set up or a catch-up already runs; during a manual sync it is deferred and runs
 * once right after it. The gate decision is taken before any analysis task is awaited (see `runWakeCheck`), so a
 * slow analysis never makes the wake miss the end of a manual sync. Never runs during automated smoke runs.
 */
function handleWake(): Promise<WakeResult> {
  if (isSmoke) return Promise.resolve({ advisorRuns: 0, catchUp: "skipped", reason: "smoke", statusLabel: null, summary: null });
  return runWakeCheck({
    gate: liveGate,
    hasSources: () => liveServices.connectors.syncableSources().length > 0,
    runAdvisors: async () => {
      let runs = await liveServices.advisor.runDueTasks().catch(() => 0);
      if (demoServices) runs += await demoServices.advisor.runDueTasks().catch(() => 0);
      return runs;
    },
  });
}

const socketPath = join(runtimeDir, "host.sock");
hostServer = await startHostServer(
  socketPath,
  {
    health,
    "demo.activate": async (params): Promise<DemoActivateResult> => {
      validateEmptyParams(params);
      await ensureDemoWriter();
      return {
        mode: "demo",
        ready: true,
        message: "已进入演示模式",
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
    ...featureHandlers,
    ...chatHandlers,
    "sync.trigger": (params) => triggerSync(validateModeOnlyParams(params).mode),
    // Internal, for main's 「AI 服务」 settings: what is installed, signed in and switched on.
    "aiProviders.state": (params) => {
      if (!aiProvidersState) throw new HostCommandError("failed", "找不到这项操作");
      return aiProvidersState(params);
    },
    "aiProviders.saveKey": (params) => {
      if (!aiProvidersSaveKey) throw new HostCommandError("failed", "找不到这项操作");
      return aiProvidersSaveKey(params);
    },
    "aiProviders.testApi": (params) => {
      if (!aiProvidersTestApi) throw new HostCommandError("failed", "找不到这项操作");
      return aiProvidersTestApi(params);
    },
    "system.wake": (params) => {
      validateEmptyParams(params);
      return handleWake();
    },
  },
  {
    authToken: ipcAuthToken,
    publicCommands: new Set(["health"]),
    // Dropped pictures arrive as bytes (≤ 20 MB, checked by main and again by the handler).
    maxFrameBytes: MAX_HOST_REQUEST_BYTES,
  },
);

// 定时分析任务: check once a minute (never during automated smoke runs).
if (!isSmoke) {
  const timer = setInterval(() => {
    void liveServices.advisor.runDueTasks().catch(() => 0);
    if (demoServices) void demoServices.advisor.runDueTasks().catch(() => 0);
  }, 60_000);
  timer.unref();
}

replyToMain({ type: "ready", socketPath });
