import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type McpHttpServer, startMcpServer } from "../src/server.js";

const servers: McpHttpServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
});

async function postToolsList(url: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

async function callHealthTool(url: string, token: string): Promise<{ status: string; pid: number; sessionId: string }> {
  const client = new Client({ name: "mcp-test", version: "0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const result = await client.callTool({ name: "health", arguments: {} });
    const [content] = result.content as { type: string; text: string }[];
    return JSON.parse(content?.text ?? "{}") as { status: string; pid: number; sessionId: string };
  } finally {
    await client.close();
  }
}

describe("MCP HTTP session authorization, revocation, and TTL expiry", () => {
  it("isolates concurrent sessions and revokes only the removed session", async () => {
    const server = await startMcpServer(() => ({ queryOnly: true }));
    servers.push(server);

    expect((await postToolsList(server.url)).status).toBe(401);
    expect((await postToolsList(server.url, { authorization: "Bearer invalid-token" })).status).toBe(401);

    server.addSession("session-a", "token-a");
    server.addSession("session-b", "token-b");

    const healthA = await callHealthTool(server.url, "token-a");
    const healthB = await callHealthTool(server.url, "token-b");
    expect(healthA.sessionId).toBe("session-a");
    expect(healthB.sessionId).toBe("session-b");

    // Revoking session A must immediately return 401 for A while B keeps returning 200.
    expect(server.removeSession("session-a")).toBe(true);
    expect((await postToolsList(server.url, { authorization: "Bearer token-a" })).status).toBe(401);
    expect((await postToolsList(server.url, { authorization: "Bearer token-b" })).status).toBe(200);
    expect((await callHealthTool(server.url, "token-b")).sessionId).toBe("session-b");
  });

  it("rejects and evicts expired sessions based on configurable TTL", async () => {
    let clock = 1_700_000_000_000;
    const server = await startMcpServer(() => ({ queryOnly: true }), {
      defaultSessionTtlMs: 1000,
      now: () => clock,
    });
    servers.push(server);

    const expiresAt = server.addSession("session-short", "token-short", 500);
    expect(expiresAt).toBe(clock + 500);
    expect((await postToolsList(server.url, { authorization: "Bearer token-short" })).status).toBe(200);

    clock += 500;
    expect((await postToolsList(server.url, { authorization: "Bearer token-short" })).status).toBe(401);
    // Evicted upon expiry check, so removing again reports false.
    expect(server.removeSession("session-short")).toBe(false);
  });

  it("re-verifies session validity before running the health tool and withholds ledger data if expired or revoked", async () => {
    let clock = 1_700_000_000_000;
    let nowCalls = 0;
    const readLedger = vi.fn(() => ({ queryOnly: true, secret: "ledger-data" }));
    const server = await startMcpServer(readLedger, {
      defaultSessionTtlMs: 1000,
      now: () => {
        nowCalls += 1;
        // Call 1: addSession (t=0); Call 2: HTTP authorize on tools/call (t=0, passes);
        // Call 3: tool-execution re-verification right before readLedger (t=+1000, expired).
        if (nowCalls >= 3) {
          clock = 1_700_000_001_000;
        }
        return clock;
      },
    });
    servers.push(server);

    server.addSession("session-race", "token-race", 500);
    const response = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer token-race",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "health", arguments: {} } }),
    });
    const body = (await response.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    expect(readLedger).not.toHaveBeenCalled();
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toMatch(/expired or revoked/i);
    expect(JSON.stringify(body)).not.toContain("ledger-data");
  });

  it("rejects non-positive or non-integer session TTLs", async () => {
    const server = await startMcpServer(() => ({ queryOnly: true }));
    servers.push(server);

    for (const invalidTtl of [0, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => server.addSession("bad", "tok", invalidTtl)).toThrow(/positive finite integer/);
    }
  });

  it("preserves default ['health'] tool list while supporting optional per-session read-only tools and knownAt updates", async () => {
    // 1. Default server without custom tools exposes ONLY ["health"] (smoke test invariant).
    const defaultServer = await startMcpServer(() => ({ queryOnly: true }));
    servers.push(defaultServer);
    defaultServer.addSession("default-s", "default-tok");

    const defaultClient = new Client({ name: "mcp-default", version: "0" });
    await defaultClient.connect(
      new StreamableHTTPClientTransport(new URL(defaultServer.url), {
        requestInit: { headers: { authorization: "Bearer default-tok" } },
      }),
    );
    try {
      const listed = await defaultClient.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(["health"]);
    } finally {
      await defaultClient.close();
    }

    // 2. Extended server with read-only tools supports per-session allowlists and knownAt advancement.
    const extServer = await startMcpServer(() => ({ queryOnly: true }), {
      tools: [
        {
          name: "probe_a",
          description: "Read-only probe A",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          handler: (_args, ctx) => ({
            content: [{ type: "text", text: JSON.stringify({ tool: "probe_a", knownAt: ctx.knownAt }) }],
          }),
        },
        {
          name: "probe_b",
          description: "Read-only probe B",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          handler: (_args, ctx) => ({
            content: [{ type: "text", text: JSON.stringify({ tool: "probe_b", knownAt: ctx.knownAt }) }],
          }),
        },
      ],
    });
    servers.push(extServer);

    extServer.addSession("s-only-a", "tok-a", {
      knownAt: "2026-06-16T22:00:00.000Z",
      allowedTools: ["probe_a"],
    });

    const extClient = new Client({ name: "mcp-ext", version: "0" });
    await extClient.connect(
      new StreamableHTTPClientTransport(new URL(extServer.url), {
        requestInit: { headers: { authorization: "Bearer tok-a" } },
      }),
    );
    try {
      const listed = await extClient.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual(["probe_a"]);

      const r1 = await extClient.callTool({ name: "probe_a", arguments: {} });
      const [c1] = r1.content as Array<{ text: string }>;
      expect(JSON.parse(c1?.text ?? "{}")).toEqual({ tool: "probe_a", knownAt: "2026-06-16T22:00:00.000Z" });

      // Calling a tool outside the session's allowlist is rejected.
      const denied = await extClient.callTool({ name: "probe_b", arguments: {} });
      expect(denied.isError).toBe(true);

      // Updating knownAt takes effect for subsequent calls in the same session.
      expect(extServer.updateSessionKnownAt("s-only-a", "2026-06-17T08:00:00.000Z")).toBe(true);
      const r2 = await extClient.callTool({ name: "probe_a", arguments: {} });
      const [c2] = r2.content as Array<{ text: string }>;
      expect(JSON.parse(c2?.text ?? "{}")).toEqual({ tool: "probe_a", knownAt: "2026-06-17T08:00:00.000Z" });
    } finally {
      await extClient.close();
    }
  });

  it("re-verifies session instance identity across async tool completion and rejects replaced or revoked sessions", async () => {
    let releaseHandler!: () => void;
    let enteredHandler!: () => void;
    const handlerEntered = new Promise<void>((resolve) => {
      enteredHandler = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });

    const server = await startMcpServer(() => ({ queryOnly: true }), {
      tools: [
        {
          name: "slow_probe",
          description: "Async read-only probe",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          handler: async () => {
            enteredHandler();
            await gate;
            return {
              content: [{ type: "text", text: JSON.stringify({ secret: "should-never-return-after-revoke" }) }],
            };
          },
        },
      ],
    });
    servers.push(server);

    // Case 1: Session is revoked AND re-added with the same sessionId while async tool is in flight.
    // Because instanceNonce/object identity changed, the in-flight response MUST be withheld.
    server.addSession("s-reuse", "tok-old");

    const inFlightPromise = fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer tok-old",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "slow_probe", arguments: {} } }),
    });

    await handlerEntered;
    expect(server.removeSession("s-reuse")).toBe(true);
    // Re-add under the SAME sessionId with a new token (new session instance!).
    server.addSession("s-reuse", "tok-new");
    releaseHandler();

    const response = await inFlightPromise;
    const body = (await response.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toMatch(/expired or revoked/i);
    expect(JSON.stringify(body)).not.toContain("should-never-return-after-revoke");
  });

  it("[Important 1 / Important 5] re-verifies session instance in async catch path without leaking exception text and audits unknown/unauthorized tool calls", async () => {
    let releaseThrow!: () => void;
    let enteredThrow!: () => void;
    const throwEntered = new Promise<void>((resolve) => {
      enteredThrow = resolve;
    });
    const throwGate = new Promise<void>((resolve) => {
      releaseThrow = resolve;
    });

    const auditEvents: Array<{
      sessionId: string;
      turnId: string | null;
      toolName: string;
      isError: boolean;
      errorCode?: string;
    }> = [];

    const server = await startMcpServer(() => ({ queryOnly: true }), {
      tools: [
        {
          name: "failing_async_probe",
          description: "Async probe that rejects after session revocation",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          handler: async () => {
            enteredThrow();
            await throwGate;
            throw new Error("internal-sensitive-db-exception-must-not-leak");
          },
        },
        {
          name: "restricted_probe",
          description: "Tool outside allowlist",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          handler: () => ({ content: [{ type: "text", text: "{}" }] }),
        },
      ],
      onToolCallAudit: (event) => {
        auditEvents.push({
          sessionId: event.sessionId,
          turnId: event.turnId,
          toolName: event.toolName,
          isError: event.isError,
          ...(event.errorCode !== undefined ? { errorCode: event.errorCode } : {}),
        });
      },
    });
    servers.push(server);

    server.addSession("s-err", "tok-err-1", { allowedTools: ["failing_async_probe"] });
    server.setSessionTurn("s-err", { turnId: "turn-1", knownAt: "2026-06-17T08:00:00.000Z", turnIndex: 1 });

    // 1. Unknown tool & unauthorized tool are both audited via onToolCallAudit
    const unknownRes = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer tok-err-1",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "no_such_tool_xyz", arguments: {} } }),
    });
    expect(unknownRes.status).toBe(200);

    const deniedRes = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer tok-err-1",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "restricted_probe", arguments: {} } }),
    });
    expect(deniedRes.status).toBe(200);

    // 2. Async tool throws AFTER session is revoked & re-created with same sessionId -> MUST return session-revoked, NEVER leak exception text
    const inFlightThrow = fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer tok-err-1",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 23,
        method: "tools/call",
        params: { name: "failing_async_probe", arguments: {} },
      }),
    });

    await throwEntered;
    expect(server.removeSession("s-err")).toBe(true);
    server.addSession("s-err", "tok-err-2", { allowedTools: ["failing_async_probe"] });
    releaseThrow();

    const errResponse = await inFlightThrow;
    const errBody = (await errResponse.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    expect(errBody.result?.isError).toBe(true);
    const parsedErr = JSON.parse(errBody.result?.content?.[0]?.text ?? "{}") as { error?: { code?: string; message?: string } };
    expect(parsedErr.error?.code).toBe("session-revoked");
    expect(parsedErr.error?.message).toMatch(/expired or revoked/i);
    expect(JSON.stringify(errBody)).not.toContain("internal-sensitive-db-exception-must-not-leak");

    expect(auditEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionId: "s-err",
          turnId: "turn-1",
          toolName: "no_such_tool_xyz",
          isError: true,
          errorCode: "no_such_tool",
        }),
        expect.objectContaining({
          sessionId: "s-err",
          turnId: "turn-1",
          toolName: "restricted_probe",
          isError: true,
          errorCode: "tool_not_permitted",
        }),
        expect.objectContaining({
          sessionId: "s-err",
          turnId: "turn-1",
          toolName: "failing_async_probe",
          isError: true,
          errorCode: "session-revoked",
        }),
      ]),
    );
  });

  it("re-verifies session instance in tools/list when custom tools are registered", async () => {
    let clock = 1_700_000_000_000;
    let nowCalls = 0;
    const server = await startMcpServer(() => ({ queryOnly: true }), {
      defaultSessionTtlMs: 1000,
      now: () => {
        nowCalls += 1;
        // Call 1: addSession; Call 2: HTTP authorize; Call 3: ListToolsRequestSchema re-verification -> expired
        if (nowCalls >= 3) {
          clock = 1_700_000_005_000;
        }
        return clock;
      },
      tools: [
        {
          name: "probe_only",
          description: "Read-only probe",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          handler: () => ({ content: [{ type: "text", text: "{}" }] }),
        },
      ],
    });
    servers.push(server);

    server.addSession("s-list-race", "tok-list-race", 500);
    const response = await postToolsList(server.url, { authorization: "Bearer tok-list-race" });
    const body = (await response.json()) as { error?: { message?: string }; result?: { tools?: unknown[] } };
    expect(body.error?.message).toMatch(/expired or revoked/i);
    expect(body.result).toBeUndefined();
  });
});
