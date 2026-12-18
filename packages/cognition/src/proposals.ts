import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { type Instant, instantFromDate, parseInstant } from "@chaosland/kernel";
import { isNoteTombstone, readLatestNoteRevision, readNoteRevisionAt, sha256Hex } from "@chaosland/ledger";
import { type DiffLine, diffLines, type LineDiffSummary, summarizeDiff } from "./diff.js";
import { CognitionError } from "./errors.js";
import { instrumentFromPath, normalizeNotePath, noteKind } from "./paths.js";
import type { NoteStore, SaveNoteResult } from "./store.js";
import {
  isCalendarDate,
  parseThesis,
  serializeField,
  serializeThesis,
  splitLines,
  THESIS_STATUSES,
  type ThesisFieldKey,
  type ThesisFrontmatter,
  type ThesisStatus,
} from "./thesis.js";

/** Header fields the AI may suggest changing (never the instrument itself). */
export type FrontmatterPatchSet = {
  readonly status?: ThesisStatus;
  readonly since?: string;
  readonly review_by?: string | null;
  readonly falsifiers?: readonly string[];
};

export type NotePatch =
  /** Change header fields. */
  | { readonly kind: "frontmatter"; readonly set: FrontmatterPatchSet }
  /** Replace the text under a heading (e.g. 「为什么买」), or add the section if it does not exist yet. */
  | { readonly kind: "section"; readonly heading: string; readonly content: string }
  /** Start a new thesis for an instrument that has none yet. */
  | {
      readonly kind: "create";
      readonly frontmatter: {
        readonly status: ThesisStatus;
        readonly since: string;
        readonly review_by?: string | null;
        readonly falsifiers?: readonly string[];
      };
      readonly body: string;
    };

export type NoteProposal = {
  readonly proposalId: string;
  readonly notePath: string;
  readonly instrument: string | null;
  /**
   * Revision the suggestion is based on (0 = the note does not exist yet): the latest one known at `knownAt`
   * when the suggestion was made within a conversation turn, otherwise the latest one.
   */
  readonly baseRevision: number;
  readonly baseSha256: string | null;
  readonly patch: NotePatch;
  readonly before: string | null;
  readonly after: string;
  readonly diffLines: readonly DiffLine[];
  readonly diffSummary: LineDiffSummary;
  /** Plain-language one-liner shown to the user. */
  readonly description: string;
  readonly createdAt: Instant;
  /** After this instant the suggestion can no longer be confirmed. */
  readonly expiresAt: Instant;
  /** The turn's cut-off the suggestion was computed against (null = latest). */
  readonly knownAt: Instant | null;
  /** Always false: a suggestion is never saved until the user confirms it. */
  readonly persisted: false;
};

/** Default lifetime of a suggestion: 30 minutes. */
export const DEFAULT_PROPOSAL_TTL_MS = 30 * 60 * 1000;

/** Holds pending suggestions in memory only (nothing is written to disk or the ledger). */
export class ProposalStore {
  private readonly items = new Map<string, NoteProposal>();
  private readonly maxItems: number;

  constructor(maxItems = 200) {
    this.maxItems = maxItems;
  }

  add(proposal: NoteProposal): void {
    while (this.items.size >= this.maxItems) {
      const oldest = this.items.keys().next().value;
      if (oldest === undefined) break;
      this.items.delete(oldest);
    }
    this.items.set(proposal.proposalId, proposal);
  }

  get(proposalId: string): NoteProposal | undefined {
    return this.items.get(proposalId);
  }

  take(proposalId: string): NoteProposal | undefined {
    const found = this.items.get(proposalId);
    this.items.delete(proposalId);
    return found;
  }

  list(): NoteProposal[] {
    return [...this.items.values()];
  }

  get size(): number {
    return this.items.size;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bad(message = "修改建议的内容不正确"): CognitionError {
  return new CognitionError("INVALID_PATCH", message);
}

function checkText(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== "string" || value.includes("\u0000") || (!allowEmpty && value.trim().length === 0)) {
    throw bad(`${field} 不正确`);
  }
  if (value.length > 100_000) throw bad(`${field} 太长了`);
  return value;
}

function checkFalsifiers(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 50) throw bad("证伪条件不正确");
  return value.map((item) => {
    const text = checkText(item, "证伪条件").trim();
    if (text.includes("\n") || text.length > 500) throw bad("每条证伪条件应为一行");
    return text;
  });
}

function checkStatus(value: unknown): ThesisStatus {
  if (typeof value !== "string" || !(THESIS_STATUSES as readonly string[]).includes(value)) {
    throw bad("状态只能是 watching、holding 或 exited");
  }
  return value as ThesisStatus;
}

function checkDate(value: unknown, field: string): string {
  if (!isCalendarDate(value)) throw bad(`${field} 应为 年-月-日`);
  return value;
}

/** Strictly validates an untrusted patch (from the AI). Unknown keys are rejected. */
export function parseNotePatch(raw: unknown): NotePatch {
  if (!isPlainObject(raw)) throw bad();
  const kind = raw.kind;
  if (kind === "frontmatter") {
    if (Object.keys(raw).some((k) => k !== "kind" && k !== "set")) throw bad();
    const set = raw.set;
    if (!isPlainObject(set)) throw bad();
    const allowed = new Set(["status", "since", "review_by", "falsifiers"]);
    const keys = Object.keys(set);
    if (keys.length === 0 || keys.some((k) => !allowed.has(k))) throw bad("只能修改状态、开始日期、复看日期或证伪条件");
    const out: {
      status?: ThesisStatus;
      since?: string;
      review_by?: string | null;
      falsifiers?: readonly string[];
    } = {};
    if ("status" in set) out.status = checkStatus(set.status);
    if ("since" in set) out.since = checkDate(set.since, "开始日期");
    if ("review_by" in set) out.review_by = set.review_by === null ? null : checkDate(set.review_by, "复看日期");
    if ("falsifiers" in set) out.falsifiers = checkFalsifiers(set.falsifiers);
    return { kind, set: out };
  }
  if (kind === "section") {
    if (Object.keys(raw).some((k) => k !== "kind" && k !== "heading" && k !== "content")) throw bad();
    const heading = checkText(raw.heading, "标题").trim();
    if (heading.includes("\n") || heading.length > 200) throw bad("标题应为一行");
    const content = checkText(raw.content, "内容", true);
    if (/^---\s*$/m.test(content)) throw bad("内容里不能包含 --- 分隔行");
    return { kind, heading, content };
  }
  if (kind === "create") {
    if (Object.keys(raw).some((k) => k !== "kind" && k !== "frontmatter" && k !== "body")) throw bad();
    const fm = raw.frontmatter;
    if (!isPlainObject(fm)) throw bad();
    const allowed = new Set(["status", "since", "review_by", "falsifiers"]);
    if (Object.keys(fm).some((k) => !allowed.has(k))) throw bad();
    const body = checkText(raw.body, "正文", true);
    if (/^---\s*$/m.test(body)) throw bad("正文里不能包含 --- 分隔行");
    return {
      kind,
      frontmatter: {
        status: checkStatus(fm.status),
        since: checkDate(fm.since, "开始日期"),
        review_by: fm.review_by === undefined || fm.review_by === null ? null : checkDate(fm.review_by, "复看日期"),
        falsifiers: fm.falsifiers === undefined ? [] : checkFalsifiers(fm.falsifiers),
      },
      body,
    };
  }
  throw bad("不认识的修改方式");
}

function joinLines(lines: readonly string[]): string {
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/** Applies a patch to the current text, keeping every untouched line exactly as the user wrote it. */
export function applyNotePatch(before: string | null, patch: NotePatch, instrument: string): string {
  if (patch.kind === "create") {
    // An emptied file (still there, no content) may be filled again from scratch.
    if (before !== null && before.length > 0) throw bad("这只证券已经有持仓逻辑了，请改为修改现有内容");
    const fm: ThesisFrontmatter = {
      instrument,
      status: patch.frontmatter.status,
      since: patch.frontmatter.since,
      reviewBy: patch.frontmatter.review_by ?? null,
      falsifiers: patch.frontmatter.falsifiers ?? [],
    };
    return serializeThesis(fm, patch.body);
  }
  if (before === null || before.length === 0) throw new CognitionError("NOTE_NOT_FOUND", "还没有这只证券的持仓逻辑内容");
  const parsed = parseThesis(before);
  if (!parsed.ok) throw bad(`现有持仓逻辑第 ${parsed.error.line} 行格式有误，请先手动修正`);
  const lines = [...splitLines(before)];
  const thesis = parsed.value;

  if (patch.kind === "frontmatter") {
    const next: ThesisFrontmatter = {
      ...thesis.frontmatter,
      ...(patch.set.status !== undefined ? { status: patch.set.status } : {}),
      ...(patch.set.since !== undefined ? { since: patch.set.since } : {}),
      ...(patch.set.review_by !== undefined ? { reviewBy: patch.set.review_by } : {}),
      ...(patch.set.falsifiers !== undefined ? { falsifiers: patch.set.falsifiers } : {}),
    };
    const keys: ThesisFieldKey[] = [];
    if (patch.set.status !== undefined) keys.push("status");
    if (patch.set.since !== undefined) keys.push("since");
    if (patch.set.review_by !== undefined) keys.push("review_by");
    if (patch.set.falsifiers !== undefined) keys.push("falsifiers");
    // Replace from the bottom up so earlier line numbers stay valid.
    const edits = keys
      .map((key) => ({ key, span: thesis.fields[key] }))
      .sort((a, b) => (b.span?.startLine ?? Number.MAX_SAFE_INTEGER) - (a.span?.startLine ?? Number.MAX_SAFE_INTEGER));
    for (const { key, span } of edits) {
      const replacement = serializeField(key, next);
      if (span) {
        lines.splice(span.startLine - 1, span.endLine - span.startLine + 1, ...replacement);
      }
    }
    const missing = keys.filter((key) => !thesis.fields[key]);
    if (missing.length > 0) {
      const closingIdx = lines.findIndex((line, idx) => idx > 0 && line.trim() === "---");
      lines.splice(closingIdx, 0, ...missing.flatMap((key) => serializeField(key, next)));
    }
    return joinLines(lines);
  }

  // section
  const contentLines = splitLines(patch.content);
  const section = thesis.sections.find((s) => s.heading === patch.heading);
  if (section) {
    const start = section.line; // index of first line after the heading
    const removeCount = section.endLine - section.line;
    const hasFollowing = section.endLine < lines.length;
    const replacement = [...contentLines];
    if (hasFollowing && (replacement.length === 0 || replacement[replacement.length - 1]?.trim() !== "")) {
      replacement.push("");
    }
    lines.splice(start, removeCount, ...replacement);
    return joinLines(lines);
  }
  const tail = lines.length > 0 && lines[lines.length - 1]?.trim() !== "" ? [""] : [];
  return joinLines([...lines, ...tail, `## ${patch.heading}`, ...contentLines]);
}

function describePatch(patch: NotePatch, instrument: string | null): string {
  const who = instrument ?? "这份笔记";
  if (patch.kind === "create") return `为 ${who} 新建持仓逻辑`;
  if (patch.kind === "section") return `修改 ${who} 持仓逻辑中「${patch.heading}」一节`;
  const names: string[] = [];
  if (patch.set.status !== undefined) names.push("状态");
  if (patch.set.since !== undefined) names.push("开始日期");
  if (patch.set.review_by !== undefined) names.push("复看日期");
  if (patch.set.falsifiers !== undefined) names.push("证伪条件");
  return `修改 ${who} 持仓逻辑的${names.join("、")}`;
}

export type CreateProposalInput = {
  /** Ledger connection used only for reading (a read-only reader is enough). */
  readonly db: DatabaseSync;
  readonly proposals: ProposalStore;
  readonly notePath: unknown;
  readonly patch: unknown;
  /**
   * The conversation turn's cut-off. When set, the suggestion is computed only from what was saved at or before it
   * (`before`, `baseRevision`, the comparison): nothing saved later can leak into it.
   */
  readonly knownAt?: Instant | null;
  readonly now?: () => Instant;
  /** Lifetime of the suggestion in milliseconds. Default 30 minutes. */
  readonly ttlMs?: number;
};

function checkTtl(ttlMs: unknown): number {
  if (ttlMs === undefined) return DEFAULT_PROPOSAL_TTL_MS;
  if (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs < 1) {
    throw new CognitionError("INVALID_PATCH", "修改建议的有效期不正确");
  }
  return ttlMs;
}

function parseNow(now: (() => Instant) | undefined): Instant {
  const raw = (now ?? (() => instantFromDate(new Date())))();
  const parsed = parseInstant(raw);
  if (!parsed.ok) throw new CognitionError("INVALID_DATE", "时间不正确");
  return parsed.value;
}

function addMs(at: Instant, ms: number): Instant {
  return new Date(Date.parse(at) + ms).toISOString() as Instant;
}

/**
 * `note_propose` core (04b §2): computes a before/after comparison for one thesis. It never writes the note
 * file and never writes the ledger; the result lives only in memory until the user confirms or rejects it,
 * and expires after `ttlMs`.
 */
export function createNoteProposal(input: CreateProposalInput): NoteProposal {
  const notePath = normalizeNotePath(input.notePath);
  if (noteKind(notePath) !== "thesis") {
    throw new CognitionError("INVALID_NOTE_PATH", "只能对当前的持仓逻辑提出修改建议");
  }
  const instrument = instrumentFromPath(notePath);
  if (instrument === null) throw new CognitionError("INVALID_NOTE_PATH", "持仓逻辑的位置不正确");
  const ttlMs = checkTtl(input.ttlMs);
  let knownAt: Instant | null = null;
  if (input.knownAt !== undefined && input.knownAt !== null) {
    const parsed = parseInstant(input.knownAt);
    if (!parsed.ok) throw new CognitionError("INVALID_DATE", "时间不正确");
    knownAt = parsed.value;
  }
  const patch = parseNotePatch(input.patch);
  const base = knownAt === null ? readLatestNoteRevision(input.db, notePath) : readNoteRevisionAt(input.db, notePath, knownAt);
  const before = base && !isNoteTombstone(base) ? base.content : null;
  const after = applyNotePatch(before, patch, instrument);
  if (before !== null && after === before) throw bad("这条建议没有带来任何改动");
  const check = parseThesis(after);
  if (!check.ok) throw bad("修改后的持仓逻辑格式有误");
  const lines = diffLines(before ?? "", after);
  const createdAt = parseNow(input.now);
  const proposal: NoteProposal = {
    proposalId: randomUUID(),
    notePath,
    instrument,
    baseRevision: base?.revision ?? 0,
    baseSha256: base ? base.contentSha256 : null,
    patch,
    before,
    after,
    diffLines: lines,
    diffSummary: summarizeDiff(lines),
    description: describePatch(patch, instrument),
    createdAt,
    expiresAt: addMs(createdAt, ttlMs),
    knownAt,
    persisted: false,
  };
  input.proposals.add(proposal);
  return proposal;
}

export type ProposalApprovals = {
  /** Discards the suggestion. The note file and its history are not touched. */
  rejectProposal(proposalId: string): { readonly proposalId: string; readonly rejected: true };
  /**
   * Saves the suggestion as the user's own decision: atomic file write plus exactly one new revision with
   * source `proposal_accepted`. Refused if the note changed since the suggestion was made.
   */
  confirmProposal(proposalId: string): SaveNoteResult & { readonly proposalId: string };
  pending(): NoteProposal[];
};

/** Host-side approval API (the AI side has no access to it). */
export function createProposalApprovals(options: {
  readonly store: NoteStore;
  readonly proposals: ProposalStore;
  readonly now?: () => Instant;
}): ProposalApprovals {
  const { store, proposals } = options;
  const isExpired = (proposal: NoteProposal, at: Instant) => at >= proposal.expiresAt;
  return {
    rejectProposal(proposalId) {
      const found = proposals.take(String(proposalId));
      if (!found) throw new CognitionError("PROPOSAL_NOT_FOUND", "这条修改建议已经不存在了");
      return { proposalId: found.proposalId, rejected: true };
    },
    confirmProposal(proposalId) {
      const found = proposals.take(String(proposalId));
      if (!found) throw new CognitionError("PROPOSAL_NOT_FOUND", "这条修改建议已经不存在了");
      if (isExpired(found, parseNow(options.now))) {
        throw new CognitionError("PROPOSAL_EXPIRED", "这条修改建议已经过期，请重新生成并查看后再确认");
      }
      if (found.before !== null && sha256Hex(found.before) !== found.baseSha256) throw staleProposal();
      // Anything changed on disk since (an edit in another program, an emptied or removed file) is kept as its own
      // version first; then the suggestion no longer matches and has to be looked at again.
      if (store.recordOutsideChanges(found.notePath) !== null) throw staleProposal();
      const latest = store.latest(found.notePath);
      if ((latest?.revision ?? 0) !== found.baseRevision || (latest?.contentSha256 ?? null) !== found.baseSha256) {
        throw staleProposal();
      }
      // `save` re-checks the file right before replacing it, so an edit landing in this very moment is kept too.
      const result = store.save({
        notePath: found.notePath,
        content: found.after,
        source: "proposal_accepted",
        summary: found.description,
        expectedBaseRevision: found.baseRevision,
        expectedBaseSha256: found.baseSha256,
      });
      return { ...result, proposalId: found.proposalId };
    },
    pending() {
      const at = parseNow(options.now);
      for (const proposal of proposals.list()) {
        if (isExpired(proposal, at)) proposals.take(proposal.proposalId);
      }
      return proposals.list();
    },
  };
}

function staleProposal(): CognitionError {
  return new CognitionError("STALE_BASE_REVISION", "这份持仓逻辑在此期间已被修改，请重新查看后再确认");
}
