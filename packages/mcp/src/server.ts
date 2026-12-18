import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;

const FORBIDDEN_TOOL_NAME_PATTERN =
  /(?:^|_|-)(?:exec|shell|bash|run|write|edit|delete|remove|rm|fetch|http|web|net|curl|trade|order)(?:$|_|-)/i;

export type McpHealth = { readonly status: "ok"; readonly pid: number; readonly sessionId: string; readonly ledger: unknown };

export type McpToolCallResult = {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly isError?: boolean;
};

export type McpActiveTurn = {
  readonly turnId: string;
  readonly knownAt: string;
  readonly turnIndex?: number;
  readonly turnSeq?: number;
};

export type McpSessionInactiveReason = "session-revoked" | "session-expired";

export type McpToolCallContext = {
  readonly sessionId: string;
  readonly knownAt: string | null;
  readonly turnId: string | null;
  readonly turnIndex?: number;
  readonly turnSeq?: number;
  readonly toolCallId: string;
  readonly isSessionActive: () => boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
};

export type McpToolAnnotations = {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
};

export type McpToolDefinition = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  readonly annotations?: McpToolAnnotations;
  readonly handler: (
    args: Readonly<Record<string, unknown>>,
    context: McpToolCallContext,
  ) => McpToolCallResult | Promise<McpToolCallResult>;
};

export type McpSessionContext = {
  readonly sessionId: string;
  readonly knownAt: string | null;
  readonly activeTurn: McpActiveTurn | null;
  readonly allowedTools?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
};

export type McpToolCallAuditEvent = {
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly turnId: string | null;
  readonly knownAt: string | null;
  readonly isError: boolean;
  readonly errorCode?: string;
  readonly timestamp: number;
};

export type AddSessionOptions = {
  readonly ttlMs?: number;
  readonly knownAt?: string | null;
  readonly allowedTools?: readonly string[];
  readonly tools?: readonly McpToolDefinition[];
  readonly includeHealthTool?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly onToolCallAudit?: (event: McpToolCallAuditEvent) => void;
};

export type McpServerOptions = {
  readonly defaultSessionTtlMs?: number;
  readonly now?: () => number;
  readonly tools?: readonly McpToolDefinition[];
  readonly resolveSessionTools?: (context: McpSessionContext) => readonly McpToolDefinition[];
  readonly includeHealthTool?: boolean;
  readonly onToolCall?: (event: McpToolCallAuditEvent) => void;
  readonly onToolCallAudit?: (event: McpToolCallAuditEvent) => void;
};

export type McpHttpServer = {
  readonly url: string;
  addSession(sessionId: string, token: string, ttlOrOptions?: number | AddSessionOptions): number;
  removeSession(sessionId: string): boolean;
  setSessionTurn(sessionId: string, turn: McpActiveTurn | null): boolean;
  updateSessionKnownAt(sessionId: string, knownAt: string | null): boolean;
  getSessionContext(sessionId: string): McpSessionContext | undefined;
  close(): Promise<void>;
};

type SessionEntry = {
  readonly sessionId: string;
  readonly instanceNonce: string;
  readonly tokenHash: Buffer;
  readonly expiresAt: number;
  knownAt: string | null;
  activeTurn: McpActiveTurn | null;
  nextTurnSeq: number;
  readonly turnSeqById: Map<string, number>;
  readonly allowedTools?: readonly string[];
  readonly tools?: readonly McpToolDefinition[];
  readonly includeHealthTool?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly onToolCallAudit?: (event: McpToolCallAuditEvent) => void;
};

const digest = (token: string) => createHash("sha256").update(token, "utf8").digest();

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function assertReadOnlyTool(tool: McpToolDefinition): void {
  if (!tool.name || typeof tool.name !== "string") {
    throw new Error("MCP tool name must be a non-empty string");
  }
  if (tool.annotations?.readOnlyHint !== true || tool.annotations?.destructiveHint === true) {
    throw new Error(`MCP tool '${tool.name}' must declare readOnlyHint: true and must not be destructive`);
  }
  if (tool.annotations?.openWorldHint === true) {
    throw new Error(`MCP tool '${tool.name}' must not declare openWorldHint: true`);
  }
  if (FORBIDDEN_TOOL_NAME_PATTERN.test(tool.name)) {
    throw new Error(`MCP tool '${tool.name}' violates read-only naming policy`);
  }
}

function toSessionContext(entry: SessionEntry): McpSessionContext {
  return {
    sessionId: entry.sessionId,
    knownAt: entry.knownAt,
    activeTurn: entry.activeTurn ? { ...entry.activeTurn } : null,
    ...(entry.allowedTools !== undefined ? { allowedTools: entry.allowedTools } : {}),
    ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
  };
}

function makeInactiveSessionResult(reason: McpSessionInactiveReason): {
  isError: true;
  content: { type: "text"; text: string }[];
} {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: {
            code: reason,
            message: `${reason}: session expired or revoked`,
          },
        }),
      },
    ],
  };
}

function extractResultErrorCode(result: McpToolCallResult): string | undefined {
  if (!result.isError) return undefined;
  const raw = result.content[0]?.text;
  if (!raw) return "tool_error";
  try {
    const parsed = JSON.parse(raw) as { error?: { code?: unknown } | string };
    if (parsed && typeof parsed === "object" && parsed.error && typeof parsed.error === "object") {
      if (typeof parsed.error.code === "string" && parsed.error.code.length > 0) {
        return parsed.error.code;
      }
    }
  } catch {
    // Non-JSON error text
  }
  return "tool_error";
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
  if (options?.tools) {
    for (const tool of options.tools) {
      assertReadOnlyTool(tool);
    }
  }
  const now = options?.now ?? Date.now;
  const sessions = new Map<string, SessionEntry>();
  const getSessionInactiveReason = (entry: SessionEntry): McpSessionInactiveReason | null => {
    const current = sessions.get(entry.sessionId);
    if (!current || current !== entry || current.instanceNonce !== entry.instanceNonce) {
      return "session-revoked";
    }
    if (current.expiresAt <= now()) {
      if (sessions.get(entry.sessionId) === current) {
        sessions.delete(entry.sessionId);
      }
      return "session-expired";
    }
    return null;
  };
  const isSessionInstanceActive = (entry: SessionEntry): boolean => getSessionInactiveReason(entry) === null;
  let host = "";
  const http = createServer((req, res) => {
    if (req.headers.host !== host) {
      res.writeHead(421).end();
      return;
    }
    const entry = authorize(req, sessions, now);
    if (!entry) {
      res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" }).end('{"error":"unauthorized"}');
      return;
    }
    const hasCustomTools = Boolean(
      options?.tools ||
        options?.resolveSessionTools ||
        options?.onToolCall ||
        options?.onToolCallAudit ||
        entry.tools ||
        entry.allowedTools ||
        entry.onToolCallAudit ||
        entry.includeHealthTool === false ||
        options?.includeHealthTool === false,
    );
    const handlerPromise = hasCustomTools
      ? serveMcpWithTools(req, res, entry, getSessionInactiveReason, readLedger, options, now)
      : serveMcp(req, res, entry, isSessionInstanceActive, readLedger);
    handlerPromise.catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  host = `127.0.0.1:${port}`;
  return {
    url: `http://${host}/mcp`,
    addSession(sessionId, token, ttlOrOptions) {
      const sessionOpts: AddSessionOptions = typeof ttlOrOptions === "number" ? { ttlMs: ttlOrOptions } : (ttlOrOptions ?? {});
      const effectiveTtl = sessionOpts.ttlMs ?? defaultSessionTtlMs;
      if (!isPositiveSafeInteger(effectiveTtl)) {
        throw new RangeError("session ttlMs must be a positive finite integer");
      }
      if (sessionOpts.tools) {
        for (const tool of sessionOpts.tools) {
          assertReadOnlyTool(tool);
        }
      }
      const expiresAt = now() + effectiveTtl;
      // Credentials and active turn binding are strictly separated: addSession never activates a turn.
      sessions.set(sessionId, {
        sessionId,
        instanceNonce: randomUUID(),
        tokenHash: digest(token),
        expiresAt,
        knownAt: sessionOpts.knownAt ?? null,
        activeTurn: null,
        nextTurnSeq: 0,
        turnSeqById: new Map(),
        ...(sessionOpts.allowedTools !== undefined ? { allowedTools: [...sessionOpts.allowedTools] } : {}),
        ...(sessionOpts.tools !== undefined ? { tools: [...sessionOpts.tools] } : {}),
        ...(sessionOpts.includeHealthTool !== undefined ? { includeHealthTool: sessionOpts.includeHealthTool } : {}),
        ...(sessionOpts.metadata !== undefined ? { metadata: sessionOpts.metadata } : {}),
        ...(sessionOpts.onToolCallAudit !== undefined ? { onToolCallAudit: sessionOpts.onToolCallAudit } : {}),
      });
      return expiresAt;
    },
    removeSession(sessionId) {
      return sessions.delete(sessionId);
    },
    setSessionTurn(sessionId, turn) {
      const entry = sessions.get(sessionId);
      if (!entry) return false;
      if (entry.expiresAt <= now()) {
        sessions.delete(sessionId);
        return false;
      }
      if (turn === null) {
        entry.activeTurn = null;
        entry.knownAt = null;
        return true;
      }
      if (typeof turn.turnId !== "string" || turn.turnId.trim().length === 0) {
        throw new RangeError("turn.turnId must be a non-empty string");
      }
      if (typeof turn.knownAt !== "string" || turn.knownAt.trim().length === 0) {
        throw new RangeError("turn.knownAt must be a non-empty string");
      }
      let turnSeq = entry.turnSeqById.get(turn.turnId);
      if (turnSeq === undefined) {
        entry.nextTurnSeq += 1;
        turnSeq = entry.nextTurnSeq;
        entry.turnSeqById.set(turn.turnId, turnSeq);
      }
      entry.activeTurn = {
        turnId: turn.turnId,
        knownAt: turn.knownAt,
        turnSeq,
        ...(turn.turnIndex !== undefined ? { turnIndex: turn.turnIndex } : {}),
      };
      entry.knownAt = turn.knownAt;
      return true;
    },
    updateSessionKnownAt(sessionId, knownAt) {
      const entry = sessions.get(sessionId);
      if (!entry) return false;
      if (entry.expiresAt <= now()) {
        sessions.delete(sessionId);
        return false;
      }
      entry.knownAt = knownAt;
      // Direct knownAt mutation does not establish or preserve an active turn binding.
      entry.activeTurn = null;
      return true;
    },
    getSessionContext(sessionId) {
      const entry = sessions.get(sessionId);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        sessions.delete(sessionId);
        return undefined;
      }
      return toSessionContext(entry);
    },
    close: () =>
      new Promise((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

function authorize(req: IncomingMessage, sessions: Map<string, SessionEntry>, now: () => number): SessionEntry | undefined {
  const currentTime = now();
  for (const [sessionId, entry] of sessions) {
    if (entry.expiresAt <= currentTime) {
      sessions.delete(sessionId);
    }
  }
  const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
  if (!match?.[1]) return undefined;

  const candidateHash = digest(match[1]);
  let matchedEntry: SessionEntry | undefined;
  for (const entry of sessions.values()) {
    if (timingSafeEqual(entry.tokenHash, candidateHash)) {
      matchedEntry = entry;
    }
  }
  return matchedEntry;
}

async function serveMcp(
  req: IncomingMessage,
  res: ServerResponse,
  entry: SessionEntry,
  isSessionInstanceActive: (entry: SessionEntry) => boolean,
  readLedger: () => unknown,
): Promise<void> {
  const server = new McpServer({ name: "chaosland", version: "0.0.0" });
  server.registerTool(
    "health",
    { description: "Report that the chaosland MCP server is up and can read the ledger.", annotations: { readOnlyHint: true } },
    () => {
      // Re-verify exact session instance validity immediately before reading ledger data.
      if (!isSessionInstanceActive(entry)) {
        return { isError: true, content: [{ type: "text", text: "session expired or revoked" }] };
      }
      const health: McpHealth = { status: "ok", pid: process.pid, sessionId: entry.sessionId, ledger: readLedger() };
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

const EMPTY_JSON_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

async function serveMcpWithTools(
  req: IncomingMessage,
  res: ServerResponse,
  entry: SessionEntry,
  getSessionInactiveReason: (entry: SessionEntry) => McpSessionInactiveReason | null,
  readLedger: () => unknown,
  options: McpServerOptions | undefined,
  now: () => number,
): Promise<void> {
  const isSessionInstanceActive = (target: SessionEntry): boolean => getSessionInactiveReason(target) === null;
  const emitAudit = (event: McpToolCallAuditEvent): void => {
    options?.onToolCall?.(event);
    options?.onToolCallAudit?.(event);
    entry.onToolCallAudit?.(event);
  };
  const contextSnapshot = toSessionContext(entry);
  const includeHealth = entry.includeHealthTool ?? options?.includeHealthTool ?? true;

  const toolMap = new Map<string, McpToolDefinition>();
  if (includeHealth) {
    toolMap.set("health", {
      name: "health",
      description: "Report that the chaosland MCP server is up and can read the ledger.",
      inputSchema: EMPTY_JSON_SCHEMA,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      handler: (_args, callCtx) => {
        const health: McpHealth = { status: "ok", pid: process.pid, sessionId: callCtx.sessionId, ledger: readLedger() };
        return { content: [{ type: "text", text: JSON.stringify(health) }] };
      },
    });
  }

  const resolvedTools = [
    ...(options?.tools ?? []),
    ...(options?.resolveSessionTools ? options.resolveSessionTools(contextSnapshot) : []),
    ...(entry.tools ?? []),
  ];
  for (const tool of resolvedTools) {
    assertReadOnlyTool(tool);
    toolMap.set(tool.name, tool);
  }

  const allowedSet = entry.allowedTools ? new Set(entry.allowedTools) : null;
  const visibleTools = Array.from(toolMap.values()).filter((tool) => !allowedSet || allowedSet.has(tool.name));
  const visibleToolMap = new Map(visibleTools.map((tool) => [tool.name, tool]));

  const server = new Server({ name: "chaosland", version: "0.0.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, () => {
    if (!isSessionInstanceActive(entry)) {
      throw new Error("session expired or revoked");
    }
    return {
      tools: visibleTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema ?? EMPTY_JSON_SCHEMA,
        annotations: tool.annotations ?? { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const toolCallId = `tc_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const activeTurn = entry.activeTurn;
    const activeKnownAt = activeTurn?.knownAt ?? entry.knownAt;
    const activeTurnId = activeTurn?.turnId ?? null;

    const inactiveBefore = getSessionInactiveReason(entry);
    if (inactiveBefore !== null) {
      emitAudit({
        sessionId: entry.sessionId,
        toolCallId,
        toolName,
        turnId: activeTurnId,
        knownAt: activeKnownAt,
        isError: true,
        errorCode: inactiveBefore,
        timestamp: now(),
      });
      return makeInactiveSessionResult(inactiveBefore);
    }

    const tool = visibleToolMap.get(toolName);
    if (!tool) {
      const errorCode = toolMap.has(toolName) ? "tool_not_permitted" : "no_such_tool";
      emitAudit({
        sessionId: entry.sessionId,
        toolCallId,
        toolName,
        turnId: activeTurnId,
        knownAt: activeKnownAt,
        isError: true,
        errorCode,
        timestamp: now(),
      });
      return { isError: true, content: [{ type: "text", text: `tool '${toolName}' is not permitted in this session` }] };
    }

    const rawArgs = request.params.arguments;
    const args: Readonly<Record<string, unknown>> =
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};

    try {
      const result = await tool.handler(args, {
        sessionId: entry.sessionId,
        knownAt: activeKnownAt,
        turnId: activeTurnId,
        ...(activeTurn?.turnIndex !== undefined ? { turnIndex: activeTurn.turnIndex } : {}),
        ...(activeTurn?.turnSeq !== undefined ? { turnSeq: activeTurn.turnSeq } : {}),
        toolCallId,
        isSessionActive: () => isSessionInstanceActive(entry),
        ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
      });
      // Re-verify exact session instance validity BEFORE returning async tool results.
      const inactiveAfter = getSessionInactiveReason(entry);
      if (inactiveAfter !== null) {
        emitAudit({
          sessionId: entry.sessionId,
          toolCallId,
          toolName,
          turnId: activeTurnId,
          knownAt: activeKnownAt,
          isError: true,
          errorCode: inactiveAfter,
          timestamp: now(),
        });
        return makeInactiveSessionResult(inactiveAfter);
      }
      const resultErrorCode = extractResultErrorCode(result);
      emitAudit({
        sessionId: entry.sessionId,
        toolCallId,
        toolName,
        turnId: activeTurnId,
        knownAt: activeKnownAt,
        isError: Boolean(result.isError),
        ...(resultErrorCode !== undefined ? { errorCode: resultErrorCode } : {}),
        timestamp: now(),
      });
      return {
        content: result.content.map((item) => ({ type: "text" as const, text: item.text })),
        ...(result.isError !== undefined ? { isError: result.isError } : {}),
      };
    } catch (error) {
      // Re-verify exact session instance validity BEFORE returning any error, preventing exception leakage.
      const inactiveOnCatch = getSessionInactiveReason(entry);
      if (inactiveOnCatch !== null) {
        emitAudit({
          sessionId: entry.sessionId,
          toolCallId,
          toolName,
          turnId: activeTurnId,
          knownAt: activeKnownAt,
          isError: true,
          errorCode: inactiveOnCatch,
          timestamp: now(),
        });
        return makeInactiveSessionResult(inactiveOnCatch);
      }
      const message = error instanceof Error ? error.message : String(error);
      emitAudit({
        sessionId: entry.sessionId,
        toolCallId,
        toolName,
        turnId: activeTurnId,
        knownAt: activeKnownAt,
        isError: true,
        errorCode: "tool_error",
        timestamp: now(),
      });
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: message }) }] };
    }
  });

  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}
