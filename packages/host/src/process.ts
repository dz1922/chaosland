import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { MessagePortMain } from "electron";
import { openWriter, pragma } from "./db.js";
import type { HostToMcp, McpToHost } from "./mcp-link.js";
import type { Health, McpSession } from "./protocol.js";
import { startHostServer } from "./server.js";

// Electron utilityProcess entry: `host <dataDir>`. The only process that writes the ledger.

type ParentMessage = { type: "mcp.attach"; url: string };

const dataDir = process.argv[2];
if (!dataDir) throw new Error("usage: host <dataDir>");
mkdirSync(dataDir, { recursive: true, mode: 0o700 });

const db = openWriter(join(dataDir, "chaosland.db"));
const sqliteVersion = String(db.prepare("SELECT sqlite_version() AS v").get()?.v);

let mcp: { url: string; port: MessagePortMain } | undefined;
const pendingSessions = new Map<string, () => void>();

process.parentPort.on("message", ({ data, ports }: { data: ParentMessage; ports: MessagePortMain[] }) => {
  const [port] = ports;
  if (data.type !== "mcp.attach" || !port) return;
  port.on("message", ({ data: reply }: { data: McpToHost }) => pendingSessions.get(reply.sessionId)?.());
  port.start();
  mcp = { url: data.url, port };
});

function health(): Health {
  return {
    status: "ok",
    pid: process.pid,
    db: { journalMode: String(pragma(db, "journal_mode")), sqliteVersion },
    mcp: mcp ? "attached" : "detached",
  };
}

function openSession(): Promise<McpSession> {
  const link = mcp;
  if (!link) return Promise.reject(new Error("mcp is not running"));
  const session: McpSession = { sessionId: randomUUID(), url: link.url, token: randomBytes(32).toString("base64url") };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingSessions.delete(session.sessionId);
      reject(new Error("mcp did not confirm the session"));
    }, 5000);
    pendingSessions.set(session.sessionId, () => {
      clearTimeout(timer);
      pendingSessions.delete(session.sessionId);
      resolve(session);
    });
    link.port.postMessage({ type: "session.add", sessionId: session.sessionId, token: session.token } satisfies HostToMcp);
  });
}

const socketPath = join(dataDir, "host.sock");
await startHostServer(socketPath, { health, "session.open": openSession });
process.parentPort.postMessage({ type: "ready", socketPath });
