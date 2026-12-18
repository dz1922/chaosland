import electron = require("electron");

// Fixed, explicit API surface. Each P7 method reaches exactly one main-process channel; the renderer never sees
// file paths (only opaque tokens) and never chooses which ledger a command runs on.
const reader = (cmd: string) => (params?: Record<string, unknown>) =>
  electron.ipcRenderer.invoke(`feature:reader:${cmd}`, params);
const host = (cmd: string) => (params?: Record<string, unknown>) => electron.ipcRenderer.invoke(`feature:host:${cmd}`, params);

electron.contextBridge.exposeInMainWorld("chaosland", {
  health: () => electron.ipcRenderer.invoke("host:health"),
  getPortfolioOverview: (params?: Record<string, unknown>) => electron.ipcRenderer.invoke("reader:portfolio-overview", params),
  getPortfolioLineage: (params: Record<string, unknown>) => electron.ipcRenderer.invoke("reader:portfolio-lineage", params),
  getSyncHistory: () => electron.ipcRenderer.invoke("reader:sync-history"),
  triggerSync: () => electron.ipcRenderer.invoke("host:sync-trigger"),
  getSettings: () => electron.ipcRenderer.invoke("reader:settings-get"),
  updateSettings: (params: Record<string, unknown>) => electron.ipcRenderer.invoke("host:settings-update", params),
  activateDemoMode: () => electron.ipcRenderer.invoke("host:demo-activate"),
  exitDemoMode: () => electron.ipcRenderer.invoke("host:demo-exit"),
  onNavigate: (callback: (target: { tab: string }) => void) => {
    electron.ipcRenderer.on("chaosland:navigate", (_event, target: { tab: string }) => {
      if (target && typeof target.tab === "string") callback({ tab: target.tab });
    });
  },
  notes: {
    list: reader("notes.list"),
    get: reader("notes.get"),
    history: reader("notes.history"),
    diff: reader("notes.diff"),
    health: host("notes.health"),
    save: host("notes.save"),
    restore: host("notes.restore"),
    archive: host("notes.archive"),
    suggest: host("notes.suggest"),
    proposals: host("notes.proposals"),
    acceptProposal: host("notes.proposal.accept"),
    rejectProposal: host("notes.proposal.reject"),
  },
  screenshot: {
    accounts: reader("screenshot.accounts"),
    create: host("screenshot.create"),
    view: host("screenshot.view"),
    addSample: host("screenshot.sample"),
    addFile: host("screenshot.file"),
    addManual: host("screenshot.manual"),
    confirmInstrument: host("screenshot.confirmInstrument"),
    confirmRow: host("screenshot.confirmRow"),
    acceptChecks: host("screenshot.acceptChecks"),
    edit: host("screenshot.edit"),
    previewCorrection: host("screenshot.previewCorrection"),
    applyCorrection: host("screenshot.applyCorrection"),
    discard: host("screenshot.discard"),
    commit: host("screenshot.commit"),
    pickFiles: () => electron.ipcRenderer.invoke("files:pick-screenshots"),
    registerDropped: (file: File) =>
      electron.ipcRenderer.invoke("files:register-dropped", electron.webUtils.getPathForFile(file)),
  },
  advisor: {
    providers: reader("advisor.providers"),
    candidates: reader("advisor.candidates"),
    lynch: reader("advisor.lynch"),
    ask: reader("advisor.ask"),
    reports: reader("advisor.reports"),
    report: reader("advisor.report"),
    tasks: reader("advisor.tasks"),
    saveLynch: host("advisor.saveLynch"),
    addTask: host("advisor.tasks.add"),
    toggleTask: host("advisor.tasks.toggle"),
    deleteTask: host("advisor.tasks.delete"),
    runTask: host("advisor.tasks.run"),
  },
  sources: {
    list: reader("sources.list"),
    add: host("sources.add"),
    test: host("sources.test"),
    remove: host("sources.remove"),
  },
});
