import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export type McpHealth = { readonly status: "ok"; readonly pid: number; readonly sessionId: string; readonly ledger: unknown };

export type McpHttpServer = {
  readonly url: string;
  addSession(sessionId: string, token: string): void;
  close(): Promise<void>;
};

const digest = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * MCP over streamable HTTP on 127.0.0.1 with a random port. Every request must carry
 * `Authorization: Bearer <token>` for a session the host opened.
 */
export async function startMcpServer(readLedger: () => unknown): Promise<McpHttpServer> {
  const sessions = new Map<string, string>();
  let host = "";
  const http = createServer((req, res) => {
    if (req.headers.host !== host) {
      res.writeHead(421).end();
      return;
    }
    const sessionId = authorize(req, sessions);
    if (!sessionId) {
      res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" }).end('{"error":"unauthorized"}');
      return;
    }
    serveMcp(req, res, sessionId, readLedger).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  host = `127.0.0.1:${port}`;
  return {
    url: `http://${host}/mcp`,
    addSession: (sessionId, token) => sessions.set(digest(token), sessionId),
    close: () =>
      new Promise((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

function authorize(req: IncomingMessage, sessions: Map<string, string>): string | undefined {
  const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
  return match?.[1] ? sessions.get(digest(match[1])) : undefined;
}

async function serveMcp(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  readLedger: () => unknown,
): Promise<void> {
  const server = new McpServer({ name: "chaosland", version: "0.0.0" });
  server.registerTool(
    "health",
    { description: "Report that the chaosland MCP server is up and can read the ledger.", annotations: { readOnlyHint: true } },
    () => {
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
