import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;

export type McpHealth = { readonly status: "ok"; readonly pid: number; readonly sessionId: string; readonly ledger: unknown };

export type McpServerOptions = {
  readonly defaultSessionTtlMs?: number;
  readonly now?: () => number;
};

export type McpHttpServer = {
  readonly url: string;
  addSession(sessionId: string, token: string, ttlMs?: number): number;
  removeSession(sessionId: string): boolean;
  close(): Promise<void>;
};

type SessionEntry = {
  readonly sessionId: string;
  readonly tokenHash: Buffer;
  readonly expiresAt: number;
};

const digest = (token: string) => createHash("sha256").update(token, "utf8").digest();

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * MCP over streamable HTTP on 127.0.0.1 with a random port. Every request must carry
 * `Authorization: Bearer <token>` for an active, unexpired session the host opened.
 */
export async function startMcpServer(readLedger: () => unknown, options?: McpServerOptions): Promise<McpHttpServer> {
  const defaultSessionTtlMs = options?.defaultSessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  if (!isPositiveSafeInteger(defaultSessionTtlMs)) {
    throw new RangeError("defaultSessionTtlMs must be a positive finite integer");
  }
  const now = options?.now ?? Date.now;
  const sessions = new Map<string, SessionEntry>();
  const isSessionActive = (sessionId: string): boolean => {
    const entry = sessions.get(sessionId);
    if (!entry) return false;
    if (entry.expiresAt <= now()) {
      sessions.delete(sessionId);
      return false;
    }
    return true;
  };
  let host = "";
  const http = createServer((req, res) => {
    if (req.headers.host !== host) {
      res.writeHead(421).end();
      return;
    }
    const sessionId = authorize(req, sessions, now);
    if (!sessionId) {
      res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" }).end('{"error":"unauthorized"}');
      return;
    }
    serveMcp(req, res, sessionId, isSessionActive, readLedger).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  host = `127.0.0.1:${port}`;
  return {
    url: `http://${host}/mcp`,
    addSession(sessionId, token, ttlMs) {
      const effectiveTtl = ttlMs ?? defaultSessionTtlMs;
      if (!isPositiveSafeInteger(effectiveTtl)) {
        throw new RangeError("session ttlMs must be a positive finite integer");
      }
      const expiresAt = now() + effectiveTtl;
      sessions.set(sessionId, { sessionId, tokenHash: digest(token), expiresAt });
      return expiresAt;
    },
    removeSession(sessionId) {
      return sessions.delete(sessionId);
    },
    close: () =>
      new Promise((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

function authorize(req: IncomingMessage, sessions: Map<string, SessionEntry>, now: () => number): string | undefined {
  const currentTime = now();
  for (const [sessionId, entry] of sessions) {
    if (entry.expiresAt <= currentTime) {
      sessions.delete(sessionId);
    }
  }
  const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
  if (!match?.[1]) return undefined;

  const candidateHash = digest(match[1]);
  let matchedSessionId: string | undefined;
  for (const entry of sessions.values()) {
    if (timingSafeEqual(entry.tokenHash, candidateHash)) {
      matchedSessionId = entry.sessionId;
    }
  }
  return matchedSessionId;
}

async function serveMcp(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  isSessionActive: (sessionId: string) => boolean,
  readLedger: () => unknown,
): Promise<void> {
  const server = new McpServer({ name: "chaosland", version: "0.0.0" });
  server.registerTool(
    "health",
    { description: "Report that the chaosland MCP server is up and can read the ledger.", annotations: { readOnlyHint: true } },
    () => {
      // Re-verify session validity immediately before reading ledger data.
      if (!isSessionActive(sessionId)) {
        return { isError: true, content: [{ type: "text", text: "session expired or revoked" }] };
      }
      const health: McpHealth = { status: "ok", pid: process.pid, sessionId, ledger: readLedger() };
      return { content: [{ type: "text", text: JSON.stringify(health) }] };
    },
  );
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}
