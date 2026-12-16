const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("ui", {
  onChunk: (fn) => ipcRenderer.on("chunk", (_e, t) => fn(t)),
  onStatus: (fn) => ipcRenderer.on("status", (_e, t) => fn(t)),
});
new PerformanceObserver((list) => {
  for (const e of list.getEntries()) {
    if (e.name === "first-paint") ipcRenderer.send("ui:first-paint", performance.timeOrigin + e.startTime);
  }
}).observe({ type: "paint", buffered: true });
