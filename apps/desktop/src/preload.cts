import electron = require("electron");

// Fixed, explicit API surface. Each P7 method reaches exactly one main-process channel; the renderer never sees
// file locations (only opaque tokens) and never chooses which ledger a command runs on.
//
// Ledger-mode guard (P1-1): every write carries `{ expectedMode, modeEpoch }`. The page may pass the pair it
// captured when it rendered the item being acted on; otherwise the pair the page currently holds is attached here.
// While a switch between the 正式 and 演示 ledgers is running, writes are refused right away.

const MODE_SWITCHED_MESSAGE = "账本模式刚刚切换，请刷新后再操作";
const MAX_DROPPED_IMAGE_BYTES = 20 * 1024 * 1024;

type ChatStatus = { attemptId: string; stage: string; modeEpoch: number; label?: string; draft?: string };
type UpdateProgressEvent = {
  stage: string;
  transferredBytes: number;
  totalBytes: number;
  percent: number | null;
  bytesPerSecond: number | null;
  etaSeconds: number | null;
};
type ModeState = { mode: "live" | "demo"; modeEpoch: number };

let modeState: ModeState | null = null;
let switching = false;

function applyModeResult(result: unknown): void {
  if (typeof result !== "object" || result === null) return;
  const r = result as { mode?: unknown; modeEpoch?: unknown };
  if ((r.mode === "live" || r.mode === "demo") && typeof r.modeEpoch === "number") {
    modeState = { mode: r.mode, modeEpoch: r.modeEpoch };
  }
}

async function currentModeState(): Promise<ModeState> {
  if (!modeState) applyModeResult(await electron.ipcRenderer.invoke("app:mode-state"));
  if (!modeState) throw new Error(MODE_SWITCHED_MESSAGE);
  return modeState;
}

async function guarded(channel: string, params?: Record<string, unknown>): Promise<unknown> {
  if (switching) throw new Error(MODE_SWITCHED_MESSAGE);
  const current = await currentModeState();
  const base = params ?? {};
  const expectedMode = base.expectedMode === "live" || base.expectedMode === "demo" ? base.expectedMode : current.mode;
  const modeEpoch = typeof base.modeEpoch === "number" ? base.modeEpoch : current.modeEpoch;
  if (expectedMode !== current.mode || modeEpoch !== current.modeEpoch) throw new Error(MODE_SWITCHED_MESSAGE);
  return electron.ipcRenderer.invoke(channel, { ...base, expectedMode, modeEpoch });
}

async function switchMode(channel: string): Promise<unknown> {
  switching = true;
  modeState = null;
  try {
    const result = await electron.ipcRenderer.invoke(channel);
    applyModeResult(result);
    return result;
  } finally {
    switching = false;
  }
}

const reader = (cmd: string) => (params?: Record<string, unknown>) =>
  electron.ipcRenderer.invoke(`feature:reader:${cmd}`, params);
const host = (cmd: string) => (params?: Record<string, unknown>) => guarded(`feature:host:${cmd}`, params);

electron.contextBridge.exposeInMainWorld("chaosland", {
  health: () => electron.ipcRenderer.invoke("host:health"),
  macTitleBar: process.platform === "darwin",
  getModeState: async () => {
    const result = await electron.ipcRenderer.invoke("app:mode-state");
    applyModeResult(result);
    return result;
  },
  getPortfolioOverview: (params?: Record<string, unknown>) => electron.ipcRenderer.invoke("reader:portfolio-overview", params),
  getPortfolioLineage: (params: Record<string, unknown>) => electron.ipcRenderer.invoke("reader:portfolio-lineage", params),
  getSyncHistory: () => electron.ipcRenderer.invoke("reader:sync-history"),
  triggerSync: (params?: Record<string, unknown>) => guarded("host:sync-trigger", params),
  getSettings: () => electron.ipcRenderer.invoke("reader:settings-get"),
  updateSettings: (params: Record<string, unknown>) => guarded("host:settings-update", params),
  activateDemoMode: () => switchMode("host:demo-activate"),
  exitDemoMode: () => switchMode("host:demo-exit"),
  onNavigate: (callback: (target: { tab: string }) => void) => {
    electron.ipcRenderer.on("chaosland:navigate", (_event, target: { tab: string }) => {
      if (target && typeof target.tab === "string") callback({ tab: target.tab });
    });
  },
  chat: {
    list: reader("chat.list"),
    get: reader("chat.get"),
    create: host("chat.create"),
    append: host("chat.append"),
    updateAction: host("chat.updateAction"),
    delete: host("chat.delete"),
    // What is happening while a question is being answered. Only shown, never saved; the answer itself comes back as
    // the result of the request.
    onStatus: (callback: (status: ChatStatus) => void) => {
      electron.ipcRenderer.on("chaosland:chat-status", (_event, status: ChatStatus) => {
        if (typeof status?.attemptId !== "string" || typeof status.stage !== "string" || typeof status.modeEpoch !== "number")
          return;
        callback({
          attemptId: status.attemptId,
          stage: status.stage,
          modeEpoch: status.modeEpoch,
          ...(typeof status.label === "string" ? { label: status.label } : {}),
          ...(typeof status.draft === "string" ? { draft: status.draft } : {}),
        });
      });
    },
  },
  notes: {
    list: reader("notes.list"),
    changes: reader("notes.changes"),
    get: reader("notes.get"),
    ref: reader("notes.ref"),
    history: reader("notes.history"),
    diff: reader("notes.diff"),
    health: host("notes.health"),
    save: host("notes.save"),
    restore: host("notes.restore"),
    archive: host("notes.archive"),
    unarchive: host("notes.unarchive"),
    suggest: host("notes.suggest"),
    converse: host("notes.converse"),
    applyDraft: host("notes.applyDraft"),
    proposals: host("notes.proposals"),
    acceptProposal: host("notes.proposal.accept"),
    rejectProposal: host("notes.proposal.reject"),
  },
  screenshot: {
    accounts: reader("screenshot.accounts"),
    create: host("screenshot.create"),
    setAccount: host("screenshot.setAccount"),
    addText: host("screenshot.text"),
    view: host("screenshot.view"),
    addSample: host("screenshot.sample"),
    addFile: host("screenshot.file"),
    reanalyzeImage: host("screenshot.reanalyze"),
    addManual: host("screenshot.manual"),
    imagePreview: host("screenshot.imagePreview"),
    finishImage: host("screenshot.finishImage"),
    removeImage: host("screenshot.removeImage"),
    confirmInstrument: host("screenshot.confirmInstrument"),
    confirmRow: host("screenshot.confirmRow"),
    acceptChecks: host("screenshot.acceptChecks"),
    edit: host("screenshot.edit"),
    previewCorrection: host("screenshot.previewCorrection"),
    applyCorrection: host("screenshot.applyCorrection"),
    discard: host("screenshot.discard"),
    commit: host("screenshot.commit"),
    // Both are bound to the ledger the page showed (`{ expectedMode, modeEpoch }`), like every other write.
    pickFiles: (params?: Record<string, unknown>) => guarded("files:pick-screenshots", params),
    // Only the picture's bytes are handed over (read by the page from the dropped picture); never a file location.
    dropImage: (payload: { name?: unknown; bytes?: unknown; expectedMode?: unknown; modeEpoch?: unknown }) => {
      const bytes = payload?.bytes;
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_DROPPED_IMAGE_BYTES) {
        return Promise.reject(new Error("只能导入 PNG 或 JPG 格式的截图（单张不超过 20MB）。"));
      }
      const name = typeof payload.name === "string" ? payload.name.slice(0, 120) : "";
      return guarded("files:drop-screenshot", {
        name,
        bytes,
        ...(payload.expectedMode !== undefined ? { expectedMode: payload.expectedMode } : {}),
        ...(payload.modeEpoch !== undefined ? { modeEpoch: payload.modeEpoch } : {}),
      });
    },
  },
  advisor: {
    providers: host("advisor.providers"),
    candidates: reader("advisor.candidates"),
    masters: reader("advisor.masters"),
    lynch: reader("advisor.lynch"),
    evaluateMaster: host("advisor.evaluateMaster"),
    ask: host("advisor.ask"),
    reports: reader("advisor.reports"),
    report: reader("advisor.report"),
    latestScheduledReport: reader("advisor.latestScheduledReport"),
    tasks: reader("advisor.tasks"),
    saveLynch: host("advisor.saveLynch"),
    saveMaster: host("advisor.saveMaster"),
    addTask: host("advisor.tasks.add"),
    toggleTask: host("advisor.tasks.toggle"),
    deleteTask: host("advisor.tasks.delete"),
    runTask: host("advisor.tasks.run"),
  },
  // Device settings of this Mac (not ledger data). Arguments are passed through exactly as given (never coerced):
  // main accepts only the documented plain true / false values and refuses anything else, including extra arguments.
  system: {
    getStatus: (...args: unknown[]) => electron.ipcRenderer.invoke("system:get-status", ...args),
    setLoginItem: (...args: unknown[]) => electron.ipcRenderer.invoke("system:set-login-item", ...args),
    setHideDockOnClose: (...args: unknown[]) => electron.ipcRenderer.invoke("system:set-hide-dock", ...args),
    setOnboardingDismissed: (...args: unknown[]) => electron.ipcRenderer.invoke("system:set-onboarding-dismissed", ...args),
  },
  // Network proxy settings (Telegram-style HTTP / SOCKS5 / system / direct).
  proxy: {
    get: (...args: unknown[]) => electron.ipcRenderer.invoke("proxy:get", ...args),
    save: (...args: unknown[]) => electron.ipcRenderer.invoke("proxy:save", ...args),
    test: (...args: unknown[]) => electron.ipcRenderer.invoke("proxy:test", ...args),
  },
  // The user's own assistants (local logged-in & Keychain-backed online services). Plaintext keys are never returned.
  aiProviders: {
    get: (...args: unknown[]) => electron.ipcRenderer.invoke("ai-providers:get", ...args),
    save: (...args: unknown[]) => electron.ipcRenderer.invoke("ai-providers:save", ...args),
    probe: (...args: unknown[]) => electron.ipcRenderer.invoke("ai-providers:probe", ...args),
    saveKey: (...args: unknown[]) => electron.ipcRenderer.invoke("ai-providers:save-key", ...args),
    testApiProvider: (...args: unknown[]) => electron.ipcRenderer.invoke("ai-providers:test-api", ...args),
  },
  // Version and update. No argument is accepted (and none is added here): main refuses anything passed.
  update: {
    getState: (...args: unknown[]) => electron.ipcRenderer.invoke("update:get-state", ...args),
    check: (...args: unknown[]) => electron.ipcRenderer.invoke("update:check", ...args),
    installFeed: (...args: unknown[]) => electron.ipcRenderer.invoke("update:install-feed", ...args),
    pickAndInstall: (...args: unknown[]) => electron.ipcRenderer.invoke("update:pick-and-install", ...args),
    onProgress: (callback: (progress: UpdateProgressEvent | null) => void) => {
      electron.ipcRenderer.on("chaosland:update-progress", (_event, progress: UpdateProgressEvent | null) => {
        if (progress === null) {
          callback(null);
          return;
        }
        if (
          typeof progress !== "object" ||
          typeof progress.stage !== "string" ||
          typeof progress.transferredBytes !== "number" ||
          typeof progress.totalBytes !== "number"
        ) {
          return;
        }
        callback({
          stage: progress.stage,
          transferredBytes: progress.transferredBytes,
          totalBytes: progress.totalBytes,
          percent: typeof progress.percent === "number" ? progress.percent : null,
          bytesPerSecond: typeof progress.bytesPerSecond === "number" ? progress.bytesPerSecond : null,
          etaSeconds: typeof progress.etaSeconds === "number" ? progress.etaSeconds : null,
        });
      });
    },
  },
  sources: {
    list: reader("sources.list"),
    add: host("sources.add"),
    futuAuthStart: host("sources.futuAuthStart"),
    futuAuthComplete: host("sources.futuAuthComplete"),
    futuAuthCancel: host("sources.futuAuthCancel"),
    test: host("sources.test"),
    remove: host("sources.remove"),
  },
});
