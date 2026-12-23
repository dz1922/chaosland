import type { LedgerMode } from "./desktop-protocol.js";
import { findP7ForbiddenTerms } from "./ui-terms.js";

// Live progress of one question, plus the small "what was looked up" list shown under a finished answer.
//
// Two separate paths, on purpose:
// - Progress (this file) only says what is happening right now. It is never saved, and any text in it has every number
//   blanked out, because its numbers have not been checked against the ledger yet.
// - The answer itself still comes back as the result of the request, after the number check, and is the only thing saved.

export const CHAT_STAGES = ["queued", "thinking", "tool", "writing", "verifying", "idle"] as const;
export type ChatStage = (typeof CHAT_STAGES)[number];

/** Plain names of the read-only ledger tools (the internal names never reach the screen). */
export const LEDGER_TOOL_LABELS: Readonly<Record<string, string>> = Object.freeze({
  holdings_get: "查看持仓",
  holdings_changes: "查看持仓变化",
  accounts_list: "查看账户列表",
  instrument_search: "查找标的",
  prices_history: "查看历史行情",
  fundamentals_get: "查看财务数据",
  metrics_get: "查看估值指标",
  lineage: "核对数据来源",
  calc: "精确计算",
});

export type ToolTrace = {
  readonly tool: string;
  readonly label: string;
  readonly ok: boolean;
  readonly summary?: string;
};

export type ChatProgress = {
  readonly stage: ChatStage;
  /** Plain name of the tool in use (stage "tool" only). */
  readonly label?: string;
  /** Unchecked text so far, numbers blanked out (stage "writing" only). */
  readonly draft?: string;
};

/** What the writer process tells the main process while a question is being answered. */
export type ChatProgressMessage = {
  readonly type: "chat.progress";
  readonly attemptId: string;
  readonly ledgerMode: LedgerMode;
  readonly progress: ChatProgress;
};

/** What the window receives: the specific attempt it belongs to, and the ledger generation it was asked in. */
export type ChatStatusForPage = ChatProgress & { readonly attemptId: string; readonly modeEpoch: number };

export type ProgressSink = {
  stage(stage: ChatStage, label?: string): void;
  /** Text written so far, as received (it is blanked here before it goes anywhere). */
  draft(text: string): void;
};

const MAX_DRAFT_LENGTH = 2000;
const MAX_RAW_DRAFT_WINDOW = 4096;
const BLANK = "···";
const CN_NUMERAL = "〇零一二两三四五六七八九十百千万亿壹贰叁肆伍陆柒捌玖拾佰仟萬億廿卅半";
const CN_NUMERAL_RUN = new RegExp(`百分之[${CN_NUMERAL}点]+|[${CN_NUMERAL}][${CN_NUMERAL}点]*`, "g");
const EN_NUMERAL_WORD =
  /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|trillion|percent|percentage|half|quarter|double|triple|dozen)\b/gi;
const TECH_TERM_MASK =
  /\b(?:sqlite|wal|mcp|acp|json|api|rpc|ipc|http|https|tcp|udp|dns|cli|sdk|oauth|keychain|stdout|stderr|localhost|git|github|markdown|bash|shell|typescript|javascript|node\.?js|electron)\b/gi;

/**
 * Text that was not checked yet, made safe to show: cut to a bounded tail first (O(n) worst case), normalized, source
 * marks removed, every number (Arabic, Unicode, Chinese single/multi/capital numerals, English number words, and
 * list-head numbers) and any technical jargon blanked out before anything reaches the screen.
 */
export function maskDraft(text: string): string {
  const tail = text.length > MAX_RAW_DRAFT_WINDOW ? text.slice(-MAX_RAW_DRAFT_WINDOW) : text;
  let cleaned = tail
    .replace(/[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/g, (ch) => ch.normalize("NFKC"))
    .replace(/\[(?:fact|method):[^\][]{0,200}\]/gi, "")
    .replace(/\[[^\]\n]{0,200}$/, "")
    .replace(/\*+|\x60+/g, "")
    .replace(/\p{N}(?:[.,，．]\p{N}|\p{N})*(?:\.(?!\p{N})|\s*[%％‰])?/gu, BLANK)
    .replace(CN_NUMERAL_RUN, BLANK)
    .replace(EN_NUMERAL_WORD, BLANK)
    .replace(TECH_TERM_MASK, BLANK);

  for (const term of findP7ForbiddenTerms(cleaned)) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    cleaned = cleaned.replace(new RegExp(escaped, "gi"), BLANK);
  }

  return cleaned.trim().slice(-MAX_DRAFT_LENGTH);
}

export type ProgressReporterOptions = {
  readonly now?: () => number;
  readonly draftIntervalMs?: number;
  /** The same step is reported again at most this often, so the window can tell "still busy" from "gone quiet". */
  readonly heartbeatMs?: number;
};

/** Turns raw activity into at most a few small messages per second; silent after `close`. */
export function createProgressReporter(
  emit: (progress: ChatProgress) => void,
  options: ProgressReporterOptions = {},
): ProgressSink & { close(): void } {
  const now = options.now ?? Date.now;
  const interval = options.draftIntervalMs ?? 120;
  const heartbeat = options.heartbeatMs ?? 5_000;
  let closed = false;
  let lastKey = "";
  let lastAt = Number.NEGATIVE_INFINITY;
  let waiting: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const send = (progress: ChatProgress) => {
    if (closed) return;
    lastAt = now();
    try {
      emit(progress);
    } catch {
      // Progress is a courtesy: a window that went away never disturbs the answer.
    }
  };
  const flush = () => {
    timer = null;
    if (waiting === null) return;
    const draft = maskDraft(waiting);
    waiting = null;
    send({ stage: "writing", ...(draft ? { draft } : {}) });
  };
  const dropDraft = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    waiting = null;
  };
  return {
    stage(stage, label) {
      const key = `${stage}:${label ?? ""}`;
      if (key === lastKey && now() - lastAt < heartbeat) return;
      lastKey = key;
      dropDraft();
      send({ stage, ...(label ? { label } : {}) });
    },
    draft(text) {
      if (closed) return;
      lastKey = "writing:";
      waiting = text;
      if (timer) return;
      if (now() - lastAt >= interval) flush();
      else {
        timer = setTimeout(flush, interval);
        timer.unref?.();
      }
    },
    close() {
      dropDraft();
      closed = true;
    },
  };
}

/** Collects the ledger tools used while answering; repeated uses of one tool become one entry. */
export class ToolTraceLog {
  readonly #calls = new Map<string, { readonly tool: string; ok: boolean | null }>();

  /** Notes one update of a call: `ok` is null while it is running. Returns the plain name of the tool, if known. */
  note(callId: string, tool: string | null, ok: boolean | null): string | null {
    const known = this.#calls.get(callId);
    if (known) {
      if (ok !== null) known.ok = ok;
      return LEDGER_TOOL_LABELS[known.tool] ?? null;
    }
    if (tool === null || !Object.hasOwn(LEDGER_TOOL_LABELS, tool)) return null;
    this.#calls.set(callId, { tool, ok });
    return LEDGER_TOOL_LABELS[tool] ?? null;
  }

  list(): ToolTrace[] {
    const groups = new Map<string, { tool: string; ok: boolean; count: number }>();
    for (const call of this.#calls.values()) {
      // A call that never reported its end is not claimed as done.
      const ok = call.ok === true;
      const group = groups.get(`${call.tool}:${ok}`);
      if (group) group.count += 1;
      else groups.set(`${call.tool}:${ok}`, { tool: call.tool, ok, count: 1 });
    }
    return [...groups.values()].map(({ tool, ok, count }) => {
      const what = !ok ? "这一步没有完成" : tool === "calc" ? "用账本里的数字计算" : "只读查询本机账本";
      return { tool, label: LEDGER_TOOL_LABELS[tool] ?? "", ok, summary: count > 1 ? `${what}，共 ${count} 次` : what };
    });
  }
}

/** The last entry under an answer: how many shown numbers were matched with their source, or that the check failed. */
export function verificationTrace(result: { readonly passed: boolean; readonly cited: number }): ToolTrace[] {
  if (!result.passed) {
    return [{ tool: "verify", label: "数字出处核对未通过", ok: false, summary: "有数字对不上账本，回答未显示" }];
  }
  if (result.cited === 0) return [];
  return [
    { tool: "verify", label: `已核对 ${result.cited} 处数字出处`, ok: true, summary: "每个账本数字都能点「出处」查看来源" },
  ];
}

export const MAX_TOOL_TRACES = 30;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

/** Shape check for a saved list (kept to shape and size, so an older or newer list never makes the history unreadable). */
export function isToolTraceList(value: unknown): value is readonly ToolTrace[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_TOOL_TRACES &&
    value.every(
      (item: unknown) =>
        isPlainObject(item) &&
        Object.keys(item).every((key) => key === "tool" || key === "label" || key === "ok" || key === "summary") &&
        typeof item.tool === "string" &&
        item.tool.length <= 40 &&
        typeof item.label === "string" &&
        item.label.length > 0 &&
        item.label.length <= 60 &&
        typeof item.ok === "boolean" &&
        (item.summary === undefined || (typeof item.summary === "string" && item.summary.length <= 200)),
    )
  );
}

/** A new list must also be in plain words before it is saved. */
export function toolTracesArePlain(traces: readonly ToolTrace[]): boolean {
  return findP7ForbiddenTerms(traces.map((t) => `${t.label}\n${t.summary ?? ""}`).join("\n")).length === 0;
}

const ATTEMPT_ID = /^[A-Za-z0-9_-]{1,80}$/;

function parseProgress(value: unknown): ChatProgress | null {
  if (!isPlainObject(value)) return null;
  const stage = CHAT_STAGES.find((s) => s === value.stage);
  if (!stage) return null;
  const label = typeof value.label === "string" && Object.values(LEDGER_TOOL_LABELS).includes(value.label) ? value.label : null;
  // Defense in depth: mask the draft again in the main process before anything can reach the renderer.
  const draft = typeof value.draft === "string" ? maskDraft(value.draft) : null;
  return {
    stage,
    ...(stage === "tool" && label ? { label } : {}),
    ...(stage === "writing" && draft ? { draft } : {}),
  };
}

/**
 * Main process side: passes progress on only for one specific in-flight attempt the window is waiting for right now,
 * and only while the ledger it was asked in is still the one shown. Everything else is dropped.
 */
export class ChatProgressRelay {
  readonly #waiting = new Map<string, { readonly mode: LedgerMode; readonly epoch: number }>();

  /** Registers one attempt on its way; call the returned function once its result is back. */
  begin(attemptId: unknown, mode: LedgerMode, epoch: number): () => void {
    if (typeof attemptId !== "string" || !ATTEMPT_ID.test(attemptId)) return () => undefined;
    const entry = { mode, epoch };
    this.#waiting.set(attemptId, entry);
    return () => {
      if (this.#waiting.get(attemptId) === entry) this.#waiting.delete(attemptId);
    };
  }

  /** Drops all tracked attempts (for example right when switching ledgers). */
  clear(): void {
    this.#waiting.clear();
  }

  accept(message: unknown, activeEpoch: number): ChatStatusForPage | null {
    if (typeof message !== "object" || message === null) return null;
    const m = message as Partial<ChatProgressMessage>;
    if (m.type !== "chat.progress" || typeof m.attemptId !== "string") return null;
    const entry = this.#waiting.get(m.attemptId);
    if (!entry || entry.epoch !== activeEpoch || entry.mode !== m.ledgerMode) return null;
    const progress = parseProgress(m.progress);
    return progress && { ...progress, attemptId: m.attemptId, modeEpoch: entry.epoch };
  }
}
