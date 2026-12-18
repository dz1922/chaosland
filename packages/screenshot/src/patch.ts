import { compareDecimal, type Instant } from "@chaosland/kernel";
import { normalizeCell, parseScreenNumber, recognizeCurrency } from "./parse.js";
import { findSymbolEntry, lookupSymbolCandidates } from "./symbols.js";
import {
  type Cell,
  type DraftRow,
  type DraftState,
  type InstrumentIdentity,
  type JsonPatchOp,
  type PatchActor,
  PERCENT_FIELDS,
  POSITION_FIELDS,
  type PositionField,
  SCREEN_MARKETS,
  type ScreenMarket,
  type SymbolCandidate,
} from "./types.js";
import { effectiveCells, isNameLegible, normalizeName, resolveRowCurrency } from "./validate.js";

export type PatchRejectCode =
  | "draft-not-editable"
  | "invalid-patch"
  | "invalid-path"
  | "row-out-of-range"
  | "missing-row-guard"
  | "missing-value-guard"
  | "row-name-mismatch"
  | "old-value-mismatch"
  | "line-not-found"
  | "invalid-value"
  | "no-op"
  | "ambiguous-target"
  | "target-not-found";

export type PatchRejection = { readonly code: PatchRejectCode; readonly message: string };

export type PatchResult =
  | { readonly ok: true; readonly state: DraftState; readonly affectedLineNos: readonly number[] }
  | { readonly ok: false; readonly error: PatchRejection };

/** Fields addressable by a chat patch. `currency` and `candidateSymbol` are row attributes, not cells. */
export type PatchableField = PositionField | "nameShown" | "market" | "currency" | "candidateSymbol";

const PATH = /^\/rows\/(0|[1-9]\d*)(?:\/(nameShown|market|currency|candidateSymbol|fields\/([A-Za-z]+)))?$/;
const MAX_OPS = 64;

type ParsedPath = { readonly index: number; readonly field: PatchableField | null };

function parsePath(path: unknown): ParsedPath | PatchRejection {
  if (typeof path !== "string") return { code: "invalid-path", message: "补丁路径必须是字符串" };
  const m = PATH.exec(path);
  if (!m) return { code: "invalid-path", message: `不支持修改「${path}」` };
  const index = Number(m[1]);
  if (m[2] === undefined) return { index, field: null };
  if (m[3] !== undefined) {
    if (!(POSITION_FIELDS as readonly string[]).includes(m[3])) {
      return { code: "invalid-path", message: `不支持修改字段「${m[3]}」` };
    }
    return { index, field: m[3] as PositionField };
  }
  return { index, field: m[2] as PatchableField };
}

function isPositionField(field: PatchableField): field is PositionField {
  return (POSITION_FIELDS as readonly string[]).includes(field);
}

function topSymbol(ident: InstrumentIdentity): string | null {
  if (ident.status === "confirmed") return ident.confirmed.symbol;
  return ident.candidates[0]?.symbol ?? null;
}

/**
 * The value a chat patch sees for a field — identical to what `draft_get` exposes (`DraftLineItem`):
 * numbers as canonical decimals (inferred price included), names and codes verbatim.
 */
export function currentFieldValue(state: DraftState, row: DraftRow, field: PatchableField): string | null {
  if (field === "nameShown") return row.nameShown;
  if (field === "market") return row.market;
  if (field === "candidateSymbol") return topSymbol(row.instrument);
  if (field === "currency") {
    const pagesByNo = new Map(state.pages.map((p) => [p.pageNo, p] as const));
    return resolveRowCurrency(row, pagesByNo) ?? row.currencyShown;
  }
  return effectiveCells(row).cells[field]?.parsed ?? null;
}

/** Precondition match: same string, or (numeric fields) the same parsed decimal. */
export function valueMatches(state: DraftState, row: DraftRow, field: PatchableField, expected: string | null): boolean {
  const current = currentFieldValue(state, row, field);
  if (expected === null || current === null) return expected === current;
  if (expected === current) return true;
  if (isPositionField(field)) {
    const raw = row.fields[field]?.raw;
    if (raw !== null && raw !== undefined && raw === expected) return true;
    const p = parseScreenNumber(expected);
    return p.kind === "value" && compareDecimal(p.value, current as never) === 0;
  }
  if (field === "currency") return recognizeCurrency(expected, row.market) === current;
  if (field === "nameShown") return normalizeName(expected) === normalizeName(current);
  return false;
}

function rejection(code: PatchRejectCode, message: string): { ok: false; error: PatchRejection } {
  return { ok: false, error: { code, message } };
}

function rowName(row: DraftRow): string {
  return isNameLegible(row) ? `「${row.nameShown}」` : `第 ${row.lineNo} 行`;
}

function freshCandidates(name: string | null, market: ScreenMarket): InstrumentIdentity {
  const candidates = name ? lookupSymbolCandidates({ name, market }) : [];
  return candidates.length > 0 ? { status: "candidates", candidates } : { status: "unidentified", candidates: [] };
}

type ChangeOutcome = { readonly row: DraftRow } | PatchRejection;

/** Applies one field change to a row. Only the target field changes; the row goes back to pending. */
export function changeRowField(state: DraftState, row: DraftRow, field: PatchableField, next: string | null): ChangeOutcome {
  const pending = { status: "pending" } as const;
  if (isPositionField(field)) {
    let cell: Cell;
    if (next === null || parseScreenNumber(next).kind === "empty") {
      cell = { raw: next, parsed: null, decimals: null, source: "user", legible: true };
    } else {
      const outcome = normalizeCell(
        { raw: next, legible: true, source: "user" },
        PERCENT_FIELDS.has(field) ? "percent" : "amount",
      );
      if (outcome.kind !== "ok") {
        return {
          code: "invalid-value",
          message: `新值「${next}」无法识别为数字${outcome.kind === "invalid" ? `（${outcome.reason}）` : ""}`,
        };
      }
      cell = outcome.cell;
    }
    return { row: { ...row, fields: { ...row.fields, [field]: cell }, review: pending } };
  }
  if (field === "nameShown") {
    if (next === null || next.trim().length === 0 || next.includes("?")) {
      return { code: "invalid-value", message: "名称不能为空，也不能含看不清的字符" };
    }
    return {
      row: { ...row, nameShown: next, nameLegible: true, instrument: freshCandidates(next, row.market), review: pending },
    };
  }
  if (field === "market") {
    if (next === null || !(SCREEN_MARKETS as readonly string[]).includes(next)) {
      return { code: "invalid-value", message: `市场只能是 ${SCREEN_MARKETS.join("、")} 之一` };
    }
    const market = next as ScreenMarket;
    const name = isNameLegible(row) ? row.nameShown : null;
    return { row: { ...row, market, instrument: freshCandidates(name, market), review: pending } };
  }
  if (field === "currency") {
    if (next === null || recognizeCurrency(next, row.market) === null) {
      return { code: "invalid-value", message: `无法识别币种「${next ?? ""}」` };
    }
    return { row: { ...row, currencyShown: next, review: pending } };
  }
  // candidateSymbol: a suggestion only — never a confirmation (AliasBinding has no AI branch).
  if (next === null) return { row: { ...row, instrument: { status: "unidentified", candidates: [] }, review: pending } };
  const pagesByNo = new Map(state.pages.map((p) => [p.pageNo, p] as const));
  let candidate: SymbolCandidate | null = null;
  const entry = findSymbolEntry(next, row.market);
  if (entry) {
    const { aliases: _aliases, ...key } = entry;
    candidate = { ...key, confidence: 0.5, matchedBy: "chat" };
  } else {
    const hit = lookupSymbolCandidates({ code: next, market: row.market }, undefined, 1)[0];
    if (hit && hit.matchedBy === "code" && hit.market === row.market) candidate = { ...hit, confidence: 0.5, matchedBy: "chat" };
  }
  if (candidate === null) {
    const currency = resolveRowCurrency(row, pagesByNo);
    if (!currency) return { code: "invalid-value", message: "代码表里查不到这个代码，且这一行币种未知，无法记为候选" };
    candidate = {
      symbol: next,
      market: row.market,
      currency,
      class: "equity",
      venue: "",
      name: row.nameShown ?? next,
      confidence: 0,
      matchedBy: "chat",
    };
  }
  const chosen = candidate;
  const others = row.instrument.candidates.filter((c) => !(c.symbol === chosen.symbol && c.market === chosen.market));
  return { row: { ...row, instrument: { status: "candidates", candidates: [chosen, ...others] }, review: pending } };
}

function isPatchOp(op: unknown): op is JsonPatchOp {
  if (op === null || typeof op !== "object") return false;
  const o = op as Record<string, unknown>;
  if (typeof o.path !== "string") return false;
  if (o.op === "remove") return Object.keys(o).every((k) => k === "op" || k === "path");
  if (o.op === "test" || o.op === "replace") {
    return (
      (o.value === null || typeof o.value === "string") &&
      Object.keys(o).every((k) => k === "op" || k === "path" || k === "value")
    );
  }
  return false;
}

export type PatchMeta = { readonly by: PatchActor; readonly at: Instant; readonly reason?: string };

/**
 * Guarded JSON Patch (RFC 6902 subset: test / replace / remove) on a draft.
 *
 * Every replace/remove on row *i* must be preceded by a `test` on `/rows/i/nameShown`, and every
 * replace of a value by a `test` on that same path (the old value the AI saw). If the row order
 * changed, a name or old value differs, or anything else fails, the whole patch is rejected and the
 * draft is untouched. On success only the target fields change, touched rows go back to pending,
 * and a patch-log entry is appended.
 */
export function applyGuardedJsonPatch(state: DraftState, ops: unknown, meta: PatchMeta): PatchResult {
  if (state.status !== "editing") return rejection("draft-not-editable", "这份草稿已经入账或丢弃，不能再修改");
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > MAX_OPS) {
    return rejection("invalid-patch", `补丁必须是 1 到 ${MAX_OPS} 条操作`);
  }
  let rows = [...state.rows];
  let rowGuards = new Set<number>();
  let valueGuards = new Set<string>();
  const affected = new Set<number>();
  const removed = new Set<number>();
  let changed = false;

  for (const op of ops) {
    if (!isPatchOp(op)) return rejection("invalid-patch", "补丁里有不支持的操作，只允许 test / replace / remove");
    const parsed = parsePath(op.path);
    if ("code" in parsed) return { ok: false, error: parsed };
    const row = rows[parsed.index];
    if (!row) {
      return rejection(
        "row-out-of-range",
        `草稿里没有第 ${parsed.index + 1} 行（共 ${rows.length} 行），行序可能已变化，请重新读取草稿`,
      );
    }

    if (op.op === "test") {
      if (parsed.field === null) return rejection("invalid-path", "test 必须指向具体字段");
      if (!valueMatches(state, row, parsed.field, op.value)) {
        if (parsed.field === "nameShown") {
          return rejection(
            "row-name-mismatch",
            `第 ${parsed.index + 1} 行现在是「${row.nameShown ?? "看不清"}」，不是「${op.value ?? ""}」。行序可能已经变化，这条修正没有执行，请重新读取草稿`,
          );
        }
        return rejection(
          "old-value-mismatch",
          `${rowName(row)}的这个字段现在是「${currentFieldValue(state, row, parsed.field) ?? "空"}」，不是你看到的「${op.value ?? "空"}」，可能刚被改过，这条修正没有执行`,
        );
      }
      if (parsed.field === "nameShown") rowGuards.add(parsed.index);
      valueGuards.add(op.path);
      continue;
    }

    if (!rowGuards.has(parsed.index)) {
      return rejection("missing-row-guard", `修改第 ${parsed.index + 1} 行之前，必须先核对这一行的名称（test nameShown）`);
    }

    if (op.op === "remove") {
      if (parsed.field !== null) return rejection("invalid-path", "只能删除整行");
      rows = rows.filter((_, i) => i !== parsed.index);
      removed.add(row.lineNo);
      affected.delete(row.lineNo);
      // Indices shift after a removal: earlier guards no longer identify the same rows.
      rowGuards = new Set();
      valueGuards = new Set();
      changed = true;
      continue;
    }

    if (parsed.field === null) return rejection("invalid-path", "replace 必须指向具体字段");
    if (parsed.field !== "nameShown" && !valueGuards.has(op.path)) {
      return rejection("missing-value-guard", `修改${rowName(row)}之前，必须先用 test 核对它原来的值`);
    }
    if (valueMatches(state, row, parsed.field, op.value) && currentFieldValue(state, row, parsed.field) !== null) {
      return rejection("no-op", `${rowName(row)}的这个字段已经是「${op.value ?? "空"}」`);
    }
    const outcome = changeRowField(state, row, parsed.field, op.value);
    if ("code" in outcome) return { ok: false, error: outcome };
    rows[parsed.index] = outcome.row;
    affected.add(row.lineNo);
    if (parsed.field === "nameShown") rowGuards.delete(parsed.index);
    changed = true;
  }

  if (!changed) return rejection("no-op", "补丁里只有核对，没有任何修改");
  const affectedLineNos = [...affected, ...removed].sort((a, b) => a - b);
  const next: DraftState = {
    ...state,
    rows,
    updatedAt: meta.at,
    // Draft-level acceptances were given for the old figures.
    draftAcceptedChecks: [],
    patchLog: [
      ...state.patchLog,
      {
        seq: state.patchLog.length + 1,
        at: meta.at,
        by: meta.by,
        kind: "json-patch",
        ops: ops as JsonPatchOp[],
        affectedLineNos,
        ...(meta.reason !== undefined ? { reason: meta.reason } : {}),
      },
    ],
  };
  return { ok: true, state: next, affectedLineNos };
}

/** Field names used by `packages/ai` `DraftLineItem` / `draft_propose_patch`. */
export type AiDraftField = "market" | "rawName" | "candidateSymbol" | "qty" | "price" | "marketValue" | "currency";

const AI_FIELD_MAP: Record<AiDraftField, PatchableField> = {
  market: "market",
  rawName: "nameShown",
  candidateSymbol: "candidateSymbol",
  qty: "qty",
  price: "price",
  marketValue: "marketValue",
  currency: "currency",
};

/** Exactly the `patch` object `draft_propose_patch` returns, plus an optional row-name guard. */
export type TargetedPatchPayload = {
  readonly draftId: string;
  readonly lineNo: number;
  readonly field: string;
  readonly expectedOldValue: string | null;
  readonly proposedNewValue: string | null;
  readonly reason?: string;
  readonly nextLineStatus?: string;
  readonly expectedRawName?: string;
};

/**
 * Applies a `draft_propose_patch` payload. `lineNo` is the stable row id shown by `draft_get`, so a
 * reordered draft cannot redirect it to another row; the old value is still re-checked here.
 */
export function applyTargetedPatch(state: DraftState, payload: TargetedPatchPayload, meta: PatchMeta): PatchResult {
  if (state.status !== "editing") return rejection("draft-not-editable", "这份草稿已经入账或丢弃，不能再修改");
  if (payload.draftId !== state.draftId) return rejection("invalid-patch", "补丁指向的不是这份草稿");
  if (!Object.hasOwn(AI_FIELD_MAP, payload.field)) return rejection("invalid-path", `不支持修改字段「${payload.field}」`);
  const field = AI_FIELD_MAP[payload.field as AiDraftField];
  const index = state.rows.findIndex((r) => r.lineNo === payload.lineNo);
  const row = state.rows[index];
  if (!row) return rejection("line-not-found", `草稿里找不到第 ${payload.lineNo} 行，可能已被删除或合并`);
  if (payload.expectedRawName !== undefined && !valueMatches(state, row, "nameShown", payload.expectedRawName)) {
    return rejection(
      "row-name-mismatch",
      `第 ${payload.lineNo} 行现在是「${row.nameShown ?? "看不清"}」，不是「${payload.expectedRawName}」，这条修正没有执行`,
    );
  }
  if (!valueMatches(state, row, field, payload.expectedOldValue)) {
    return rejection(
      "old-value-mismatch",
      `${rowName(row)}的这个字段现在是「${currentFieldValue(state, row, field) ?? "空"}」，不是「${payload.expectedOldValue ?? "空"}」，可能刚被改过，这条修正没有执行`,
    );
  }
  if (valueMatches(state, row, field, payload.proposedNewValue) && payload.proposedNewValue !== null) {
    return rejection("no-op", `${rowName(row)}的这个字段已经是「${payload.proposedNewValue}」`);
  }
  const outcome = changeRowField(state, row, field, payload.proposedNewValue);
  if ("code" in outcome) return { ok: false, error: outcome };
  const rows = [...state.rows];
  rows[index] = outcome.row;
  const path = isPositionField(field) ? `/rows/${index}/fields/${field}` : `/rows/${index}/${field}`;
  const ops: JsonPatchOp[] = [
    { op: "test", path: `/rows/${index}/nameShown`, value: row.nameShown },
    { op: "test", path, value: payload.expectedOldValue },
    { op: "replace", path, value: payload.proposedNewValue },
  ];
  const reason = payload.reason ?? meta.reason;
  return {
    ok: true,
    affectedLineNos: [row.lineNo],
    state: {
      ...state,
      rows,
      updatedAt: meta.at,
      // Draft-level acceptances were given for the old figures.
      draftAcceptedChecks: [],
      patchLog: [
        ...state.patchLog,
        {
          seq: state.patchLog.length + 1,
          at: meta.at,
          by: meta.by,
          kind: "targeted",
          ops,
          affectedLineNos: [row.lineNo],
          ...(reason !== undefined ? { reason } : {}),
        },
      ],
    },
  };
}

export type RowReference =
  | { readonly kind: "unique"; readonly index: number; readonly lineNo: number }
  | { readonly kind: "ambiguous"; readonly lineNos: readonly number[]; readonly question: string }
  | { readonly kind: "none"; readonly message: string };

/**
 * Resolves a user's description ("腾讯", "那个 ETF", "0700") to exactly one row. Several hits → a
 * Chinese follow-up question instead of a guess.
 */
export function resolveRowReference(state: DraftState, description: string): RowReference {
  const q = normalizeName(description).replace(/^(那个|这个|那只|这只)/, "");
  if (q.length === 0) return { kind: "none", message: "没听清你指的是哪一行，请说出名称或代码" };
  const exact: number[] = [];
  const partial: number[] = [];
  state.rows.forEach((row, index) => {
    const name = row.nameShown ? normalizeName(row.nameShown) : "";
    const symbols = row.instrument.candidates.map((c) => normalizeName(c.symbol));
    if (row.instrument.status === "confirmed") symbols.push(normalizeName(row.instrument.confirmed.symbol));
    const top = row.instrument.status === "confirmed" ? row.instrument.confirmed : row.instrument.candidates[0];
    // "那个 ETF" / "那只基金": match by instrument class of the chosen or top candidate.
    const classHit = (q === "ETF" || q === "基金") && (top?.class === "etf" || top?.class === "fund");
    if (name === q || symbols.includes(q)) exact.push(index);
    else if (name?.includes(q) || symbols.some((s) => s.includes(q)) || classHit) partial.push(index);
  });
  const hits = exact.length > 0 ? exact : partial;
  if (hits.length === 1) {
    const index = hits[0] as number;
    return { kind: "unique", index, lineNo: state.rows[index]?.lineNo ?? -1 };
  }
  if (hits.length === 0) return { kind: "none", message: `草稿里没有找到「${description}」，请换个说法或说出代码` };
  const names = hits.map((i) => {
    const r = state.rows[i];
    return r ? `第 ${r.lineNo} 行${rowName(r)}` : "";
  });
  return {
    kind: "ambiguous",
    lineNos: hits.map((i) => state.rows[i]?.lineNo ?? -1),
    question: `「${description}」对应了 ${hits.length} 行：${names.join("、")}。你指的是哪一行？`,
  };
}

export type ChatCorrection =
  | { readonly kind: "patch"; readonly ops: readonly JsonPatchOp[]; readonly lineNo: number }
  | { readonly kind: "question"; readonly message: string };

/**
 * Turns "腾讯其实是 300 股" into a guarded patch: test row name + test old value + replace.
 * Ambiguous or unknown targets produce a question, never a patch.
 */
export function buildChatCorrection(
  state: DraftState,
  request: { readonly target: string; readonly field: PatchableField; readonly newValue: string | null },
): ChatCorrection {
  const ref = resolveRowReference(state, request.target);
  if (ref.kind === "ambiguous") return { kind: "question", message: ref.question };
  if (ref.kind === "none") return { kind: "question", message: ref.message };
  const row = state.rows[ref.index] as DraftRow;
  const path = isPositionField(request.field)
    ? `/rows/${ref.index}/fields/${request.field}`
    : `/rows/${ref.index}/${request.field}`;
  const ops: JsonPatchOp[] = [{ op: "test", path: `/rows/${ref.index}/nameShown`, value: row.nameShown }];
  if (request.field !== "nameShown") ops.push({ op: "test", path, value: currentFieldValue(state, row, request.field) });
  ops.push({ op: "replace", path, value: request.newValue });
  return { kind: "patch", ops, lineNo: row.lineNo };
}
