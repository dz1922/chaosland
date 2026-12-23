import { randomUUID } from "node:crypto";
import { HostCommandError } from "@chaosland/host/protocol";
import type { SocketCommandContext, SocketHandlers } from "@chaosland/host/server";
import { LYNCH_CATEGORIES } from "@chaosland/lynch";
import type { FactDrawerDetail, ReportSegment } from "./advisor-engine.js";
import { isToolTraceList, type ToolTrace, toolTracesArePlain } from "./chat-progress.js";
import { ledgerLayout, readStructuredFileInside, writeStructuredFileInside } from "./data-layout.js";
import type { LedgerMode } from "./desktop-protocol.js";
import { MAX_CHAT_QUESTION_LENGTH } from "./feature-protocol.js";
import {
  hhmm,
  instantParam,
  instrumentCode,
  int,
  modeOf,
  oneOf,
  opaqueId,
  optOneOf,
  paramsObject,
  str,
} from "./feature-validation.js";
import { findP7ForbiddenTerms } from "./ui-terms.js";

type Reply =
  | {
      readonly kind: "text";
      readonly text: string;
      /** The question was not answered (shown with a warning border). */
      readonly failed?: boolean;
      readonly toolTraces?: readonly ToolTrace[];
    }
  | { readonly kind: "view"; readonly text: string }
  | {
      readonly kind: "answer";
      readonly paragraphs: readonly (readonly ReportSegment[])[];
      readonly factDetails: Readonly<Record<string, FactDrawerDetail>>;
      readonly footer: string;
      readonly symbols?: readonly string[];
      readonly evaluation?: {
        readonly instrumentId: number;
        readonly category: string;
        readonly knownAt: string;
        readonly name: string;
      };
      /** What was looked up for this answer, in plain words (missing in older conversations). */
      readonly toolTraces?: readonly ToolTrace[];
    };

type ActionResult = {
  readonly id: string;
  readonly status: "confirmed" | "cancelled" | "failed";
  readonly title: string;
  readonly detail: string;
  readonly message: string;
};
type Turn = {
  readonly question: string;
  readonly reply: Reply | { readonly kind: "action"; readonly action: ActionResult };
  /** When it was saved, and when the question was sent (missing in older conversations). */
  readonly at?: string;
  readonly askedAt?: string;
};
type Thread = { readonly id: string; readonly title: string; readonly updatedAt: string; readonly turns: readonly Turn[] };
type Store = {
  readonly version: 1;
  readonly threads: readonly Thread[];
  readonly resolvedActionIds?: readonly string[];
  /** The latest saved questions by the number the window gave them: sending one again never saves it twice. */
  readonly recentRequests?: readonly RecentRequest[];
};
type RecentRequest = { readonly id: string; readonly threadId: string };

const MAX_THREADS = 200;
const MAX_RESOLVED_ACTION_IDS = 1000;
export const MAX_RECENT_REQUESTS = 500;
/** How far back the window may date a question (an answer takes a few minutes at most). */
const MAX_ASKED_AGO_MS = 60 * 60_000;
const MAX_THREAD_BYTES = 950 * 1024;
const MAX_STORE_BYTES = 16 * 1024 * 1024;
const EMPTY: Store = { version: 1, threads: [], resolvedActionIds: [] };
const STORAGE_ERROR = "对话记录无法安全读写，已停止。";
const ACTION_LABELS = {
  "sync.trigger": "立即同步一次",
  "advisor.tasks.add": "新增每日林奇评估",
  "advisor.saveLynch": "保存林奇报告",
  "notes.suggest": "生成持仓逻辑修改建议",
} as const;
const ACTION_COMMANDS = ["sync.trigger", "advisor.tasks.add", "advisor.saveLynch", "notes.suggest"] as const;
type ActionCommand = (typeof ACTION_COMMANDS)[number];

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

function strings(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((key) => typeof value[key] === "string");
}

function segment(value: unknown): value is ReportSegment {
  if (!object(value)) return false;
  switch (value.type) {
    case "text":
      return typeof value.text === "string";
    case "fact":
      return typeof value.factId === "string";
    case "method":
      return typeof value.label === "string";
    case "note":
      return typeof value.instrument === "string" && Number.isSafeInteger(value.line) && Number.isSafeInteger(value.revision);
    default:
      return false;
  }
}

function fact(value: unknown): value is FactDrawerDetail {
  return (
    object(value) &&
    strings(value, ["title", "summary", "refLabel", "sourceLabel", "accountName", "recordedTime", "dataTime", "pricingLabel"]) &&
    value.fxLabel === null &&
    (value.note === null || typeof value.note === "string") &&
    Array.isArray(value.inputFactIds) &&
    value.inputFactIds.every((id: unknown) => typeof id === "string") &&
    Array.isArray(value.accounts) &&
    value.accounts.every(
      (a: unknown) =>
        object(a) &&
        strings(a, [
          "accountName",
          "valuedDisplay",
          "snapshotRef",
          "sourceLabel",
          "recordedTime",
          "dataTime",
          "rawQty",
          "pricingLabel",
        ]),
    ) &&
    Array.isArray(value.breakdown) &&
    value.breakdown.every((b: unknown) => object(b) && strings(b, ["label", "value"]))
  );
}

function isReply(value: unknown): value is Reply {
  if (!object(value)) return false;
  if (value.toolTraces !== undefined && (value.kind === "view" || !isToolTraceList(value.toolTraces))) return false;
  if (value.failed !== undefined && (value.kind !== "text" || typeof value.failed !== "boolean")) return false;
  if (value.kind === "text" || value.kind === "view") return typeof value.text === "string";
  if (value.kind !== "answer" || typeof value.footer !== "string" || !object(value.factDetails)) return false;
  if (
    value.symbols !== undefined &&
    (!Array.isArray(value.symbols) || !value.symbols.every((symbol: unknown) => typeof symbol === "string"))
  )
    return false;
  if (
    value.evaluation !== undefined &&
    (!object(value.evaluation) ||
      !Number.isSafeInteger(value.evaluation.instrumentId) ||
      !strings(value.evaluation, ["category", "knownAt", "name"]))
  )
    return false;
  const details = value.factDetails;
  return (
    Object.values(details).every(fact) &&
    Array.isArray(value.paragraphs) &&
    value.paragraphs.every(
      (p: unknown) =>
        Array.isArray(p) && p.every((s: unknown) => segment(s) && (s.type !== "fact" || Object.hasOwn(details, s.factId))),
    )
  );
}

function isActionResult(value: unknown): value is ActionResult {
  return (
    object(value) &&
    strings(value, ["id", "title", "detail", "message"]) &&
    (value.status === "confirmed" || value.status === "cancelled" || value.status === "failed")
  );
}

function isStore(value: unknown): value is Store {
  return (
    object(value) &&
    value.version === 1 &&
    (value.resolvedActionIds === undefined ||
      (Array.isArray(value.resolvedActionIds) &&
        value.resolvedActionIds.length <= MAX_RESOLVED_ACTION_IDS &&
        value.resolvedActionIds.every((id: unknown) => typeof id === "string"))) &&
    (value.recentRequests === undefined ||
      (Array.isArray(value.recentRequests) &&
        value.recentRequests.length <= MAX_RECENT_REQUESTS &&
        value.recentRequests.every((r: unknown) => object(r) && strings(r, ["id", "threadId"])))) &&
    Array.isArray(value.threads) &&
    value.threads.every(
      (t: unknown) =>
        object(t) &&
        strings(t, ["id", "title", "updatedAt"]) &&
        Array.isArray(t.turns) &&
        t.turns.every(
          (v: unknown) =>
            object(v) &&
            typeof v.question === "string" &&
            (v.at === undefined || typeof v.at === "string") &&
            (v.askedAt === undefined || typeof v.askedAt === "string") &&
            (isReply(v.reply) || (object(v.reply) && v.reply.kind === "action" && isActionResult(v.reply.action))),
        ),
    ) &&
    new Set(value.threads.map((t: Thread) => t.id)).size === value.threads.length
  );
}

function read(root: string, mode: LedgerMode): Store {
  try {
    return readStructuredFileInside(root, ledgerLayout(root, mode).chatFile, EMPTY, isStore, {
      strict: true,
      maxBytes: MAX_STORE_BYTES,
    });
  } catch (error) {
    throw Object.assign(new HostCommandError("notice", STORAGE_ERROR), { cause: error });
  }
}

function mergeResolvedIds(store: Store, addId?: string): readonly string[] {
  const existing = store.resolvedActionIds ?? [];
  const next = addId && !existing.includes(addId) ? [...existing, addId] : [...existing];
  return next.slice(-MAX_RESOLVED_ACTION_IDS);
}

type Bookkeeping = { readonly resolvedActionIds: readonly string[]; readonly recentRequests: readonly RecentRequest[] };

function write(
  root: string,
  mode: LedgerMode,
  threads: readonly Thread[],
  { resolvedActionIds, recentRequests }: Bookkeeping,
): void {
  const store: Store = {
    version: 1,
    threads,
    resolvedActionIds,
    ...(recentRequests.length > 0 ? { recentRequests } : {}),
  };
  if (threads.length > MAX_THREADS || Buffer.byteLength(JSON.stringify(store, null, 2)) + 1 > MAX_STORE_BYTES) {
    throw new HostCommandError("notice", "对话已满，请先删除旧对话。");
  }
  try {
    writeStructuredFileInside(root, ledgerLayout(root, mode).chatFile, store);
  } catch (error) {
    throw Object.assign(new HostCommandError("notice", STORAGE_ERROR), { cause: error });
  }
}

function find(store: Store, id: string): Thread {
  const thread = store.threads.find((t) => t.id === id);
  if (!thread) throw new HostCommandError("notice", "找不到这段对话。");
  return thread;
}

function put(
  root: string,
  mode: LedgerMode,
  store: Store,
  thread: Thread,
  add: { readonly resolvedId?: string; readonly requestId?: string } = {},
): Thread {
  if (Buffer.byteLength(JSON.stringify(thread)) > MAX_THREAD_BYTES) {
    throw new HostCommandError("notice", "这段对话已满，请新建对话。");
  }
  const recent = store.recentRequests ?? [];
  write(root, mode, [thread, ...store.threads.filter((t) => t.id !== thread.id)], {
    resolvedActionIds: mergeResolvedIds(store, add.resolvedId),
    // Saved together with the message itself, so the two can never disagree.
    recentRequests: (add.requestId ? [...recent, { id: add.requestId, threadId: thread.id }] : recent).slice(
      -MAX_RECENT_REQUESTS,
    ),
  });
  return thread;
}

function newThread(): Thread {
  return { id: randomUUID(), title: "新对话", updatedAt: new Date().toISOString(), turns: [] };
}

function addTurn(thread: Thread, question: string, reply: Turn["reply"], askedAt?: string): Thread {
  const at = new Date().toISOString();
  const turn: Turn = { question, reply, at, ...(askedAt ? { askedAt } : {}) };
  const title = thread.turns.length ? thread.title : Array.from(turn.question.replace(/\s+/g, " ")).slice(0, 28).join("");
  return { ...thread, title, updatedAt: at, turns: [...thread.turns, turn] };
}

function readId(p: Record<string, unknown>): string | null {
  return p.threadId === null ? null : opaqueId(p, "threadId", "对话编号");
}

function readQuestion(p: Record<string, unknown>): string {
  return str(p, "question", { max: MAX_CHAT_QUESTION_LENGTH, multiline: true, label: "问题" });
}

/** When the question was sent, if the window said so and it is plausible (the answer's own time is set here). */
function readAskedAt(p: Record<string, unknown>): string | undefined {
  if (p.askedAt === undefined) return undefined;
  const askedAt = instantParam(p, "askedAt");
  const ago = Date.now() - Date.parse(askedAt);
  return ago >= 0 && ago <= MAX_ASKED_AGO_MS ? askedAt : undefined;
}

export function createChatReaderHandlers(root: string) {
  return {
    "chat.list": (params: unknown) => {
      const mode = modeOf(paramsObject(params, []));
      return {
        ledgerMode: mode,
        threads: read(root, mode).threads.map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
      };
    },
    "chat.get": (params: unknown) => {
      const p = paramsObject(params, ["threadId"]);
      const mode = modeOf(p);
      return { ledgerMode: mode, thread: find(read(root, mode), opaqueId(p, "threadId", "对话编号")) };
    },
  };
}

function actionParams(command: ActionCommand, raw: unknown): Record<string, unknown> {
  switch (command) {
    case "sync.trigger":
      paramsObject(raw, []);
      return {};
    case "notes.suggest":
      return { instrument: instrumentCode(paramsObject(raw, ["instrument"]), "instrument") };
    case "advisor.tasks.add": {
      const p = paramsObject(raw, ["instrumentId", "time"]);
      return { kind: "lynch", instrumentId: int(p, "instrumentId", { min: 1, label: "标的" }), time: hhmm(p, "time") };
    }
    case "advisor.saveLynch": {
      const p = paramsObject(raw, ["instrumentId", "category", "knownAt"]);
      instantParam(p, "knownAt");
      return {
        instrumentId: int(p, "instrumentId", { min: 1, label: "标的" }),
        category: optOneOf(p, "category", LYNCH_CATEGORIES, "企业分类"),
        knownAt: p.knownAt,
      };
    }
  }
}

function actionOutcome(command: ActionCommand, raw: unknown): Pick<ActionResult, "status" | "message"> {
  if (object(raw)) {
    switch (command) {
      case "sync.trigger":
        if (typeof raw.summary === "string") {
          if (raw.status === "failed" || raw.status === "unconfigured") return { status: "failed", message: raw.summary };
          if (raw.status === "ok" || raw.status === "partial" || raw.status === "running") {
            return { status: "confirmed", message: raw.summary };
          }
        }
        break;
      case "advisor.tasks.add":
        if (Array.isArray(raw.tasks)) return { status: "confirmed", message: "已新增，在投资顾问查看。" };
        break;
      case "advisor.saveLynch":
        if (object(raw.report) && typeof raw.message === "string") return { status: "confirmed", message: raw.message };
        break;
      case "notes.suggest":
        if (Array.isArray(raw.proposals)) {
          return {
            status: "confirmed",
            message: raw.proposals.length ? "已起草，在持仓逻辑查看。" : "没有修改建议。",
          };
        }
        break;
    }
  }
  return { status: "failed", message: "结果未确认，请到对应页面查看。" };
}

export function createChatHostHandlers(
  root: string,
  execute: (command: ActionCommand, params: Record<string, unknown>, context?: SocketCommandContext) => Promise<unknown>,
) {
  const running = new Set<string>();
  return {
    "chat.create": (params: unknown) => {
      const mode = modeOf(paramsObject(params, []));
      return { ledgerMode: mode, thread: put(root, mode, read(root, mode), newThread()) };
    },
    "chat.append": (params: unknown) => {
      const p = paramsObject(params, ["threadId", "question", "reply", "clientId", "askedAt"]);
      const mode = modeOf(p);
      const id = readId(p);
      const question = readQuestion(p);
      const reply = p.reply;
      if (!isReply(reply) || ("toolTraces" in reply && !toolTracesArePlain(reply.toolTraces ?? []))) {
        throw new HostCommandError("bad-request", "对话内容格式不正确。");
      }
      const requestId = p.clientId === undefined ? undefined : opaqueId(p, "clientId", "提问编号");
      const askedAt = readAskedAt(p);
      const store = read(root, mode);
      const saved = requestId === undefined ? undefined : store.recentRequests?.find((r) => r.id === requestId);
      if (saved) {
        // Sent again after a lost reply: it is already there, so nothing is added.
        const existing = store.threads.find((t) => t.id === saved.threadId);
        if (!existing) throw new HostCommandError("notice", "这条提问已经保存过，对应的对话已删除。");
        return { ledgerMode: mode, thread: existing };
      }
      const thread = addTurn(id === null ? newThread() : find(store, id), question, reply, askedAt);
      return { ledgerMode: mode, thread: put(root, mode, store, thread, requestId ? { requestId } : {}) };
    },
    "chat.delete": (params: unknown) => {
      const p = paramsObject(params, ["threadId"]);
      const mode = modeOf(p);
      const id = opaqueId(p, "threadId", "对话编号");
      if (running.has(`${mode}:${id}`)) throw new HostCommandError("notice", "有操作在执行，请稍候。");
      const store = read(root, mode);
      find(store, id);
      write(
        root,
        mode,
        store.threads.filter((t) => t.id !== id),
        { resolvedActionIds: mergeResolvedIds(store), recentRequests: store.recentRequests ?? [] },
      );
      return { ledgerMode: mode };
    },
    "chat.updateAction": async (params: unknown, context?: SocketCommandContext) => {
      const p = paramsObject(params, ["threadId", "question", "actionId", "decision", "command", "args", "detail"]);
      const mode = modeOf(p);
      const id = readId(p);
      const actionId = opaqueId(p, "actionId", "待确认操作");
      const command = oneOf(p, "command", ACTION_COMMANDS, "操作");
      const decision = oneOf(p, "decision", ["confirm", "cancel"] as const, "确认选项");
      const args = actionParams(command, p.args);
      const question = readQuestion(p);
      const store = read(root, mode);
      if (
        (store.resolvedActionIds ?? []).includes(actionId) ||
        store.threads.some((t) => t.turns.some((v) => v.reply.kind === "action" && v.reply.action.id === actionId))
      ) {
        throw new HostCommandError("notice", "已处理，勿重复提交。");
      }
      const base = id === null ? newThread() : find(store, id);
      const action: ActionResult = {
        id: actionId,
        title: ACTION_LABELS[command],
        detail: str(p, "detail", { max: 300, label: "操作说明" }),
        status: decision === "cancel" ? "cancelled" : "failed",
        message: decision === "cancel" ? "已取消，账本未变。" : "结果未确认，请到对应页面查看。",
      };
      // Persist a non-retryable record before invoking a write so an interrupted response cannot replay the action.
      const initial = put(root, mode, store, addTurn(base, question, { kind: "action", action }), { resolvedId: actionId });
      if (decision === "cancel") return { ledgerMode: mode, thread: initial };
      const key = `${mode}:${initial.id}`;
      running.add(key);
      try {
        let result: ActionResult;
        try {
          const outcome = actionOutcome(command, await execute(command, { ...args, mode }, context));
          result = { ...action, ...outcome, message: outcome.message.slice(0, 1000) };
        } catch (error) {
          result = {
            ...action,
            message:
              error instanceof HostCommandError &&
              (error.code === "notice" || error.code === "bad-request") &&
              findP7ForbiddenTerms(error.message).length === 0
                ? error.message.slice(0, 1000)
                : "未完成，请到对应页面查看。",
          };
        }
        const latest = read(root, mode);
        const thread = find(latest, initial.id);
        const turns = thread.turns.map(
          (v): Turn =>
            v.reply.kind === "action" && v.reply.action.id === actionId ? { ...v, reply: { kind: "action", action: result } } : v,
        );
        return { ledgerMode: mode, thread: put(root, mode, latest, { ...thread, turns }) };
      } finally {
        running.delete(key);
      }
    },
  } satisfies SocketHandlers;
}
