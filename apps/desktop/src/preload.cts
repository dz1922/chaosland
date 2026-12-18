import electron = require("electron");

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
});
