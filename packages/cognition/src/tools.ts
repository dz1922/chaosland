import type { DatabaseSync } from "node:sqlite";
import { type Instant, parseInstant } from "@chaosland/kernel";
import { isNoteTombstone, type NoteRevisionRecord, readLatestNoteRevision, readNoteRevisionAt } from "@chaosland/ledger";
import type { McpToolCallContext, McpToolCallResult, McpToolDefinition } from "@chaosland/mcp";
import { CognitionError } from "./errors.js";
import { archivedThesisPath, canonicalInstrument, thesisPath } from "./paths.js";
import { createNoteProposal, type ProposalStore } from "./proposals.js";
import type { NotesSearchIndex } from "./search.js";
import { parseThesis, splitLines } from "./thesis.js";
import { noteUri } from "./uri.js";

/**
 * AI-facing tools for the user's "持仓逻辑" (C11, 04b §2). None of them can change a note:
 * `thesis_get` / `notes_search` only read, and `note_propose` only returns a suggestion held in memory.
 * Saving happens exclusively through the host's `confirmProposal` after the user agrees.
 */
export const COGNITION_TOOL_NAMES = ["thesis_get", "notes_search", "note_propose"] as const;
export type CognitionToolName = (typeof COGNITION_TOOL_NAMES)[number];

export type CognitionToolsOptions = {
  /** Ledger connection for reading `note_revision`. Use a read-only reader (`openLedgerReader`). */
  readonly db: DatabaseSync;
  readonly search: NotesSearchIndex;
  readonly proposals: ProposalStore;
  readonly now?: () => Instant;
  /** Lifetime of a suggestion made by `note_propose`. Default 30 minutes. */
  readonly proposalTtlMs?: number;
};

const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/** `note_propose` changes nothing the user owns; it is not idempotent only because each call gets a new id. */
const PROPOSE_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

function ok(payload: unknown): McpToolCallResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function err(code: string, message: string): McpToolCallResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: { code, message } }) }], isError: true };
}

function wrap(handler: (args: Readonly<Record<string, unknown>>, context: McpToolCallContext) => unknown) {
  return (args: Readonly<Record<string, unknown>>, context: McpToolCallContext): McpToolCallResult => {
    try {
      return ok(handler(args ?? {}, context));
    } catch (error) {
      if (error instanceof CognitionError) return err(error.code, error.message);
      return err("INTERNAL", "读取持仓逻辑时出了点问题，请稍后再试");
    }
  };
}

function assertArgs(args: Readonly<Record<string, unknown>>, allowed: readonly string[]): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new CognitionError("INVALID_PATCH", `不认识的参数：${key}`);
  }
}

/**
 * The cut-off used for reading: an explicit `knownAt` argument, else the turn's `knownAt` from the MCP context,
 * else "latest". An explicit value may not be later than the turn's cut-off (no peeking into the future).
 */
function resolveKnownAt(argValue: unknown, context: McpToolCallContext | undefined): Instant | null {
  const parseOrThrow = (value: unknown): Instant => {
    if (typeof value !== "string") throw new CognitionError("INVALID_DATE", "时间不正确");
    const parsed = parseInstant(value);
    if (!parsed.ok) throw new CognitionError("INVALID_DATE", "时间不正确");
    return parsed.value;
  };
  const turn = context?.knownAt ? parseOrThrow(context.knownAt) : null;
  if (argValue === undefined || argValue === null) return turn;
  const explicit = parseOrThrow(argValue);
  if (turn !== null && explicit > turn) {
    throw new CognitionError("INVALID_DATE", "不能查看本轮对话时间之后的内容");
  }
  return explicit;
}

function readAt(db: DatabaseSync, notePath: string, knownAt: Instant | null): NoteRevisionRecord | null {
  const rev = knownAt === null ? readLatestNoteRevision(db, notePath) : readNoteRevisionAt(db, notePath, knownAt);
  return rev && !isNoteTombstone(rev) ? rev : null;
}

/** Shape returned by `thesis_get`. Every line carries a clickable citation to the exact saved version. */
export function describeThesisRevision(rev: NoteRevisionRecord, archived: boolean, knownAt: Instant | null) {
  const parsed = parseThesis(rev.content);
  const lines = splitLines(rev.content).map((text, idx) => ({
    line: idx + 1,
    text,
    noteUri: noteUri(rev.notePath, rev.revision, idx + 1),
  }));
  const base = {
    found: true as const,
    notePath: rev.notePath,
    revision: rev.revision,
    recordedAt: rev.recordedAt,
    knownAt,
    archived,
    noteUri: noteUri(rev.notePath, rev.revision),
    lines,
  };
  if (rev.content.length === 0) {
    return { ...base, empty: true, message: "这份持仓逻辑目前是空的，还没有写内容。" };
  }
  if (!parsed.ok) {
    return {
      ...base,
      formatProblem: { line: parsed.error.line, message: parsed.error.message },
    };
  }
  const t = parsed.value;
  return {
    ...base,
    instrument: t.frontmatter.instrument,
    status: t.frontmatter.status,
    since: t.frontmatter.since,
    reviewBy: t.frontmatter.reviewBy,
    falsifiers: t.frontmatter.falsifiers.map((text, idx) => {
      const line = t.falsifierLines[idx] ?? t.fields.falsifiers?.startLine ?? 1;
      return { text, line, noteUri: noteUri(rev.notePath, rev.revision, line) };
    }),
    sections: t.sections.map((s) => ({
      heading: s.heading,
      line: s.line,
      endLine: s.endLine,
      noteUri: noteUri(rev.notePath, rev.revision, s.line),
    })),
    ...(archived || t.frontmatter.status === "exited"
      ? { notice: "这份持仓逻辑已结束（已清仓并归档），只作历史参考，不代表当前持有。" }
      : {}),
  };
}

export function createCognitionMcpTools(options: CognitionToolsOptions): readonly McpToolDefinition[] {
  const { db, search, proposals } = options;

  const thesisGet: McpToolDefinition = {
    name: "thesis_get",
    description:
      "读取某只证券的持仓逻辑（为什么买、什么情况下卖、证伪条件、复看日期）。可按 knownAt 还原当时的版本；每一行都带可点回原文的引用。",
    inputSchema: {
      type: "object",
      properties: {
        instrument: { type: "string", description: "证券代码，例如 NVDA、2318.HK" },
        knownAt: { type: "string", description: "可选：只看这个时刻之前已保存的版本（UTC 时间）" },
      },
      required: ["instrument"],
      additionalProperties: false,
    },
    annotations: READ_ANNOTATIONS,
    handler: wrap((args, context) => {
      assertArgs(args, ["instrument", "knownAt"]);
      const instrument = canonicalInstrument(args.instrument);
      const knownAt = resolveKnownAt(args.knownAt, context);
      const current = readAt(db, thesisPath(instrument), knownAt);
      if (current) return describeThesisRevision(current, false, knownAt);
      const archived = readAt(db, archivedThesisPath(instrument), knownAt);
      if (archived) return describeThesisRevision(archived, true, knownAt);
      return { found: false, instrument, knownAt, message: `还没有 ${instrument} 的持仓逻辑。` };
    }),
  };

  const notesSearch: McpToolDefinition = {
    name: "notes_search",
    description: "在用户的持仓逻辑里搜索文字（中英文都可以）。默认不含已结束归档的持仓逻辑；每条结果带可点回原文那一行的引用。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "要搜索的文字" },
        includeArchived: { type: "boolean", description: "是否包括已结束归档的持仓逻辑，默认否" },
        knownAt: { type: "string", description: "可选：只搜这个时刻之前已保存的版本（UTC 时间）" },
        limit: { type: "integer", minimum: 1, maximum: 500 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: READ_ANNOTATIONS,
    handler: wrap((args, context) => {
      assertArgs(args, ["query", "includeArchived", "knownAt", "limit"]);
      if (args.includeArchived !== undefined && typeof args.includeArchived !== "boolean") {
        throw new CognitionError("INVALID_QUERY", "是否包括已归档内容的选项应为是或否");
      }
      const knownAt = resolveKnownAt(args.knownAt, context);
      return search.search(String(args.query ?? ""), {
        includeArchived: args.includeArchived === true,
        knownAt,
        ...(args.limit !== undefined ? { limit: args.limit as number } : {}),
      });
    }),
  };

  const notePropose: McpToolDefinition = {
    name: "note_propose",
    description:
      "对某只证券的持仓逻辑提出修改建议（改状态/日期/证伪条件、改写某一节，或新建）。只生成修改前后的对比，不会保存；必须由用户在界面上确认后才会保存，建议过一段时间会失效。只基于本轮对话时间之前已保存的版本。",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "例如 theses/NVDA.md" },
        patch: {
          type: "object",
          description:
            '三种之一：{"kind":"frontmatter","set":{status?,since?,review_by?,falsifiers?}}；{"kind":"section","heading":"为什么买","content":"…"}；{"kind":"create","frontmatter":{status,since,review_by?,falsifiers?},"body":"…"}',
        },
      },
      required: ["path", "patch"],
      additionalProperties: false,
    },
    annotations: PROPOSE_ANNOTATIONS,
    handler: wrap((args, context) => {
      assertArgs(args, ["path", "patch"]);
      // Never look past the turn's cut-off: the comparison is computed from what was saved at or before it.
      const knownAt = resolveKnownAt(undefined, context);
      const proposal = createNoteProposal({
        db,
        proposals,
        notePath: args.path,
        patch: args.patch,
        knownAt,
        ...(options.now ? { now: options.now } : {}),
        ...(options.proposalTtlMs !== undefined ? { ttlMs: options.proposalTtlMs } : {}),
      });
      return {
        proposalId: proposal.proposalId,
        notePath: proposal.notePath,
        instrument: proposal.instrument,
        baseRevision: proposal.baseRevision,
        knownAt: proposal.knownAt,
        expiresAt: proposal.expiresAt,
        before: proposal.before,
        after: proposal.after,
        diffLines: proposal.diffLines,
        diffSummary: proposal.diffSummary,
        description: proposal.description,
        persisted: proposal.persisted,
        message: "这只是修改建议，还没有保存。需要用户在界面上确认后才会保存。",
      };
    }),
  };

  return [thesisGet, notesSearch, notePropose];
}
