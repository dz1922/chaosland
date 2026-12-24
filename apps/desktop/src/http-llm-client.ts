import { randomBytes, randomUUID } from "node:crypto";
import { createReadOnlyMcpTools, type ReadOnlyMcpRuntime, type TurnHandle } from "@chaosland/ai";
import { InMemorySecretStore, MacKeychainSecretStore, SecretRedactor, type SecretStore } from "@chaosland/connectors";
import type { Currency } from "@chaosland/kernel";
import {
  type AiProvidersConfig,
  API_PROVIDER_IDS,
  API_PROVIDER_PRESETS,
  type ApiProviderId,
  type ApiProviderProtocol,
  apiProviderRequiresKey,
  effectiveApiBaseUrl,
  effectiveApiModel,
  providerDisplayName,
  validateApiBaseUrl,
} from "./ai-providers-config.js";
import type { ApiProviderKeyMeta } from "./ai-providers-state.js";
import { LEDGER_TOOL_LABELS, type ProgressSink, type ToolTrace } from "./chat-progress.js";

// ---------------------------------------------------------------------------------------------------------------
// Keychain secret storage (highest security boundary: keys NEVER touch ai-providers.json, SQLite, logs or IPC)
// ---------------------------------------------------------------------------------------------------------------

export const AI_PROVIDER_KEYCHAIN_SERVICE = "com.chaosland.app.ai";

export function apiProviderSecretRef(provider: ApiProviderId): string {
  return `ai.provider.${provider}.key`;
}

export function createAiSecretStore(env: Readonly<Record<string, string | undefined>> = process.env): SecretStore {
  if (env.CHAOSLAND_SMOKE_TEST === "1" && env.CHAOSLAND_TEST_SECRET_STORE === "memory") {
    return new InMemorySecretStore();
  }
  return new MacKeychainSecretStore({ service: AI_PROVIDER_KEYCHAIN_SERVICE });
}

/**
 * Returns only the last 4 characters when the key is long enough (>= 8 chars), otherwise null.
 * Never returns plaintext or prefixes.
 */
export function maskApiKeyTail(secret: string | null | undefined): string | null {
  if (!secret) return null;
  const trimmed = secret.trim();
  if (trimmed.length < 8) return null;
  return trimmed.slice(-4);
}

export async function readApiKeyMeta(secretStore: SecretStore, provider: ApiProviderId): Promise<ApiProviderKeyMeta> {
  try {
    const secret = await secretStore.get(apiProviderSecretRef(provider));
    const hasKey = typeof secret === "string" && secret.trim().length > 0;
    return { hasKey, keyTail: hasKey ? maskApiKeyTail(secret) : null };
  } catch {
    return { hasKey: false, keyTail: null };
  }
}

export async function readAllApiKeyMeta(secretStore: SecretStore): Promise<Record<ApiProviderId, ApiProviderKeyMeta>> {
  const entries = await Promise.all(API_PROVIDER_IDS.map(async (id) => [id, await readApiKeyMeta(secretStore, id)] as const));
  return Object.fromEntries(entries) as Record<ApiProviderId, ApiProviderKeyMeta>;
}

export async function saveApiKeySecret(secretStore: SecretStore, provider: ApiProviderId, value: string): Promise<void> {
  await secretStore.set(apiProviderSecretRef(provider), value.trim());
}

export async function clearApiKeySecret(secretStore: SecretStore, provider: ApiProviderId): Promise<void> {
  await secretStore.delete(apiProviderSecretRef(provider));
}

// ---------------------------------------------------------------------------------------------------------------
// Types & error mapping
// ---------------------------------------------------------------------------------------------------------------

export type HttpPromptBlock =
  { readonly type: "text"; readonly text: string } | { readonly type: "image"; readonly mimeType: string; readonly data: string };

export class HttpLlmError extends Error {
  readonly userMessage: string;
  readonly statusCode: number | undefined;
  readonly retryable: boolean;
  readonly aborted: boolean;

  constructor(
    message: string,
    options: {
      readonly userMessage: string;
      readonly statusCode?: number;
      readonly retryable?: boolean;
      readonly aborted?: boolean;
    },
  ) {
    super(message);
    this.name = "HttpLlmError";
    this.userMessage = options.userMessage;
    this.statusCode = options.statusCode;
    this.retryable = options.retryable ?? false;
    this.aborted = options.aborted ?? false;
  }
}

const VISION_UNSUPPORTED_RE =
  /image_url|vision|multimodal|does not support image|unknown variant|invalid.*image|image.*not.*(?:support|allowed)|content.*must be.*string|expected a string|invalid type.*sequence|不支持.*图|不支持.*视觉/i;
const IMAGE_TOO_LARGE_RE =
  /exceeds?\s+\d+\s*mb|image.*too\s+large|payload\s+too\s+large|maximum\s+image\s+size|max(?:imum)?\s+dimension|8000\s*px|图片过大|图像过大/i;

function mapHttpStatusError(
  status: number,
  bodyText: string,
  options: { readonly hasImages: boolean; readonly providerName: string; readonly redactor: SecretRedactor },
): HttpLlmError {
  const safeDetail = options.redactor.redactText(bodyText.slice(0, 300));
  if (status === 401 || status === 403) {
    return new HttpLlmError(`${options.providerName} auth error (${status})`, {
      userMessage: `${options.providerName} 访问密钥无效或没有权限，请在设置的「AI 服务」里核对密钥后重试。`,
      statusCode: status,
      retryable: false,
    });
  }
  if (status === 404) {
    return new HttpLlmError(`${options.providerName} endpoint or model not found (${status})`, {
      userMessage: `${options.providerName} 找不到对应的服务地址或模型，请核对服务地址与模型名称是否正确。`,
      statusCode: status,
      retryable: false,
    });
  }
  if (status === 413 || ((status === 400 || status === 422) && options.hasImages && IMAGE_TOO_LARGE_RE.test(safeDetail))) {
    return new HttpLlmError(`${options.providerName} image payload too large (${status})`, {
      userMessage: `${options.providerName} 提示这张截图体积或分辨率超出限制，请裁剪后重试。`,
      statusCode: status,
      retryable: false,
    });
  }
  if (status === 429) {
    return new HttpLlmError(`${options.providerName} rate limited (${status})`, {
      userMessage: `${options.providerName} 请求过于频繁或额度不足，请稍后再试，或检查服务商账户余额。`,
      statusCode: status,
      retryable: true,
    });
  }
  if ((status === 400 || status === 422) && options.hasImages && VISION_UNSUPPORTED_RE.test(safeDetail)) {
    return new HttpLlmError(`${options.providerName} model does not support images (${status})`, {
      userMessage:
        "当前所选模型不支持看图识持仓，请在设置的「AI 服务」里切换到支持看图的模型（如 GPT-4o、Claude 或通义千问视觉模型）后重试。",
      statusCode: status,
      retryable: false,
    });
  }
  if (status === 400 || status === 422) {
    return new HttpLlmError(`${options.providerName} rejected request (${status}): ${safeDetail}`, {
      userMessage: `${options.providerName} 未能接受本次请求，请核对模型名称与服务地址是否正确。`,
      statusCode: status,
      retryable: false,
    });
  }
  if (status >= 500) {
    return new HttpLlmError(`${options.providerName} upstream server error (${status})`, {
      userMessage: `${options.providerName} 服务暂时异常，请稍后再试。`,
      statusCode: status,
      retryable: true,
    });
  }
  return new HttpLlmError(`${options.providerName} HTTP error (${status})`, {
    userMessage: `${options.providerName} 返回异常状态，请稍后再试或检查服务设置。`,
    statusCode: status,
    retryable: status >= 500,
  });
}

function mapTransportError(
  error: unknown,
  options: {
    readonly providerName: string;
    readonly userAborted: boolean;
    readonly timedOut: boolean;
    readonly redactor: SecretRedactor;
  },
): HttpLlmError {
  if (error instanceof HttpLlmError) return error;
  const rawMessage = error instanceof Error ? error.message : String(error);
  const safeMessage = options.redactor.redactText(rawMessage);
  if (options.userAborted) {
    return new HttpLlmError(`${options.providerName} request aborted`, {
      userMessage: "已取消本次请求。",
      aborted: true,
      retryable: false,
    });
  }
  if (options.timedOut || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))) {
    return new HttpLlmError(`${options.providerName} request timed out`, {
      userMessage: `${options.providerName} 响应超时，请检查网络或代理设置后重试。`,
      retryable: true,
    });
  }
  return new HttpLlmError(`${options.providerName} network error: ${safeMessage}`, {
    userMessage: `无法连接到 ${options.providerName}，请检查网络、服务地址或代理设置。`,
    retryable: true,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Protocol helpers (OpenAI Chat Completions & Anthropic Messages)
// ---------------------------------------------------------------------------------------------------------------

type ReadOnlyTool = ReturnType<typeof createReadOnlyMcpTools>["tools"][number];

type ParsedToolCall = {
  readonly id: string;
  readonly name: string;
  readonly rawArguments: string | Record<string, unknown>;
};

type OpenAiMessage =
  | { readonly role: "system"; readonly content: string }
  | {
      readonly role: "user";
      readonly content:
        | string
        | readonly (
            | { readonly type: "text"; readonly text: string }
            | { readonly type: "image_url"; readonly image_url: { readonly url: string } }
          )[];
    }
  | {
      readonly role: "assistant";
      readonly content: string | null;
      readonly reasoning_content?: string;
      readonly tool_calls?: readonly {
        readonly id: string;
        readonly type: "function";
        readonly function: { readonly name: string; readonly arguments: string };
      }[];
    }
  | { readonly role: "tool"; readonly tool_call_id: string; readonly content: string };

type AnthropicContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly source: { readonly type: "base64"; readonly media_type: string; readonly data: string } }
  | { readonly type: "tool_use"; readonly id: string; readonly name: string; readonly input: Record<string, unknown> }
  | { readonly type: "tool_result"; readonly tool_use_id: string; readonly content: string; readonly is_error?: boolean };

type AnthropicMessage = {
  readonly role: "user" | "assistant";
  readonly content: string | readonly AnthropicContentBlock[];
};

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_TOOL_ROUNDS = 8;
const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;
const MIN_REVISE_BUDGET_MS = 15_000;
const TEST_CONNECTION_TIMEOUT_MS = 15_000;

function extractOpenAiContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (typeof part === "object" && part !== null && "text" in part && typeof (part as { text: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

function buildOpenAiUserMessage(blocks: readonly HttpPromptBlock[]): OpenAiMessage {
  const hasImages = blocks.some((b) => b.type === "image");
  if (!hasImages) {
    const text = blocks
      .filter((b): b is { readonly type: "text"; readonly text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n\n");
    return { role: "user", content: text };
  }
  return {
    role: "user",
    content: blocks.map((block) =>
      block.type === "text"
        ? { type: "text" as const, text: block.text }
        : { type: "image_url" as const, image_url: { url: `data:${block.mimeType};base64,${block.data}` } },
    ),
  };
}

function buildAnthropicUserBlocks(blocks: readonly HttpPromptBlock[]): AnthropicContentBlock[] {
  return blocks.map((block) =>
    block.type === "text"
      ? { type: "text" as const, text: block.text }
      : {
          type: "image" as const,
          source: { type: "base64" as const, media_type: block.mimeType, data: block.data },
        },
  );
}

function buildOpenAiEndpoint(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  return clean.endsWith("/chat/completions") ? clean : `${clean}/chat/completions`;
}

function buildAnthropicEndpoint(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  return clean.endsWith("/messages") ? clean : `${clean}/messages`;
}

async function fetchJsonWithTimeout(options: {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl: typeof fetch;
  readonly hasImages: boolean;
  readonly providerName: string;
  readonly redactor: SecretRedactor;
}): Promise<Record<string, unknown>> {
  if (options.signal?.aborted) {
    throw new HttpLlmError(`${options.providerName} request aborted`, {
      userMessage: "已取消本次请求。",
      aborted: true,
    });
  }
  const controller = new AbortController();
  let timedOut = false;
  let userAborted = false;
  const onUserAbort = () => {
    userAborted = true;
    controller.abort();
  };
  options.signal?.addEventListener("abort", onUserAbort, { once: true });
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    Math.max(1000, options.timeoutMs),
  );

  try {
    const response = await options.fetchImpl(options.url, {
      method: "POST",
      headers: options.headers,
      body: JSON.stringify(options.body),
      signal: controller.signal,
    });
    const rawText = await response.text();
    if (!response.ok) {
      throw mapHttpStatusError(response.status, rawText, {
        hasImages: options.hasImages,
        providerName: options.providerName,
        redactor: options.redactor,
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new HttpLlmError(`${options.providerName} returned non-structured response`, {
        userMessage: `${options.providerName} 返回了无法解析的内容，请检查服务地址是否为兼容接口。`,
        retryable: false,
      });
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new HttpLlmError(`${options.providerName} returned invalid payload`, {
        userMessage: `${options.providerName} 返回了异常格式的内容，请检查服务地址设置。`,
        retryable: false,
      });
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw mapTransportError(error, {
      providerName: options.providerName,
      userAborted,
      timedOut,
      redactor: options.redactor,
    });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onUserAbort);
  }
}

function parseToolArgs(
  raw: string | Record<string, unknown>,
): { readonly ok: true; readonly args: Record<string, unknown> } | { readonly ok: false; readonly error: string } {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    return { ok: true, args: raw };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "Tool arguments must be an object." };
  }
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, args: {} };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return { ok: true, args: parsed as Record<string, unknown> };
    }
    return { ok: false, error: "Tool arguments must be an object." };
  } catch {
    return { ok: false, error: "Malformed tool arguments." };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Unified read-only LLM turn execution
// ---------------------------------------------------------------------------------------------------------------

export type HttpLlmTurnRequest = {
  readonly provider: ApiProviderId;
  readonly providerName: string;
  readonly protocol: ApiProviderProtocol;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string | null;
  readonly blocks: readonly HttpPromptBlock[];
  /** Optional lazy prompt builder that receives the live sessionId and TurnHandle after beginTurn. */
  readonly resolveBlocks?: (meta: { readonly sessionId: string; readonly turn: TurnHandle | null }) => readonly HttpPromptBlock[];
  readonly systemPrompt?: string;
  /** Empty array disables tools completely (used by screenshot/text transcription). */
  readonly allowedTools: readonly string[];
  readonly runtime?: ReadOnlyMcpRuntime;
  readonly timeZone: string;
  readonly displayCurrency: Currency;
  readonly timeoutMs: number;
  readonly maxToolRounds?: number;
  readonly signal?: AbortSignal;
  readonly progress?: ProgressSink;
  readonly fetchImpl?: typeof fetch;
  /** Optional post-turn verifier (e.g. V5 numeric provenance); return a follow-up prompt to revise once, or null to accept. */
  readonly reviseIf?: (candidate: {
    readonly text: string;
    readonly sessionId: string;
    readonly turn: TurnHandle;
    readonly knownAt: string;
    readonly toolCalls: number;
  }) => string | null;
};

export type HttpLlmTurnResult = {
  readonly text: string;
  readonly sessionId: string;
  readonly turn: TurnHandle | null;
  readonly knownAt: string | null;
  readonly toolCalls: number;
  readonly toolTraces: readonly ToolTrace[];
  readonly model: string;
};

export async function runHttpLlmTurn(req: HttpLlmTurnRequest): Promise<HttpLlmTurnResult> {
  const safeBaseUrl = validateApiBaseUrl(req.baseUrl, { required: true });
  const redactor = new SecretRedactor();
  if (req.apiKey) redactor.register(req.apiKey);

  const fetchImpl = req.fetchImpl ?? fetch;
  const maxToolRounds = req.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
  const deadline = Date.now() + req.timeoutMs;
  const remainingMs = () => Math.max(1000, deadline - Date.now());

  const sessionId = `http-${randomUUID()}`;
  const useTools = req.allowedTools.length > 0 && req.runtime !== undefined;
  let turn: TurnHandle | null = null;
  if (useTools && req.runtime) {
    const token = randomBytes(32).toString("base64url");
    req.runtime.server.addSession(sessionId, token, { ttlMs: 10 * 60_000, allowedTools: req.allowedTools });
    turn = req.runtime.coordinator.beginTurn(sessionId);
  }
  const allowedSet = new Set(req.allowedTools);

  let toolCallsCount = 0;
  const toolTraces: ToolTrace[] = [];
  const toolMap = new Map<string, ReadOnlyTool>();
  let exposedTools: ReadOnlyTool[] = [];

  if (useTools && req.runtime) {
    const runtime = req.runtime;
    const { tools } = createReadOnlyMcpTools({
      db: runtime.db,
      registry: runtime.registry,
      defaultDayTz: req.timeZone,
      defaultDisplayCurrency: req.displayCurrency,
      onToolCall: (event) => {
        runtime.coordinator.recordToolCall({
          sessionId: event.sessionId,
          turnId: event.turnId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          knownAt: event.knownAt,
          factIds: event.factIds,
          isError: event.isError,
          ...(event.errorCode !== undefined ? { errorCode: event.errorCode } : {}),
        });
      },
    });
    // Strict V6 enforcement: only expose explicitly allowed read-only tools.
    exposedTools = tools.filter((t) => allowedSet.has(t.name));
    for (const tool of exposedTools) toolMap.set(tool.name, tool);
  }

  const executeToolCall = async (call: ParsedToolCall): Promise<{ readonly text: string; readonly isError: boolean }> => {
    const label = LEDGER_TOOL_LABELS[call.name] ?? "查询账本";
    req.progress?.stage("tool", label);
    const tool = toolMap.get(call.name);
    if (!tool || !turn) {
      toolTraces.push({ tool: call.name, label, ok: false });
      return {
        isError: true,
        text: JSON.stringify({ error: { code: "tool_not_allowed", message: `Tool ${call.name} is not allowed.` } }),
      };
    }
    const parsed = parseToolArgs(call.rawArguments);
    if (!parsed.ok) {
      toolTraces.push({ tool: call.name, label, ok: false });
      return {
        isError: true,
        text: JSON.stringify({ error: { code: "invalid_arguments", message: parsed.error } }),
      };
    }
    try {
      const result = await tool.handler(parsed.args, {
        sessionId,
        knownAt: turn.knownAt,
        turnId: turn.turnId,
        turnIndex: turn.turnIndex,
        turnSeq: turn.turnSeq,
        toolCallId: call.id || randomUUID(),
        isSessionActive: () => !req.signal?.aborted,
      });
      toolCallsCount += 1;
      const isError = result.isError === true;
      toolTraces.push({ tool: call.name, label, ok: !isError });
      const text = result.content.map((c) => c.text).join("\n");
      req.progress?.stage("thinking");
      return { text, isError };
    } catch (error) {
      toolCallsCount += 1;
      toolTraces.push({ tool: call.name, label, ok: false });
      req.progress?.stage("thinking");
      const msg = redactor.redactText(error instanceof Error ? error.message : "Tool execution failed");
      return {
        isError: true,
        text: JSON.stringify({ error: { code: "tool_error", message: msg } }),
      };
    }
  };

  try {
    const initialBlocks = req.resolveBlocks ? req.resolveBlocks({ sessionId, turn }) : req.blocks;
    const hasImages = initialBlocks.some((b) => b.type === "image");
    req.progress?.stage("thinking");

    if (req.protocol === "openai") {
      const url = buildOpenAiEndpoint(safeBaseUrl);
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (req.apiKey) headers.Authorization = `Bearer ${req.apiKey}`;
      const messages: OpenAiMessage[] = [];
      if (req.systemPrompt) messages.push({ role: "system", content: req.systemPrompt });
      messages.push(buildOpenAiUserMessage(initialBlocks));

      const openAiTools =
        exposedTools.length > 0
          ? exposedTools.map((t) => ({
              type: "function" as const,
              function: {
                name: t.name,
                description: t.description,
                parameters: t.inputSchema ?? { type: "object", properties: {} },
              },
            }))
          : undefined;

      const runOpenAiLoop = async (): Promise<string> => {
        for (let round = 0; round <= maxToolRounds; round++) {
          if (req.signal?.aborted) {
            throw new HttpLlmError(`${req.providerName} aborted`, { userMessage: "已取消本次请求。", aborted: true });
          }
          if (Date.now() >= deadline) {
            throw new HttpLlmError(`${req.providerName} timed out`, {
              userMessage: `${req.providerName} 响应超时，请检查网络或代理设置后重试。`,
              retryable: true,
            });
          }
          const body: Record<string, unknown> = {
            model: req.model,
            messages,
            ...(openAiTools && round < maxToolRounds ? { tools: openAiTools, tool_choice: "auto" } : {}),
          };
          const payload = await fetchJsonWithTimeout({
            url,
            headers,
            body,
            timeoutMs: remainingMs(),
            ...(req.signal ? { signal: req.signal } : {}),
            fetchImpl,
            hasImages,
            providerName: req.providerName,
            redactor,
          });
          const choices = Array.isArray(payload.choices) ? payload.choices : [];
          const first = choices[0] as Record<string, unknown> | undefined;
          const message = (first?.message as Record<string, unknown> | undefined) ?? undefined;
          if (!message) {
            throw new HttpLlmError(`${req.providerName} returned empty choices`, {
              userMessage: `${req.providerName} 未返回有效回答，请稍后再试。`,
              retryable: true,
            });
          }
          const text = extractOpenAiContent(message.content);
          const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : undefined;
          const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];

          if (rawToolCalls.length === 0 || !openAiTools || round >= maxToolRounds) {
            messages.push({
              role: "assistant",
              content: text,
              ...(reasoning !== undefined ? { reasoning_content: reasoning } : {}),
            });
            return text;
          }

          const normalizedCalls = rawToolCalls
            .filter((tc): tc is Record<string, unknown> => typeof tc === "object" && tc !== null)
            .map((tc) => {
              const fn = (tc.function as Record<string, unknown> | undefined) ?? {};
              return {
                id: typeof tc.id === "string" && tc.id !== "" ? tc.id : randomUUID(),
                type: "function" as const,
                function: {
                  name: typeof fn.name === "string" ? fn.name : "",
                  arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
                },
              };
            });

          messages.push({
            role: "assistant",
            content: text || null,
            ...(reasoning !== undefined ? { reasoning_content: reasoning } : {}),
            tool_calls: normalizedCalls,
          });

          for (const tc of normalizedCalls) {
            const outcome = await executeToolCall({
              id: tc.id,
              name: tc.function.name,
              rawArguments: tc.function.arguments,
            });
            messages.push({ role: "tool", tool_call_id: tc.id, content: outcome.text });
          }
        }
        return "";
      };

      let finalText = await runOpenAiLoop();
      if (turn && req.reviseIf && deadline - Date.now() > MIN_REVISE_BUDGET_MS) {
        const revisionPrompt = req.reviseIf({
          text: finalText,
          sessionId,
          turn,
          knownAt: turn.knownAt,
          toolCalls: toolCallsCount,
        });
        if (revisionPrompt !== null) {
          req.progress?.stage("verifying");
          messages.push({ role: "user", content: revisionPrompt });
          finalText = await runOpenAiLoop();
        }
      }

      if (finalText) {
        req.progress?.stage("writing");
        req.progress?.draft(finalText);
      }
      return {
        text: finalText,
        sessionId,
        turn,
        knownAt: turn?.knownAt ?? null,
        toolCalls: toolCallsCount,
        toolTraces,
        model: req.model,
      };
    }

    // Anthropic Messages protocol
    const url = buildAnthropicEndpoint(safeBaseUrl);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "anthropic-version": ANTHROPIC_VERSION,
    };
    if (req.apiKey) headers["x-api-key"] = req.apiKey;
    const messages: AnthropicMessage[] = [{ role: "user", content: buildAnthropicUserBlocks(initialBlocks) }];
    const anthropicTools =
      exposedTools.length > 0
        ? exposedTools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.inputSchema ?? { type: "object", properties: {} },
          }))
        : undefined;

    const runAnthropicLoop = async (): Promise<string> => {
      for (let round = 0; round <= maxToolRounds; round++) {
        if (req.signal?.aborted) {
          throw new HttpLlmError(`${req.providerName} aborted`, { userMessage: "已取消本次请求。", aborted: true });
        }
        if (Date.now() >= deadline) {
          throw new HttpLlmError(`${req.providerName} timed out`, {
            userMessage: `${req.providerName} 响应超时，请检查网络或代理设置后重试。`,
            retryable: true,
          });
        }
        const body: Record<string, unknown> = {
          model: req.model,
          max_tokens: DEFAULT_ANTHROPIC_MAX_TOKENS,
          ...(req.systemPrompt ? { system: req.systemPrompt } : {}),
          messages,
          ...(anthropicTools && round < maxToolRounds ? { tools: anthropicTools } : {}),
        };
        const payload = await fetchJsonWithTimeout({
          url,
          headers,
          body,
          timeoutMs: remainingMs(),
          ...(req.signal ? { signal: req.signal } : {}),
          fetchImpl,
          hasImages,
          providerName: req.providerName,
          redactor,
        });
        const contentBlocks = Array.isArray(payload.content) ? payload.content : [];
        const textParts: string[] = [];
        const toolUses: { readonly id: string; readonly name: string; readonly input: Record<string, unknown> }[] = [];
        const normalizedBlocks: AnthropicContentBlock[] = [];

        for (const item of contentBlocks) {
          if (typeof item !== "object" || item === null) continue;
          const block = item as Record<string, unknown>;
          if (block.type === "text" && typeof block.text === "string") {
            textParts.push(block.text);
            normalizedBlocks.push({ type: "text", text: block.text });
          } else if (block.type === "tool_use" && typeof block.name === "string") {
            const id = typeof block.id === "string" && block.id !== "" ? block.id : randomUUID();
            const input =
              typeof block.input === "object" && block.input !== null && !Array.isArray(block.input)
                ? (block.input as Record<string, unknown>)
                : {};
            toolUses.push({ id, name: block.name, input });
            normalizedBlocks.push({ type: "tool_use", id, name: block.name, input });
          }
        }

        const text = textParts.join("");
        messages.push({
          role: "assistant",
          content: normalizedBlocks.length > 0 ? normalizedBlocks : [{ type: "text", text }],
        });

        if (toolUses.length === 0 || !anthropicTools || round >= maxToolRounds) {
          return text;
        }

        const toolResults: AnthropicContentBlock[] = [];
        for (const call of toolUses) {
          const outcome = await executeToolCall({
            id: call.id,
            name: call.name,
            rawArguments: call.input,
          });
          toolResults.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: outcome.text,
            ...(outcome.isError ? { is_error: true } : {}),
          });
        }
        messages.push({ role: "user", content: toolResults });
      }
      return "";
    };

    let finalText = await runAnthropicLoop();
    if (turn && req.reviseIf && deadline - Date.now() > MIN_REVISE_BUDGET_MS) {
      const revisionPrompt = req.reviseIf({
        text: finalText,
        sessionId,
        turn,
        knownAt: turn.knownAt,
        toolCalls: toolCallsCount,
      });
      if (revisionPrompt !== null) {
        req.progress?.stage("verifying");
        messages.push({ role: "user", content: [{ type: "text", text: revisionPrompt }] });
        finalText = await runAnthropicLoop();
      }
    }

    if (finalText) {
      req.progress?.stage("writing");
      req.progress?.draft(finalText);
    }
    return {
      text: finalText,
      sessionId,
      turn,
      knownAt: turn?.knownAt ?? null,
      toolCalls: toolCallsCount,
      toolTraces,
      model: req.model,
    };
  } finally {
    req.runtime?.server.removeSession(sessionId);
  }
}

export type HttpLlmInvoker = {
  runTurn(config: AiProvidersConfig, req: Omit<HttpLlmTurnRequest, "apiKey" | "fetchImpl">): Promise<HttpLlmTurnResult>;
};

export function createHttpLlmInvoker(options: {
  readonly secretStore?: SecretStore;
  readonly fetchImpl?: typeof fetch;
}): HttpLlmInvoker {
  return {
    async runTurn(config, req) {
      let secret: string | null = null;
      if (options.secretStore) {
        const saved = await options.secretStore.get(apiProviderSecretRef(req.provider));
        secret = saved?.trim() || null;
      }
      if (!secret && apiProviderRequiresKey(config, req.provider)) {
        throw new HttpLlmError(`${req.providerName} missing api key`, {
          userMessage: `${req.providerName} 尚未填写访问密钥，请在设置的「AI 服务」里填写后重试。`,
        });
      }
      return runHttpLlmTurn({
        ...req,
        apiKey: secret,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Minimal connection probe
// ---------------------------------------------------------------------------------------------------------------

export type TestApiProviderResult = {
  readonly ok: boolean;
  readonly message: string;
  readonly latencyMs?: number;
};

export async function testApiProviderConnection(options: {
  readonly config: AiProvidersConfig;
  readonly provider: ApiProviderId;
  readonly secretStore: SecretStore;
  readonly baseUrlOverride?: string;
  readonly modelOverride?: string;
  readonly keyOverride?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}): Promise<TestApiProviderResult> {
  const preset = API_PROVIDER_PRESETS[options.provider];
  const name = providerDisplayName(options.config, options.provider);
  const rawBaseUrl = options.baseUrlOverride?.trim() || effectiveApiBaseUrl(options.config, options.provider);
  const model = options.modelOverride?.trim() || effectiveApiModel(options.config, options.provider);

  if (!rawBaseUrl) {
    return { ok: false, message: "请先填写服务地址后再测试连接。" };
  }
  let safeBaseUrl: string;
  try {
    safeBaseUrl = validateApiBaseUrl(rawBaseUrl, { required: true });
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "服务地址格式不正确。" };
  }
  if (!model) {
    return { ok: false, message: "请先填写模型名称后再测试连接。" };
  }

  let apiKey: string | null = options.keyOverride?.trim() || null;
  if (!apiKey) {
    try {
      const saved = await options.secretStore.get(apiProviderSecretRef(options.provider));
      apiKey = saved?.trim() || null;
    } catch {
      apiKey = null;
    }
  }
  const effectiveConfig: AiProvidersConfig = {
    ...options.config,
    apiProviders: {
      ...options.config.apiProviders,
      [options.provider]: { ...options.config.apiProviders[options.provider], baseUrl: safeBaseUrl, model },
    },
  };
  if (!apiKey && apiProviderRequiresKey(effectiveConfig, options.provider)) {
    return { ok: false, message: "请先填写访问密钥后再测试连接。" };
  }

  const redactor = new SecretRedactor();
  if (apiKey) redactor.register(apiKey);
  const fetchImpl = options.fetchImpl ?? fetch;
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? TEST_CONNECTION_TIMEOUT_MS;

  try {
    if (preset.protocol === "openai") {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const payload = await fetchJsonWithTimeout({
        url: buildOpenAiEndpoint(safeBaseUrl),
        headers,
        body: {
          model,
          messages: [{ role: "user", content: "Reply with OK." }],
          max_tokens: 16,
        },
        timeoutMs,
        fetchImpl,
        hasImages: false,
        providerName: name,
        redactor,
      });
      if (!Array.isArray(payload.choices) || payload.choices.length === 0) {
        return { ok: false, message: `${name} 未返回有效回答，请核对服务地址与模型名称。` };
      }
    } else {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "anthropic-version": ANTHROPIC_VERSION,
      };
      if (apiKey) headers["x-api-key"] = apiKey;
      const payload = await fetchJsonWithTimeout({
        url: buildAnthropicEndpoint(safeBaseUrl),
        headers,
        body: {
          model,
          max_tokens: 16,
          messages: [{ role: "user", content: [{ type: "text", text: "Reply with OK." }] }],
        },
        timeoutMs,
        fetchImpl,
        hasImages: false,
        providerName: name,
        redactor,
      });
      if (!Array.isArray(payload.content) || payload.content.length === 0) {
        return { ok: false, message: `${name} 未返回有效回答，请核对服务地址与模型名称。` };
      }
    }
    const latencyMs = Math.max(1, Date.now() - started);
    return {
      ok: true,
      latencyMs,
      message: `连接正常，模型 ${model} 可用（耗时 ${latencyMs} 毫秒）。`,
    };
  } catch (error) {
    if (error instanceof HttpLlmError) {
      return { ok: false, message: error.userMessage };
    }
    return { ok: false, message: `无法连接到 ${name}，请检查网络、服务地址或代理设置。` };
  }
}
