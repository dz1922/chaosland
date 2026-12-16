const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("chaosland", Object.freeze({
  getHoldings: () => ipcRenderer.invoke("chaosland:getHoldings"),
}));
