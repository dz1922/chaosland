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

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

process.parentPort.on("message", ({ data, ports }: { data: { type: string }; ports: MessagePortMain[] }) => {
  const [port] = ports;
  if (data.type !== "host.attach" || !port) return;
  port.on("message", ({ data: message }: { data: HostToMcp }) => {
    try {
      if (!message || typeof message !== "object") return;
      if (message.type === "session.add") {
        if (
          typeof message.sessionId !== "string" ||
          message.sessionId.length === 0 ||
          typeof message.token !== "string" ||
          message.token.length === 0
        ) {
          port.postMessage({
            type: "session.add_failed",
            sessionId: typeof message.sessionId === "string" ? message.sessionId : "",
            message: "invalid sessionId or token",
          } satisfies McpToHost);
          return;
        }
        if (message.ttlMs !== undefined && !isPositiveSafeInteger(message.ttlMs)) {
          port.postMessage({
            type: "session.add_failed",
            sessionId: message.sessionId,
            message: "session ttlMs must be a positive finite integer",
          } satisfies McpToHost);
          return;
        }
        const expiresAt = server.addSession(message.sessionId, message.token, message.ttlMs);
        port.postMessage({ type: "session.added", sessionId: message.sessionId, expiresAt } satisfies McpToHost);
      } else if (message.type === "session.remove") {
        if (typeof message.sessionId !== "string" || message.sessionId.length === 0) return;
        server.removeSession(message.sessionId);
        port.postMessage({ type: "session.removed", sessionId: message.sessionId } satisfies McpToHost);
      }
    } catch (error) {
      if (message && typeof message === "object" && message.type === "session.add" && typeof message.sessionId === "string") {
        port.postMessage({
          type: "session.add_failed",
          sessionId: message.sessionId,
          message: error instanceof Error ? error.message : String(error),
        } satisfies McpToHost);
      }
    }
  });
  port.start();
});

process.parentPort.postMessage({ type: "ready", url: server.url });
