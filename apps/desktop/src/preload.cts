import electron = require("electron");

electron.contextBridge.exposeInMainWorld("chaosland", {
  health: () => electron.ipcRenderer.invoke("host:health"),
});
