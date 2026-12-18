import electron = require("electron");

electron.contextBridge.exposeInMainWorld("chaosland", {
  health: () => electron.ipcRenderer.invoke("host:health"),
  getPortfolioOverview: (params?: Record<string, unknown>) => electron.ipcRenderer.invoke("host:portfolio-overview", params),
  getSyncHistory: () => electron.ipcRenderer.invoke("host:sync-history"),
  triggerSync: () => electron.ipcRenderer.invoke("host:sync-trigger"),
  getSettings: () => electron.ipcRenderer.invoke("host:settings-get"),
  updateSettings: (params: Record<string, unknown>) => electron.ipcRenderer.invoke("host:settings-update", params),
});
