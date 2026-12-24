import { randomUUID } from "node:crypto";
import { basename, dirname, join, sep } from "node:path";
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
  type DraftPage,
  type DraftState,
  type DraftView,
  type InstrumentKey,
  type JsonPatchOp,
  lookupSymbolCandidates,
  type PatchableField,
  POSITION_FIELDS,
  type PositionField,
  pageCurrency,
  parseScreenNumber,
  readScreenshotBlob,
  rowFindings,
  SCREEN_MARKETS,
  type ScreenMarket,
  ScreenshotDraftWorkspace,
  type SummaryField,
  sha256Hex,
  storeScreenshotBlob,
} from "@chaosland/screenshot";
import {
  assertSafeDataLayout,
  DataLayoutError,
  readStructuredFileInside,
  removeFileInside,
  screenshotsFolderName,
  writeStructuredFileInside,
} from "./data-layout.js";
import { buildDemoSamplePage, demoSamplePageBySha } from "./demo-screenshot.js";
import type { LedgerMode } from "./desktop-protocol.js";
import { CODE_COLUMN_LABEL, parseFreeformHoldingsText } from "./holdings-text-parser.js";
import { ImageFileError, readImageFileNoFollow } from "./image-file.js";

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

export type PageAnalysisSummaryItem = {
  readonly key: string;
  readonly label: string;
  readonly raw: string;
  readonly legible: boolean;
  readonly parsed: string | null;
  readonly currency: string | null;
};

export type PageCashSuggestion = {
  readonly amount: string;
  readonly raw: string;
  readonly currency: string;
  readonly label: string;
};

export type PageAnalysisView = {
  readonly status: "extracted" | "overview_only" | "text_only" | "failed" | "unavailable" | "manual";
  readonly statusLabel: string;
  readonly summaryText: string | null;
  readonly broker: string | null;
  readonly account: string | null;
  readonly accountCurrency: string | null;
  readonly summaryItems: readonly PageAnalysisSummaryItem[];
  readonly rowCount: number;
  readonly attentionCount: number;
  readonly overviewOnly: boolean;
  readonly cashSuggestion: PageCashSuggestion | null;
  readonly errorReason: string | null;
  readonly canRetry: boolean;
};

export type DraftRowView = {
  readonly lineNo: number;
  readonly name: string;
  readonly nameReview: boolean;
  readonly codeShown: string | null;
  readonly note: string | null;
  readonly needsAttention: boolean;
  readonly readyForQuickConfirm: boolean;
  readonly market: ScreenMarket;
  readonly marketLabel: string;
  readonly currency: string | null;
  /** The value a currency edit has to name as the old one (what is written, even when it is not supported). */
  readonly currencyText: string | null;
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

/** A real screenshot the user added that is kept (checked against its fingerprint) and still waits to be typed in. */
export type PendingImageView = {
  readonly imageId: string;
  readonly label: string;
  readonly fingerprintLabel: string;
  readonly rows: readonly { readonly name: string; readonly detail: string }[];
  readonly canFinish: boolean;
  readonly analysis: PageAnalysisView | null;
};

export type DraftViewResult = {
  readonly ledgerMode: LedgerMode;
  readonly draftId: string;
  /** Real manual account id in SQLite, or `null` when targeting a brand-new account that will only be created on commit. */
  readonly accountId: number | null;
  readonly accountLabel: string;
  /** Whether the target account does not exist yet and will be created atomically on commit. */
  readonly accountIsNew: boolean;
  /** Number of positions in the target account's latest ok snapshot (0 for new or empty accounts). */
  readonly existingHoldingsCount: number;
  /** True when an automatically synced account already uses this same name (risk of double-counting). */
  readonly sameNameAsSyncedAccount: boolean;
  /** Account named in the text the user sent, when it differs from the target account. Never applied by itself. */
  readonly suggestedAccountLabel: string | null;
  readonly status: "editing" | "confirmed" | "discarded";
  readonly statusLabel: string;
  readonly pages: readonly {
    readonly pageNo: number;
    readonly label: string;
    readonly unreadable: boolean;
    readonly kind: "screenshot" | "text";
    /** How many rows were read from this page. */
    readonly rowCount: number;
    /** Set when the page keeps the original picture (can be shown as a small preview). */
    readonly imageId: string | null;
    /** Structured AI analysis result for screenshot pages (summary text, account overview, cash hint, retry flag). */
    readonly analysis: PageAnalysisView | null;
  }[];
  readonly pendingImages: readonly PendingImageView[];
  /** Whether a picture reader is connected; when not, pictures are typed in by the user next to the preview. */
  readonly autoReadAvailable: boolean;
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

/** Validates the bytes of a screenshot: PNG / JPEG only, not empty, at most 20 MB. */
export function checkScreenshotBytes(bytes: Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_SCREENSHOT_FILE_BYTES) {
    throw new HostCommandError("notice", "截图文件为空或超过 20 MB");
  }
  if (!startsWith(bytes, PNG_MAGIC) && !startsWith(bytes, JPEG_MAGIC)) {
    throw new HostCommandError("notice", "这个文件不是有效的 PNG 或 JPG 图片");
  }
  return bytes;
}

function mediaTypeOf(bytes: Uint8Array): "image/png" | "image/jpeg" {
  return startsWith(bytes, PNG_MAGIC) ? "image/png" : "image/jpeg";
}

/**
 * Reads a file the user chose in the system file picker through one opened handle (no links anywhere on the way, no
 * hard-link aliases, same file from check to read). Only PNG / JPEG, at most 20 MB. See `image-file.ts`.
 */
export function readScreenshotFile(filePath: string): Uint8Array {
  try {
    return readImageFileNoFollow(filePath);
  } catch (error) {
    if (error instanceof ImageFileError) throw new HostCommandError("notice", error.message);
    throw new HostCommandError("notice", "截图无法读取，请重新选择");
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

/**
 * Optional picture reader (B2 transcription). Whatever it returns still goes through the same checks as every other
 * page (shape check, fingerprint must match the picture, every row validated and confirmed by the user).
 */
export type ScreenshotTranscriber = (input: {
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly mediaType: "image/png" | "image/jpeg";
  readonly at: Instant;
}) => Promise<B2PageTranscription>;

/**
 * How the current request may read a picture: with a ready transcriber (e.g. the locked local assistant), or not at
 * all, with the honest reason shown to the user.
 */
export type PictureReader =
  | { readonly kind: "ready"; readonly label: string; readonly transcribe: ScreenshotTranscriber }
  | { readonly kind: "unavailable"; readonly reason: string };

/** Optional reader for holdings the user typed or pasted; the built-in rules take over whenever it is not usable. */
export type TextReader = {
  readonly label: string;
  readonly transcribe: (input: {
    readonly text: string;
    readonly sha256: string;
    readonly at: Instant;
  }) => Promise<B2PageTranscription>;
};

/** The manual account a draft goes to: an existing one, or a name (an existing manual account of that name is used). */
export type DraftAccountInput = { readonly accountId?: number; readonly newAccountLabel?: string };

export type ScreenshotServiceOptions = {
  readonly mode: LedgerMode;
  readonly db: DatabaseSync;
  readonly repo: LedgerRepository;
  readonly screenshotsDir: string;
  /** The app's data folder (defaults to the folder that holds `screenshotsDir`). */
  readonly dataDir?: string;
  readonly now?: () => Date;
  /** Not configured by default: real pictures are then kept and typed in by the user next to the preview. */
  readonly transcriber?: ScreenshotTranscriber | null;
};

const SUMMARY_DISPLAY_ORDER: ReadonlyArray<readonly [SummaryField, string]> = [
  ["totalAssets", "总资产"],
  ["totalMarketValue", "证券市值"],
  ["cash", "现金"],
  ["withdrawableCash", "可用现金"],
  ["buyingPower", "购买力"],
  ["unrealizedPnl", "浮动盈亏"],
  ["todayPnl", "今日盈亏"],
];

const CASH_LABELS: Readonly<Record<string, string>> = {
  USD: "美元现金",
  HKD: "港币现金",
  CNY: "人民币现金",
  EUR: "欧元现金",
  JPY: "日元现金",
  GBP: "英镑现金",
  SGD: "新加坡元现金",
  CAD: "加元现金",
  AUD: "澳元现金",
};

function currencyFromCellRaw(raw: string | null): string | null {
  if (!raw) return null;
  const parsed = parseScreenNumber(raw);
  return parsed.kind === "value" && parsed.currency ? parsed.currency : null;
}

function buildSummaryItems(summary: Partial<Record<SummaryField, Cell>>): PageAnalysisSummaryItem[] {
  const out: PageAnalysisSummaryItem[] = [];
  for (const [key, label] of SUMMARY_DISPLAY_ORDER) {
    const cell = summary[key];
    if (!cell) continue;
    const raw = cell.raw ?? cell.parsed ?? "";
    if (!raw && cell.legible) continue;
    out.push({
      key,
      label,
      raw: raw || "（看不清）",
      legible: cell.legible,
      parsed: cell.parsed ?? null,
      currency: currencyFromCellRaw(cell.raw),
    });
  }
  return out;
}

function buildCashSuggestion(summary: Partial<Record<SummaryField, Cell>>, pageCcy: string | null): PageCashSuggestion | null {
  const cell = summary.cash?.legible && summary.cash.parsed ? summary.cash : summary.withdrawableCash;
  if (!cell?.legible || !cell.parsed) return null;
  const num = Number(cell.parsed);
  if (!Number.isFinite(num) || num <= 0) return null;
  const currency = (currencyFromCellRaw(cell.raw) ?? pageCcy ?? "USD").toUpperCase();
  const label = CASH_LABELS[currency] ?? `${currency} 现金`;
  return { amount: cell.parsed, raw: cell.raw ?? cell.parsed, currency, label };
}

function makeFallbackAnalysis(
  status: "text_only" | "failed" | "unavailable",
  errorReason: string | null,
  summaryText: string | null,
): PageAnalysisView {
  const statusLabel = status === "text_only" ? "仅返回文字说明" : status === "unavailable" ? "本机 AI 暂未就绪" : "未能自动识别";
  return {
    status,
    statusLabel,
    summaryText,
    broker: null,
    account: null,
    accountCurrency: null,
    summaryItems: [],
    rowCount: 0,
    attentionCount: 0,
    overviewOnly: false,
    cashSuggestion: null,
    errorReason,
    canRetry: status !== "unavailable",
  };
}

function buildPageAnalysis(page: DraftPage, attentionCount: number): PageAnalysisView | null {
  if (page.source.kind !== "screenshot") return null;
  const summaryItems = buildSummaryItems(page.summary);
  const resolvedCcy = pageCurrency(page);
  const accountCurrency = resolvedCcy ?? page.account.currencyShown ?? null;
  const isManual = page.source.model === MANUAL_FROM_IMAGE_MODEL;
  const overviewOnly = !isManual && !page.unreadable && page.positions.length === 0;
  const status: PageAnalysisView["status"] = isManual
    ? "manual"
    : page.unreadable
      ? "failed"
      : overviewOnly
        ? "overview_only"
        : "extracted";
  const statusLabel =
    status === "manual"
      ? "对照截图录入"
      : status === "failed"
        ? "画面看不清"
        : status === "overview_only"
          ? "仅识别到账户总览"
          : `已提取 ${page.positions.length} 条记录`;
  const summaryText =
    page.summaryText ?? (overviewOnly ? "已识别到截图里的账户汇总信息，但未看到个股持仓明细，建议继续上传持仓列表截图。" : null);
  return {
    status,
    statusLabel,
    summaryText,
    broker: page.account.brokerShown ?? null,
    account: page.account.accountShown ?? null,
    accountCurrency,
    summaryItems,
    rowCount: page.positions.length,
    attentionCount,
    overviewOnly,
    cashSuggestion: buildCashSuggestion(page.summary, resolvedCcy),
    errorReason: page.unreadable ? "整张截图文字模糊或无法辨认，建议更换更清晰的截图后重试。" : null,
    canRetry: Boolean(page.blobPath) && !isManual,
  };
}

type PendingImage = {
  readonly imageId: string;
  readonly sha256: string;
  readonly name: string;
  readonly rows: ManualRowInput[];
  analysis: PageAnalysisView | null;
};

const MAX_PENDING_IMAGES = 30;

/** Sentinel workspace accountId while a draft targets a brand-new manual account (created atomically on commit). */
const PENDING_NEW_ACCOUNT_ID = Number.MAX_SAFE_INTEGER;

export class ScreenshotHostService {
  readonly mode: LedgerMode;
  readonly #db: DatabaseSync;
  readonly #repo: LedgerRepository;
  readonly #workspace: ScreenshotDraftWorkspace;
  readonly #now: () => Date;
  readonly #previews = new Map<string, { draftId: string; ops: readonly JsonPatchOp[] }>();
  readonly #notices = new Map<string, string>();
  readonly #pendingImages = new Map<string, PendingImage[]>();
  readonly #suggestedAccounts = new Map<string, string>();
  readonly #pendingNewAccounts = new Map<string, string>();
  readonly #blobDir: string;
  readonly #screenshotsDir: string;
  readonly #dataDir: string;
  readonly #transcriber: ScreenshotTranscriber | null;

  constructor(options: ScreenshotServiceOptions) {
    this.mode = options.mode;
    this.#db = options.db;
    this.#repo = options.repo;
    this.#now = options.now ?? (() => new Date());
    this.#screenshotsDir = options.screenshotsDir;
    this.#dataDir = options.dataDir ?? dirname(options.screenshotsDir);
    this.#blobDir = join(options.screenshotsDir, BLOB_DIR_NAME);
    this.#transcriber = options.transcriber ?? null;
    this.#workspace = new ScreenshotDraftWorkspace({ now: this.#now, blobDir: this.#blobDir });
  }

  #pending(draftId: string): PendingImage[] {
    let list = this.#pendingImages.get(draftId);
    if (!list) {
      list = [];
      this.#pendingImages.set(draftId, list);
    }
    return list;
  }

  #nowInstant(): Instant {
    return instantFromDate(this.#now());
  }

  #accountLabel(draftId: string, accountId: number): string {
    const pending = this.#pendingNewAccounts.get(draftId);
    if (pending !== undefined && accountId === PENDING_NEW_ACCOUNT_ID) return pending;
    const row = this.#db.prepare("SELECT label FROM account WHERE id = ?").get(accountId) as { label: string } | undefined;
    return row?.label ?? `账户 ${accountId}`;
  }

  #existingHoldingsCount(accountId: number): number {
    if (accountId === PENDING_NEW_ACCOUNT_ID) return 0;
    const row = this.#db
      .prepare(
        "SELECT line_count FROM capture WHERE account_id = ? AND status = 'ok' ORDER BY as_of DESC, recorded_at DESC, id DESC LIMIT 1",
      )
      .get(accountId) as { line_count: number } | undefined;
    return row?.line_count ?? 0;
  }

  #sameNameAsSynced(label: string): boolean {
    const synced = this.#db
      .prepare("SELECT label FROM account WHERE source_kind != 'manual' AND id NOT IN (SELECT account_id FROM purge_grant)")
      .all() as { label: string }[];
    return synced.some((a) => sameAccountLabel(a.label, label));
  }

  #requireDraft(draftId: string): DraftState {
    const state = this.#workspace.getState(draftId);
    if (!state) throw new HostCommandError("notice", "找不到这份草稿，请重新开始导入");
    return state;
  }

  /**
   * Resolves the manual account target WITHOUT inserting into SQLite yet. An existing manual account (matching by
   * normalized label) is reused immediately; a brand-new manual account name is held in memory and created atomically
   * inside the commit transaction so discarded drafts never pollute the ledger with empty orphan accounts.
   */
  #resolveManualAccount(input: DraftAccountInput): { readonly accountId: number; readonly pendingLabel: string | null } {
    if (input.accountId !== undefined) {
      const row = this.#db.prepare("SELECT source_kind FROM account WHERE id = ?").get(input.accountId) as
        | { source_kind: string }
        | undefined;
      if (!row) throw new HostCommandError("notice", "找不到这个账户");
      if (row.source_kind !== "manual") throw new HostCommandError("notice", "自动同步的账户不能用截图补录");
      return { accountId: input.accountId, pendingLabel: null };
    }
    const label = input.newAccountLabel?.trim();
    if (!label) throw new HostCommandError("notice", "请选择手动账户或填写新账户名");
    const manual = this.#db
      .prepare(
        "SELECT id, label FROM account WHERE source_kind = 'manual' AND id NOT IN (SELECT account_id FROM purge_grant) ORDER BY id",
      )
      .all() as { id: number; label: string }[];
    const same = manual.find((a) => sameAccountLabel(a.label, label));
    if (same) return { accountId: same.id, pendingLabel: null };
    return { accountId: PENDING_NEW_ACCOUNT_ID, pendingLabel: label };
  }

  createDraft(input: DraftAccountInput): DraftViewResult {
    const resolved = this.#resolveManualAccount(input);
    const draft = guard(() => this.#workspace.createDraft({ accountId: resolved.accountId }));
    if (resolved.pendingLabel !== null) this.#pendingNewAccounts.set(draft.draftId, resolved.pendingLabel);
    return this.view(draft.draftId);
  }

  /** Points an open draft at another manual account (rows and confirmations stay). */
  setAccount(draftId: string, input: DraftAccountInput): DraftViewResult {
    if (this.#requireDraft(draftId).status !== "editing") throw new HostCommandError("notice", "草稿已入账或已放弃");
    const resolved = this.#resolveManualAccount(input);
    guard(() => this.#workspace.setAccount(draftId, resolved.accountId));
    if (resolved.pendingLabel !== null) this.#pendingNewAccounts.set(draftId, resolved.pendingLabel);
    else this.#pendingNewAccounts.delete(draftId);
    this.#suggestedAccounts.delete(draftId);
    this.#notices.set(draftId, `会录入到「${this.#accountLabel(draftId, resolved.accountId)}」。`);
    return this.view(draftId);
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
    const typedPages = new Set(state.pages.filter(isTypedPage).map((p) => p.pageNo));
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
      const codeShown = row.otherCols.find((c) => c.label === CODE_COLUMN_LABEL)?.cell.raw ?? null;
      const note = row.note ?? null;
      const nameReview = !row.nameLegible || !row.nameShown || row.nameShown.includes("?");
      const needsAttention = nameReview || cells.some((c) => c.needsReview) || findings.length > 0 || note !== null;
      const readyForQuickConfirm = status !== "confirmed" && ident.status === "confirmed" && findings.length === 0 && !nameReview;
      return {
        lineNo: row.lineNo,
        name: row.nameShown ?? "（名称看不清）",
        nameReview,
        codeShown,
        note,
        needsAttention,
        readyForQuickConfirm,
        market: row.market,
        marketLabel: MARKET_LABELS[row.market],
        currency: row.currency,
        currencyText: row.currency ?? row.currencyShown,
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
        sourcesLabel: row.sources.map((s) => (typedPages.has(s.pageNo) ? "文字" : `第 ${s.pageNo} 张`)).join("、"),
      };
    });
    const attentionByPage = new Map<number, number>();
    for (const row of v.rows) {
      const rowView = rows.find((r) => r.lineNo === row.lineNo);
      if (!rowView?.needsAttention) continue;
      for (const src of row.sources) {
        attentionByPage.set(src.pageNo, (attentionByPage.get(src.pageNo) ?? 0) + 1);
      }
    }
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
    const pending = state.status === "editing" ? (this.#pendingImages.get(state.draftId) ?? []) : [];
    const pendingBlockers = pending.map((img, i) =>
      img.rows.length === 0 ? `第 ${i + 1} 张截图还没录入，请录入或移除` : `第 ${i + 1} 张截图还没点「完成这张」`,
    );
    const commitBlockers = [...v.commitBlockers, ...pendingBlockers];
    const accountIsNew = state.accountId === PENDING_NEW_ACCOUNT_ID && this.#pendingNewAccounts.has(state.draftId);
    const accountLabel = this.#accountLabel(state.draftId, state.accountId);
    const existingHoldingsCount = accountIsNew ? 0 : this.#existingHoldingsCount(state.accountId);
    const sameNameAsSyncedAccount = this.#sameNameAsSynced(accountLabel);
    const suggested = state.status === "editing" ? (this.#suggestedAccounts.get(state.draftId) ?? null) : null;
    return {
      ledgerMode: this.mode,
      draftId: state.draftId,
      accountId: accountIsNew ? null : state.accountId,
      accountLabel,
      accountIsNew,
      existingHoldingsCount,
      sameNameAsSyncedAccount,
      suggestedAccountLabel: suggested !== null && !sameAccountLabel(suggested, accountLabel) ? suggested : null,
      status: state.status,
      statusLabel: state.status === "editing" ? "核对中" : state.status === "confirmed" ? "已写入账本" : "已放弃",
      pages: state.pages.map((p) => ({
        pageNo: p.pageNo,
        label:
          p.source.kind === "text"
            ? `第 ${p.pageNo} 页（${isTypedPage(p) ? "文字录入" : "手动补录"}）`
            : `第 ${p.pageNo} 张截图${p.unreadable ? "（看不清，请重传）" : ""}${p.source.model === MANUAL_FROM_IMAGE_MODEL ? "（对照截图录入）" : ""}${p.source.model !== MANUAL_FROM_IMAGE_MODEL && !p.unreadable && p.positions.length === 0 ? "（账户总览）" : ""}`,
        unreadable: p.unreadable,
        kind: p.source.kind === "text" ? "text" : "screenshot",
        rowCount: p.positions.length,
        imageId: p.blobPath ? imageIdOf(p.source.fileSha256) : null,
        analysis: buildPageAnalysis(p, attentionByPage.get(p.pageNo) ?? 0),
      })),
      pendingImages: pending.map((img, i) => ({
        imageId: img.imageId,
        label: `待确认第 ${i + 1} 张：${img.name}`,
        fingerprintLabel: `原图已保存 · ${img.sha256.slice(0, 12)}`,
        rows: img.rows.map((r) => ({
          name: r.name,
          detail: `数量 ${r.qty}${r.price ? ` · 现价 ${r.price}` : ""} · 市值 ${r.marketValue} ${r.currency}`,
        })),
        canFinish: img.rows.length > 0,
        analysis: img.analysis,
      })),
      autoReadAvailable: this.#transcriber !== null,
      rows,
      draftFindings,
      mergeNotices: state.mergeNotices.map((n) => n.message),
      commitBlockers,
      canCommit: commitBlockers.length === 0 && state.status === "editing",
      notice: noticeText,
      committedCaptureId: state.committedCaptureId,
    };
  }

  #addPage(draftId: string, transcription: B2PageTranscription, bytes: Uint8Array | undefined, message: string): DraftViewResult {
    this.#requireDraft(draftId);
    const before = new Set(this.#requireDraft(draftId).rows.map((r) => r.lineNo));
    const result = guard(() => this.#workspace.addPage(draftId, transcription, bytes));
    // Suggest offline symbol candidates from any code shown on the screenshot/text (never auto-confirms).
    for (const row of this.#requireDraft(draftId).rows) {
      if (before.has(row.lineNo) || row.instrument.status === "confirmed") continue;
      const written = row.otherCols.find((c) => c.label === CODE_COLUMN_LABEL)?.cell.raw ?? null;
      if (!written) continue;
      const hits = lookupSymbolCandidates({ code: written, market: row.market }).filter((c) => c.matchedBy === "code");
      const known = new Set(row.instrument.candidates.map(candidateKey));
      const fresh = hits.filter((c) => !known.has(candidateKey(c)));
      if (fresh.length > 0) guard(() => this.#workspace.suggestCandidates(draftId, row.lineNo, fresh));
    }
    const merged = result.merged.length > 0 ? `，合并了 ${result.merged.length} 行重复持仓` : "";
    this.#notices.set(draftId, `${message}${merged}。`);
    return this.view(draftId);
  }

  async #runPictureAnalysis(
    bytes: Uint8Array,
    sha: string,
    effective: Extract<PictureReader, { readonly kind: "ready" }>,
  ): Promise<
    | { readonly kind: "page"; readonly transcription: B2PageTranscription; readonly notice: string }
    | { readonly kind: "pending"; readonly analysis: PageAnalysisView; readonly notice: string }
  > {
    let transcription: B2PageTranscription | null = null;
    try {
      transcription = await effective.transcribe({ bytes, sha256: sha, mediaType: mediaTypeOf(bytes), at: this.#nowInstant() });
    } catch (error) {
      const analysisText = (error as { analysisText?: unknown } | null)?.analysisText;
      if (typeof analysisText === "string" && analysisText.trim().length > 0) {
        return {
          kind: "pending",
          analysis: makeFallbackAnalysis(
            "text_only",
            `${effective.label}给出了文字说明，但未能整理成持仓清单，可点击「重新用 AI 分析」重试。`,
            analysisText.trim(),
          ),
          notice: `${effective.label}给出了文字说明，未提取到结构化持仓，请查看下方分析卡片或点击「重新用 AI 分析」。`,
        };
      }
      // A plain refusal from the reader (e.g. it cannot read pictures, or ran out of time) is shown as it is.
      const userMessage = (error as { userMessage?: unknown } | null)?.userMessage;
      const reason = typeof userMessage === "string" && userMessage.length > 0 ? userMessage : `${effective.label}未能识别。`;
      return {
        kind: "pending",
        analysis: makeFallbackAnalysis("failed", reason, null),
        notice: `${reason}原图已保存，可点击「重新用 AI 分析」或展开补录。`,
      };
    }
    if (!transcription || transcription.source?.fileSha256 !== sha) {
      const reason = `${effective.label}识别结果对不上，已丢弃。`;
      return {
        kind: "pending",
        analysis: makeFallbackAnalysis("failed", reason, null),
        notice: `${reason}原图已保存，可点击「重新用 AI 分析」或展开补录。`,
      };
    }
    const anySummaryLegible = Object.values(transcription.summary ?? {}).some((c) => c?.legible === true);
    if (transcription.positions.length === 0 && !anySummaryLegible && transcription.summaryText) {
      return {
        kind: "pending",
        analysis: {
          status: "overview_only",
          statusLabel: "未发现持仓明细",
          summaryText: transcription.summaryText,
          broker: transcription.account.brokerShown ?? null,
          account: transcription.account.accountShown ?? null,
          accountCurrency: transcription.account.currencyShown ?? null,
          summaryItems: buildSummaryItems(transcription.summary ?? {}),
          rowCount: 0,
          attentionCount: 0,
          overviewOnly: true,
          cashSuggestion: null,
          errorReason: null,
          canRetry: true,
        },
        notice: `已由${effective.label}分析截图：未发现持仓明细，请查看下方分析结果或继续上传持仓列表截图。`,
      };
    }
    const notice =
      transcription.positions.length === 0
        ? `已由${effective.label}分析截图：未发现个股持仓明细，已提取账户总览，请查看分析结果并补充持仓列表截图`
        : `已由${effective.label}识别 ${transcription.positions.length} 条记录，请逐行核对`;
    return { kind: "page", transcription, notice };
  }

  /** Demo only: the built-in fictional sample pages go through the real blob store + validation chain. */
  addSamplePage(draftId: string, page: 1 | 2): DraftViewResult {
    if (this.mode !== "demo") throw new HostCommandError("notice", "示例截图仅限演示账本");
    const sample = buildDemoSamplePage(page, this.#nowInstant());
    return this.#addPage(draftId, sample.transcription, sample.bytes, `已载入示例截图第 ${page} 页`);
  }

  /** A picture chosen in the system file picker (read without following links). Kept for local tools and tests. */
  addFile(draftId: string, filePath: string, name?: string, reader?: PictureReader): Promise<DraftViewResult> {
    this.#requireDraft(draftId);
    const bytes = readScreenshotFile(filePath);
    return this.addImage(draftId, bytes, name ?? (filePath.split(sep).pop() || "截图"), reader);
  }

  /**
   * Adds one real screenshot. The picture is always kept in the fingerprint-checked picture store. Then:
   * - in the demo ledger only, a known fictional sample is read with its built-in transcription;
   * - with the local assistant ready (formal ledger), its transcription goes through the full check chain (shape
   *   check, the fingerprint must match this picture, every row is checked and must be confirmed by the user, and
   *   blocking problems can never be waived);
   * - overview-only screenshots (no positions, with summary figures or AI summary text) keep their AI analysis card
   *   instead of failing as unreadable;
   * - otherwise (no assistant, assistant not ready, or it failed) the picture waits with its AI analysis status and
   *   honest reason so the user can retry AI analysis or expand manual entry. A demo shortcut is never used instead.
   */
  async addImage(draftId: string, rawBytes: Uint8Array, name: string, reader?: PictureReader): Promise<DraftViewResult> {
    const state = this.#requireDraft(draftId);
    if (state.status !== "editing") throw new HostCommandError("notice", "草稿已入账或已放弃");
    const bytes = checkScreenshotBytes(rawBytes);
    const sha = sha256Hex(bytes);
    if (state.pages.some((p) => p.source.fileSha256 === sha) || this.#pending(draftId).some((p) => p.sha256 === sha)) {
      throw new HostCommandError("notice", "这张截图已经加过了");
    }
    const known = this.mode === "demo" ? demoSamplePageBySha(sha, this.#nowInstant()) : null;
    if (known) return this.#addPage(draftId, known.transcription, bytes, "已读取截图");
    const effective: PictureReader | null =
      reader ?? (this.#transcriber ? { kind: "ready", label: "自动识别", transcribe: this.#transcriber } : null);
    let fallbackNotice: string | null = null;
    let pendingAnalysis: PageAnalysisView | null = null;
    if (effective?.kind === "ready") {
      const outcome = await this.#runPictureAnalysis(bytes, sha, effective);
      if (outcome.kind === "page") {
        try {
          return this.#addPage(draftId, outcome.transcription, bytes, outcome.notice);
        } catch (error) {
          if (error instanceof HostCommandError && error.code === "notice" && /已经入账|找不到这份草稿/.test(error.message))
            throw error;
          const reason = `${effective.label}识别结果格式不对，已丢弃。`;
          fallbackNotice = `${reason}原图已保存，可点击「重新用 AI 分析」或展开补录。`;
          pendingAnalysis = makeFallbackAnalysis("failed", reason, outcome.transcription.summaryText ?? null);
        }
      } else {
        fallbackNotice = outcome.notice;
        pendingAnalysis = outcome.analysis;
      }
    } else if (effective?.kind === "unavailable") {
      fallbackNotice = `${effective.reason}原图已保存，可展开对照截图补录，或配置本机 AI 后重新分析。`;
      pendingAnalysis = makeFallbackAnalysis("unavailable", effective.reason, null);
    } else {
      fallbackNotice = "原图已保存。请对照截图逐行录入，录完点「完成这张」。";
      pendingAnalysis = makeFallbackAnalysis("unavailable", "当前还没有连接自动读图助手。", null);
    }
    const pending = this.#pending(draftId);
    if (pending.length >= MAX_PENDING_IMAGES) throw new HostCommandError("notice", "待录入截图太多，请先完成已有的");
    guard(() => storeScreenshotBlob(this.#blobDir, bytes, sha));
    const cleanName = name.replace(/[^\p{L}\p{N} ._()（）-]/gu, "").slice(0, 60) || "截图";
    pending.push({ imageId: imageIdOf(sha), sha256: sha, name: cleanName, rows: [], analysis: pendingAnalysis });
    this.#notices.set(draftId, fallbackNotice);
    return this.view(draftId);
  }

  /** Re-runs local AI analysis on an already uploaded screenshot (either pending or already added as a page). */
  async reanalyzeImage(draftId: string, imageId: string, reader?: PictureReader): Promise<DraftViewResult> {
    const state = this.#requireDraft(draftId);
    if (state.status !== "editing") throw new HostCommandError("notice", "草稿已入账或已放弃");
    const pending = this.#pending(draftId);
    const pendingIndex = pending.findIndex((p) => p.imageId === imageId);
    const page =
      pendingIndex === -1 ? state.pages.find((p) => p.blobPath && imageIdOf(p.source.fileSha256) === imageId) : undefined;
    const sha = pendingIndex !== -1 ? pending[pendingIndex]?.sha256 : page?.source.fileSha256;
    if (!sha) throw new HostCommandError("notice", "找不到这张截图");
    const bytes = guard(() => readScreenshotBlob(this.#blobDir, sha));
    const effective: PictureReader | null =
      reader ?? (this.#transcriber ? { kind: "ready", label: "自动识别", transcribe: this.#transcriber } : null);
    if (!effective || effective.kind === "unavailable") {
      const reason = effective?.kind === "unavailable" ? effective.reason : "当前还没有可用的本机 AI 助手。";
      if (pendingIndex !== -1 && pending[pendingIndex]) {
        pending[pendingIndex].analysis = makeFallbackAnalysis("unavailable", reason, null);
      }
      this.#notices.set(draftId, `${reason}无法重新分析。`);
      return this.view(draftId);
    }
    const outcome = await this.#runPictureAnalysis(bytes, sha, effective);
    if (outcome.kind === "page") {
      if (pendingIndex !== -1) pending.splice(pendingIndex, 1);
      if (page) guard(() => this.#workspace.removePage(draftId, page.pageNo));
      try {
        return this.#addPage(draftId, outcome.transcription, bytes, outcome.notice);
      } catch (error) {
        if (error instanceof HostCommandError && error.code === "notice" && /已经入账|找不到这份草稿/.test(error.message))
          throw error;
        const reason = `${effective.label}识别结果格式不对，已丢弃。`;
        this.#notices.set(draftId, `${reason}请稍后重试。`);
        return this.view(draftId);
      }
    }
    if (pendingIndex !== -1 && pending[pendingIndex]) {
      pending[pendingIndex].analysis = outcome.analysis;
    }
    this.#notices.set(draftId, outcome.notice);
    return this.view(draftId);
  }

  /**
   * Adds holdings the user typed or pasted. With a ready reader (formal ledger, local assistant) its transcription is
   * used after the same checks as for a picture; when it fails or does not fit, and in the demo ledger, the built-in
   * rules read the text. Nothing is added when no holding is found, and an account named in the text is only suggested.
   */
  async addText(draftId: string, rawText: string, reader?: TextReader): Promise<DraftViewResult> {
    const state = this.#requireDraft(draftId);
    if (state.status !== "editing") throw new HostCommandError("notice", "草稿已入账或已放弃");
    const sha = sha256Hex(Buffer.from(rawText, "utf8"));
    if (state.pages.some((p) => p.source.fileSha256 === sha)) throw new HostCommandError("notice", "这段文字已经加过了");
    const at = this.#nowInstant();
    const byRules = parseFreeformHoldingsText(rawText, at);
    if (byRules.accountHints.length > 1) {
      throw new HostCommandError(
        "notice",
        `这段文字里有好几个账户（${byRules.accountHints.slice(0, 5).join("、")}），一次只能录入一个账户，请分开发送。`,
      );
    }
    let fallbackNotice = "";
    if (reader && this.mode === "live") {
      let read: B2PageTranscription | null = null;
      try {
        read = await reader.transcribe({ text: rawText, sha256: sha, at });
      } catch {
        // Any failure (not ready, out of time, unusable reply): the built-in rules read the text instead.
      }
      if (
        read?.source?.fileSha256 === sha &&
        read.source.kind === "text" &&
        read.positions.length > 0 &&
        read.positions.length >= byRules.transcription.positions.length
      ) {
        const unreadNote =
          byRules.unreadParts > 0 && read.positions.length === byRules.transcription.positions.length
            ? ` 另有 ${byRules.unreadParts} 处内容没读出来，请核对是否遗漏。`
            : "";
        const message = `已由${reader.label}识别 ${read.positions.length} 行，请逐行核对。${unreadNote}`;
        try {
          return this.#addTextPage(
            draftId,
            read,
            read.account.brokerShown ?? read.account.accountShown ?? byRules.accountHint,
            message,
          );
        } catch (error) {
          if (error instanceof HostCommandError && /已经入账|找不到这份草稿|加过了/.test(error.message)) throw error;
        }
      }
      fallbackNotice =
        read && read.positions.length < byRules.transcription.positions.length
          ? `${reader.label}漏掉了部分持仓，已改按文字直接整理。`
          : `${reader.label}这次没能识别，已改按文字直接整理。`;
    }
    const count = byRules.transcription.positions.length;
    if (count === 0) {
      throw new HostCommandError(
        "notice",
        "没有从这段文字里找到持仓。可以这样写：「贵州茅台 200 股，现价 1500」，或直接粘贴表格。",
      );
    }
    const notes = [
      `${fallbackNotice}已从文字里读出 ${count} 行，请逐行核对`,
      ...(byRules.assumedMarketValues > 0 ? [`有 ${byRules.assumedMarketValues} 个没写明的金额按市值填入`] : []),
      ...(byRules.unreadParts > 0 ? [`有 ${byRules.unreadParts} 处带数字的内容没看懂，没有录入`] : []),
    ];
    return this.#addTextPage(draftId, byRules.transcription, byRules.accountHint, notes.join("；"));
  }

  /** The account named in the text stays out of the page itself, so text and pictures can share one draft. */
  #addTextPage(draftId: string, read: B2PageTranscription, accountHint: string | null, message: string): DraftViewResult {
    const before = new Set(this.#requireDraft(draftId).rows.map((r) => r.lineNo));
    const added = this.#addPage(
      draftId,
      { ...read, account: { ...read.account, brokerShown: null, accountShown: null } },
      undefined,
      message,
    );
    for (const row of this.#requireDraft(draftId).rows) {
      if (before.has(row.lineNo) || row.instrument.status === "confirmed") continue;
      const written = row.otherCols.find((c) => c.label === CODE_COLUMN_LABEL)?.cell.raw ?? row.nameShown;
      if (!written) continue;
      const hits = lookupSymbolCandidates({ code: written, market: row.market }).filter((c) => c.matchedBy === "code");
      const known = new Set(row.instrument.candidates.map(candidateKey));
      const fresh = hits.filter((c) => !known.has(candidateKey(c)));
      if (fresh.length > 0) guard(() => this.#workspace.suggestCandidates(draftId, row.lineNo, fresh));
    }
    const hint = accountHint?.trim().slice(0, 40);
    if (hint) this.#suggestedAccounts.set(draftId, hint);
    this.#notices.set(draftId, added.notice ?? "");
    return this.view(draftId);
  }

  /** The original picture of a pending image or of a page, for the small preview next to the rows. */
  imagePreview(draftId: string, imageId: string): { readonly imageId: string; readonly dataUrl: string } {
    const state = this.#requireDraft(draftId);
    const pending = this.#pending(draftId).find((p) => p.imageId === imageId);
    const page = state.pages.find((p) => p.blobPath && imageIdOf(p.source.fileSha256) === imageId);
    const sha = pending?.sha256 ?? page?.source.fileSha256;
    if (!sha) throw new HostCommandError("notice", "找不到这张截图");
    const bytes = guard(() => readScreenshotBlob(this.#blobDir, sha));
    return { imageId, dataUrl: `data:${mediaTypeOf(bytes)};base64,${Buffer.from(bytes).toString("base64")}` };
  }

  removeImage(draftId: string, imageId: string): DraftViewResult {
    this.#requireDraft(draftId);
    const pending = this.#pending(draftId);
    const idx = pending.findIndex((p) => p.imageId === imageId);
    if (idx < 0) throw new HostCommandError("notice", "找不到这张待录入的截图");
    pending.splice(idx, 1);
    this.#notices.set(draftId, "已移除这张截图");
    return this.view(draftId);
  }

  /** Turns a pending picture plus the rows the user typed next to it into one checked screenshot page. */
  finishImage(draftId: string, imageId: string): DraftViewResult {
    this.#requireDraft(draftId);
    const pending = this.#pending(draftId);
    const img = pending.find((p) => p.imageId === imageId);
    if (!img) throw new HostCommandError("notice", "找不到这张待录入的截图");
    if (img.rows.length === 0) throw new HostCommandError("notice", "请先录入至少一行");
    const bytes = guard(() => readScreenshotBlob(this.#blobDir, img.sha256));
    const at = this.#nowInstant();
    const currencies = new Set(img.rows.map((r) => r.currency));
    const transcription: B2PageTranscription = {
      source: {
        kind: "screenshot",
        fileSha256: img.sha256,
        extractedAt: at,
        model: MANUAL_FROM_IMAGE_MODEL,
        promptVersion: "manual-image-1",
      },
      account: {
        brokerShown: null,
        accountShown: null,
        accountTypeShown: null,
        currencyShown: currencies.size === 1 ? (img.rows[0]?.currency ?? null) : null,
      },
      summary: {},
      positions: img.rows.map((r) => ({
        market: r.market,
        nameShown: r.name,
        nameLegible: true,
        currency: r.currency,
        fields: manualFields(r),
      })),
    };
    const before = new Set(this.#requireDraft(draftId).rows.map((r) => r.lineNo));
    let view = this.#addPage(draftId, transcription, bytes, `「${img.name}」已录入 ${img.rows.length} 行`);
    pending.splice(pending.indexOf(img), 1);
    for (const r of img.rows) {
      if (!r.code) continue;
      const row = view.rows.find((x) => !before.has(x.lineNo) && x.name === r.name && !x.confirmedSymbol);
      if (!row) continue;
      try {
        view = this.confirmInstrumentByCode(draftId, row.lineNo, r.code);
      } catch {
        // The code stays to be confirmed by hand.
      }
    }
    return view;
  }

  addManualRow(draftId: string, input: ManualRowInput, imageId?: string | null): DraftViewResult {
    this.#requireDraft(draftId);
    if (imageId) {
      const img = this.#pending(draftId).find((p) => p.imageId === imageId);
      if (!img) throw new HostCommandError("notice", "找不到这张待录入的截图");
      if (img.rows.length >= 200) throw new HostCommandError("notice", "一张截图最多录入 200 行");
      img.rows.push(input);
      this.#notices.set(draftId, `已录入「${input.name}」，录完点「完成这张」。`);
      return this.view(draftId);
    }
    const at = this.#nowInstant();
    const text = JSON.stringify({ ...input, at, nonce: randomUUID() });
    const fields = manualFields(input);
    const transcription: B2PageTranscription = {
      source: {
        kind: "text",
        fileSha256: sha256Hex(new TextEncoder().encode(text)),
        extractedAt: at,
        model: MANUAL_ROW_MODEL,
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
    const upperCode = code.trim().toUpperCase();
    const hit = lookupSymbolCandidates({ code: upperCode, market: row.market })[0];
    const isCash = !hit && upperCode in CASH_LABELS;
    const currency = (isCash ? upperCode : (hit?.currency ?? (row.currencyShown || "USD"))).toUpperCase() as Currency;
    const instrument: InstrumentKey = hit
      ? { symbol: hit.symbol, market: hit.market, currency: hit.currency, class: hit.class, venue: hit.venue, name: hit.name }
      : {
          symbol: upperCode,
          market: row.market,
          currency,
          class: isCash ? "cash" : row.market === "CRYPTO" ? "crypto" : "equity",
          venue: "",
          name: row.nameShown ?? (isCash ? (CASH_LABELS[upperCode] ?? `${upperCode} 现金`) : upperCode),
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
    this.#pendingImages.delete(draftId);
    this.#suggestedAccounts.delete(draftId);
    const result = this.view(draftId);
    this.#pendingNewAccounts.delete(draftId);
    return result;
  }

  commit(draftId: string): CommitScreenshotResult {
    const state = this.#requireDraft(draftId);
    if ((this.#pendingImages.get(draftId) ?? []).length > 0) {
      throw new HostCommandError("notice", "还有截图没有完成对照录入，请先完成或移除后再写入账本");
    }
    const pendingLabel = state.accountId === PENDING_NEW_ACCOUNT_ID ? (this.#pendingNewAccounts.get(draftId) ?? null) : null;
    let priorCount = 0;
    if (pendingLabel === null) {
      priorCount = this.#existingHoldingsCount(state.accountId);
    } else {
      const existingManual = (
        this.#db
          .prepare(
            "SELECT id, label FROM account WHERE source_kind = 'manual' AND id NOT IN (SELECT account_id FROM purge_grant) ORDER BY id",
          )
          .all() as { id: number; label: string }[]
      ).find((a) => sameAccountLabel(a.label, pendingLabel));
      if (existingManual) priorCount = this.#existingHoldingsCount(existingManual.id);
    }
    const now = this.#nowInstant();
    let asOf = state.pages.reduce<Instant | null>(
      (acc, p) => (acc === null || p.source.extractedAt > acc ? p.source.extractedAt : acc),
      null,
    );
    if (asOf === null || asOf > now) asOf = now;
    const asOfFinal = asOf;
    // Link the kept original pictures (by fingerprint) to the snapshot. The link is written and flushed to disk
    // BEFORE the ledger write (keyed by the draft, which the snapshot records), so "written to the ledger" always
    // means "pictures linked" (P1-3): if the link cannot be saved nothing is written; if the ledger write then fails
    // the link is removed again.
    const images = state.pages
      .filter((p) => p.blobPath)
      .map((p) => ({ pageNo: p.pageNo, sha256: p.source.fileSha256, blobPath: p.blobPath }));
    const evidencePath = images.length > 0 ? this.#draftEvidencePath(draftId) : null;
    if (evidencePath !== null) {
      try {
        writeStructuredFileInside(this.#screenshotsDir, evidencePath, {
          draftId,
          accountId: pendingLabel === null ? state.accountId : null,
          accountLabel: pendingLabel ?? this.#accountLabel(draftId, state.accountId),
          recordedAt: now,
          images,
        });
      } catch {
        throw new HostCommandError("notice", EVIDENCE_UNSAVED_MESSAGE);
      }
    }
    let result: ReturnType<typeof commitScreenshotDraft>;
    try {
      result = guard(() =>
        commitScreenshotDraft(this.#workspace, draftId, {
          db: this.#db,
          asOf: asOfFinal,
          recordedAt: now,
          ...(pendingLabel !== null ? { createManualAccount: { label: pendingLabel, institution: pendingLabel } } : {}),
        }),
      );
    } catch (error) {
      if (evidencePath !== null && !this.#draftCommitted(draftId)) {
        try {
          removeFileInside(this.#screenshotsDir, evidencePath);
        } catch {
          // An unlinked evidence file without a snapshot is never shown (it is found only through a snapshot).
        }
      }
      throw error;
    }
    this.#pendingNewAccounts.delete(draftId);
    this.#suggestedAccounts.delete(draftId);
    const accountLabel = this.#accountLabel(draftId, result.accountId);
    const linked = images.length > 0 ? `已关联 ${images.length} 张截图原图。` : "";
    const detail =
      priorCount > 0
        ? `已替换为本次 ${result.lineCount} 行持仓（原有 ${priorCount} 行历史快照已完整保留）。`
        : `新增一份 ${result.lineCount} 行的持仓快照，旧快照全部保留。`;
    return {
      ledgerMode: this.mode,
      captureId: result.captureId,
      lineCount: result.lineCount,
      accountLabel,
      message: `已写入账本：「${accountLabel}」${detail}${linked}`,
    };
  }

  /**
   * The evidence folder of this ledger, after checking the isolation of both ledgers' folders and that the folder
   * chain (data folder → screenshot folder → evidence) is made of plain folders of this ledger only.
   */
  #evidenceDir(): string {
    if (basename(this.#screenshotsDir) !== screenshotsFolderName(this.mode) || dirname(this.#screenshotsDir) !== this.#dataDir) {
      throw new DataLayoutError("截图文件夹和账本模式对不上，为保护账本已停止");
    }
    assertSafeDataLayout(this.#dataDir);
    return join(this.#screenshotsDir, "evidence");
  }

  #draftEvidencePath(draftId: string): string {
    if (!SAFE_DRAFT_ID.test(draftId)) throw new DataLayoutError("草稿编号不正确");
    return join(this.#evidenceDir(), `draft-${draftId}.json`);
  }

  /** Older layout: evidence written after the ledger write, keyed by the snapshot number. */
  #legacyEvidencePath(captureId: number): string {
    if (!Number.isSafeInteger(captureId) || captureId < 1) throw new DataLayoutError("快照编号不正确");
    return join(this.#evidenceDir(), `capture-${captureId}.json`);
  }

  #draftCommitted(draftId: string): boolean {
    try {
      return this.#db.prepare("SELECT 1 AS one FROM capture WHERE draft_id = ?").get(draftId) !== undefined;
    } catch {
      // Unknown: keep the evidence rather than risk a snapshot without its pictures.
      return true;
    }
  }

  /** Fingerprints of the original pictures linked to a committed snapshot (empty when none). */
  evidenceFor(captureId: number): readonly string[] {
    try {
      if (!Number.isSafeInteger(captureId) || captureId < 1) return [];
      const row = this.#db.prepare("SELECT draft_id FROM capture WHERE id = ?").get(captureId) as
        | { draft_id: string | null }
        | undefined;
      const draftId = row?.draft_id;
      if (typeof draftId === "string" && SAFE_DRAFT_ID.test(draftId)) {
        const linked = readScreenshotEvidence(this.#screenshotsDir, this.#draftEvidencePath(draftId), draftId);
        if (linked.length > 0) return linked;
      }
      return readScreenshotEvidence(this.#screenshotsDir, this.#legacyEvidencePath(captureId), null);
    } catch {
      return [];
    }
  }
}

/** Account names match when only whitespace or letter case differ (matches commit.ts). */
function sameAccountLabel(a: string, b: string): boolean {
  const norm = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
  return norm(a) === norm(b);
}

/** A page read from the user's own words (as opposed to a row typed into the form). */
function isTypedPage(page: { readonly source: { readonly kind: string; readonly model: string } }): boolean {
  return page.source.kind === "text" && page.source.model !== MANUAL_ROW_MODEL;
}

const MANUAL_ROW_MODEL = "手动补录";

const SAFE_DRAFT_ID = /^[A-Za-z0-9_]{1,64}$/;

export const EVIDENCE_UNSAVED_MESSAGE =
  "截图原图的关联记录无法保存到本机，已停止写入账本，账本没有任何改动。请确认数据文件夹可以正常写入后再试。";

export const MANUAL_FROM_IMAGE_MODEL = "对照截图手动录入";

export function imageIdOf(sha256: string): string {
  return `i${sha256.slice(0, 32)}`;
}

function manualFields(input: ManualRowInput): Partial<Record<PositionField, Cell>> {
  const legible = (raw: string | null): Cell | undefined =>
    raw === null || raw.length === 0 ? undefined : { raw, parsed: null, decimals: null, source: "user", legible: true };
  const fields: Partial<Record<PositionField, Cell>> = {};
  const qty = legible(input.qty);
  const price = legible(input.price);
  const mv = legible(input.marketValue);
  if (qty) fields.qty = qty;
  if (price) fields.price = price;
  if (mv) fields.marketValue = mv;
  return fields;
}

function readScreenshotEvidence(root: string, path: string, draftId: string | null): readonly string[] {
  const parsed = readStructuredFileInside<{ draftId?: unknown; images?: { sha256?: unknown }[] } | null>(
    root,
    path,
    null,
    (v): v is { draftId?: unknown; images?: { sha256?: unknown }[] } | null =>
      v === null || (typeof v === "object" && !Array.isArray(v)),
  );
  if (parsed && draftId !== null && parsed.draftId !== draftId) return [];
  return (parsed?.images ?? []).map((i) => i.sha256).filter((x): x is string => typeof x === "string");
}

export const EDITABLE_POSITION_FIELDS: readonly string[] = POSITION_FIELDS;
export const SCREEN_MARKET_VALUES: readonly ScreenMarket[] = SCREEN_MARKETS;
