import { compareDecimal, type Instant } from "@chaosland/kernel";
import { classifyCurrencyText, normalizeCell, parseScreenNumber, recognizeCurrency } from "./parse.js";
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
  | "missing-line-guard"
  | "line-mismatch"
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

const PATH =
  /^\/rows\/(0|[1-9]\d*)(?:\/(lineNo|nameShown|market|currency|candidateSymbol|fields\/([A-Za-z]+)|otherCols\/(0|[1-9]\d*)))?$/;
const MAX_OPS = 64;

type ParsedPath =
  | { readonly index: number; readonly field: PatchableField | null }
  | { readonly index: number; readonly field: "lineNo" }
  | { readonly index: number; readonly field: "otherCol"; readonly otherIndex: number };

function parsePath(path: unknown): ParsedPath | PatchRejection {
  if (typeof path !== "string") return { code: "invalid-path", message: "修改的位置格式不对" };
  const m = PATH.exec(path);
  if (!m) return { code: "invalid-path", message: `不支持修改「${path}」` };
  const index = Number(m[1]);
  if (m[2] === undefined) return { index, field: null };
  if (m[2] === "lineNo") return { index, field: "lineNo" };
  if (m[4] !== undefined) return { index, field: "otherCol", otherIndex: Number(m[4]) };
  if (m[3] !== undefined) {
    if (!(POSITION_FIELDS as readonly string[]).includes(m[3])) {
      return { code: "invalid-path", message: `不支持修改「${m[3]}」这一项` };
    }
    return { index, field: m[3] as PositionField };
  }
  return { index, field: m[2] as PatchableField };
}

function lineNoMatches(row: DraftRow, expected: string | number | null): boolean {
  if (typeof expected === "number") return Number.isSafeInteger(expected) && expected === row.lineNo;
  if (typeof expected === "string" && /^[1-9]\d{0,8}$/.test(expected)) return Number(expected) === row.lineNo;
  return false;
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
export function valueMatches(state: DraftState, row: DraftRow, field: PatchableField, expected: string | number | null): boolean {
  if (typeof expected === "number") return false;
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
      row: {
        ...row,
        nameShown: next,
        nameLegible: true,
        instrument: freshCandidates(next, row.market),
        review: pending,
        userEdits: { ...row.userEdits, nameShown: next },
      },
    };
  }
  if (field === "market") {
    if (next === null || !(SCREEN_MARKETS as readonly string[]).includes(next)) {
      return { code: "invalid-value", message: `市场只能是 ${SCREEN_MARKETS.join("、")} 之一` };
    }
    const market = next as ScreenMarket;
    const name = isNameLegible(row) ? row.nameShown : null;
    return {
      row: {
        ...row,
        market,
        instrument: freshCandidates(name, market),
        review: pending,
        userEdits: { ...row.userEdits, market },
      },
    };
  }
  if (field === "currency") {
    const c = classifyCurrencyText(next, row.market);
    if (next === null || c.kind === "none" || c.kind === "unrecognized") {
      return { code: "invalid-value", message: `无法识别币种「${next ?? ""}」` };
    }
    if (c.kind === "unsupported") {
      return { code: "invalid-value", message: `目前不支持 ${c.currency} 这个币种` };
    }
    return { row: { ...row, currencyShown: next, review: pending, userEdits: { ...row.userEdits, currencyShown: next } } };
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
    const numericAnchor = o.op === "test" && typeof o.value === "number" && o.path.endsWith("/lineNo");
    return (
      (o.value === null || typeof o.value === "string" || numericAnchor) &&
      Object.keys(o).every((k) => k === "op" || k === "path" || k === "value")
    );
  }
  return false;
}

function otherColValue(row: DraftRow, index: number): string | null | undefined {
  const col = row.otherCols[index];
  return col === undefined ? undefined : col.cell.raw;
}

export type PatchMeta = { readonly by: PatchActor; readonly at: Instant; readonly reason?: string };

/**
 * Guarded JSON Patch (RFC 6902 subset: test / replace / remove) on a draft.
 *
 * Every replace/remove on row *i* must be preceded by a `test` on `/rows/i/lineNo` (the row's stable
 * id) AND a `test` on `/rows/i/nameShown`; every replace of a value also needs a `test` on that same
 * path (the old value the AI saw). Array positions alone never identify a row: if a row was deleted
 * or reordered, the stable `lineNo` no longer matches and the whole patch is rejected with the draft
 * untouched. On success only the target fields change, touched rows go back to pending, and a
 * patch-log entry is appended.
 */
export function applyGuardedJsonPatch(state: DraftState, ops: unknown, meta: PatchMeta): PatchResult {
  if (state.status !== "editing") return rejection("draft-not-editable", "这份草稿已经入账或丢弃，不能再修改");
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > MAX_OPS) {
    return rejection("invalid-patch", `一次修改必须包含 1 到 ${MAX_OPS} 步`);
  }
  let rows = [...state.rows];
  let lineGuards = new Set<number>();
  let nameGuards = new Set<number>();
  let valueGuards = new Set<string>();
  const affected = new Set<number>();
  const removed = new Set<number>();
  let changed = false;

  for (const op of ops) {
    if (!isPatchOp(op)) return rejection("invalid-patch", "修改里有不支持的步骤，只允许核对、替换和删除");
    const parsed = parsePath(op.path);
    if ("code" in parsed) return { ok: false, error: parsed };
    const row = rows[parsed.index];
    if (!row) {
      return rejection(
        "row-out-of-range",
        `草稿里没有第 ${parsed.index + 1} 个位置的行（共 ${rows.length} 行），行序可能已变化，请重新读取草稿`,
      );
    }

    if (op.op === "test") {
      if (parsed.field === null) return rejection("invalid-path", "核对必须指向这一行的具体一项");
      if (parsed.field === "lineNo") {
        if (!lineNoMatches(row, op.value)) {
          return rejection(
            "line-mismatch",
            `这个位置现在是第 ${row.lineNo} 行${rowName(row)}，不是你看到的第 ${String(op.value ?? "?")} 行。行序可能已经变化，这条修正没有执行，请重新读取草稿`,
          );
        }
        lineGuards.add(parsed.index);
        continue;
      }
      if (parsed.field === "otherCol") {
        const current = otherColValue(row, parsed.otherIndex);
        if (current === undefined) return rejection("invalid-path", `${rowName(row)}没有这一列`);
        if (typeof op.value === "number" || op.value !== current) {
          return rejection(
            "old-value-mismatch",
            `${rowName(row)}的这一列现在是「${current ?? "空"}」，不是你看到的「${String(op.value ?? "空")}」，可能刚被改过，这条修正没有执行`,
          );
        }
        valueGuards.add(op.path);
        continue;
      }
      if (!valueMatches(state, row, parsed.field, op.value)) {
        if (parsed.field === "nameShown") {
          return rejection(
            "row-name-mismatch",
            `第 ${row.lineNo} 行现在是「${row.nameShown ?? "看不清"}」，不是「${String(op.value ?? "")}」。行序可能已经变化，这条修正没有执行，请重新读取草稿`,
          );
        }
        return rejection(
          "old-value-mismatch",
          `${rowName(row)}的这一项现在是「${currentFieldValue(state, row, parsed.field) ?? "空"}」，不是你看到的「${String(op.value ?? "空")}」，可能刚被改过，这条修正没有执行`,
        );
      }
      if (parsed.field === "nameShown") nameGuards.add(parsed.index);
      valueGuards.add(op.path);
      continue;
    }

    if (!lineGuards.has(parsed.index)) {
      return rejection("missing-line-guard", `修改这一行之前，必须先核对它的行号（第 ${row.lineNo} 行），以免改到别的行`);
    }
    if (!nameGuards.has(parsed.index)) {
      return rejection("missing-row-guard", `修改第 ${row.lineNo} 行之前，必须先核对这一行的名称`);
    }

    if (op.op === "remove") {
      if (parsed.field !== null) return rejection("invalid-path", "只能删除整行");
      rows = rows.filter((_, i) => i !== parsed.index);
      removed.add(row.lineNo);
      affected.delete(row.lineNo);
      // Positions shift after a removal: every earlier guard must be given again.
      lineGuards = new Set();
      nameGuards = new Set();
      valueGuards = new Set();
      changed = true;
      continue;
    }

    if (parsed.field === null || parsed.field === "lineNo") {
      return rejection("invalid-path", parsed.field === "lineNo" ? "行号不能修改" : "替换必须指向这一行的具体一项");
    }
    if (parsed.field !== "nameShown" && !valueGuards.has(op.path)) {
      return rejection("missing-value-guard", `修改${rowName(row)}之前，必须先核对它原来的值`);
    }
    if (parsed.field === "otherCol") {
      const col = row.otherCols[parsed.otherIndex];
      if (!col) return rejection("invalid-path", `${rowName(row)}没有这一列`);
      if (op.value === null || typeof op.value !== "string" || op.value.trim().length === 0 || op.value.includes("?")) {
        return rejection("invalid-value", "这一列的新内容不能为空，也不能含看不清的字符");
      }
      if (op.value === col.cell.raw && col.cell.legible)
        return rejection("no-op", `${rowName(row)}的这一列已经是「${op.value}」`);
      const otherCols = row.otherCols.map((c, i) =>
        i === parsed.otherIndex
          ? {
              label: c.label,
              cell: { raw: op.value as string, parsed: null, decimals: null, source: "user" as const, legible: true },
            }
          : c,
      );
      rows[parsed.index] = { ...row, otherCols, review: { status: "pending" } };
      affected.add(row.lineNo);
      changed = true;
      continue;
    }
    const nextValue = typeof op.value === "number" ? null : op.value;
    const confirmingMergedCell =
      isPositionField(parsed.field) && row.sources.length > 1 && row.fields[parsed.field]?.source !== "user";
    if (
      !confirmingMergedCell &&
      valueMatches(state, row, parsed.field, nextValue) &&
      currentFieldValue(state, row, parsed.field) !== null
    ) {
      return rejection("no-op", `${rowName(row)}的这一项已经是「${nextValue ?? "空"}」`);
    }
    const outcome = changeRowField(state, row, parsed.field, nextValue);
    if ("code" in outcome) return { ok: false, error: outcome };
    rows[parsed.index] = outcome.row;
    affected.add(row.lineNo);
    if (parsed.field === "nameShown") nameGuards.delete(parsed.index);
    changed = true;
  }

  if (!changed) return rejection("no-op", "这次只有核对，没有任何修改");
  const affectedLineNos = [...affected, ...removed].sort((a, b) => a - b);
  const next: DraftState = {
    ...state,
    rows,
    updatedAt: meta.at,
    removedLineNos: [...state.removedLineNos, ...[...removed].filter((n) => !state.removedLineNos.includes(n))],
    // Draft-level acceptances were given for the old figures.
    draftAcceptedChecks: [],
    patchLog: [
      ...state.patchLog,
      {
        seq: state.patchLog.length + 1,
        at: meta.at,
        by: meta.by,
        kind: "json-patch",
        ops: structuredClone(ops) as JsonPatchOp[],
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
  if (!Object.hasOwn(AI_FIELD_MAP, payload.field)) return rejection("invalid-path", `不支持修改「${payload.field}」这一项`);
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
      `${rowName(row)}的这一项现在是「${currentFieldValue(state, row, field) ?? "空"}」，不是「${payload.expectedOldValue ?? "空"}」，可能刚被改过，这条修正没有执行`,
    );
  }
  if (valueMatches(state, row, field, payload.proposedNewValue) && payload.proposedNewValue !== null) {
    return rejection("no-op", `${rowName(row)}的这一项已经是「${payload.proposedNewValue}」`);
  }
  const outcome = changeRowField(state, row, field, payload.proposedNewValue);
  if ("code" in outcome) return { ok: false, error: outcome };
  const rows = [...state.rows];
  rows[index] = outcome.row;
  const path = isPositionField(field) ? `/rows/${index}/fields/${field}` : `/rows/${index}/${field}`;
  const ops: JsonPatchOp[] = [
    { op: "test", path: `/rows/${index}/lineNo`, value: row.lineNo },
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
 * Turns "腾讯其实是 300 股" into a guarded patch: test stable lineNo + test row name + test old value + replace.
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
  const ops: JsonPatchOp[] = [
    { op: "test", path: `/rows/${ref.index}/lineNo`, value: row.lineNo },
    { op: "test", path: `/rows/${ref.index}/nameShown`, value: row.nameShown },
  ];
  if (request.field !== "nameShown") ops.push({ op: "test", path, value: currentFieldValue(state, row, request.field) });
  ops.push({ op: "replace", path, value: request.newValue });
  return { kind: "patch", ops, lineNo: row.lineNo };
}
