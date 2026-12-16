import { openReader, pragma } from "@chaosland/host/db";
import type { HostToMcp, McpToHost } from "@chaosland/host/mcp-link";
import type { MessagePortMain } from "electron";
import { startMcpServer } from "./server.js";

// Electron utilityProcess entry: `mcp <ledgerPath>`. Reads the ledger, never writes it.

const ledgerPath = process.argv[2];
if (!ledgerPath) throw new Error("usage: mcp <ledgerPath>");

const db = openReader(ledgerPath);
const server = await startMcpServer(() => ({
  queryOnly: pragma(db, "query_only") === 1,
  schemaObjects: db.prepare("SELECT count(*) AS n FROM sqlite_schema").get()?.n,
}));

process.parentPort.on("message", ({ data, ports }: { data: { type: string }; ports: MessagePortMain[] }) => {
  const [port] = ports;
  if (data.type !== "host.attach" || !port) return;
  port.on("message", ({ data: message }: { data: HostToMcp }) => {
    if (message.type === "session.add") {
      const expiresAt = server.addSession(message.sessionId, message.token, message.ttlMs);
      port.postMessage({ type: "session.added", sessionId: message.sessionId, expiresAt } satisfies McpToHost);
    } else if (message.type === "session.remove") {
      server.removeSession(message.sessionId);
      port.postMessage({ type: "session.removed", sessionId: message.sessionId } satisfies McpToHost);
    }
  });
  port.start();
});

process.parentPort.postMessage({ type: "ready", url: server.url });
