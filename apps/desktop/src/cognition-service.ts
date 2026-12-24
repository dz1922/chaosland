import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  archivedThesisPath,
  CognitionError,
  collectLiveNotes,
  createCognitionMcpTools,
  createNoteProposal,
  createProposalApprovals,
  diffLines,
  instrumentFromPath,
  isArchivedPath,
  listDueReviews,
  type NotePatch,
  type NoteProposal,
  NoteStore,
  NotesSearchIndex,
  noteKind,
  type ParsedThesis,
  ProposalStore,
  parseThesis,
  type StartupCheckReport,
  serializeThesis,
  splitLines,
  summarizeDiff,
  THESIS_STATUSES,
  type ThesisStatus,
  thesisPath,
} from "@chaosland/cognition";
import { HostCommandError } from "@chaosland/host/protocol";
import { type Instant, instantFromDate } from "@chaosland/kernel";
import {
  isNoteTombstone,
  type LedgerRepository,
  type NoteRevisionSource,
  readLatestNoteRevision,
  readNoteRevision,
  readNoteRevisionList,
} from "@chaosland/ledger";
import type { McpToolDefinition } from "@chaosland/mcp";
import type { ThesisConversationHistoryEntry, ThesisConversationInput, ThesisConversationOutput } from "./ai-bridge.js";
import type { LedgerMode } from "./desktop-protocol.js";
import {
  type ActiveNoteSnapshot,
  buildConverseResult,
  converseThesisLocally,
  detectHoldingChanges,
  type HoldingChangePrompt,
  type HoldingChangesResult,
  type NoteConverseResult,
  summarizeHoldingForInstrument,
  type ThesisDraftValues,
} from "./notes-conversation.js";

export type {
  HoldingChangeKind,
  HoldingChangePrompt,
  HoldingChangesResult,
  NoteConverseResult,
  ThesisDraftValues,
} from "./notes-conversation.js";

// 持仓逻辑 (theses). Reads (list / search / history / compare) run in `chaosland-reader` on read-only handles;
// every write (save / archive / restore / accept a suggestion) runs only in `chaosland-host` through NoteStore.

export const STATUS_LABELS: Readonly<Record<ThesisStatus, string>> = {
  watching: "观察中",
  holding: "持有中",
  exited: "已结束",
};

export const SOURCE_LABELS: Readonly<Record<NoteRevisionSource, string>> = {
  user: "手动保存",
  proposal_accepted: "采纳建议",
  external_edit: "外部修改恢复",
  migration: "系统整理",
};

const SECTION_BUY = "为什么买";
const SECTION_ASSUMPTIONS = "关键假设";
const SECTION_SELL = "什么时候卖";

export type ThesisForm = {
  readonly instrument: string;
  readonly status: ThesisStatus;
  readonly since: string;
  readonly reviewBy: string | null;
  readonly falsifiers: readonly string[];
  readonly buyThesis: string;
  readonly assumptions: string;
  readonly sellCriteria: string;
};

export type NoteListItem = {
  readonly instrument: string;
  readonly displayName: string;
  readonly status: ThesisStatus | null;
  readonly statusLabel: string;
  readonly reviewBy: string | null;
  readonly revision: number;
  readonly updatedTime: string;
  readonly archived: boolean;
  readonly falsifierCount: number;
  readonly snippet: string;
  readonly matchLine: number | null;
};

export type DueReviewView = { readonly instrument: string; readonly message: string; readonly state: string };

export type NotesListResult = {
  readonly ledgerMode: LedgerMode;
  readonly notes: readonly NoteListItem[];
  readonly dueReviews: readonly DueReviewView[];
  readonly changes: readonly HoldingChangePrompt[];
  readonly query: string;
  readonly searchNote: string | null;
};

export type NoteLineView = { readonly line: number; readonly text: string };

export type NoteDetailResult = {
  readonly ledgerMode: LedgerMode;
  readonly found: boolean;
  readonly instrument: string;
  readonly displayName: string;
  readonly notePath: string;
  readonly archived: boolean;
  readonly revision: number;
  readonly latestRevision: number;
  readonly isHistorical: boolean;
  readonly recordedTime: string;
  readonly sourceLabel: string;
  readonly form: ThesisForm | null;
  readonly formatProblem: string | null;
  readonly lines: readonly NoteLineView[];
};

export type NoteRevisionView = {
  readonly revision: number;
  readonly recordedTime: string;
  readonly sourceLabel: string;
  readonly summary: string | null;
  readonly eventLabel: string;
};

export type NoteHistoryResult = {
  readonly ledgerMode: LedgerMode;
  readonly instrument: string;
  readonly notePath: string;
  readonly revisions: readonly NoteRevisionView[];
};

export type NoteDiffLineView = {
  readonly op: "equal" | "add" | "remove";
  readonly text: string;
  readonly oldLine: number | null;
  readonly newLine: number | null;
};

export type NoteDiffResult = {
  readonly ledgerMode: LedgerMode;
  readonly instrument: string;
  readonly fromRevision: number;
  readonly toRevision: number;
  readonly added: number;
  readonly removed: number;
  readonly lines: readonly NoteDiffLineView[];
};

export type NoteSaveResult = {
  readonly ledgerMode: LedgerMode;
  readonly instrument: string;
  readonly revision: number;
  readonly unchanged: boolean;
  readonly message: string;
};

export type ProposalView = {
  readonly proposalId: string;
  readonly instrument: string;
  readonly description: string;
  readonly baseRevision: number;
  readonly added: number;
  readonly removed: number;
  readonly lines: readonly NoteDiffLineView[];
  readonly expiresTime: string;
};

export type ProposalListResult = {
  readonly ledgerMode: LedgerMode;
  readonly proposals: readonly ProposalView[];
  readonly message: string | null;
};

export type NotesHealthResult = { readonly ledgerMode: LedgerMode; readonly ok: boolean; readonly messages: readonly string[] };

export type NoteFormatOptions = { readonly timeZone: string };

export function formatLocalTime(instant: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(instant));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}-${get("month")}-${get("day")} ${hour}:${get("minute")}`;
}

export function localDate(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
}

function cognitionNotice(error: unknown): never {
  if (error instanceof CognitionError) throw new HostCommandError("notice", error.message);
  throw error;
}

function sectionText(parsed: ParsedThesis, heading: string): string {
  const section = parsed.sections.find((s) => s.heading.trim() === heading);
  if (!section) return "";
  return parsed.lines
    .slice(section.line, section.endLine)
    .join("\n")
    .replace(/^\n+|\n+$/g, "");
}

export function thesisToForm(content: string): { form: ThesisForm | null; problem: string | null } {
  const parsed = parseThesis(content);
  if (!parsed.ok) return { form: null, problem: `第 ${parsed.error.line} 行：${parsed.error.message}` };
  const t = parsed.value;
  return {
    problem: null,
    form: {
      instrument: t.frontmatter.instrument,
      status: t.frontmatter.status,
      since: t.frontmatter.since,
      reviewBy: t.frontmatter.reviewBy,
      falsifiers: t.frontmatter.falsifiers,
      buyThesis: sectionText(t, SECTION_BUY),
      assumptions: sectionText(t, SECTION_ASSUMPTIONS),
      sellCriteria: sectionText(t, SECTION_SELL),
    },
  };
}

function cleanBlock(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+$/u, ""))
    .filter((line) => !/^---\s*$/.test(line) && !/^#{1,6}\s/.test(line))
    .join("\n")
    .trim();
}

export function formToThesis(form: ThesisForm): string {
  const body: string[] = [`## ${SECTION_BUY}`, cleanBlock(form.buyThesis) || "（还没有写）", ""];
  const assumptions = cleanBlock(form.assumptions);
  if (assumptions) body.push(`## ${SECTION_ASSUMPTIONS}`, assumptions, "");
  const sell = cleanBlock(form.sellCriteria);
  if (sell) body.push(`## ${SECTION_SELL}`, sell, "");
  try {
    return serializeThesis(
      {
        instrument: form.instrument,
        status: form.status,
        since: form.since,
        reviewBy: form.reviewBy,
        falsifiers: form.falsifiers.map((f) => f.trim()).filter((f) => f.length > 0),
      },
      `${body.join("\n").trimEnd()}\n`,
    );
  } catch (error) {
    cognitionNotice(error);
  }
}

function instrumentNames(db: DatabaseSync): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const rows = db.prepare("SELECT symbol, name FROM instrument WHERE class <> 'cash'").all() as {
      symbol: string;
      name: string | null;
    }[];
    for (const r of rows) if (r.name) out.set(r.symbol.toUpperCase(), r.name);
  } catch {
    // Names are cosmetic.
  }
  return out;
}

function displayNameFor(names: Map<string, string>, instrument: string): string {
  const name = names.get(instrument.toUpperCase());
  return name ? `${name}（${instrument}）` : instrument;
}

// ---------------------------------------------------------------------------------------------------------------
// Reader side (read-only handles only)
// ---------------------------------------------------------------------------------------------------------------

export type NotesReaderContext = {
  readonly mode: LedgerMode;
  readonly db: DatabaseSync;
  readonly notesDir: string;
  readonly timeZone: string;
  readonly now: () => Date;
};

function liveNotes(ctx: NotesReaderContext) {
  if (!existsSync(ctx.notesDir)) return [];
  return collectLiveNotes(ctx.db, ctx.notesDir).filter((n) => {
    const kind = noteKind(n.notePath);
    return kind === "thesis" || kind === "archived-thesis";
  });
}

function activeNotesIndex(ctx: NotesReaderContext): Map<string, ActiveNoteSnapshot> {
  const active = new Map<string, ActiveNoteSnapshot>();
  for (const note of liveNotes(ctx)) {
    if (isArchivedPath(note.notePath)) continue;
    const instrument = (instrumentFromPath(note.notePath) ?? "").toUpperCase();
    if (!instrument) continue;
    const { form } = thesisToForm(note.revision.content);
    active.set(instrument, {
      revision: note.revision.revision,
      recordedAt: note.revision.recordedAt,
      status: form?.status ?? null,
    });
  }
  return active;
}

export function listHoldingChanges(ctx: NotesReaderContext): HoldingChangesResult {
  return detectHoldingChanges({
    mode: ctx.mode,
    db: ctx.db,
    timeZone: ctx.timeZone,
    activeNotes: activeNotesIndex(ctx),
  });
}

export function listNotes(
  ctx: NotesReaderContext,
  options: { readonly query: string; readonly status: ThesisStatus | null; readonly includeArchived: boolean },
): NotesListResult {
  const names = instrumentNames(ctx.db);
  let matchLines: Map<string, number> | null = null;
  let searchNote: string | null = null;
  const query = options.query.trim();
  if (query.length > 0 && existsSync(ctx.notesDir)) {
    try {
      const index = new NotesSearchIndex({ notesDir: ctx.notesDir, ledgerDb: ctx.db });
      const result = index.search(query, { includeArchived: options.includeArchived, limit: 200 });
      matchLines = new Map();
      for (const hit of result.hits) if (!matchLines.has(hit.notePath)) matchLines.set(hit.notePath, hit.line);
      searchNote = `找到 ${matchLines.size} 份包含「${query}」的持仓逻辑`;
    } catch (error) {
      cognitionNotice(error);
    }
  }
  const allLive = liveNotes(ctx);
  const activeIndex = new Map<string, ActiveNoteSnapshot>();
  for (const note of allLive) {
    if (isArchivedPath(note.notePath)) continue;
    const instrument = (instrumentFromPath(note.notePath) ?? "").toUpperCase();
    if (!instrument) continue;
    const { form } = thesisToForm(note.revision.content);
    activeIndex.set(instrument, {
      revision: note.revision.revision,
      recordedAt: note.revision.recordedAt,
      status: form?.status ?? null,
    });
  }
  const notes: NoteListItem[] = [];
  for (const note of allLive) {
    const archived = isArchivedPath(note.notePath);
    const instrument = instrumentFromPath(note.notePath) ?? note.notePath;
    if (archived && (!options.includeArchived || activeIndex.has(instrument.toUpperCase()))) continue;
    if (matchLines && !matchLines.has(note.notePath)) continue;
    const { form } = thesisToForm(note.revision.content);
    if (options.status && form?.status !== options.status) continue;
    notes.push({
      instrument,
      displayName: displayNameFor(names, instrument),
      status: form?.status ?? null,
      statusLabel: archived ? "已归档" : form ? STATUS_LABELS[form.status] : "格式需要修正",
      reviewBy: form?.reviewBy ?? null,
      revision: note.revision.revision,
      updatedTime: formatLocalTime(note.revision.recordedAt, ctx.timeZone),
      archived,
      falsifierCount: form?.falsifiers.length ?? 0,
      snippet: (form?.buyThesis ?? "").split("\n")[0]?.slice(0, 80) ?? "",
      matchLine: matchLines?.get(note.notePath) ?? null,
    });
  }
  notes.sort((a, b) => Number(a.archived) - Number(b.archived) || a.instrument.localeCompare(b.instrument));
  let dueReviews: DueReviewView[] = [];
  if (existsSync(ctx.notesDir)) {
    try {
      dueReviews = listDueReviews({ db: ctx.db, notesDir: ctx.notesDir, today: localDate(ctx.now(), ctx.timeZone) }).map((r) => ({
        instrument: r.instrument,
        message: r.message,
        state: r.state,
      }));
    } catch {
      dueReviews = [];
    }
  }
  const { changes } = detectHoldingChanges({
    mode: ctx.mode,
    db: ctx.db,
    timeZone: ctx.timeZone,
    activeNotes: activeIndex,
  });
  return { ledgerMode: ctx.mode, notes, dueReviews, changes, query, searchNote };
}

function resolveNotePath(instrument: string, archived: boolean): string {
  try {
    return archived ? archivedThesisPath(instrument) : thesisPath(instrument);
  } catch (error) {
    cognitionNotice(error);
  }
}

export function getNote(
  ctx: NotesReaderContext,
  options: { readonly instrument: string; readonly archived: boolean; readonly revision: number | null },
): NoteDetailResult {
  const notePath = resolveNotePath(options.instrument, options.archived);
  const names = instrumentNames(ctx.db);
  const latest = readLatestNoteRevision(ctx.db, notePath);
  const base = {
    ledgerMode: ctx.mode,
    instrument: options.instrument,
    displayName: displayNameFor(names, options.instrument),
    notePath,
    archived: options.archived,
  };
  if (!latest || (options.revision === null && isNoteTombstone(latest))) {
    return {
      ...base,
      found: false,
      revision: 0,
      latestRevision: latest?.revision ?? 0,
      isHistorical: false,
      recordedTime: "",
      sourceLabel: "",
      form: null,
      formatProblem: null,
      lines: [],
    };
  }
  const rev = options.revision === null ? latest : readNoteRevision(ctx.db, notePath, options.revision);
  if (!rev) throw new HostCommandError("notice", "找不到这个历史版本");
  const { form, problem } = isNoteTombstone(rev) ? { form: null, problem: null } : thesisToForm(rev.content);
  return {
    ...base,
    found: true,
    revision: rev.revision,
    latestRevision: latest.revision,
    isHistorical: rev.revision !== latest.revision,
    recordedTime: formatLocalTime(rev.recordedAt, ctx.timeZone),
    sourceLabel: SOURCE_LABELS[rev.source],
    form,
    formatProblem: problem,
    lines: presentNoteLines(rev.content),
  };
}

/** A citation from a report: the exact saved version of a thesis, even if it was later changed or archived. */
export type NoteRefResult = NoteDetailResult & {
  /** The thesis is archived now (the cited version is a historical, archived one). */
  readonly archivedNow: boolean;
  readonly referenceLabel: string;
};

export function getNoteRef(
  ctx: NotesReaderContext,
  options: { readonly instrument: string; readonly revision: number },
): NoteRefResult {
  const notePath = resolveNotePath(options.instrument, false);
  const rev = readNoteRevision(ctx.db, notePath, options.revision);
  if (!rev || isNoteTombstone(rev)) throw new HostCommandError("notice", "找不到报告里引用的这个持仓逻辑版本");
  const latest = readLatestNoteRevision(ctx.db, notePath);
  let archivedNow = false;
  if (!latest || isNoteTombstone(latest)) {
    const archived = readLatestNoteRevision(ctx.db, resolveNotePath(options.instrument, true));
    archivedNow = Boolean(archived && !isNoteTombstone(archived)) || Boolean(latest && isNoteTombstone(latest));
  }
  const names = instrumentNames(ctx.db);
  const { form, problem } = thesisToForm(rev.content);
  const isHistorical = archivedNow || !latest || rev.revision !== latest.revision;
  return {
    ledgerMode: ctx.mode,
    found: true,
    instrument: options.instrument,
    displayName: displayNameFor(names, options.instrument),
    notePath,
    archived: false,
    revision: rev.revision,
    latestRevision: latest?.revision ?? rev.revision,
    isHistorical,
    recordedTime: formatLocalTime(rev.recordedAt, ctx.timeZone),
    sourceLabel: SOURCE_LABELS[rev.source],
    form,
    formatProblem: problem,
    lines: presentNoteLines(rev.content),
    archivedNow,
    referenceLabel: archivedNow
      ? `报告引用的第 ${rev.revision} 版（历史已归档版本）`
      : isHistorical
        ? `报告引用的第 ${rev.revision} 版（历史版本，之后已修改）`
        : `报告引用的第 ${rev.revision} 版（当前版本）`,
  };
}

export function noteHistory(
  ctx: NotesReaderContext,
  options: { readonly instrument: string; readonly archived: boolean },
): NoteHistoryResult {
  const notePath = resolveNotePath(options.instrument, options.archived);
  const list = readNoteRevisionList(ctx.db, notePath);
  return {
    ledgerMode: ctx.mode,
    instrument: options.instrument,
    notePath,
    revisions: [...list].reverse().map((meta) => ({
      revision: meta.revision,
      recordedTime: formatLocalTime(meta.recordedAt, ctx.timeZone),
      sourceLabel: SOURCE_LABELS[meta.source],
      summary: meta.summary,
      eventLabel: meta.eventKind === "upsert" ? "内容版本" : meta.eventKind === "archived" ? "已归档" : "已删除",
    })),
  };
}

/**
 * Stored note files carry a machine-readable header (`---` fenced `key: value` lines) and heading markers. The user
 * never sees that layout: each raw line is presented in plain Chinese, the fence lines are hidden, and the original
 * line numbers are preserved so a report's "第 N 行" reference still lands on the right line.
 */
function unquoteHeaderValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      // fall through to the raw text
    }
  }
  return trimmed.replace(/^'(.*)'$/, "$1");
}

function presentHeaderLine(text: string): string {
  const match = /^([a-z_]+):\s*(.*)$/.exec(text);
  if (!match) {
    const item = /^\s*-\s+(.*)$/.exec(text);
    return item ? `　· ${unquoteHeaderValue(item[1] ?? "")}` : text;
  }
  const key = match[1];
  const value = (match[2] ?? "").trim();
  switch (key) {
    case "instrument":
      return `标的代码：${value}`;
    case "status":
      return `状态：${STATUS_LABELS[value as ThesisStatus] ?? value}`;
    case "since":
      return `开始日期：${value}`;
    case "review_by": {
      const unset = value === "null" || value === "";
      return unset ? "复看日期：未设置" : `复看日期：${value}`;
    }
    case "falsifiers":
      return value === "[]" ? "证伪条件：无" : "证伪条件：";
    default:
      return text;
  }
}

function presentBodyLine(text: string): string {
  return text.replace(/^#{1,6}\s+/, "");
}

/** A small state machine over a sequence of raw lines: returns the display text, or null for a hidden fence line. */
function notePresenter(): (text: string) => string | null {
  let fences = 0;
  let index = 0;
  return (text: string) => {
    const first = index === 0;
    index += 1;
    if (/^---\s*$/.test(text) && (first || fences === 1)) {
      fences += 1;
      return null;
    }
    if (fences === 1) return presentHeaderLine(text);
    return presentBodyLine(text);
  };
}

export function presentNoteLines(content: string): NoteLineView[] {
  const present = notePresenter();
  const out: NoteLineView[] = [];
  splitLines(content).forEach((raw, i) => {
    const text = present(raw);
    if (text !== null) out.push({ line: i + 1, text });
  });
  return out;
}

function toDiffView(lines: ReturnType<typeof diffLines>): NoteDiffLineView[] {
  const present = notePresenter();
  const out: NoteDiffLineView[] = [];
  for (const l of lines) {
    const text = present(l.text);
    if (text === null) continue;
    out.push(
      l.op === "equal"
        ? { op: "equal", text, oldLine: l.oldLine, newLine: l.newLine }
        : l.op === "add"
          ? { op: "add", text, oldLine: null, newLine: l.newLine }
          : { op: "remove", text, oldLine: l.oldLine, newLine: null },
    );
  }
  return out;
}

export function noteDiff(
  ctx: NotesReaderContext,
  options: {
    readonly instrument: string;
    readonly archived: boolean;
    readonly fromRevision: number;
    readonly toRevision: number;
  },
): NoteDiffResult {
  const notePath = resolveNotePath(options.instrument, options.archived);
  const from = readNoteRevision(ctx.db, notePath, options.fromRevision);
  const to = readNoteRevision(ctx.db, notePath, options.toRevision);
  if (!from || !to) throw new HostCommandError("notice", "找不到这个历史版本");
  const lines = diffLines(from.content, to.content);
  const summary = summarizeDiff(lines);
  return {
    ledgerMode: ctx.mode,
    instrument: options.instrument,
    fromRevision: from.revision,
    toRevision: to.revision,
    added: summary.added,
    removed: summary.removed,
    lines: toDiffView(lines),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Host side (the only writer)
// ---------------------------------------------------------------------------------------------------------------

export type CognitionHostOptions = {
  readonly mode: LedgerMode;
  readonly ledger: { readonly db: DatabaseSync; readonly repo: LedgerRepository };
  readonly notesDir: string;
  readonly timeZone: string;
  readonly now?: () => Date;
};

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function describeStartupCheck(report: StartupCheckReport): string[] {
  const out: string[] = [];
  if (report.recorded.length > 0) {
    out.push(`${report.recorded.length} 处在应用外被修改，已存为新版本。`);
  }
  if (report.removedTempFiles.length > 0) out.push(`清理了 ${report.removedTempFiles.length} 个未完成的临时文件。`);
  if (report.recoveredArchives.length > 0) out.push(`补完 ${report.recoveredArchives.length} 次中断的归档。`);
  if (report.caseFixes.length > 0) out.push(`${report.caseFixes.length} 份文件名大小写被改，已恢复。`);
  if (report.caseConflicts.length > 0) {
    out.push(`${report.caseConflicts.length} 份文件名只差大小写，请检查笔记文件夹。`);
  }
  if (report.ignoredFiles.length > 0) out.push(`笔记文件夹有 ${report.ignoredFiles.length} 个其他文件，未改动。`);
  return out;
}

export class CognitionHostService {
  readonly mode: LedgerMode;
  readonly store: NoteStore;
  readonly #db: DatabaseSync;
  readonly #proposals = new ProposalStore();
  readonly #approvals;
  readonly #timeZone: string;
  readonly #now: () => Date;
  readonly #notesDir: string;
  #health: NotesHealthResult;

  constructor(options: CognitionHostOptions) {
    this.mode = options.mode;
    this.#db = options.ledger.db;
    this.#timeZone = options.timeZone;
    this.#now = options.now ?? (() => new Date());
    this.#notesDir = options.notesDir;
    const nowInstant = (): Instant => instantFromDate(this.#now());
    this.store = new NoteStore({ notesDir: options.notesDir, ledger: options.ledger, now: nowInstant });
    this.#approvals = createProposalApprovals({ store: this.store, proposals: this.#proposals, now: nowInstant });
    this.#health = { ledgerMode: this.mode, ok: true, messages: [] };
  }

  /** Runs the crash-recovery / outside-edit check and keeps a plain-language summary for the UI. */
  startupCheck(): NotesHealthResult {
    try {
      const messages = describeStartupCheck(this.store.startupCheck());
      this.#health = {
        ledgerMode: this.mode,
        ok: true,
        messages: messages.length > 0 ? messages : ["持仓逻辑正常"],
      };
    } catch {
      this.#health = {
        ledgerMode: this.mode,
        ok: false,
        messages: ["持仓逻辑自检未完成，内容不受影响。请重启后再试。"],
      };
    }
    return this.#health;
  }

  health(): NotesHealthResult {
    return this.#health;
  }

  #today(): string {
    return localDate(this.#now(), this.#timeZone);
  }

  save(form: Omit<ThesisForm, "since"> & { readonly since: string | null }, expectedBaseRevision: number | null): NoteSaveResult {
    const notePath = resolveNotePath(form.instrument, false);
    const existing = this.store.latest(notePath);
    let since = form.since;
    if (!since && existing && !isNoteTombstone(existing)) since = thesisToForm(existing.content).form?.since ?? null;
    const content = formToThesis({ ...form, since: since ?? this.#today() });
    try {
      const result = this.store.save({
        notePath,
        content,
        source: "user",
        summary: existing && !isNoteTombstone(existing) ? "手动修改" : "新建持仓逻辑",
        ...(expectedBaseRevision !== null ? { expectedBaseRevision } : {}),
      });
      return {
        ledgerMode: this.mode,
        instrument: form.instrument,
        revision: result.revision.revision,
        unchanged: result.unchanged,
        message: result.unchanged ? "内容没变，未生成新版本。" : `已保存为第 ${result.revision.revision} 版。`,
      };
    } catch (error) {
      cognitionNotice(error);
    }
  }

  restore(instrument: string, revision: number, expectedBaseRevision: number | null): NoteSaveResult {
    const notePath = resolveNotePath(instrument, false);
    const old = this.store.revisionAt(notePath, { revision });
    if (!old || isNoteTombstone(old)) throw new HostCommandError("notice", "找不到这个历史版本");
    try {
      const result = this.store.save({
        notePath,
        content: old.content,
        source: "user",
        summary: `恢复到第 ${revision} 版`,
        ...(expectedBaseRevision !== null ? { expectedBaseRevision } : {}),
      });
      return {
        ledgerMode: this.mode,
        instrument,
        revision: result.revision.revision,
        unchanged: result.unchanged,
        message: result.unchanged
          ? "与当前版本相同，无需恢复。"
          : `已恢复第 ${revision} 版，存为第 ${result.revision.revision} 版。`,
      };
    } catch (error) {
      cognitionNotice(error);
    }
  }

  archive(instrument: string): NoteSaveResult {
    try {
      const result = this.store.archiveThesis(instrument, "归档");
      return {
        ledgerMode: this.mode,
        instrument,
        revision: result.archived.revision,
        unchanged: false,
        message: "已归档，历史保留。",
      };
    } catch (error) {
      cognitionNotice(error);
    }
  }

  unarchive(instrument: string): NoteSaveResult {
    const archivedPath = resolveNotePath(instrument, true);
    const archivedRev = this.store.latest(archivedPath);
    if (!archivedRev || isNoteTombstone(archivedRev)) {
      throw new HostCommandError("notice", "找不到这份已归档的持仓逻辑");
    }
    const activePath = resolveNotePath(instrument, false);
    const activeLatest = this.store.latest(activePath);
    if (activeLatest && !isNoteTombstone(activeLatest)) {
      throw new HostCommandError("notice", "这只标的目前已有生效中的持仓逻辑");
    }
    try {
      const result = this.store.save({
        notePath: activePath,
        content: archivedRev.content,
        source: "user",
        summary: "从归档恢复",
        expectedBaseRevision: activeLatest?.revision ?? 0,
      });
      return {
        ledgerMode: this.mode,
        instrument,
        revision: result.revision.revision,
        unchanged: result.unchanged,
        message: `已从归档恢复为第 ${result.revision.revision} 版。`,
      };
    } catch (error) {
      cognitionNotice(error);
    }
  }

  #conversationBase(instrument: string) {
    const notePath = resolveNotePath(instrument, false);
    const latest = this.store.latest(notePath);
    const active = latest && !isNoteTombstone(latest) ? latest : null;
    const parsed = active ? thesisToForm(active.content) : { form: null, problem: null };
    const existingForm: ThesisDraftValues | null = parsed.form
      ? {
          instrument: parsed.form.instrument,
          status: parsed.form.status,
          reviewBy: parsed.form.reviewBy,
          falsifiers: parsed.form.falsifiers,
          buyThesis: parsed.form.buyThesis,
          assumptions: parsed.form.assumptions,
          sellCriteria: parsed.form.sellCriteria,
        }
      : null;
    const names = instrumentNames(this.#db);
    return {
      displayName: displayNameFor(names, instrument),
      baseRevision: latest?.revision ?? 0,
      existingContent: active?.content ?? null,
      existingForm,
      existingSince: parsed.form?.since ?? null,
      holdingSummary: summarizeHoldingForInstrument(this.#db, this.#timeZone, instrument),
    };
  }

  /**
   * Converses with either the locked local assistant (if supplied) or the local distillation rules to draft a new
   * thesis or refine an existing one. Never persists anything until `applyDraft` is confirmed by the user.
   */
  async converse(input: {
    readonly instrument: string;
    readonly message: string;
    readonly history: readonly ThesisConversationHistoryEntry[];
    readonly changeHint: string | null;
    readonly sourceContext: string | null;
    readonly runAssistant?: (promptInput: ThesisConversationInput) => Promise<ThesisConversationOutput>;
    readonly fallbackReason?: string | null;
  }): Promise<NoteConverseResult> {
    const base = this.#conversationBase(input.instrument);
    const today = this.#today();
    let output: ThesisConversationOutput | null = null;
    let sourceLabel = this.mode === "demo" ? "演示模式 · 本地提炼" : "本地提炼";
    let fallbackNote = input.fallbackReason ?? null;

    if (input.runAssistant && this.mode === "live") {
      try {
        output = await input.runAssistant({
          instrument: input.instrument,
          displayName: base.displayName,
          today,
          holdingSummary: base.holdingSummary,
          existingContent: base.existingContent,
          changeHint: input.changeHint,
          sourceContext: input.sourceContext,
          history: input.history,
          message: input.message,
        });
        sourceLabel = "本机 AI 助手";
        fallbackNote = null;
      } catch (error) {
        if (error instanceof HostCommandError && error.code === "notice") throw error;
        fallbackNote = "本机 AI 暂未响应，已改用本地提炼";
      }
    }

    if (!output) {
      output = converseThesisLocally({
        instrument: input.instrument,
        displayName: base.displayName,
        today,
        existingForm: base.existingForm,
        history: input.history,
        message: input.message,
        sourceContext: input.sourceContext,
      });
      if (this.mode === "demo") {
        sourceLabel = "演示模式 · 本地提炼";
      } else if (fallbackNote) {
        sourceLabel = fallbackNote;
      }
    }

    return buildConverseResult({
      mode: this.mode,
      instrument: input.instrument,
      displayName: base.displayName,
      today,
      baseRevision: base.baseRevision,
      existingForm: base.existingForm,
      existingContent: base.existingContent,
      existingSince: base.existingSince,
      output,
      sourceLabel,
      isDemo: this.mode === "demo",
      serialize: (draft, since) => formToThesis({ ...draft, since }),
      presentDiff: (lines) => toDiffView(lines),
    });
  }

  applyDraft(
    draft: ThesisDraftValues,
    options: { readonly expectedBaseRevision: number | null; readonly summary?: string | null },
  ): NoteSaveResult {
    const notePath = resolveNotePath(draft.instrument, false);
    const existing = this.store.latest(notePath);
    const isUpdate = Boolean(existing && !isNoteTombstone(existing));
    const since = isUpdate && existing ? (thesisToForm(existing.content).form?.since ?? this.#today()) : this.#today();
    const content = formToThesis({ ...draft, since });
    const summaryText = options.summary?.trim() || (isUpdate ? "对话更新" : "对话提炼");
    try {
      const result = this.store.save({
        notePath,
        content,
        source: "proposal_accepted",
        summary: summaryText.slice(0, 120),
        ...(options.expectedBaseRevision !== null ? { expectedBaseRevision: options.expectedBaseRevision } : {}),
      });
      return {
        ledgerMode: this.mode,
        instrument: draft.instrument,
        revision: result.revision.revision,
        unchanged: result.unchanged,
        message: result.unchanged
          ? "内容没变，未生成新版本。"
          : isUpdate
            ? `已采纳更新，保存为第 ${result.revision.revision} 版。`
            : `已记下来，保存为第 ${result.revision.revision} 版。`,
      };
    } catch (error) {
      cognitionNotice(error);
    }
  }

  #proposalView(p: NoteProposal): ProposalView {
    return {
      proposalId: p.proposalId,
      instrument: p.instrument ?? "",
      description: p.description,
      baseRevision: p.baseRevision,
      added: p.diffSummary.added,
      removed: p.diffSummary.removed,
      lines: toDiffView(p.diffLines as ReturnType<typeof diffLines>),
      expiresTime: formatLocalTime(p.expiresAt, this.#timeZone),
    };
  }

  /**
   * The `note_propose` tool bound to this ledger's in-memory suggestion store. Used only by the locked assistant
   * bridge (never exposed to the assistant itself): it creates a pending suggestion; nothing is saved until the user
   * accepts it here.
   */
  noteProposeTool(): McpToolDefinition {
    const tools = createCognitionMcpTools({
      db: this.#db,
      search: new NotesSearchIndex({ notesDir: this.#notesDir, ledgerDb: this.#db }),
      proposals: this.#proposals,
      now: () => instantFromDate(this.#now()),
    });
    const tool = tools.find((t) => t.name === "note_propose");
    if (!tool) throw new HostCommandError("failed", "建议暂不可用");
    return tool;
  }

  /** The thesis content as saved at or before `knownAt` (for the assistant's prompt), or null. */
  thesisAt(
    instrument: string,
    knownAt: Instant,
  ): { readonly notePath: string; readonly content: string; readonly revision: number } | null {
    const notePath = resolveNotePath(instrument, false);
    const rev = this.store.revisionAt(notePath, { knownAt });
    if (!rev || isNoteTombstone(rev)) return null;
    return { notePath, content: rev.content, revision: rev.revision };
  }

  /**
   * Suggestions written by the locked local assistant. `run` receives the saved thesis and the host-side
   * `note_propose` tool and returns how many suggestions it created; returns null when it created none (the caller
   * then falls back to the local rules).
   */
  async assistantSuggest(
    instrument: string,
    run: (thesis: { readonly notePath: string; readonly content: string }, tool: McpToolDefinition) => Promise<number>,
  ): Promise<ProposalListResult | null> {
    const notePath = resolveNotePath(instrument, false);
    const latest = this.store.latest(notePath);
    if (!latest || isNoteTombstone(latest)) throw new HostCommandError("notice", "请先保存，再生成建议");
    for (const p of this.#approvals.pending()) {
      if (p.instrument === instrument) this.#proposals.take(p.proposalId);
    }
    const created = await run({ notePath, content: latest.content }, this.noteProposeTool());
    if (created === 0) return null;
    const list = this.pendingProposals(instrument);
    return { ...list, message: "本机 AI 的建议，采纳前不会保存。" };
  }

  pendingProposals(instrument: string | null): ProposalListResult {
    const list = this.#approvals.pending().filter((p) => instrument === null || p.instrument === instrument);
    return { ledgerMode: this.mode, proposals: list.map((p) => this.#proposalView(p)), message: null };
  }

  /**
   * Generates review suggestions for one thesis from its current content (deterministic local rules). Suggestions
   * stay in memory only; nothing is written until the user accepts one.
   */
  suggest(instrument: string): ProposalListResult {
    const notePath = resolveNotePath(instrument, false);
    const latest = this.store.latest(notePath);
    if (!latest || isNoteTombstone(latest)) throw new HostCommandError("notice", "请先保存，再生成建议");
    const { form } = thesisToForm(latest.content);
    if (!form) throw new HostCommandError("notice", "请先修正格式，再生成建议");
    for (const p of this.#approvals.pending()) {
      if (p.instrument === instrument) this.#proposals.take(p.proposalId);
    }
    const patches: NotePatch[] = [];
    const today = this.#today();
    if (form.status === "holding" && (form.reviewBy === null || form.reviewBy < today)) {
      patches.push({ kind: "frontmatter", set: { review_by: addDays(today, 90) } });
    }
    if (form.falsifiers.length === 0) {
      patches.push({ kind: "frontmatter", set: { falsifiers: ["营收增速 < 10%", "PEG > 2"] } });
    }
    if (form.assumptions.trim().length === 0) {
      patches.push({
        kind: "section",
        heading: SECTION_ASSUMPTIONS,
        content: "- 这笔投资成立需要的前提（例如：行业需求持续增长、公司份额稳定）\n- 哪些变化会让我重新评估",
      });
    }
    if (form.sellCriteria.trim().length === 0) {
      patches.push({ kind: "section", heading: SECTION_SELL, content: "- 估值明显透支或买入理由不再成立时减仓" });
    }
    const created: NoteProposal[] = [];
    for (const patch of patches) {
      try {
        created.push(createNoteProposal({ db: this.#db, proposals: this.#proposals, notePath, patch }));
      } catch {
        // A suggestion that would not change anything is skipped.
      }
    }
    return {
      ledgerMode: this.mode,
      proposals: created.map((p) => this.#proposalView(p)),
      message: created.length === 0 ? "暂无新建议" : null,
    };
  }

  acceptProposal(proposalId: string): NoteSaveResult {
    try {
      const result = this.#approvals.confirmProposal(proposalId);
      const instrument = instrumentFromPath(result.revision.notePath) ?? "";
      return {
        ledgerMode: this.mode,
        instrument,
        revision: result.revision.revision,
        unchanged: result.unchanged,
        message: `已采纳建议，保存为第 ${result.revision.revision} 版。`,
      };
    } catch (error) {
      cognitionNotice(error);
    }
  }

  rejectProposal(proposalId: string): { readonly ledgerMode: LedgerMode; readonly message: string } {
    try {
      this.#approvals.rejectProposal(proposalId);
      return { ledgerMode: this.mode, message: "已忽略，内容未变。" };
    } catch (error) {
      cognitionNotice(error);
    }
  }
}

export const THESIS_STATUS_VALUES: readonly ThesisStatus[] = THESIS_STATUSES;
