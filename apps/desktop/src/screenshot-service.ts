import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { extname, isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { HostCommandError } from "@chaosland/host/protocol";
import { type Currency, type Instant, instantFromDate } from "@chaosland/kernel";
import type { LedgerRepository } from "@chaosland/ledger";
import {
  type B2PageTranscription,
  BLOB_DIR_NAME,
  BlobStoreError,
  buildChatCorrection,
  type Cell,
  type CheckId,
  CommitBlockedError,
  candidateKey,
  commitScreenshotDraft,
  DraftActionError,
  type DraftState,
  type DraftView,
  type InstrumentKey,
  type JsonPatchOp,
  lookupSymbolCandidates,
  type PatchableField,
  POSITION_FIELDS,
  type PositionField,
  rowFindings,
  SCREEN_MARKETS,
  type ScreenMarket,
  ScreenshotDraftWorkspace,
  sha256Hex,
} from "@chaosland/screenshot";
import { buildDemoSamplePage, demoSamplePageBySha } from "./demo-screenshot.js";
import type { LedgerMode } from "./desktop-protocol.js";

// Host-only screenshot import service (`chaosland-host`). Drafts live in host memory; only an explicit,
// fully confirmed commit writes one new snapshot to the ledger (old snapshots are never touched).

export const MARKET_LABELS: Readonly<Record<ScreenMarket, string>> = {
  US: "美股",
  HK: "港股",
  CN: "A 股",
  CRYPTO: "数字资产",
  OTHER: "其他",
};

const ROW_STATUS_LABELS = { pending: "待确认", warning: "有提醒", confirmed: "已确认" } as const;

export const MAX_SCREENSHOT_FILE_BYTES = 20 * 1024 * 1024;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];

export type ImportAccountView = {
  readonly accountId: number;
  readonly label: string;
  readonly manual: boolean;
  readonly kindLabel: string;
};

export type ImportAccountsResult = { readonly accounts: readonly ImportAccountView[] };

export type DraftCellView = {
  readonly field: string;
  readonly label: string;
  readonly display: string;
  readonly value: string | null;
  readonly needsReview: boolean;
  readonly inferred: boolean;
};

export type DraftCandidateView = {
  readonly key: string;
  readonly symbol: string;
  readonly name: string;
  readonly marketLabel: string;
  readonly confidenceLabel: string;
};

export type DraftFindingView = {
  readonly checkId: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly waivable: boolean;
  readonly accepted: boolean;
};

export type DraftRowView = {
  readonly lineNo: number;
  readonly name: string;
  readonly nameReview: boolean;
  readonly market: ScreenMarket;
  readonly marketLabel: string;
  readonly currency: string | null;
  readonly cells: readonly DraftCellView[];
  readonly status: "pending" | "warning" | "confirmed";
  readonly statusLabel: string;
  readonly candidates: readonly DraftCandidateView[];
  readonly confirmedSymbol: string | null;
  readonly confirmedName: string | null;
  readonly findings: readonly DraftFindingView[];
  readonly hardErrors: number;
  readonly sourcesLabel: string;
};

export type DraftViewResult = {
  readonly ledgerMode: LedgerMode;
  readonly draftId: string;
  readonly accountId: number;
  readonly accountLabel: string;
  readonly status: "editing" | "confirmed" | "discarded";
  readonly statusLabel: string;
  readonly pages: readonly { readonly pageNo: number; readonly label: string; readonly unreadable: boolean }[];
  readonly rows: readonly DraftRowView[];
  readonly draftFindings: readonly DraftFindingView[];
  readonly mergeNotices: readonly string[];
  readonly commitBlockers: readonly string[];
  readonly canCommit: boolean;
  readonly notice: string | null;
  readonly committedCaptureId: number | null;
};

export type CorrectionPreview =
  | {
      readonly kind: "patch";
      readonly previewId: string;
      readonly lineNo: number;
      readonly rowName: string;
      readonly fieldLabel: string;
      readonly before: string;
      readonly after: string;
    }
  | { readonly kind: "question"; readonly message: string };

export type CommitScreenshotResult = {
  readonly ledgerMode: LedgerMode;
  readonly captureId: number;
  readonly lineCount: number;
  readonly accountLabel: string;
  readonly message: string;
};

export type ManualRowInput = {
  readonly name: string;
  readonly code: string | null;
  readonly market: ScreenMarket;
  readonly qty: string;
  readonly price: string | null;
  readonly marketValue: string;
  readonly currency: string;
};

export type EditableField = "qty" | "price" | "marketValue" | "currency" | "market" | "rawName";
export const EDITABLE_FIELDS: readonly EditableField[] = ["qty", "price", "marketValue", "currency", "market", "rawName"];

const FIELD_LABELS: Readonly<Record<string, string>> = {
  qty: "数量",
  available: "可用数量",
  cost: "成本价",
  price: "现价",
  marketValue: "市值",
  pnl: "盈亏",
  pnlPct: "盈亏比例",
  weight: "持仓占比",
  currency: "币种",
  market: "市场",
  rawName: "名称",
  nameShown: "名称",
  candidateSymbol: "代码",
};

const SHOWN_FIELDS: readonly PositionField[] = ["qty", "price", "marketValue"];

function notice(error: unknown): never {
  if (error instanceof HostCommandError) throw error;
  if (error instanceof DraftActionError || error instanceof CommitBlockedError || error instanceof BlobStoreError) {
    throw new HostCommandError("notice", error.message);
  }
  throw error;
}

function guard<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    notice(error);
  }
}

function startsWith(bytes: Uint8Array, magic: readonly number[]): boolean {
  return magic.every((b, i) => bytes[i] === b);
}

/** Reads a user-picked image file without following links; only PNG / JPEG, at most 20 MB. */
export function readScreenshotFile(filePath: string): Uint8Array {
  if (!isAbsolute(filePath) || filePath.includes("\u0000")) throw new HostCommandError("notice", "截图文件位置不正确");
  const ext = extname(filePath).toLowerCase();
  if (ext !== ".png" && ext !== ".jpg" && ext !== ".jpeg") {
    throw new HostCommandError("notice", "只支持 PNG 或 JPG 格式的截图");
  }
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(filePath);
  } catch {
    throw new HostCommandError("notice", "找不到这张截图，可能已被移动或删除");
  }
  if (st.isSymbolicLink() || !st.isFile()) throw new HostCommandError("notice", "请直接选择截图图片文件");
  if (st.size === 0 || st.size > MAX_SCREENSHOT_FILE_BYTES) throw new HostCommandError("notice", "截图文件为空或超过 20 MB");
  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size > MAX_SCREENSHOT_FILE_BYTES) throw new HostCommandError("notice", "截图文件为空或超过 20 MB");
    const buf = Buffer.alloc(fst.size);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, off);
    if (!startsWith(bytes, PNG_MAGIC) && !startsWith(bytes, JPEG_MAGIC)) {
      throw new HostCommandError("notice", "这个文件不是有效的 PNG 或 JPG 图片");
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/** Read-only: accounts a screenshot can be imported into (manual accounts only). Works on reader handles. */
export function listImportAccounts(db: DatabaseSync): ImportAccountsResult {
  const rows = db.prepare("SELECT id, label, source_kind FROM account ORDER BY id").all() as {
    id: number;
    label: string;
    source_kind: string;
  }[];
  return {
    accounts: rows.map((r) => ({
      accountId: r.id,
      label: r.label,
      manual: r.source_kind === "manual",
      kindLabel: r.source_kind === "manual" ? "手动补录账户" : "自动同步账户（不能用截图补录）",
    })),
  };
}

function cellDisplay(cell: Cell | undefined): { display: string; value: string | null; needsReview: boolean; inferred: boolean } {
  if (!cell) return { display: "—", value: null, needsReview: false, inferred: false };
  if (!cell.legible || (cell.raw !== null && cell.parsed === null)) {
    return { display: cell.raw ? `${cell.raw}（待确认）` : "待确认", value: null, needsReview: true, inferred: false };
  }
  return {
    display: cell.raw ?? cell.parsed ?? "—",
    value: cell.parsed,
    needsReview: false,
    inferred: cell.source === "inferred",
  };
}

function confidenceLabel(c: number): string {
  if (c >= 0.9) return "匹配度高";
  if (c >= 0.7) return "匹配度中";
  return "仅供参考";
}

/** Splits a Chinese correction like「把腾讯控股数量改为 300 股」into target / field / new value. */
export function parseCorrectionSentence(
  text: string,
): { readonly target: string; readonly field: PatchableField; readonly newValue: string } | null {
  const cleaned = text.replace(/[。！!，,]+$/u, "").trim();
  const FIELD_WORDS: readonly (readonly [RegExp, PatchableField])[] = [
    [/(持股数量|股数|数量|持仓数量)/u, "qty"],
    [/(现价|最新价|价格|单价)/u, "price"],
    [/(市值|持仓市值)/u, "marketValue"],
    [/(成本价|成本)/u, "cost"],
    [/(币种|货币)/u, "currency"],
    [/(名称|名字)/u, "nameShown"],
  ];
  for (const [re, field] of FIELD_WORDS) {
    const m = re.exec(cleaned);
    if (!m || m.index === undefined) continue;
    const target = cleaned
      .slice(0, m.index)
      .replace(/^(请|帮我)?(把|将)/u, "")
      .replace(/的$/u, "")
      .trim();
    const rest = cleaned.slice(m.index + m[0].length);
    const vm = /(?:改为|改成|应该是|应为|其实是|是|为|=)\s*(.+)$/u.exec(rest);
    if (!target || !vm?.[1]) return null;
    let newValue = vm[1].trim();
    if (field !== "nameShown" && field !== "currency")
      newValue = newValue.replace(/\s*(股|份|元|港元|港币|美元|人民币|块)$/u, "").trim();
    if (newValue.length === 0) return null;
    return { target, field, newValue };
  }
  // 「腾讯其实是 300 股」: quantity implied by 股.
  const qm = /^(?:把|将)?(.+?)(?:其实是|应该是|是|有)\s*([\d,.]+)\s*股$/u.exec(cleaned);
  if (qm?.[1] && qm[2]) return { target: qm[1].trim(), field: "qty", newValue: qm[2] };
  return null;
}

export type ScreenshotServiceOptions = {
  readonly mode: LedgerMode;
  readonly db: DatabaseSync;
  readonly repo: LedgerRepository;
  readonly screenshotsDir: string;
  readonly now?: () => Date;
};

export class ScreenshotHostService {
  readonly mode: LedgerMode;
  readonly #db: DatabaseSync;
  readonly #repo: LedgerRepository;
  readonly #workspace: ScreenshotDraftWorkspace;
  readonly #now: () => Date;
  readonly #previews = new Map<string, { draftId: string; ops: readonly JsonPatchOp[] }>();
  readonly #notices = new Map<string, string>();

  constructor(options: ScreenshotServiceOptions) {
    this.mode = options.mode;
    this.#db = options.db;
    this.#repo = options.repo;
    this.#now = options.now ?? (() => new Date());
    this.#workspace = new ScreenshotDraftWorkspace({ now: this.#now, blobDir: join(options.screenshotsDir, BLOB_DIR_NAME) });
  }

  #nowInstant(): Instant {
    return instantFromDate(this.#now());
  }

  #accountLabel(accountId: number): string {
    const row = this.#db.prepare("SELECT label FROM account WHERE id = ?").get(accountId) as { label: string } | undefined;
    return row?.label ?? `账户 ${accountId}`;
  }

  #requireDraft(draftId: string): DraftState {
    const state = this.#workspace.getState(draftId);
    if (!state) throw new HostCommandError("notice", "找不到这份草稿，可能应用已重新启动，请重新开始导入");
    return state;
  }

  createDraft(input: { readonly accountId?: number; readonly newAccountLabel?: string }): DraftViewResult {
    let accountId = input.accountId;
    if (accountId === undefined) {
      const label = input.newAccountLabel?.trim();
      if (!label) throw new HostCommandError("notice", "请选择已有手动账户，或填写新账户名称");
      const created = this.#repo.insertAccount({
        source: { kind: "manual" },
        label,
        institution: label,
        createdAt: this.#nowInstant(),
      });
      accountId = created.id;
    } else {
      const row = this.#db.prepare("SELECT source_kind FROM account WHERE id = ?").get(accountId) as
        | { source_kind: string }
        | undefined;
      if (!row) throw new HostCommandError("notice", "找不到这个账户");
      if (row.source_kind !== "manual")
        throw new HostCommandError("notice", "自动同步的账户不能用截图补录，请选择手动账户或新建一个");
    }
    const id = accountId;
    const draft = guard(() => this.#workspace.createDraft({ accountId: id }));
    return this.view(draft.draftId);
  }

  view(draftId: string): DraftViewResult {
    this.#requireDraft(draftId);
    const v = guard(() => this.#workspace.view(draftId));
    const result = this.#toView(v, this.#notices.get(draftId) ?? null);
    this.#notices.delete(draftId);
    return result;
  }

  #toView(v: DraftView, noticeText: string | null): DraftViewResult {
    const state = v.state;
    const rows: DraftRowView[] = v.rows.map((row) => {
      const accepted = new Set<CheckId>(row.review.status === "confirmed" ? row.review.acceptedChecks : []);
      const findings = rowFindings(v.findings, row.lineNo)
        .filter((f) => f.severity !== "info")
        .map((f) => ({
          checkId: f.checkId,
          severity: f.severity,
          message: f.message,
          waivable: f.waivable,
          accepted: accepted.has(f.checkId),
        }));
      const cells = SHOWN_FIELDS.map((field) => {
        const shown = cellDisplay(row.effective[field]);
        return { field, label: FIELD_LABELS[field] ?? field, ...shown };
      });
      const status = v.rowStatus.get(row.lineNo) ?? "pending";
      const ident = row.instrument;
      return {
        lineNo: row.lineNo,
        name: row.nameShown ?? "（名称看不清）",
        nameReview: !row.nameLegible || !row.nameShown || row.nameShown.includes("?"),
        market: row.market,
        marketLabel: MARKET_LABELS[row.market],
        currency: row.currency,
        cells,
        status,
        statusLabel: ROW_STATUS_LABELS[status],
        candidates: ident.candidates.map((c) => ({
          key: candidateKey(c),
          symbol: c.symbol,
          name: c.name,
          marketLabel: MARKET_LABELS[c.market],
          confidenceLabel: confidenceLabel(c.confidence),
        })),
        confirmedSymbol: ident.status === "confirmed" ? ident.confirmed.symbol : null,
        confirmedName: ident.status === "confirmed" ? ident.confirmed.name : null,
        findings,
        hardErrors: findings.filter((f) => !f.waivable).length,
        sourcesLabel: row.sources.map((s) => `第 ${s.pageNo} 张`).join("、"),
      };
    });
    const draftAccepted = new Set(state.draftAcceptedChecks);
    const draftFindings = v.findings
      .filter((f) => f.scope.kind !== "row" && f.severity !== "info")
      .map((f) => ({
        checkId: f.checkId,
        severity: f.severity,
        message: f.message,
        waivable: f.waivable,
        accepted: draftAccepted.has(f.checkId),
      }));
    return {
      ledgerMode: this.mode,
      draftId: state.draftId,
      accountId: state.accountId,
      accountLabel: this.#accountLabel(state.accountId),
      status: state.status,
      statusLabel: state.status === "editing" ? "核对中" : state.status === "confirmed" ? "已写入账本" : "已放弃",
      pages: state.pages.map((p) => ({
        pageNo: p.pageNo,
        label:
          p.source.kind === "text"
            ? `第 ${p.pageNo} 页（手动补录）`
            : `第 ${p.pageNo} 张截图${p.unreadable ? "（看不清，需要重新上传）" : ""}`,
        unreadable: p.unreadable,
      })),
      rows,
      draftFindings,
      mergeNotices: state.mergeNotices.map((n) => n.message),
      commitBlockers: v.commitBlockers,
      canCommit: v.commitBlockers.length === 0 && state.status === "editing",
      notice: noticeText,
      committedCaptureId: state.committedCaptureId,
    };
  }

  #addPage(draftId: string, transcription: B2PageTranscription, bytes: Uint8Array | undefined, message: string): DraftViewResult {
    this.#requireDraft(draftId);
    const result = guard(() => this.#workspace.addPage(draftId, transcription, bytes));
    const merged = result.merged.length > 0 ? `，并自动合并了 ${result.merged.length} 行跨页重复的持仓` : "";
    this.#notices.set(draftId, `${message}${merged}。`);
    return this.view(draftId);
  }

  /** Demo only: the built-in fictional sample pages go through the real blob store + validation chain. */
  addSamplePage(draftId: string, page: 1 | 2): DraftViewResult {
    if (this.mode !== "demo") throw new HostCommandError("notice", "示例截图只能在演示账本中使用");
    const sample = buildDemoSamplePage(page, this.#nowInstant());
    return this.#addPage(draftId, sample.transcription, sample.bytes, `已载入示例截图第 ${page} 页`);
  }

  addFile(draftId: string, filePath: string): DraftViewResult {
    this.#requireDraft(draftId);
    const bytes = readScreenshotFile(filePath);
    const sha = sha256Hex(bytes);
    const known = this.mode === "demo" ? demoSamplePageBySha(sha, this.#nowInstant()) : null;
    if (!known) {
      throw new HostCommandError(
        "notice",
        "这张截图暂时无法自动识别：自动识别需要本机 AI 助手参与，当前版本还没有开放。截图没有被保存。可以先用下方「手动补录一行」把截图上的持仓逐行录入。",
      );
    }
    return this.#addPage(draftId, known.transcription, bytes, "已读取截图");
  }

  addManualRow(draftId: string, input: ManualRowInput): DraftViewResult {
    this.#requireDraft(draftId);
    const at = this.#nowInstant();
    const text = JSON.stringify({ ...input, at, nonce: randomUUID() });
    const legible = (raw: string | null): Cell | undefined =>
      raw === null || raw.length === 0 ? undefined : { raw, parsed: null, decimals: null, source: "user", legible: true };
    const fields: Partial<Record<PositionField, Cell>> = {};
    const qty = legible(input.qty);
    const price = legible(input.price);
    const mv = legible(input.marketValue);
    if (qty) fields.qty = qty;
    if (price) fields.price = price;
    if (mv) fields.marketValue = mv;
    const transcription: B2PageTranscription = {
      source: {
        kind: "text",
        fileSha256: sha256Hex(new TextEncoder().encode(text)),
        extractedAt: at,
        model: "手动补录",
        promptVersion: "manual-1",
      },
      account: { brokerShown: null, accountShown: null, accountTypeShown: null, currencyShown: input.currency },
      summary: {},
      positions: [{ market: input.market, nameShown: input.name, nameLegible: true, currency: input.currency, fields }],
    };
    const view = this.#addPage(draftId, transcription, undefined, `已手动补录「${input.name}」`);
    if (input.code) {
      const row = [...view.rows].reverse().find((r) => r.name === input.name);
      if (row) {
        try {
          return this.confirmInstrumentByCode(draftId, row.lineNo, input.code);
        } catch {
          return view;
        }
      }
    }
    return view;
  }

  confirmInstrument(draftId: string, lineNo: number, key: string): DraftViewResult {
    const state = this.#requireDraft(draftId);
    const row = state.rows.find((r) => r.lineNo === lineNo);
    if (!row) throw new HostCommandError("notice", `草稿里没有第 ${lineNo} 行`);
    const found = row.instrument.candidates.find((c) => candidateKey(c) === key);
    if (!found) throw new HostCommandError("notice", "这个代码不在候选列表里，请重新选择");
    const instrument: InstrumentKey = {
      symbol: found.symbol,
      market: found.market,
      currency: found.currency,
      class: found.class,
      venue: found.venue,
      name: found.name,
    };
    guard(() => this.#workspace.confirmInstrument(draftId, lineNo, instrument, "user"));
    return this.view(draftId);
  }

  confirmInstrumentByCode(draftId: string, lineNo: number, code: string): DraftViewResult {
    const state = this.#requireDraft(draftId);
    const row = state.rows.find((r) => r.lineNo === lineNo);
    if (!row) throw new HostCommandError("notice", `草稿里没有第 ${lineNo} 行`);
    const hit = lookupSymbolCandidates({ code, market: row.market })[0];
    const currency = (hit?.currency ?? (row.currencyShown || "USD")).toUpperCase() as Currency;
    const instrument: InstrumentKey = hit
      ? { symbol: hit.symbol, market: hit.market, currency: hit.currency, class: hit.class, venue: hit.venue, name: hit.name }
      : {
          symbol: code.toUpperCase(),
          market: row.market,
          currency,
          class: row.market === "CRYPTO" ? "crypto" : "equity",
          venue: "",
          name: row.nameShown ?? code.toUpperCase(),
        };
    guard(() => this.#workspace.confirmInstrument(draftId, lineNo, instrument, "user"));
    return this.view(draftId);
  }

  confirmRow(draftId: string, lineNo: number, acceptChecks: readonly string[]): DraftViewResult {
    this.#requireDraft(draftId);
    guard(() => this.#workspace.confirmRow(draftId, lineNo, { acceptChecks: acceptChecks as CheckId[] }));
    return this.view(draftId);
  }

  acceptDraftChecks(draftId: string, checkIds: readonly string[]): DraftViewResult {
    this.#requireDraft(draftId);
    guard(() => this.#workspace.acceptDraftChecks(draftId, checkIds as CheckId[]));
    return this.view(draftId);
  }

  editCell(
    draftId: string,
    lineNo: number,
    field: EditableField,
    expectedOldValue: string | null,
    newValue: string,
  ): DraftViewResult {
    this.#requireDraft(draftId);
    const result = this.#workspace.applyTargetedPatch(
      { draftId, lineNo, field, expectedOldValue, proposedNewValue: newValue, reason: "用户手动修改" },
      "user",
    );
    if (!result.ok) throw new HostCommandError("notice", result.error.message);
    this.#notices.set(draftId, `已修改第 ${lineNo} 行的${FIELD_LABELS[field] ?? "内容"}，请重新确认这一行。`);
    return this.view(draftId);
  }

  previewCorrection(draftId: string, text: string): CorrectionPreview {
    const state = this.#requireDraft(draftId);
    const parsed = parseCorrectionSentence(text);
    if (!parsed) {
      return {
        kind: "question",
        message: "没看懂这句修正。可以这样说：「把腾讯控股数量改为 300 股」或「美团的现价改成 128.9」。",
      };
    }
    const correction = buildChatCorrection(state, parsed);
    if (correction.kind === "question") return { kind: "question", message: correction.message };
    const row = state.rows.find((r) => r.lineNo === correction.lineNo);
    const testOp = correction.ops.find(
      (op) => op.op === "test" && !op.path.endsWith("/lineNo") && !op.path.endsWith("/nameShown"),
    ) as { value: string | number | null } | undefined;
    const before = parsed.field === "nameShown" ? (row?.nameShown ?? "") : String(testOp?.value ?? "空");
    const previewId = randomUUID().replaceAll("-", "");
    this.#previews.set(previewId, { draftId, ops: correction.ops });
    if (this.#previews.size > 50) {
      const oldest = this.#previews.keys().next().value;
      if (oldest !== undefined) this.#previews.delete(oldest);
    }
    return {
      kind: "patch",
      previewId,
      lineNo: correction.lineNo,
      rowName: row?.nameShown ?? `第 ${correction.lineNo} 行`,
      fieldLabel: FIELD_LABELS[parsed.field] ?? "内容",
      before,
      after: parsed.newValue,
    };
  }

  applyCorrection(draftId: string, previewId: string): DraftViewResult {
    const preview = this.#previews.get(previewId);
    if (!preview || preview.draftId !== draftId) throw new HostCommandError("notice", "这条修正已过期，请重新输入");
    this.#previews.delete(previewId);
    const result = this.#workspace.applyJsonPatch(draftId, preview.ops, "chat", "对话修正");
    if (!result.ok) throw new HostCommandError("notice", result.error.message);
    this.#notices.set(draftId, "已按你的说明修正，请重新确认被修改的那一行。");
    return this.view(draftId);
  }

  discard(draftId: string): DraftViewResult {
    this.#requireDraft(draftId);
    guard(() => this.#workspace.discard(draftId));
    return this.view(draftId);
  }

  commit(draftId: string): CommitScreenshotResult {
    const state = this.#requireDraft(draftId);
    const now = this.#nowInstant();
    let asOf = state.pages.reduce<Instant | null>(
      (acc, p) => (acc === null || p.source.extractedAt > acc ? p.source.extractedAt : acc),
      null,
    );
    if (asOf === null || asOf > now) asOf = now;
    const asOfFinal = asOf;
    const result = guard(() =>
      commitScreenshotDraft(this.#workspace, draftId, { db: this.#db, asOf: asOfFinal, recordedAt: now }),
    );
    const accountLabel = this.#accountLabel(state.accountId);
    return {
      ledgerMode: this.mode,
      captureId: result.captureId,
      lineCount: result.lineCount,
      accountLabel,
      message: `已写入账本：「${accountLabel}」新增一份 ${result.lineCount} 行的持仓快照，旧快照全部保留。`,
    };
  }
}

export const EDITABLE_POSITION_FIELDS: readonly string[] = POSITION_FIELDS;
export const SCREEN_MARKET_VALUES: readonly ScreenMarket[] = SCREEN_MARKETS;
