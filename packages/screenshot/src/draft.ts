import { randomUUID } from "node:crypto";
import type { DraftLineItem, ReadOnlyDraftStore, ScreenshotDraftRecord, ScreenshotDraftVersion } from "@chaosland/ai";
import { compareDecimal, type Instant, instantFromDate, parseInstant } from "@chaosland/kernel";
import { storeScreenshotBlob } from "./blob-store.js";
import { classifyCurrencyText, normalizeCell, parseScreenNumber } from "./parse.js";
import {
  applyGuardedJsonPatch,
  applyTargetedPatch,
  currentFieldValue,
  type PatchMeta,
  type PatchRejection,
  type TargetedPatchPayload,
} from "./patch.js";
import { lookupSymbolCandidates } from "./symbols.js";
import {
  type B2PageTranscription,
  type Cell,
  type CheckId,
  type DraftPage,
  type DraftRow,
  type DraftState,
  type Finding,
  type InstrumentIdentity,
  type InstrumentKey,
  type MergeConflict,
  type MergeNotice,
  type OtherColumn,
  type PageRow,
  type PatchActor,
  PERCENT_FIELDS,
  POSITION_FIELDS,
  type PositionField,
  type RowSource,
  type RowUserEdits,
  SCREEN_MARKETS,
  SUMMARY_FIELDS,
  type SummaryField,
  type SymbolCandidate,
  type TranscribedPosition,
} from "./types.js";
import {
  type ComputedRow,
  fieldLabel,
  isNameLegible,
  normalizeName,
  pageCurrency,
  rowFindings,
  validateDraft,
} from "./validate.js";

export class DraftActionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "DraftActionError";
    this.code = code;
  }
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function normalizeCellFor(field: PositionField | SummaryField, cell: Cell | undefined): Cell | undefined {
  if (cell === undefined || cell === null) return undefined;
  if (typeof cell !== "object") throw new DraftActionError("invalid-transcription", "抄写结果格式不对");
  // Whatever the AI put in `parsed`/`decimals`/`source` is discarded: code parses `raw` itself.
  return normalizeCell({ raw: cell.raw, legible: cell.legible }, PERCENT_FIELDS.has(field) ? "percent" : "amount").cell;
}

function normalizeOther(cols: readonly OtherColumn[] | undefined): OtherColumn[] {
  if (!Array.isArray(cols)) return [];
  return cols.map((c) => ({
    label: String(c.label ?? ""),
    cell: {
      raw: typeof c.cell?.raw === "string" ? c.cell.raw : null,
      parsed: null,
      decimals: null,
      source: "screen",
      legible: c.cell?.legible === true,
    },
  }));
}

function assertTranscription(t: B2PageTranscription): void {
  if (!t || typeof t !== "object") throw new DraftActionError("invalid-transcription", "抄写结果格式不对");
  if (!SHA256_HEX.test(t.source?.fileSha256 ?? ""))
    throw new DraftActionError("invalid-transcription", "抄写结果缺少截图文件编号");
  if (!parseInstant(t.source.extractedAt).ok) throw new DraftActionError("invalid-transcription", "抄写时间格式不对");
  if (!Array.isArray(t.positions)) throw new DraftActionError("invalid-transcription", "抄写结果缺少持仓列表");
  for (const p of t.positions) {
    if (!(SCREEN_MARKETS as readonly string[]).includes(p.market)) {
      throw new DraftActionError("invalid-transcription", `持仓行的市场「${String(p.market)}」不合法`);
    }
  }
}

function judgeUnreadable(t: B2PageTranscription): boolean {
  if (t.pageUnreadable === true) return true;
  const summaryCells = Object.values(t.summary ?? {}).filter((c): c is Cell => c != null);
  const anySummaryLegible = summaryCells.some((c) => c.legible === true);
  if (t.positions.length === 0) return !anySummaryLegible;
  const anyRowLegible = t.positions.some(
    (p) => p.nameLegible === true || POSITION_FIELDS.some((f) => p.fields?.[f]?.legible === true),
  );
  return !anyRowLegible && !anySummaryLegible;
}

function sameAccount(a: DraftPage, b: B2PageTranscription): boolean {
  const norm = (s: string | null | undefined) => (s ? normalizeName(s) : null);
  for (const key of ["accountShown", "brokerShown"] as const) {
    const x = norm(a.account[key]);
    const y = norm(b.account?.[key]);
    if (x && y && !x.includes("?") && !y.includes("?") && x !== y) return false;
  }
  return true;
}

export type AddPageResult = {
  readonly state: DraftState;
  readonly pageNo: number;
  readonly addedLineNos: readonly number[];
  readonly merged: readonly MergeNotice[];
};

function sourceKey(s: RowSource): string {
  return `${s.pageNo}:${s.rowIndex}`;
}

function toPageRow(p: TranscribedPosition): PageRow {
  const fields: Partial<Record<PositionField, Cell>> = {};
  for (const f of POSITION_FIELDS) {
    const c = normalizeCellFor(f, p.fields?.[f]);
    if (c) fields[f] = c;
  }
  const note = typeof p.note === "string" && p.note.trim().length > 0 ? p.note.trim() : null;
  return {
    market: p.market,
    nameShown: typeof p.nameShown === "string" ? p.nameShown : null,
    nameLegible: p.nameLegible === true,
    currencyShown: typeof p.currency === "string" ? p.currency : null,
    fields,
    otherCols: normalizeOther(p.fields?.otherCols),
    ...(note ? { note } : {}),
  };
}

/** Currency a page row stands for when deciding cross-page duplicates: its own statement, else its page header. */
type MergeCurrency = { readonly declared: boolean; readonly currency: string | null };

function mergeCurrency(row: PageRow, page: DraftPage): MergeCurrency {
  const own = classifyCurrencyText(row.currencyShown, row.market);
  if (own.kind === "supported" || own.kind === "unsupported") return { declared: true, currency: own.currency };
  if (own.kind === "unrecognized") return { declared: true, currency: null };
  return { declared: false, currency: pageCurrency(page) };
}

type Group = {
  readonly sources: RowSource[];
  readonly base: PageRow;
  readonly ccy: MergeCurrency;
  lineNo: number;
};

type MergeEvent = { readonly group: Group; readonly from: RowSource; readonly conflicts: readonly MergeConflict[] };
type UnmergedEvent = { readonly group: Group; readonly other: Group; readonly from: RowSource; readonly reason: string };

function fieldConflicts(kept: PageRow, other: PageRow): MergeConflict[] {
  const conflicts: MergeConflict[] = [];
  for (const f of POSITION_FIELDS) {
    const ca = kept.fields[f];
    const cb = other.fields[f];
    if (!ca || !cb) continue;
    const a = ca.parsed;
    const b = cb.parsed;
    if (a != null && b != null) {
      const pa = ca.raw !== null ? parseScreenNumber(ca.raw) : null;
      const pb = cb.raw !== null ? parseScreenNumber(cb.raw) : null;
      const markerDiff =
        pa?.kind === "value" && pb?.kind === "value" && (pa.currency !== pb.currency || pa.currencyMarker !== pb.currencyMarker);
      if (compareDecimal(a, b) !== 0 || markerDiff) {
        conflicts.push({ field: f, kept: ca.raw ?? null, other: cb.raw ?? null });
      }
    } else if (ca.legible !== cb.legible || (a == null) !== (b == null)) {
      conflicts.push({ field: f, kept: ca.raw ?? null, other: cb.raw ?? null });
    }
  }
  return conflicts;
}

function sameNameAndMarket(a: Pick<DraftRow, "market" | "nameShown" | "nameLegible">, b: typeof a): boolean {
  return (
    a.market === b.market &&
    isNameLegible(a) === isNameLegible(b) &&
    normalizeName(a.nameShown ?? "") === normalizeName(b.nameShown ?? "")
  );
}

type Rebuilt = {
  readonly rows: DraftRow[];
  readonly mergeNotices: MergeNotice[];
  readonly lineNoBySource: Record<string, number>;
  readonly nextLineNo: number;
};

/**
 * Rebuilds every row from the immutable per-page source rows of ALL current pages (§8-P): cross-page
 * merging, source pages and merge notices are recomputed from scratch, so removing a page can never
 * leave its figures behind. Stable lineNos, explicit user edits (cells typed by the user, renamed /
 * re-marketed / re-currencied rows, deletions) and code identities are carried over by lineNo; every
 * row goes back to pending.
 */
function rebuildRows(prev: DraftState, pages: readonly DraftPage[]): Rebuilt {
  const groups: Group[] = [];
  const merges: MergeEvent[] = [];
  const unmerged: UnmergedEvent[] = [];

  for (const page of [...pages].sort((a, b) => a.pageNo - b.pageNo)) {
    if (page.unreadable) continue;
    page.positions.forEach((p, rowIndex) => {
      const from: RowSource = { pageNo: page.pageNo, rowIndex };
      const ccy = mergeCurrency(p, page);
      const qty = p.fields.qty?.parsed ?? null;
      let target: Group | undefined;
      let undecided: Group | undefined;
      if (isNameLegible(p) && qty !== null) {
        for (const g of groups) {
          if (g.sources.some((s) => s.pageNo === page.pageNo)) continue;
          if (!isNameLegible(g.base) || !sameNameAndMarket(g.base, p)) continue;
          const gq = g.base.fields.qty?.parsed;
          if (gq == null || compareDecimal(gq, qty) !== 0) continue;
          // Same market, name and qty: also the same currency, or it is NOT the same holding.
          if (g.ccy.currency !== null && ccy.currency !== null && g.ccy.currency === ccy.currency) {
            target = g;
            break;
          }
          // Both rows state different currencies: different holdings, kept apart.
          if (g.ccy.declared && ccy.declared && g.ccy.currency !== null && ccy.currency !== null) continue;
          undecided ??= g;
        }
      }
      if (target) {
        target.sources.push(from);
        merges.push({ group: target, from, conflicts: fieldConflicts(target.base, p) });
        return;
      }
      const group: Group = { sources: [from], base: p, ccy, lineNo: 0 };
      groups.push(group);
      if (undecided) {
        const missing =
          !ccy.declared || !undecided.ccy.declared
            ? "有一张截图这一行没有写币种，和另一张的币种无法确认一致"
            : "两张截图这一行的币种无法确认一致";
        unmerged.push({ group, other: undecided, from, reason: missing });
      }
    });
  }

  // Stable lineNos: a group keeps the lineNo any of its source rows was first given; new rows get new ids.
  const lineNoBySource: Record<string, number> = { ...prev.lineNoBySource };
  const used = new Set<number>();
  let nextLineNo = prev.nextLineNo;
  for (const g of groups) {
    let lineNo: number | undefined;
    for (const s of g.sources) {
      const n = lineNoBySource[sourceKey(s)];
      if (n !== undefined && !used.has(n)) {
        lineNo = n;
        break;
      }
    }
    if (lineNo === undefined) {
      lineNo = nextLineNo;
      nextLineNo += 1;
    }
    used.add(lineNo);
    g.lineNo = lineNo;
    for (const s of g.sources) lineNoBySource[sourceKey(s)] ??= lineNo;
  }

  const removed = new Set(prev.removedLineNos);
  const prevByLine = new Map(prev.rows.map((r) => [r.lineNo, r] as const));
  const rows: DraftRow[] = [];
  for (const g of groups) {
    if (removed.has(g.lineNo)) continue;
    const before = prevByLine.get(g.lineNo);
    const edits: RowUserEdits = before?.userEdits ?? {};
    const fields: Partial<Record<PositionField, Cell>> = { ...g.base.fields };
    if (before) {
      for (const f of POSITION_FIELDS) {
        const cell = before.fields[f];
        if (cell?.source === "user") fields[f] = cell;
      }
    }
    const otherCols = g.base.otherCols.map((c, i) => {
      const old = before?.otherCols[i];
      return old && old.cell.source === "user" && old.label === c.label ? old : c;
    });
    const identity = {
      market: edits.market ?? g.base.market,
      nameShown: edits.nameShown ?? g.base.nameShown,
      nameLegible: edits.nameShown !== undefined ? true : g.base.nameLegible,
    };
    let instrument: InstrumentIdentity;
    if (before && sameNameAndMarket(before, identity)) {
      instrument = before.instrument;
    } else {
      const name = isNameLegible(identity) ? identity.nameShown : null;
      const candidates = name ? lookupSymbolCandidates({ name, market: identity.market }) : [];
      instrument = candidates.length > 0 ? { status: "candidates", candidates } : { status: "unidentified", candidates: [] };
    }
    rows.push({
      lineNo: g.lineNo,
      sources: [...g.sources],
      ...identity,
      currencyShown: edits.currencyShown ?? g.base.currencyShown,
      fields,
      otherCols,
      ...(g.base.note ? { note: g.base.note } : {}),
      instrument,
      // Pages changed: totals, weights and duplicates may have changed, every confirmation is given again.
      review: { status: "pending" },
      userEdits: { ...edits },
    });
  }

  const mergeNotices: MergeNotice[] = [];
  for (const m of merges) {
    if (removed.has(m.group.lineNo)) continue;
    const keptFrom = m.group.sources[0] as RowSource;
    const where = `第 ${m.from.pageNo} 张截图第 ${m.from.rowIndex + 1} 行的「${m.group.base.nameShown}」和第 ${
      keptFrom.pageNo
    } 张截图第 ${keptFrom.rowIndex + 1} 行重复（名称、数量和币种都相同），已自动合并为一行`;
    mergeNotices.push({
      kind: "merged",
      lineNo: m.group.lineNo,
      keptFrom,
      mergedFrom: m.from,
      conflicts: m.conflicts,
      message:
        m.conflicts.length === 0
          ? where
          : `${where}，但两张截图的${m.conflicts
              .map((c) => `${fieldLabel(c.field)}不一致（${c.kept ?? "空"} 与 ${c.other ?? "空"}）`)
              .join("、")}，请核对`,
    });
  }
  for (const u of unmerged) {
    if (removed.has(u.group.lineNo)) continue;
    const otherFrom = u.other.sources[0] as RowSource;
    mergeNotices.push({
      kind: "not-merged",
      lineNo: u.group.lineNo,
      keptFrom: otherFrom,
      mergedFrom: u.from,
      conflicts: [],
      message: `第 ${u.from.pageNo} 张截图第 ${u.from.rowIndex + 1} 行的「${u.group.base.nameShown}」和第 ${
        otherFrom.pageNo
      } 张截图第 ${otherFrom.rowIndex + 1} 行名称、数量都相同，但${u.reason}，没有自动合并，请核对是否重复`,
    });
  }
  return { rows, mergeNotices, lineNoBySource, nextLineNo };
}

function withRebuiltRows(state: DraftState, pages: readonly DraftPage[], at: Instant): DraftState {
  const rebuilt = rebuildRows(state, pages);
  return {
    ...state,
    updatedAt: at,
    pages: [...pages],
    rows: rebuilt.rows,
    nextLineNo: rebuilt.nextLineNo,
    lineNoBySource: rebuilt.lineNoBySource,
    mergeNotices: rebuilt.mergeNotices,
    draftAcceptedChecks: [],
  };
}

/**
 * Pure: appends one page and rebuilds the rows from all pages' source rows, merging rows that repeat
 * across pages (same market, name, qty AND currency) — §8-P.
 */
export function addPageToDraft(
  state: DraftState,
  transcription: B2PageTranscription,
  options: { readonly at: Instant; readonly blobPath: string | null },
): AddPageResult {
  if (state.status !== "editing") throw new DraftActionError("draft-not-editable", "这份草稿已经入账或丢弃，不能再添加截图");
  assertTranscription(transcription);
  if (state.pages.some((p) => p.source.fileSha256 === transcription.source.fileSha256)) {
    throw new DraftActionError("duplicate-page", "这张截图已经加过了");
  }
  const mismatch = state.pages.find((p) => !sameAccount(p, transcription));
  if (mismatch) {
    throw new DraftActionError("account-mismatch", `这张截图和第 ${mismatch.pageNo} 张看起来不是同一个账户，请分开补录`);
  }

  const pageNo = state.nextPageNo;
  const unreadable = judgeUnreadable(transcription);
  const summary: Partial<Record<SummaryField, Cell>> = {};
  for (const f of SUMMARY_FIELDS) {
    const c = normalizeCellFor(f, transcription.summary?.[f]);
    if (c) summary[f] = c;
  }
  const summaryText =
    typeof transcription.summaryText === "string" && transcription.summaryText.trim().length > 0
      ? transcription.summaryText.trim()
      : null;
  const page: DraftPage = {
    pageNo,
    source: {
      kind: transcription.source.kind,
      fileSha256: transcription.source.fileSha256,
      extractedAt: transcription.source.extractedAt,
      model: String(transcription.source.model ?? ""),
      promptVersion: String(transcription.source.promptVersion ?? ""),
    },
    account: {
      brokerShown: transcription.account?.brokerShown ?? null,
      accountShown: transcription.account?.accountShown ?? null,
      accountTypeShown: transcription.account?.accountTypeShown ?? null,
      currencyShown: transcription.account?.currencyShown ?? null,
    },
    summary,
    summaryOther: normalizeOther(transcription.summaryOther),
    ...(summaryText ? { summaryText } : {}),
    unreadable,
    positions: transcription.positions.map(toPageRow),
    blobPath: options.blobPath,
  };

  const next = withRebuiltRows({ ...state, nextPageNo: pageNo + 1 }, [...state.pages, page], options.at);
  const before = new Set(state.rows.map((r) => r.lineNo));
  return {
    pageNo,
    addedLineNos: next.rows.filter((r) => r.lineNo >= state.nextLineNo && !before.has(r.lineNo)).map((r) => r.lineNo),
    merged: next.mergeNotices.filter((m) => m.mergedFrom.pageNo === pageNo),
    state: next,
  };
}

/** Pure: removes one page and rebuilds every row from the remaining pages' source rows. */
export function removePageFromDraft(state: DraftState, pageNo: number, at: Instant): DraftState {
  if (state.status !== "editing") throw new DraftActionError("draft-not-editable", "这份草稿已经入账或丢弃，不能再修改");
  if (!state.pages.some((p) => p.pageNo === pageNo)) throw new DraftActionError("not-found", `没有第 ${pageNo} 张截图`);
  return withRebuiltRows(
    state,
    state.pages.filter((p) => p.pageNo !== pageNo),
    at,
  );
}

export type RowStatus = "pending" | "confirmed" | "warning";

export type DraftView = {
  readonly state: DraftState;
  readonly rows: readonly ComputedRow[];
  readonly findings: readonly Finding[];
  readonly needsReupload: boolean;
  readonly rowStatus: ReadonlyMap<number, RowStatus>;
  /** Chinese reasons commit is not allowed yet; empty when the draft can be committed (account aside). */
  readonly commitBlockers: readonly string[];
};

function unacceptedRowChecks(findings: readonly Finding[], row: DraftRow): Finding[] {
  const accepted = row.review.status === "confirmed" ? new Set(row.review.acceptedChecks) : new Set<CheckId>();
  return rowFindings(findings, row.lineNo).filter((f) => f.severity !== "info" && (!f.waivable || !accepted.has(f.checkId)));
}

export function viewDraft(state: DraftState): DraftView {
  const { rows, findings } = validateDraft({ rows: state.rows, pages: state.pages, mergeNotices: state.mergeNotices });
  const rowStatus = new Map<number, RowStatus>();
  for (const row of rows) {
    const open = rowFindings(findings, row.lineNo).some((f) => f.severity !== "info");
    rowStatus.set(row.lineNo, row.review.status === "confirmed" ? "confirmed" : open ? "warning" : "pending");
  }
  const blockers: string[] = [];
  if (state.status !== "editing") blockers.push("这份草稿已经入账或丢弃");
  if (state.pages.length === 0) blockers.push("还没有添加截图");
  if (state.rows.length === 0) blockers.push("草稿里没有任何持仓行");
  const needsReupload = state.pages.some((p) => p.unreadable);
  const draftAccepted = new Set(state.draftAcceptedChecks);
  for (const f of findings) {
    if (f.scope.kind === "row" || f.severity === "info") continue;
    if (!f.waivable) blockers.push(f.message);
    else if (!draftAccepted.has(f.checkId)) blockers.push(`需要你确认：${f.message}`);
  }
  for (const row of state.rows) {
    const label = isNameLegible(row) ? `「${row.nameShown}」` : `第 ${row.lineNo} 行`;
    if (row.review.status !== "confirmed") blockers.push(`${label}还没确认`);
    if (row.instrument.status !== "confirmed") blockers.push(`${label}的代码还没确认`);
    for (const f of unacceptedRowChecks(findings, row)) {
      if (!f.waivable) blockers.push(f.message);
      else if (row.review.status === "confirmed") blockers.push(`需要你重新确认：${f.message}`);
    }
  }
  return immutableSnapshot({ state, rows, findings, needsReupload, rowStatus, commitBlockers: [...new Set(blockers)] });
}

/** Projection for `packages/ai` (`draft_get` / `draft_propose_patch`). */
export function toDraftLineItems(state: DraftState): DraftLineItem[] {
  const view = viewDraft(state);
  return state.rows.map((row) => ({
    lineNo: row.lineNo,
    market: row.market,
    rawName: row.nameShown ?? "",
    candidateSymbol: currentFieldValue(state, row, "candidateSymbol"),
    qty: currentFieldValue(state, row, "qty"),
    price: currentFieldValue(state, row, "price"),
    marketValue: currentFieldValue(state, row, "marketValue"),
    currency: currentFieldValue(state, row, "currency"),
    status: view.rowStatus.get(row.lineNo) ?? "pending",
  }));
}

type Version = { readonly recordedAt: Instant; readonly state: DraftState; readonly lines: readonly DraftLineItem[] };

function freezeMap<K, V>(source: Map<K, V>): ReadonlyMap<K, V> {
  // Store entries as frozen tuples (no mutable backing Map at all) and look up with plain indexed loops so even
  // monkey-patching Map.prototype or Array.prototype cannot leak or mutate snapshot state.
  const pairs: readonly (readonly [K, V])[] = Object.freeze(
    Array.from(source.entries(), ([k, v]) => Object.freeze([deepFreeze(k), deepFreeze(v)] as const)),
  );
  const find = (k: K): readonly [K, V] | undefined => {
    for (let i = 0; i < pairs.length; i += 1) {
      const pair = pairs[i];
      if (pair !== undefined && (pair[0] === k || (Number.isNaN(pair[0]) && Number.isNaN(k)))) return pair;
    }
    return undefined;
  };
  const iter = <R>(pick: (p: readonly [K, V]) => R): MapIterator<R> =>
    (function* () {
      for (let i = 0; i < pairs.length; i += 1) {
        const pair = pairs[i];
        if (pair !== undefined) yield pick(pair);
      }
    })() as MapIterator<R>;
  const blocked = (): never => {
    throw new TypeError("Cannot mutate a frozen snapshot Map");
  };
  const facade = Object.create(null) as Record<PropertyKey, unknown>;
  Object.defineProperties(facade, {
    size: { get: () => pairs.length, enumerable: true },
    get: { value: (k: K) => find(k)?.[1] },
    has: { value: (k: K) => find(k) !== undefined },
    entries: { value: () => iter((p) => [p[0], p[1]] as [K, V]) },
    keys: { value: () => iter((p) => p[0]) },
    values: { value: () => iter((p) => p[1]) },
    [Symbol.iterator]: { value: () => iter((p) => [p[0], p[1]] as [K, V]) },
    forEach: {
      value: (cb: (v: V, k: K, m: ReadonlyMap<K, V>) => void, thisArg?: unknown) => {
        for (let i = 0; i < pairs.length; i += 1) {
          const pair = pairs[i];
          if (pair !== undefined) cb.call(thisArg, pair[1], pair[0], view);
        }
      },
    },
    valueOf: { value: () => view },
    set: { value: blocked },
    delete: { value: blocked },
    clear: { value: blocked },
    [Symbol.toStringTag]: { value: "ReadonlyMap" },
  });
  const view = Object.freeze(facade) as unknown as ReadonlyMap<K, V>;
  return view;
}

/** Recursively freezes a freshly cloned value (never a caller's object), wrapping Maps as immutable proxies. */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Map) return freezeMap(value) as unknown as T;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) value[i] = deepFreeze(value[i]);
    return Object.freeze(value) as unknown as T;
  }
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) rec[key] = deepFreeze(rec[key]);
  return Object.freeze(value);
}

/** An independent, deeply frozen copy: two reads never share any object, array or Map. */
export function immutableSnapshot<T>(value: T): T {
  return deepFreeze(structuredClone(value));
}

export type DraftWorkspaceOptions = {
  readonly now?: () => Date;
  /** Absolute directory for screenshot bytes (`…/blobs`). */
  readonly blobDir?: string;
  readonly idFactory?: () => string;
};

/** The read side handed to `packages/ai`: every result is an independent, deeply frozen snapshot. */
export type ScreenshotReadOnlyDraftStore = ReadOnlyDraftStore & {
  /** The draft exactly as known at `knownAt` (versions recorded later are invisible). */
  getDraftAt(draftId: string, knownAt: Instant): ScreenshotDraftRecord | undefined;
  /** Every draft known at `knownAt` (or now), oldest first. */
  listDrafts(knownAt?: Instant): readonly ScreenshotDraftRecord[];
};

/**
 * Holds screenshot drafts with an append-only version history (bitemporal: every change is a new
 * version at `recordedAt`). Mutations are explicit user/host actions; the AI only reaches the draft
 * through the read-only `draft_get` / `draft_propose_patch` tools via {@link readOnlyStore}.
 *
 * Internal versions are deep-frozen copies; every value handed out (states, views, records) is a
 * fresh deep-frozen copy, so no caller can reach or alter internal draft state.
 */
export class ScreenshotDraftWorkspace {
  readonly #drafts = new Map<string, Version[]>();
  readonly #now: () => Date;
  readonly #blobDir: string | undefined;
  readonly #idFactory: () => string;
  #lastAt: Instant | null = null;

  constructor(options: DraftWorkspaceOptions = {}) {
    this.#now = options.now ?? (() => new Date());
    this.#blobDir = options.blobDir;
    this.#idFactory = options.idFactory ?? (() => `draft_${randomUUID().replaceAll("-", "").slice(0, 16)}`);
  }

  /** Monotonic clock so version history strictly orders even within one millisecond. */
  #tick(): Instant {
    let at = instantFromDate(this.#now());
    if (this.#lastAt !== null && at <= this.#lastAt) at = instantFromDate(new Date(Date.parse(this.#lastAt) + 1));
    this.#lastAt = at;
    return at;
  }

  #versions(draftId: string): Version[] {
    const v = this.#drafts.get(draftId);
    if (!v) throw new DraftActionError("not-found", "找不到这份草稿");
    return v;
  }

  /** Stores a new version (deep-frozen private copy) and returns a separate snapshot for the caller. */
  #commit(state: DraftState, at: Instant): DraftState {
    const stored = immutableSnapshot(state);
    this.#versions(state.draftId).push({ recordedAt: at, state: stored, lines: immutableSnapshot(toDraftLineItems(stored)) });
    return immutableSnapshot(stored);
  }

  #internal(draftId: string, knownAt?: Instant): DraftState | undefined {
    const versions = this.#drafts.get(draftId);
    if (!versions) return undefined;
    if (knownAt === undefined) return versions[versions.length - 1]?.state;
    let found: DraftState | undefined;
    for (const v of versions) if (v.recordedAt <= knownAt) found = v.state;
    return found;
  }

  createDraft(input: { readonly accountId: number; readonly draftId?: string }): DraftState {
    if (!Number.isSafeInteger(input.accountId) || input.accountId <= 0) {
      throw new DraftActionError("invalid-account", "目标账户无效");
    }
    const draftId = input.draftId ?? this.#idFactory();
    if (typeof draftId !== "string" || draftId.length === 0) throw new DraftActionError("invalid-draft", "草稿编号无效");
    if (this.#drafts.has(draftId)) throw new DraftActionError("duplicate-draft", "草稿编号重复");
    const at = this.#tick();
    const state: DraftState = {
      draftId,
      accountId: input.accountId,
      createdAt: at,
      updatedAt: at,
      status: "editing",
      pages: [],
      rows: [],
      nextLineNo: 1,
      nextPageNo: 1,
      lineNoBySource: {},
      removedLineNos: [],
      patchLog: [],
      mergeNotices: [],
      draftAcceptedChecks: [],
      committedCaptureId: null,
    };
    const stored = immutableSnapshot(state);
    this.#drafts.set(draftId, [{ recordedAt: at, state: stored, lines: immutableSnapshot([]) }]);
    return immutableSnapshot(stored);
  }

  /** Points an open draft at another target account. Pages, rows and confirmations stay as they are. */
  setAccount(draftId: string, accountId: number): DraftState {
    const state = this.#requireEditing(draftId);
    if (!Number.isSafeInteger(accountId) || accountId <= 0) {
      throw new DraftActionError("invalid-account", "目标账户无效");
    }
    if (state.accountId === accountId) return immutableSnapshot(state);
    const at = this.#tick();
    return this.#commit({ ...state, updatedAt: at, accountId }, at);
  }

  /** Latest state, or the state as it was known at `knownAt` (bitemporal read). Always a fresh frozen copy. */
  getState(draftId: string, knownAt?: Instant): DraftState | undefined {
    const s = this.#internal(draftId, knownAt);
    return s === undefined ? undefined : immutableSnapshot(s);
  }

  /** Same as {@link getState}. */
  getDraft(draftId: string, knownAt?: Instant): DraftState | undefined {
    return this.getState(draftId, knownAt);
  }

  /** Every draft (latest, or as known at `knownAt`), oldest first; each a fresh frozen copy. */
  listDrafts(knownAt?: Instant): readonly DraftState[] {
    const out: DraftState[] = [];
    for (const id of this.#drafts.keys()) {
      const s = this.#internal(id, knownAt);
      if (s) out.push(immutableSnapshot(s));
    }
    return Object.freeze(out);
  }

  #require(draftId: string): DraftState {
    const s = this.#internal(draftId);
    if (!s) throw new DraftActionError("not-found", "找不到这份草稿");
    return s;
  }

  #requireEditing(draftId: string): DraftState {
    const s = this.#require(draftId);
    if (s.status !== "editing") throw new DraftActionError("draft-not-editable", "这份草稿已经入账或丢弃，不能再修改");
    return s;
  }

  view(draftId: string): DraftView {
    return viewDraft(immutableSnapshot(this.#require(draftId)));
  }

  /** "还有下一屏": adds one page; optional image bytes are stored content-addressed under `blobDir`. */
  addPage(draftId: string, transcription: B2PageTranscription, imageBytes?: Uint8Array): AddPageResult {
    const state = this.#requireEditing(draftId);
    let blobPath: string | null = null;
    if (imageBytes !== undefined) {
      if (!this.#blobDir) throw new DraftActionError("no-blob-dir", "没有配置截图存放目录");
      blobPath = storeScreenshotBlob(this.#blobDir, imageBytes, transcription?.source?.fileSha256).relativePath;
    }
    const at = this.#tick();
    const result = addPageToDraft(state, transcription, { at, blobPath });
    const next = this.#commit(result.state, at);
    return immutableSnapshot({ ...result, state: next });
  }

  /** Removes one page; every row is rebuilt from the remaining pages' own source rows. */
  removePage(draftId: string, pageNo: number): DraftState {
    const state = this.#requireEditing(draftId);
    if (!state.pages.some((p) => p.pageNo === pageNo)) throw new DraftActionError("not-found", `没有第 ${pageNo} 张截图`);
    const at = this.#tick();
    return this.#commit(removePageFromDraft(state, pageNo, at), at);
  }

  /** Records AI-suggested codes as candidates only; a user confirmation is never overwritten. */
  suggestCandidates(draftId: string, lineNo: number, suggestions: readonly SymbolCandidate[]): DraftState {
    const state = this.#requireEditing(draftId);
    const at = this.#tick();
    const rows = state.rows.map((r) => {
      if (r.lineNo !== lineNo) return r;
      const extra = suggestions.map((s) => ({ ...s, matchedBy: "ai" as const }));
      const merged = [...r.instrument.candidates];
      for (const s of extra) if (!merged.some((c) => candidateKey(c) === candidateKey(s))) merged.push(s);
      if (r.instrument.status === "confirmed") return { ...r, instrument: { ...r.instrument, candidates: merged } };
      return { ...r, instrument: { status: "candidates" as const, candidates: merged } };
    });
    return this.#commit({ ...state, updatedAt: at, rows }, at);
  }

  /** Stores ledger price cross-check results on candidates (informational; never confirms). */
  setPriceChecks(
    draftId: string,
    results: ReadonlyMap<number, ReadonlyMap<string, NonNullable<SymbolCandidate["priceCheck"]>>>,
  ): DraftState {
    const state = this.#requireEditing(draftId);
    const at = this.#tick();
    const rows = state.rows.map((r) => {
      const perSymbol = results.get(r.lineNo);
      if (!perSymbol) return r;
      const candidates = r.instrument.candidates.map((c) => {
        const check = perSymbol.get(candidateKey(c));
        return check ? { ...c, priceCheck: check } : c;
      });
      return { ...r, instrument: { ...r.instrument, candidates } };
    });
    return this.#commit({ ...state, updatedAt: at, rows }, at);
  }

  /** Explicit user action: binds the row to an instrument. The only way `instrument.status` becomes `confirmed`. */
  confirmInstrument(draftId: string, lineNo: number, key: InstrumentKey, by: "user"): DraftState {
    if (by !== "user") throw new DraftActionError("forbidden", "只有用户本人可以确认代码");
    const state = this.#requireEditing(draftId);
    if (!key || typeof key.symbol !== "string" || key.symbol.trim().length === 0) {
      throw new DraftActionError("invalid-instrument", "代码不能为空");
    }
    if (!(SCREEN_MARKETS as readonly string[]).includes(key.market))
      throw new DraftActionError("invalid-instrument", "市场不合法");
    const confirmed: InstrumentKey = {
      symbol: key.symbol,
      market: key.market,
      currency: key.currency,
      class: key.class,
      venue: key.venue,
      name: key.name,
    };
    const at = this.#tick();
    let found = false;
    const rows = state.rows.map((r) => {
      if (r.lineNo !== lineNo) return r;
      found = true;
      const candidates = r.instrument.candidates.some((c) => candidateKey(c) === candidateKey(confirmed))
        ? r.instrument.candidates
        : [...r.instrument.candidates, { ...confirmed, confidence: 1, matchedBy: "code" as const }];
      return {
        ...r,
        instrument: { status: "confirmed" as const, candidates, confirmed, by: "user" as const, at },
        review: { status: "pending" as const },
      };
    });
    if (!found) throw new DraftActionError("not-found", `草稿里没有第 ${lineNo} 行`);
    return this.#commit({ ...state, updatedAt: at, rows }, at);
  }

  /**
   * User confirms one row. Non-waivable errors (illegible / unparseable / missing core / unknown
   * currency) block; every warning or waivable error on the row must be listed in `acceptChecks`.
   */
  confirmRow(draftId: string, lineNo: number, options: { readonly acceptChecks?: readonly CheckId[] } = {}): DraftState {
    const state = this.#requireEditing(draftId);
    const row = state.rows.find((r) => r.lineNo === lineNo);
    if (!row) throw new DraftActionError("not-found", `草稿里没有第 ${lineNo} 行`);
    const { findings } = validateDraft({ rows: state.rows, pages: state.pages, mergeNotices: state.mergeNotices });
    const relevant = rowFindings(findings, lineNo).filter((f) => f.severity !== "info");
    const hard = relevant.filter((f) => !f.waivable);
    if (hard.length > 0) {
      throw new DraftActionError("row-has-errors", `这一行还有待确认的内容：${hard.map((f) => f.message).join("；")}`);
    }
    const accept = new Set(options.acceptChecks ?? []);
    const missing = relevant.filter((f) => !accept.has(f.checkId));
    if (missing.length > 0) {
      throw new DraftActionError("unaccepted-warnings", `确认前请先看过这些提示：${missing.map((f) => f.message).join("；")}`);
    }
    const at = this.#tick();
    const acceptedChecks = [...new Set(relevant.map((f) => f.checkId))];
    const rows = state.rows.map((r) =>
      r.lineNo === lineNo ? { ...r, review: { status: "confirmed" as const, at, acceptedChecks } } : r,
    );
    return this.#commit({ ...state, updatedAt: at, rows }, at);
  }

  /** User explicitly accepts draft-level warnings / waivable errors (e.g. total market value deviation). */
  acceptDraftChecks(draftId: string, checkIds: readonly CheckId[]): DraftState {
    const state = this.#requireEditing(draftId);
    const { findings } = validateDraft({ rows: state.rows, pages: state.pages, mergeNotices: state.mergeNotices });
    const open = findings.filter((f) => f.scope.kind !== "row" && f.severity !== "info");
    for (const id of checkIds) {
      const hit = open.filter((f) => f.checkId === id);
      if (hit.length === 0) throw new DraftActionError("unknown-check", "当前没有这条需要确认的提示");
      if (hit.some((f) => !f.waivable)) throw new DraftActionError("not-waivable", `这条问题不能跳过：${hit[0]?.message ?? id}`);
    }
    const at = this.#tick();
    return this.#commit(
      { ...state, updatedAt: at, draftAcceptedChecks: [...new Set([...state.draftAcceptedChecks, ...checkIds])] },
      at,
    );
  }

  /** Applies a guarded JSON Patch; rejects (draft untouched) on any failed precondition. */
  applyJsonPatch(
    draftId: string,
    ops: unknown,
    by: PatchActor,
    reason?: string,
  ): { ok: true; state: DraftState; view: DraftView } | { ok: false; error: PatchRejection } {
    const state = this.#require(draftId);
    const at = this.#tick();
    const meta: PatchMeta = { by, at, ...(reason !== undefined ? { reason } : {}) };
    const result = applyGuardedJsonPatch(state, ops, meta);
    if (!result.ok) return result;
    const next = this.#commit(result.state, at);
    return { ok: true, state: next, view: viewDraft(immutableSnapshot(next)) };
  }

  /** Applies a `draft_propose_patch` payload (stable lineNo + expected old value). */
  applyTargetedPatch(
    payload: TargetedPatchPayload,
    by: PatchActor,
  ): { ok: true; state: DraftState; view: DraftView } | { ok: false; error: PatchRejection } {
    const state = this.#require(payload.draftId);
    const at = this.#tick();
    const result = applyTargetedPatch(state, payload, { by, at });
    if (!result.ok) return result;
    const next = this.#commit(result.state, at);
    return { ok: true, state: next, view: viewDraft(immutableSnapshot(next)) };
  }

  discard(draftId: string): DraftState {
    const state = this.#requireEditing(draftId);
    const at = this.#tick();
    return this.#commit({ ...state, updatedAt: at, status: "discarded" }, at);
  }

  /**
   * Called after the ledger transaction committed. Idempotent: marking an already-committed draft
   * with the same capture again is a no-op, so a host can safely re-sync after a crash.
   */
  markCommitted(draftId: string, captureId: number): DraftState {
    const state = this.#require(draftId);
    if (state.status === "confirmed" && state.committedCaptureId === captureId) return immutableSnapshot(state);
    if (state.status !== "editing") throw new DraftActionError("draft-not-editable", "这份草稿已经入账或丢弃，不能再修改");
    const at = this.#tick();
    return this.#commit({ ...state, updatedAt: at, status: "confirmed", committedCaptureId: captureId }, at);
  }

  #record(draftId: string, knownAt?: Instant): ScreenshotDraftRecord | undefined {
    const all = this.#drafts.get(draftId);
    if (!all) return undefined;
    const versions = knownAt === undefined ? all : all.filter((v) => v.recordedAt <= knownAt);
    const last = versions[versions.length - 1];
    if (!last) return undefined;
    const history: ScreenshotDraftVersion[] = versions.map((v) => ({
      recordedAt: v.recordedAt,
      status: v.state.status,
      lines: v.lines,
    }));
    return immutableSnapshot({
      draftId,
      accountId: last.state.accountId,
      createdAt: last.state.createdAt,
      updatedAt: last.recordedAt,
      status: last.state.status,
      lines: last.lines,
      versions: history,
    });
  }

  /** Full record with version history, shaped for `packages/ai` `ReadOnlyDraftStore` (fresh frozen copy). */
  toRecord(draftId: string): ScreenshotDraftRecord | undefined {
    return this.#record(draftId);
  }

  /**
   * Read-only adapter for `createReadOnlyMcpTools({ draftStore })`. Only versions recorded at or
   * before `knownAt` are returned, so a turn never sees a later edit; every call returns a separate,
   * deeply frozen copy.
   */
  get readOnlyStore(): ScreenshotReadOnlyDraftStore {
    return Object.freeze({
      getDraft: (draftId: string, knownAt?: Instant) => this.#record(draftId, knownAt),
      getDraftAt: (draftId: string, knownAt: Instant) => this.#record(draftId, knownAt),
      listDrafts: (knownAt?: Instant) => {
        const out: ScreenshotDraftRecord[] = [];
        for (const id of this.#drafts.keys()) {
          const r = this.#record(id, knownAt);
          if (r) out.push(r);
        }
        return Object.freeze(out);
      },
    });
  }
}

/** Identity of a candidate: code, market, class and venue (two venues of one code are different instruments). */
export function candidateKey(c: Pick<InstrumentKey, "market" | "class" | "venue" | "symbol">): string {
  return `${c.market}:${c.class}:${c.venue}:${c.symbol}`;
}
