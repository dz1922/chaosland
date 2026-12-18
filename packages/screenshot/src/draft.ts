import { randomUUID } from "node:crypto";
import type { DraftLineItem, ReadOnlyDraftStore, ScreenshotDraftRecord, ScreenshotDraftVersion } from "@chaosland/ai";
import { compareDecimal, type Instant, instantFromDate, parseInstant } from "@chaosland/kernel";
import { storeScreenshotBlob } from "./blob-store.js";
import { normalizeCell } from "./parse.js";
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
  type InstrumentKey,
  type MergeConflict,
  type MergeNotice,
  type OtherColumn,
  type PatchActor,
  PERCENT_FIELDS,
  POSITION_FIELDS,
  type PositionField,
  SCREEN_MARKETS,
  SUMMARY_FIELDS,
  type SummaryField,
  type SymbolCandidate,
} from "./types.js";
import { type ComputedRow, fieldLabel, isNameLegible, normalizeName, rowFindings, validateDraft } from "./validate.js";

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

/** Pure: appends one page, merging rows that repeat across pages (same name and same qty) — §8-P. */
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
  const page: DraftPage = {
    pageNo,
    source: { ...transcription.source },
    account: {
      brokerShown: transcription.account?.brokerShown ?? null,
      accountShown: transcription.account?.accountShown ?? null,
      accountTypeShown: transcription.account?.accountTypeShown ?? null,
      currencyShown: transcription.account?.currencyShown ?? null,
    },
    summary,
    summaryOther: normalizeOther(transcription.summaryOther),
    unreadable,
    blobPath: options.blobPath,
  };

  const rows = [...state.rows];
  const merged: MergeNotice[] = [];
  const added: number[] = [];
  let nextLineNo = state.nextLineNo;

  if (!unreadable) {
    transcription.positions.forEach((p, rowIndex) => {
      const fields: Partial<Record<PositionField, Cell>> = {};
      for (const f of POSITION_FIELDS) {
        const c = normalizeCellFor(f, p.fields?.[f]);
        if (c) fields[f] = c;
      }
      const candidate: Omit<DraftRow, "lineNo"> = {
        sources: [{ pageNo, rowIndex }],
        market: p.market,
        nameShown: typeof p.nameShown === "string" ? p.nameShown : null,
        nameLegible: p.nameLegible === true,
        currencyShown: typeof p.currency === "string" ? p.currency : null,
        fields,
        otherCols: normalizeOther(p.fields?.otherCols),
        instrument: { status: "unidentified", candidates: [] },
        review: { status: "pending" },
      };

      // Cross-page duplicate: same market, same legible name, same legible qty, from an earlier page.
      const qty = fields.qty?.parsed ?? null;
      const dupIndex =
        isNameLegible(candidate) && qty !== null
          ? rows.findIndex(
              (r) =>
                !r.sources.some((s) => s.pageNo === pageNo) &&
                r.market === candidate.market &&
                isNameLegible(r) &&
                normalizeName(r.nameShown ?? "") === normalizeName(candidate.nameShown ?? "") &&
                r.fields.qty?.parsed != null &&
                compareDecimal(r.fields.qty.parsed, qty) === 0,
            )
          : -1;
      const dup = dupIndex >= 0 ? rows[dupIndex] : undefined;
      if (dup) {
        const keptFrom = dup.sources[0] ?? { pageNo: 0, rowIndex: 0 };
        const conflicts: MergeConflict[] = [];
        for (const f of POSITION_FIELDS) {
          const a = dup.fields[f]?.parsed;
          const b = fields[f]?.parsed;
          if (a != null && b != null && compareDecimal(a, b) !== 0) {
            conflicts.push({ field: f, kept: dup.fields[f]?.raw ?? null, other: fields[f]?.raw ?? null });
          }
        }
        rows[dupIndex] = { ...dup, sources: [...dup.sources, { pageNo, rowIndex }], review: { status: "pending" } };
        const where = `第 ${pageNo} 张截图第 ${rowIndex + 1} 行的「${candidate.nameShown}」和第 ${keptFrom.pageNo} 张截图第 ${
          keptFrom.rowIndex + 1
        } 行重复（名称和数量都相同），已自动合并为一行`;
        merged.push({
          lineNo: dup.lineNo,
          keptFrom,
          mergedFrom: { pageNo, rowIndex },
          conflicts,
          message:
            conflicts.length === 0
              ? where
              : `${where}，但两张截图的${conflicts
                  .map((c) => `${fieldLabel(c.field)}不一致（${c.kept ?? "空"} 与 ${c.other ?? "空"}）`)
                  .join("、")}，请核对`,
        });
        return;
      }

      const name = isNameLegible(candidate) ? candidate.nameShown : null;
      const candidates = name ? lookupSymbolCandidates({ name, market: candidate.market }) : [];
      const row: DraftRow = {
        ...candidate,
        lineNo: nextLineNo,
        instrument: candidates.length > 0 ? { status: "candidates", candidates } : { status: "unidentified", candidates: [] },
      };
      nextLineNo += 1;
      rows.push(row);
      added.push(row.lineNo);
    });
  }

  return {
    pageNo,
    addedLineNos: added,
    merged,
    state: {
      ...state,
      updatedAt: options.at,
      pages: [...state.pages, page],
      // A new page can change totals, weights and duplicates: every confirmation must be given again.
      rows: rows.map((r) => (r.review.status === "pending" ? r : { ...r, review: { status: "pending" as const } })),
      nextLineNo,
      nextPageNo: pageNo + 1,
      mergeNotices: [...state.mergeNotices, ...merged],
      draftAcceptedChecks: [],
    },
  };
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
  return { state, rows, findings, needsReupload, rowStatus, commitBlockers: [...new Set(blockers)] };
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

export type DraftWorkspaceOptions = {
  readonly now?: () => Date;
  /** Absolute directory for screenshot bytes (`…/blobs`). */
  readonly blobDir?: string;
  readonly idFactory?: () => string;
};

/**
 * Holds screenshot drafts with an append-only version history (bitemporal: every change is a new
 * version at `recordedAt`). Mutations are explicit user/host actions; the AI only reaches the draft
 * through the read-only `draft_get` / `draft_propose_patch` tools via {@link readOnlyStore}.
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

  #commit(state: DraftState, at: Instant): DraftState {
    this.#versions(state.draftId).push({ recordedAt: at, state, lines: toDraftLineItems(state) });
    return state;
  }

  createDraft(input: { readonly accountId: number; readonly draftId?: string }): DraftState {
    if (!Number.isSafeInteger(input.accountId) || input.accountId <= 0) {
      throw new DraftActionError("invalid-account", "目标账户无效");
    }
    const draftId = input.draftId ?? this.#idFactory();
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
      patchLog: [],
      mergeNotices: [],
      draftAcceptedChecks: [],
      committedCaptureId: null,
    };
    this.#drafts.set(draftId, [{ recordedAt: at, state, lines: [] }]);
    return state;
  }

  /** Latest state, or the state as it was known at `knownAt` (bitemporal read). */
  getState(draftId: string, knownAt?: Instant): DraftState | undefined {
    const versions = this.#drafts.get(draftId);
    if (!versions) return undefined;
    if (knownAt === undefined) return versions[versions.length - 1]?.state;
    let found: DraftState | undefined;
    for (const v of versions) if (v.recordedAt <= knownAt) found = v.state;
    return found;
  }

  #require(draftId: string): DraftState {
    const s = this.getState(draftId);
    if (!s) throw new DraftActionError("not-found", "找不到这份草稿");
    return s;
  }

  #requireEditing(draftId: string): DraftState {
    const s = this.#require(draftId);
    if (s.status !== "editing") throw new DraftActionError("draft-not-editable", "这份草稿已经入账或丢弃，不能再修改");
    return s;
  }

  view(draftId: string): DraftView {
    return viewDraft(this.#require(draftId));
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
    this.#commit(result.state, at);
    return result;
  }

  removePage(draftId: string, pageNo: number): DraftState {
    const state = this.#requireEditing(draftId);
    if (!state.pages.some((p) => p.pageNo === pageNo)) throw new DraftActionError("not-found", `没有第 ${pageNo} 张截图`);
    const at = this.#tick();
    const rows = state.rows
      .map((r) => ({ ...r, sources: r.sources.filter((s) => s.pageNo !== pageNo), review: { status: "pending" as const } }))
      .filter((r) => r.sources.length > 0);
    return this.#commit(
      {
        ...state,
        updatedAt: at,
        pages: state.pages.filter((p) => p.pageNo !== pageNo),
        rows,
        mergeNotices: state.mergeNotices.filter((m) => m.mergedFrom.pageNo !== pageNo && m.keptFrom.pageNo !== pageNo),
        draftAcceptedChecks: [],
      },
      at,
    );
  }

  /** Records AI-suggested codes as candidates only; a user confirmation is never overwritten. */
  suggestCandidates(draftId: string, lineNo: number, suggestions: readonly SymbolCandidate[]): DraftState {
    const state = this.#requireEditing(draftId);
    const at = this.#tick();
    const rows = state.rows.map((r) => {
      if (r.lineNo !== lineNo) return r;
      const extra = suggestions.map((s) => ({ ...s, matchedBy: "ai" as const }));
      const merged = [...r.instrument.candidates];
      for (const s of extra) if (!merged.some((c) => c.symbol === s.symbol && c.market === s.market)) merged.push(s);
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
        const check = perSymbol.get(`${c.market}:${c.symbol}`);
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
    const at = this.#tick();
    let found = false;
    const rows = state.rows.map((r) => {
      if (r.lineNo !== lineNo) return r;
      found = true;
      const candidates = r.instrument.candidates.some((c) => c.symbol === key.symbol && c.market === key.market)
        ? r.instrument.candidates
        : [...r.instrument.candidates, { ...key, confidence: 1, matchedBy: "code" as const }];
      return {
        ...r,
        instrument: { status: "confirmed" as const, candidates, confirmed: { ...key }, by: "user" as const, at },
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
      if (hit.length === 0) throw new DraftActionError("unknown-check", `当前没有「${id}」这条提示`);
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
    return { ok: true, state: next, view: viewDraft(next) };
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
    return { ok: true, state: next, view: viewDraft(next) };
  }

  discard(draftId: string): DraftState {
    const state = this.#requireEditing(draftId);
    const at = this.#tick();
    return this.#commit({ ...state, updatedAt: at, status: "discarded" }, at);
  }

  /** Called by commit after the ledger transaction succeeded. */
  markCommitted(draftId: string, captureId: number): DraftState {
    const state = this.#requireEditing(draftId);
    const at = this.#tick();
    return this.#commit({ ...state, updatedAt: at, status: "confirmed", committedCaptureId: captureId }, at);
  }

  /** Full record with version history, shaped for `packages/ai` `ReadOnlyDraftStore`. */
  toRecord(draftId: string): ScreenshotDraftRecord | undefined {
    const versions = this.#drafts.get(draftId);
    const latest = versions?.[versions.length - 1]?.state;
    if (!versions || !latest) return undefined;
    const history: ScreenshotDraftVersion[] = versions.map((v) => ({
      recordedAt: v.recordedAt,
      status: v.state.status,
      lines: v.lines,
    }));
    return {
      draftId,
      accountId: latest.accountId,
      createdAt: latest.createdAt,
      updatedAt: latest.updatedAt,
      status: latest.status,
      lines: history[history.length - 1]?.lines ?? [],
      versions: history,
    };
  }

  /**
   * Read-only adapter for `createReadOnlyMcpTools({ draftStore })`. Only versions recorded at or
   * before `knownAt` are returned, so a turn never sees a later edit.
   */
  get readOnlyStore(): ReadOnlyDraftStore {
    return {
      getDraft: (draftId: string, knownAt?: Instant) => {
        const record = this.toRecord(draftId);
        if (!record) return undefined;
        if (knownAt === undefined) return record;
        if (record.createdAt > knownAt) return undefined;
        const versions = (record.versions ?? []).filter((v) => v.recordedAt <= knownAt);
        const last = versions[versions.length - 1];
        if (!last) return undefined;
        return { ...record, updatedAt: last.recordedAt, status: last.status, lines: last.lines, versions };
      },
    };
  }
}
