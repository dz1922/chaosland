import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, sep } from "node:path";
import {
  type AdapterLaunchConfig,
  type AiProviderId,
  buildAdapterLaunchConfig,
  LOCKED_ADAPTER_VERSIONS,
  LockedAcpSession,
  type ReadOnlyMcpRuntime,
  sanitizePathEnv,
  startReadOnlyMcpRuntime,
  verifyLockedAdapterVersion,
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
import { ASSISTANT_OUTER_MARGIN_MS, ASSISTANT_TURN_BUDGET_MS } from "./feature-protocol.js";

export { ASSISTANT_OUTER_MARGIN_MS, ASSISTANT_TURN_BUDGET_MS };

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

const WITHHELD_TEXT = "数字出处核对未通过，未显示。";

export type AssistantAdapterLocation = {
  /** Entry script of the pinned adapter package (Claude). */
  readonly adapterEntryPath: string;
  /** A plain system runtime used to start it; never the app's own binary (that would need a forbidden switch). */
  readonly bundledNodePath?: string;
  /** Exact version read from the installed adapter package (already checked against the lock). */
  readonly adapterVersion?: string;
};

/** After asking the assistant process to stop, it is force-stopped if still running after this long. */
const TERMINATE_GRACE_MS = 2_000;

export type AssistantBridgeOptions = {
  readonly mode: LedgerMode;
  readonly ledgerPath: string;
  /** Empty private folder used as the assistant's working folder (it has no file tools anyway). */
  readonly workDir: string;
  readonly timeZone: string;
  readonly displayCurrency: () => Currency;
  readonly sourceEnv: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
  /** Test seam: overrides the total turn budget (milliseconds) for every kind of request. */
  readonly promptTimeoutMs?: number;
  /** Where the pinned adapter is; null when it is not available on this computer. */
  readonly locateAdapter?: (provider: AiProviderId) => AssistantAdapterLocation | null;
  /**
   * Test seam: replaces the start command of an already validated launch config (e.g. a local stand-in script).
   * The lock validates the config again when starting, so the lock rules still apply.
   */
  readonly launchOverride?: (config: AdapterLaunchConfig) => AdapterLaunchConfig;
};

/** A refusal with a plain message for the user (e.g. the assistant cannot read pictures). */
export class AssistantUserError extends Error {
  readonly userMessage: string;
  constructor(userMessage: string, detail?: string) {
    super(detail ?? userMessage);
    this.name = "AssistantUserError";
    this.userMessage = userMessage;
  }
}

const ADAPTER_BIN_NAME = "claude-agent-acp";
const ADAPTER_BIN_PATH = "dist/index.js";
const MIN_NODE_MAJOR = 22;
const EXTRA_NODE_DIRS: readonly string[] = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** True for the app's own binary (Electron or anything inside an app bundle): never used to start the adapter. */
function isAppBinary(realPath: string): boolean {
  if (realPath.includes(`.app${sep}Contents${sep}`) || /electron/i.test(realPath.split(sep).pop() ?? "")) return true;
  // Inside the app, the current binary is the app itself. Outside it (tests, scripts run by plain node) the current
  // binary is a clean runtime and may be used.
  if (!process.versions.electron) return false;
  let self = process.execPath;
  try {
    self = realpathSync(process.execPath);
  } catch {
    // keep the unresolved path
  }
  return realPath === self;
}

/** Folders searched for a system `node`: the sanitized search path first, then the standard install folders. */
function nodeSearchDirs(sourceEnv: Readonly<Record<string, string | undefined>>): string[] {
  const searchPath = sanitizePathEnv(Object.hasOwn(sourceEnv, "PATH") ? sourceEnv.PATH : undefined);
  return [...searchPath.split(":"), ...EXTRA_NODE_DIRS].filter((d, i, all) => isAbsolute(d) && all.indexOf(d) === i);
}

/** Candidate system `node` files (resolved, never the app's own binary). Only checks files; never starts anything. */
function systemNodeCandidates(sourceEnv: Readonly<Record<string, string | undefined>>): string[] {
  const out: string[] = [];
  for (const dir of nodeSearchDirs(sourceEnv)) {
    const candidate = join(dir, "node");
    if (!isExecutableFile(candidate)) continue;
    let real: string;
    try {
      real = realpathSync(candidate);
    } catch {
      continue;
    }
    if (isAppBinary(real) || out.includes(real)) continue;
    out.push(real);
  }
  return out;
}

/**
 * A clean system `node` (version 22 or newer) found on the sanitized search path. The app's own binary is never
 * used (it would need `ELECTRON_RUN_AS_NODE`, which the lock forbids), and the version probe runs with a minimal
 * environment. This starts the runtime once to read its version: it is only called right before the assistant is
 * really started, never from a status check (see `isPinnedAdapterInstalled`).
 */
export function locateSystemNode(sourceEnv: Readonly<Record<string, string | undefined>> = process.env): string | null {
  for (const real of systemNodeCandidates(sourceEnv)) {
    try {
      const out = execFileSync(real, ["--version"], {
        env: { PATH: "/usr/bin:/bin" },
        timeout: 5_000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      const major = Number(/^v(\d+)\./.exec(out)?.[1] ?? "0");
      if (major >= MIN_NODE_MAJOR) return real;
    } catch {
      // not a usable runtime
    }
  }
  return null;
}

/** Status-check variant of `locateSystemNode`: true when a system `node` file exists. Starts no program at all. */
export function hasSystemNodeFile(sourceEnv: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return systemNodeCandidates(sourceEnv).length > 0;
}

export type PinnedAdapterLookup = {
  /** Resolves a package path the same way the app does (test seam). */
  readonly resolve?: (request: string) => string;
  /** Finds the runtime to start the adapter with (test seam). */
  readonly findNode?: () => string | null;
};

/**
 * Reads only the installed pinned adapter package: its `package.json` must name the locked package at exactly the
 * locked version, and its start script must be the package's own `dist/index.js` (a plain file inside the package).
 * Pure file reads: no program is started.
 */
function readPinnedAdapterPackage(
  resolveOverride: ((request: string) => string) | undefined,
): { readonly entry: string; readonly version: string } | null {
  const spec = LOCKED_ADAPTER_VERSIONS.claude;
  try {
    const resolve = resolveOverride ?? createRequire(import.meta.url).resolve;
    const pkgPath = resolve(`${spec.packageOrBinary}/package.json`);
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown; version?: unknown; bin?: unknown };
    if (pkg.name !== spec.packageOrBinary || typeof pkg.version !== "string") return null;
    if (!verifyLockedAdapterVersion("claude", pkg.version).ok) return null;
    const bin = typeof pkg.bin === "object" && pkg.bin !== null ? (pkg.bin as Record<string, unknown>)[ADAPTER_BIN_NAME] : null;
    if (bin !== ADAPTER_BIN_PATH) return null;
    const root = dirname(pkgPath);
    const entry = join(root, "dist", "index.js");
    if (!statSync(entry).isFile()) return null;
    const realEntry = realpathSync(entry);
    if (!realEntry.startsWith(`${realpathSync(root)}${sep}`)) return null;
    return { entry: realEntry, version: pkg.version };
  } catch {
    return null;
  }
}

/**
 * Default adapter lookup: the pinned adapter package installed with the app (see `readPinnedAdapterPackage`), plus a
 * clean system runtime whose version is checked by starting it once. Used only right before the assistant is really
 * started; anything else means the assistant is not available (never a different version).
 */
export function locatePinnedAdapter(provider: AiProviderId, lookup: PinnedAdapterLookup = {}): AssistantAdapterLocation | null {
  if (provider !== "claude") return null;
  const pkg = readPinnedAdapterPackage(lookup.resolve);
  if (!pkg) return null;
  try {
    const node = (lookup.findNode ?? (() => locateSystemNode()))();
    if (!node) return null;
    return { adapterEntryPath: pkg.entry, bundledNodePath: node, adapterVersion: pkg.version };
  } catch {
    return null;
  }
}

export type PinnedAdapterInstallLookup = {
  /** Resolves a package path the same way the app does (test seam). */
  readonly resolve?: (request: string) => string;
  /** True when a system runtime file exists (test seam); must never start a program. */
  readonly hasNodeFile?: () => boolean;
};

/**
 * Status check for Settings and the first-run guide: reads only install data (the pinned package's `package.json`,
 * its entry file, and whether a runtime file exists on the cleaned search path / standard folders). It never starts
 * any program; the runtime version is still checked by `locatePinnedAdapter` right before a real conversation.
 */
export function isPinnedAdapterInstalled(provider: AiProviderId, lookup: PinnedAdapterInstallLookup = {}): boolean {
  if (provider !== "claude") return false;
  if (readPinnedAdapterPackage(lookup.resolve) === null) return false;
  try {
    return (lookup.hasNodeFile ?? (() => hasSystemNodeFile()))() === true;
  } catch {
    return false;
  }
}

type PromptBlock =
  { readonly type: "text"; readonly text: string } | { readonly type: "image"; readonly mimeType: string; readonly data: string };

export const ASSISTANT_TRANSCRIBE_MODEL = "本机 AI 助手（已锁定只读）";

const TRANSCRIBE_PROMPT = [
  "你是用户本机的截图抄写助手。请只抄写这张券商持仓截图上看得到的内容，不要计算、不要补全、不要猜测，也不要调用任何工具。",
  "只输出一个 JSON 对象，不要输出其他文字，格式如下：",
  '{"broker":"截图上的券商名或null","account":"截图上的账户名或null","positions":[{"market":"US|HK|CN|CRYPTO|OTHER","name":"名称原文","currency":"币种原文或null","qty":"数量原文","price":"现价原文或null","marketValue":"市值原文或null","legible":true}]}',
  "每个数字都按截图上的字符原样抄写（保留逗号、小数位和单位字样）。画面上本来就没有的字段写 null；",
  "只要这一行有任何字段看不清，就把该行 legible 写成 false（看不清的字段写 null）。每一行都必须写 legible（true 或 false）。",
].join("\n");

const RAW_CELL_RE = /^[0-9０-９.,，．+\-−万亿千百KkMmBb%％$¥￥HKDUSDCNY ]{1,40}$/u;
const MAX_REPLY_ROWS = 200;

/** Thrown inside the reply check: the whole page is unusable (never silently dropped row by row). */
class UnusableReply extends Error {}

/**
 * One figure of a row. `null` with a readable row means "the screen does not show this column"; anything that is not
 * plainly a number on screen, or any figure of a row marked unreadable, becomes an unreadable cell (a block that can
 * never be waived). Any other value type makes the whole reply unusable.
 */
function rawCell(value: unknown, rowLegible: boolean): Cell | undefined {
  if (value === undefined || value === null) {
    // Unreadable row: the missing figure is unreadable (blocks), not "not shown".
    return rowLegible ? undefined : { raw: null, parsed: null, decimals: null, source: "screen", legible: false };
  }
  if (typeof value !== "string" && typeof value !== "number") throw new UnusableReply("cell type");
  if (typeof value === "number" && !Number.isFinite(value)) throw new UnusableReply("cell number");
  const raw = String(value).trim();
  if (raw.length === 0) {
    return rowLegible ? undefined : { raw: null, parsed: null, decimals: null, source: "screen", legible: false };
  }
  const ok = RAW_CELL_RE.test(raw);
  return { raw: raw.slice(0, 40), parsed: null, decimals: null, source: "screen", legible: rowLegible && ok };
}

function optionalText(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw new UnusableReply("text type");
  const t = v.trim();
  return t.length > 0 ? t.slice(0, 60) : null;
}

/**
 * Turns the assistant's reply into a page transcription, or null when the reply is unusable. The check is strict:
 * - the reply must be one JSON object with a `positions` list;
 * - every row must be an object with an explicit boolean `legible` (missing or not a boolean → the whole page is
 *   refused; it is never assumed readable);
 * - a field of the wrong type (not text / number / null) refuses the whole page (rows are never silently skipped);
 * - an unreadable row produces unreadable cells and an unreadable name, so it can only be committed after the user
 *   types the figures in; a readable row with `null` simply means the column is not shown on screen (the draft checks
 *   still require the name and quantity).
 */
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
  if (!Array.isArray(obj.positions) || obj.positions.length > MAX_REPLY_ROWS) return null;
  try {
    const positions: TranscribedPosition[] = [];
    for (const item of obj.positions) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) throw new UnusableReply("row type");
      const row = item as Record<string, unknown>;
      if (typeof row.legible !== "boolean") throw new UnusableReply("row legible");
      const legible = row.legible;
      if (typeof row.market !== "string" || !(SCREEN_MARKETS as readonly string[]).includes(row.market)) {
        throw new UnusableReply("market value");
      }
      const market = row.market as ScreenMarket;
      const fields: Partial<Record<PositionField, Cell>> = {};
      const qty = rawCell(row.qty, legible);
      const price = rawCell(row.price, legible);
      const mv = rawCell(row.marketValue, legible);
      if (qty) fields.qty = qty;
      if (price) fields.price = price;
      if (mv) fields.marketValue = mv;
      const name = optionalText(row.name);
      positions.push({
        market,
        nameShown: name,
        nameLegible: legible && name !== null,
        currency: optionalText(row.currency),
        fields,
      });
    }
    return {
      source: {
        kind: "screenshot",
        fileSha256: input.sha256,
        extractedAt: input.at,
        model: ASSISTANT_TRANSCRIBE_MODEL,
        promptVersion: "assistant-transcribe-2",
      },
      account: {
        brokerShown: optionalText(obj.broker),
        accountShown: optionalText(obj.account),
        accountTypeShown: null,
        currencyShown: null,
      },
      summary: {},
      positions,
      ...(positions.length === 0 ? { pageUnreadable: true } : {}),
    };
  } catch (error) {
    if (error instanceof UnusableReply) return null;
    throw error;
  }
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

function questionPrompt(question: string, footer: string, viewHint?: string): string {
  return [
    "你是用户本机的持仓问答助手，只能使用已提供的只读账本工具，不能修改任何数据，也不提供任何交易操作或买卖建议。",
    "回答要求：用简体中文、通俗易懂；回答里出现的每一个数字，都必须紧跟它在工具结果里的出处标记，写成 [fact:事实编号]；",
    "需要计算的比例或差值，先用 calc 工具算出来再引用它返回的事实编号；不要写任何没有出处的数字。",
    `本轮数据截止：${footer}。`,
    ...(viewHint ? [`作为背景（用户明确指定时以问题为准）：${viewHint}`] : []),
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

type TurnKind = keyof typeof ASSISTANT_TURN_BUDGET_MS;

type TurnOptions = {
  readonly kind: TurnKind;
  /** Absolute time (ms) by which the whole turn must be finished; the process is stopped then. */
  readonly deadline: number;
  readonly signal?: AbortSignal;
};

const IMAGE_UNSUPPORTED_MESSAGE = "本机 AI 暂不能读图，请手动录入。";
const TIMED_OUT_MESSAGE = "本机 AI 超时，已停止。";
const CANCELLED_MESSAGE = "已取消识别。";

/** The prompt finished normally only with `end_turn`; anything else (cancelled, refusal, cut short) is refused. */
const ACCEPTED_STOP_REASONS: ReadonlySet<string> = new Set(["end_turn"]);

function imageSupported(init: Record<string, unknown>): boolean {
  const caps = init.agentCapabilities;
  if (typeof caps !== "object" || caps === null) return false;
  const prompt = (caps as Record<string, unknown>).promptCapabilities;
  return typeof prompt === "object" && prompt !== null && (prompt as Record<string, unknown>).image === true;
}

/** Waits for `promise`, but gives up at `deadline` or when `signal` fires (whichever comes first). */
function withinBudget<T>(promise: Promise<T>, deadline: number, signal: AbortSignal | undefined): Promise<T> {
  // A late failure of the abandoned work is expected once we gave up on it (never an unhandled error).
  promise.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AssistantUserError(CANCELLED_MESSAGE, "cancelled"));
      return;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      reject(new AssistantUserError(TIMED_OUT_MESSAGE, "timed out"));
      return;
    }
    const onAbort = () => {
      cleanup();
      reject(new AssistantUserError(CANCELLED_MESSAGE, "cancelled"));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new AssistantUserError(TIMED_OUT_MESSAGE, "timed out"));
    }, remaining);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

/** Stops the assistant process: polite stop first, then a forced stop if it is still running. */
async function terminate(acp: LockedAcpSession): Promise<void> {
  const exited = acp.close().then(
    () => true,
    () => true,
  );
  const graceful = await Promise.race([exited, new Promise<false>((r) => setTimeout(() => r(false), TERMINATE_GRACE_MS))]);
  if (graceful || acp.isTerminated()) return;
  const pid = acp.pid;
  if (pid !== undefined) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  await Promise.race([exited, new Promise((r) => setTimeout(r, TERMINATE_GRACE_MS))]);
}

export class AssistantBridge {
  readonly #o: AssistantBridgeOptions;
  readonly #now: () => Date;
  #runtime: Promise<ReadOnlyMcpRuntime> | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  #location: { readonly at: number; readonly value: AssistantAdapterLocation | null } | null = null;
  readonly #active = new Set<LockedAcpSession>();

  constructor(options: AssistantBridgeOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
  }

  /** Whether a locked assistant can be started for the given ready provider. */
  available(readyProviders: readonly string[]): boolean {
    return readyProviders.includes("claude") && this.#locate() !== null;
  }

  #locate(): AssistantAdapterLocation | null {
    if (this.#o.locateAdapter) return this.#o.locateAdapter("claude");
    // The lookup starts a short version check of the system runtime: remember the answer for a minute.
    if (this.#location && Date.now() - this.#location.at < 60_000) return this.#location.value;
    const value = locatePinnedAdapter("claude");
    this.#location = { at: Date.now(), value };
    return value;
  }

  #budget(kind: TurnKind): number {
    return this.#o.promptTimeoutMs ?? ASSISTANT_TURN_BUDGET_MS[kind];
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

  /**
   * Requests run one at a time (each starts its own locked assistant process). The time budget starts when the
   * request arrives (not when it gets its turn), so a request waiting in line can never outlive the window's wait.
   */
  #serial<T>(kind: TurnKind, signal: AbortSignal | undefined, fn: (turn: TurnOptions) => Promise<T>): Promise<T> {
    const turn: TurnOptions = { kind, deadline: Date.now() + this.#budget(kind), ...(signal ? { signal } : {}) };
    const job = () =>
      withinBudget(
        Promise.resolve().then(() => {
          // Waited in line past the budget (or cancelled meanwhile): never start a process for it.
          if (signal?.aborted) throw new AssistantUserError(CANCELLED_MESSAGE, "cancelled");
          if (Date.now() >= turn.deadline) throw new AssistantUserError(TIMED_OUT_MESSAGE, "timed out");
          return fn(turn);
        }),
        turn.deadline,
        signal,
      );
    const run = this.#queue.then(job, job);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /**
   * One locked turn: new session password, one turn cut-off, the assistant's reply text.
   * - The whole turn (start, handshake, session, answer) shares one deadline; when it passes or the caller cancels,
   *   the session is cancelled and the process is stopped right away (never left running).
   * - Only updates of this very session are read, and the answer counts only when the prompt ended normally.
   * - A picture request needs the assistant to declare picture support, and sees no ledger tools at all.
   */
  async #turn(
    runtime: ReadOnlyMcpRuntime,
    opts: TurnOptions,
    prompt: (footer: string) => string | readonly PromptBlock[],
  ): Promise<AssistantTurnResult> {
    const location = this.#locate();
    if (!location) throw new Error("assistant adapter unavailable");
    const allowedTools: readonly string[] = opts.kind === "transcribe" ? [] : ASSISTANT_ALLOWED_TOOLS;
    const sessionId = `assist-${randomUUID()}`;
    const token = randomBytes(32).toString("base64url");
    runtime.server.addSession(sessionId, token, { ttlMs: 10 * 60_000, allowedTools });
    let acp: LockedAcpSession | null = null;
    let acpSessionId = "";
    let finished = false;
    const step = <T>(p: Promise<T>) => withinBudget(p, opts.deadline, opts.signal);
    const remaining = () => Math.max(1, opts.deadline - Date.now());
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
        allowedMcpTools: allowedTools,
      });
      if (this.#o.launchOverride) config = this.#o.launchOverride(config);
      acp = LockedAcpSession.spawn(config, { allowedMcpTools: allowedTools });
      this.#active.add(acp);
      const init = await step(acp.initialize(Math.min(15_000, remaining())));
      if (opts.kind === "transcribe" && !imageSupported(init)) {
        throw new AssistantUserError(IMAGE_UNSUPPORTED_MESSAGE, "adapter does not declare image prompts");
      }
      const created = await step(acp.newSession({ cwd: this.#o.workDir, timeoutMs: Math.min(15_000, remaining()) }));
      acpSessionId = typeof created.sessionId === "string" ? created.sessionId : "";
      if (!acpSessionId) throw new Error("assistant did not open a session");
      const body = prompt(formatLocalTime(handle.knownAt, this.#o.timeZone));
      const blocks = typeof body === "string" ? [{ type: "text", text: body }] : body;
      const result = await step(acp.sendRequest("session/prompt", { sessionId: acpSessionId, prompt: blocks }, remaining()));
      const stopReason =
        typeof result === "object" && result !== null ? (result as Record<string, unknown>).stopReason : undefined;
      if (typeof stopReason !== "string" || !ACCEPTED_STOP_REASONS.has(stopReason)) {
        throw new Error(`assistant turn did not end normally (${String(stopReason)})`);
      }
      const updates = acp.getSessionUpdates();
      // Every streamed update must belong to this session; anything else means the reply cannot be trusted.
      if (updates.some((u) => u.sessionId !== acpSessionId)) throw new Error("assistant sent updates of another session");
      const text = updates
        .filter((u) => u.sessionUpdate === "agent_message_chunk" && typeof u.text === "string")
        .map((u) => u.text)
        .join("");
      const toolCalls = updates.filter((u) => u.sessionUpdate === "tool_call").length;
      finished = true;
      return { text, knownAt: handle.knownAt, sessionId, turn, toolCalls };
    } finally {
      if (acp) {
        if (!finished && acpSessionId && !acp.isTerminated()) {
          // Ask the assistant to stop this session first (a no-op when it already finished).
          void acp.sendRequest("session/cancel", { sessionId: acpSessionId }, 500).catch(() => undefined);
        }
        await terminate(acp);
        this.#active.delete(acp);
      }
      runtime.server.removeSession(sessionId);
    }
  }

  /** Answers a holdings question with the locked assistant; every number is checked against its ledger source. */
  ask(question: string, signal?: AbortSignal, viewHint?: string): Promise<QaAnswer> {
    return this.#serial("ask", signal, async (turn) => {
      const runtime = await this.#ensureRuntime();
      const result = await this.#turn(runtime, turn, (footer) => questionPrompt(question, footer, viewHint));
      const footer = `数据截止至 ${formatLocalTime(result.knownAt, this.#o.timeZone)}`;
      const usage = `本机 AI 查询账本 ${result.toolCalls} 次`;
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
          paragraphs: [[{ type: "text", text: text.length === 0 ? "本机 AI 没有回答，请重试。" : WITHHELD_TEXT }]],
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
  suggest(
    thesis: { readonly notePath: string; readonly content: string },
    proposeTool: McpToolDefinition,
    signal?: AbortSignal,
  ): Promise<number> {
    return this.#serial("suggest", signal, async (turn) => {
      const runtime = await this.#ensureRuntime();
      const result = await this.#turn(runtime, turn, () => suggestionPrompt(thesis.notePath, thesis.content));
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
    readonly signal?: AbortSignal;
  }): Promise<B2PageTranscription> {
    return this.#serial("transcribe", input.signal, async (turn) => {
      const runtime = await this.#ensureRuntime();
      const result = await this.#turn(runtime, turn, () => [
        { type: "image", mimeType: input.mediaType, data: Buffer.from(input.bytes).toString("base64") },
        { type: "text", text: TRANSCRIBE_PROMPT },
      ]);
      const transcription = transcriptionFromReply(result.text, { sha256: input.sha256, at: input.at });
      if (!transcription) throw new Error("assistant reply is not a transcription");
      return transcription;
    });
  }

  /** Stops every running assistant process right away (used when the app shuts down). */
  async cancelAll(): Promise<void> {
    await Promise.all([...this.#active].map((acp) => terminate(acp)));
    this.#active.clear();
  }

  async close(): Promise<void> {
    await this.cancelAll();
    const runtime = this.#runtime;
    this.#runtime = null;
    if (runtime) await (await runtime.catch(() => null))?.close();
  }
}
