import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  type AdapterLaunchConfig,
  type AiProviderId,
  buildAdapterLaunchConfig,
  LockedAcpSession,
  type ReadOnlyMcpRuntime,
  startReadOnlyMcpRuntime,
  verifyNumericProvenance,
} from "@chaosland/ai";
import type { Currency, Instant } from "@chaosland/kernel";
import type { McpToolCallContext, McpToolDefinition } from "@chaosland/mcp";
import {
  type B2PageTranscription,
  type Cell,
  type PositionField,
  SCREEN_MARKETS,
  type ScreenMarket,
  type TranscribedPosition,
} from "@chaosland/screenshot";
import { ASSISTANT_QA_LABEL, citedFactIds, collectFactDetails, type QaAnswer, segmentize } from "./advisor-engine.js";
import { formatLocalTime } from "./cognition-service.js";
import type { LedgerMode } from "./desktop-protocol.js";

// Bridge between chaosland-host and the user's own, unmodified local assistant (v1: Claude only).
//
// - The assistant runs through the locked adapter (`buildAdapterLaunchConfig` + `LockedAcpSession`): no built-in tools,
//   one loopback read-only data service, a per-question session password, sanitized environment. It never receives
//   or forwards any login data; the assistant signs in with its own official flow (decision 7). `--hide-claude-auth`
//   is never passed (the lock rejects it).
// - The assistant only sees read-only ledger tools. It cannot save anything: thesis suggestions it writes are turned
//   into pending suggestions here on the host via `note_propose`, which the user must accept in the UI.
// - Every number in an answer must carry a ledger source that passes `verifyNumericProvenance`; otherwise the answer
//   is withheld.

/** The fixed read-only tools the assistant may call (all inside the lock's read-only allow-list). */
export const ASSISTANT_ALLOWED_TOOLS: readonly string[] = [
  "holdings_get",
  "holdings_changes",
  "accounts_list",
  "instrument_search",
  "prices_history",
  "fundamentals_get",
  "metrics_get",
  "lineage",
  "calc",
];

const WITHHELD_TEXT = "这次回答里有数字没能核对出处，为了不给你错误的信息，已经停止显示。请稍后再试。";

export type AssistantAdapterLocation = {
  /** Entry script of the pinned adapter package (Claude). */
  readonly adapterEntryPath: string;
  /** A plain runtime used to start it; never the app's own binary (that would need a forbidden switch). */
  readonly bundledNodePath?: string;
};

export type AssistantBridgeOptions = {
  readonly mode: LedgerMode;
  readonly ledgerPath: string;
  /** Empty private folder used as the assistant's working folder (it has no file tools anyway). */
  readonly workDir: string;
  readonly timeZone: string;
  readonly displayCurrency: () => Currency;
  readonly sourceEnv: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
  readonly promptTimeoutMs?: number;
  /** Where the pinned adapter is; null when it is not available on this computer. */
  readonly locateAdapter?: (provider: AiProviderId) => AssistantAdapterLocation | null;
  /**
   * Test seam: replaces the start command of an already validated launch config (e.g. a local stand-in script).
   * The lock validates the config again when starting, so the lock rules still apply.
   */
  readonly launchOverride?: (config: AdapterLaunchConfig) => AdapterLaunchConfig;
};

/** Default adapter lookup: the pinned adapter package, if it is installed next to the app. */
export function locatePinnedAdapter(provider: AiProviderId): AssistantAdapterLocation | null {
  if (provider !== "claude") return null;
  try {
    const require = createRequire(import.meta.url);
    return { adapterEntryPath: require.resolve("@zed-industries/claude-code-acp") };
  } catch {
    return null;
  }
}

type PromptBlock =
  { readonly type: "text"; readonly text: string } | { readonly type: "image"; readonly mimeType: string; readonly data: string };

export const ASSISTANT_TRANSCRIBE_MODEL = "本机 AI 助手（已锁定只读）";

const TRANSCRIBE_PROMPT = [
  "你是用户本机的截图抄写助手。请只抄写这张券商持仓截图上看得到的内容，不要计算、不要补全、不要猜测，也不要调用任何工具。",
  "只输出一个 JSON 对象，不要输出其他文字，格式如下：",
  '{"broker":"截图上的券商名或null","account":"截图上的账户名或null","positions":[{"market":"US|HK|CN|CRYPTO|OTHER","name":"名称原文","currency":"币种原文或null","qty":"数量原文","price":"现价原文或null","marketValue":"市值原文或null","legible":true}]}',
  "每个数字都按截图上的字符原样抄写（保留逗号、小数位和单位字样）；看不清的字段写 null，并把该行 legible 写成 false。",
].join("\n");

const RAW_CELL_RE = /^[0-9０-９.,，．+\-−万亿千百KkMmBb%％$¥￥HKDUSDCNY ]{1,40}$/u;

function rawCell(value: unknown, legible: boolean): Cell | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const raw = String(value).trim();
  if (raw.length === 0) return undefined;
  // Anything that is not plainly a number as shown on screen is kept but marked as not legible (it then blocks the
  // draft until the user types it in).
  const ok = RAW_CELL_RE.test(raw);
  return { raw: raw.slice(0, 40), parsed: null, decimals: null, source: "screen", legible: legible && ok };
}

/** Turns the assistant's reply into a page transcription (or null when the reply is unusable). */
export function transcriptionFromReply(
  text: string,
  input: { readonly sha256: string; readonly at: Instant },
): B2PageTranscription | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.positions)) return null;
  const shortText = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim().slice(0, 60) : null);
  const positions: TranscribedPosition[] = [];
  for (const item of obj.positions.slice(0, 200)) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const market = (SCREEN_MARKETS as readonly string[]).includes(String(row.market)) ? (row.market as ScreenMarket) : "OTHER";
    const legible = row.legible !== false;
    const fields: Partial<Record<PositionField, Cell>> = {};
    const qty = rawCell(row.qty, legible);
    const price = rawCell(row.price, legible);
    const mv = rawCell(row.marketValue, legible);
    if (qty) fields.qty = qty;
    if (price) fields.price = price;
    if (mv) fields.marketValue = mv;
    const name = shortText(row.name);
    positions.push({ market, nameShown: name, nameLegible: legible && name !== null, currency: shortText(row.currency), fields });
  }
  return {
    source: {
      kind: "screenshot",
      fileSha256: input.sha256,
      extractedAt: input.at,
      model: ASSISTANT_TRANSCRIBE_MODEL,
      promptVersion: "assistant-transcribe-1",
    },
    account: {
      brokerShown: shortText(obj.broker),
      accountShown: shortText(obj.account),
      accountTypeShown: null,
      currencyShown: null,
    },
    summary: {},
    positions,
    ...(positions.length === 0 ? { pageUnreadable: true } : {}),
  };
}

export type AssistantTurnResult = {
  readonly text: string;
  readonly knownAt: Instant;
  readonly sessionId: string;
  readonly turn: { readonly turnId: string; readonly turnIndex: number; readonly turnSeq: number; readonly knownAt: Instant };
  readonly toolCalls: number;
};

function knownTickersOf(runtime: ReadOnlyMcpRuntime): string[] {
  try {
    const rows = runtime.db.prepare("SELECT symbol FROM instrument").all() as { symbol: string }[];
    return rows.map((r) => r.symbol);
  } catch {
    return [];
  }
}

function questionPrompt(question: string, footer: string): string {
  return [
    "你是用户本机的持仓问答助手，只能使用已提供的只读账本工具，不能修改任何数据，也不提供任何交易操作或买卖建议。",
    "回答要求：用简体中文、通俗易懂；回答里出现的每一个数字，都必须紧跟它在工具结果里的出处标记，写成 [fact:事实编号]；",
    "需要计算的比例或差值，先用 calc 工具算出来再引用它返回的事实编号；不要写任何没有出处的数字。",
    `本轮数据截止：${footer}。`,
    `用户的问题：${question}`,
  ].join("\n");
}

function suggestionPrompt(notePath: string, content: string): string {
  return [
    "你是用户本机的持仓逻辑复核助手，只能使用已提供的只读账本工具，不能保存任何内容，也不提供交易操作。",
    "请阅读下面这份持仓逻辑，提出最多 3 条修改建议，帮助用户把逻辑写得更完整、可以被验证。",
    "只输出一个 JSON 数组，不要输出其他文字。数组里每一项是以下三种格式之一：",
    '{"kind":"frontmatter","set":{"status"?:…,"review_by"?:"YYYY-MM-DD","falsifiers"?:["…"]}}',
    '{"kind":"section","heading":"小节标题","content":"新的小节内容"}',
    `持仓逻辑位置：${notePath}`,
    "持仓逻辑内容：",
    content,
  ].join("\n");
}

/** Extracts the suggested changes from the assistant's reply (a JSON array, possibly inside a code fence). */
export function parseSuggestedPatches(text: string): Record<string, unknown>[] {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((p): p is Record<string, unknown> => typeof p === "object" && p !== null && !Array.isArray(p))
    .filter((p) => p.kind === "frontmatter" || p.kind === "section")
    .slice(0, 3);
}

export class AssistantBridge {
  readonly #o: AssistantBridgeOptions;
  readonly #now: () => Date;
  #runtime: Promise<ReadOnlyMcpRuntime> | null = null;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: AssistantBridgeOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
  }

  /** Whether a locked assistant can be started for the given ready provider. */
  available(readyProviders: readonly string[]): boolean {
    return readyProviders.includes("claude") && this.#locate() !== null;
  }

  #locate(): AssistantAdapterLocation | null {
    return (this.#o.locateAdapter ?? locatePinnedAdapter)("claude");
  }

  #ensureRuntime(): Promise<ReadOnlyMcpRuntime> {
    if (!this.#runtime) {
      this.#runtime = startReadOnlyMcpRuntime({
        ledgerPath: this.#o.ledgerPath,
        now: this.#now,
        timeZone: this.#o.timeZone,
        defaultDayTz: this.#o.timeZone,
        defaultDisplayCurrency: this.#o.displayCurrency(),
      }).catch((error: unknown) => {
        this.#runtime = null;
        throw error;
      });
    }
    return this.#runtime;
  }

  /** Questions run one at a time (each starts its own locked assistant process). */
  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** One locked turn: new session password, one turn cut-off, the assistant's reply text. */
  async #turn(
    runtime: ReadOnlyMcpRuntime,
    prompt: (footer: string) => string | readonly PromptBlock[],
  ): Promise<AssistantTurnResult> {
    const location = this.#locate();
    if (!location) throw new Error("assistant adapter unavailable");
    const sessionId = `assist-${randomUUID()}`;
    const token = randomBytes(32).toString("base64url");
    runtime.server.addSession(sessionId, token, { ttlMs: 10 * 60_000, allowedTools: ASSISTANT_ALLOWED_TOOLS });
    let acp: LockedAcpSession | null = null;
    try {
      const handle = runtime.coordinator.beginTurn(sessionId);
      const turn = { turnId: handle.turnId, turnIndex: handle.turnIndex, turnSeq: handle.turnSeq, knownAt: handle.knownAt };
      let config = buildAdapterLaunchConfig({
        provider: "claude",
        mcpUrl: runtime.server.url,
        sessionToken: token,
        sourceEnv: this.#o.sourceEnv,
        adapterEntryPath: location.adapterEntryPath,
        ...(location.bundledNodePath ? { bundledNodePath: location.bundledNodePath } : {}),
        allowedMcpTools: ASSISTANT_ALLOWED_TOOLS,
      });
      if (this.#o.launchOverride) config = this.#o.launchOverride(config);
      acp = LockedAcpSession.spawn(config, { allowedMcpTools: ASSISTANT_ALLOWED_TOOLS });
      await acp.initialize(15_000);
      const created = await acp.newSession({ cwd: this.#o.workDir, timeoutMs: 15_000 });
      const acpSessionId = typeof created.sessionId === "string" ? created.sessionId : "";
      if (!acpSessionId) throw new Error("assistant did not open a session");
      const body = prompt(formatLocalTime(handle.knownAt, this.#o.timeZone));
      const timeoutMs = this.#o.promptTimeoutMs ?? 120_000;
      if (typeof body === "string") await acp.prompt(acpSessionId, body, timeoutMs);
      // A picture goes as a standard prompt block next to the text (still the same locked session).
      else await acp.sendRequest("session/prompt", { sessionId: acpSessionId, prompt: body }, timeoutMs);
      const text = acp
        .getSessionUpdates()
        .filter((u) => u.sessionUpdate === "agent_message_chunk" && typeof u.text === "string")
        .map((u) => u.text)
        .join("");
      const toolCalls = acp.getSessionUpdates().filter((u) => u.sessionUpdate === "tool_call").length;
      return { text, knownAt: handle.knownAt, sessionId, turn, toolCalls };
    } finally {
      try {
        await acp?.close();
      } catch {
        // The process is gone already.
      }
      runtime.server.removeSession(sessionId);
    }
  }

  /** Answers a holdings question with the locked assistant; every number is checked against its ledger source. */
  ask(question: string): Promise<QaAnswer> {
    return this.#serial(async () => {
      const runtime = await this.#ensureRuntime();
      const result = await this.#turn(runtime, (footer) => questionPrompt(question, footer));
      const footer = `数据截止至 ${formatLocalTime(result.knownAt, this.#o.timeZone)}`;
      const usage = `本次由本机 AI 助手调用 ${result.toolCalls} 次只读账本查询`;
      const verdict = verifyNumericProvenance(result.text, runtime.registry, {
        sessionId: result.sessionId,
        turn: result.turn,
        knownTickers: knownTickersOf(runtime),
      });
      const text = result.text.trim();
      if (!verdict.valid || text.length === 0) {
        return {
          ledgerMode: this.#o.mode,
          question,
          answered: false,
          paragraphs: [
            [{ type: "text", text: text.length === 0 ? "本机 AI 助手这次没有给出回答，请稍后再试。" : WITHHELD_TEXT }],
          ],
          factDetails: {},
          footer,
          usage,
          modeLabel: ASSISTANT_QA_LABEL,
          engine: "assistant",
          verified: false,
        };
      }
      const cited = citedFactIds(text);
      return {
        ledgerMode: this.#o.mode,
        question,
        answered: true,
        paragraphs: text
          .split(/\n+/)
          .filter((line) => line.trim().length > 0)
          .map((line) => segmentize(line)),
        factDetails: collectFactDetails(runtime.registry, cited, this.#o.timeZone, { db: runtime.db }),
        footer,
        usage,
        modeLabel: ASSISTANT_QA_LABEL,
        engine: "assistant",
        verified: true,
      };
    });
  }

  /**
   * Asks the locked assistant for thesis suggestions and turns them into pending suggestions with `note_propose`
   * (bound to the same turn cut-off). Nothing is saved until the user accepts a suggestion.
   */
  suggest(thesis: { readonly notePath: string; readonly content: string }, proposeTool: McpToolDefinition): Promise<number> {
    return this.#serial(async () => {
      const runtime = await this.#ensureRuntime();
      const result = await this.#turn(runtime, () => suggestionPrompt(thesis.notePath, thesis.content));
      const patches = parseSuggestedPatches(result.text);
      let created = 0;
      for (const [i, patch] of patches.entries()) {
        const context: McpToolCallContext = {
          sessionId: result.sessionId,
          knownAt: result.knownAt,
          turnId: result.turn.turnId,
          turnIndex: result.turn.turnIndex,
          turnSeq: result.turn.turnSeq,
          toolCallId: `${result.turn.turnId}-propose-${i + 1}`,
          isSessionActive: () => true,
        };
        const out = await proposeTool.handler({ path: thesis.notePath, patch }, context);
        if (!out.isError) created += 1;
      }
      return created;
    });
  }

  /**
   * Reads one screenshot with the locked assistant. The reply is untrusted: only the raw characters of each cell are
   * kept (numbers are parsed again by code), the fingerprint is set from the picture itself, and the result still has
   * to pass every draft check and be confirmed row by row by the user.
   */
  transcribe(input: {
    readonly bytes: Uint8Array;
    readonly sha256: string;
    readonly mediaType: "image/png" | "image/jpeg";
    readonly at: Instant;
  }): Promise<B2PageTranscription> {
    return this.#serial(async () => {
      const runtime = await this.#ensureRuntime();
      const result = await this.#turn(runtime, () => [
        { type: "image", mimeType: input.mediaType, data: Buffer.from(input.bytes).toString("base64") },
        { type: "text", text: TRANSCRIBE_PROMPT },
      ]);
      const transcription = transcriptionFromReply(result.text, { sha256: input.sha256, at: input.at });
      if (!transcription) throw new Error("assistant reply is not a transcription");
      return transcription;
    });
  }

  async close(): Promise<void> {
    const runtime = this.#runtime;
    this.#runtime = null;
    if (runtime) await (await runtime.catch(() => null))?.close();
  }
}
