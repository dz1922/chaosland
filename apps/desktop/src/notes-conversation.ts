import type { DatabaseSync } from "node:sqlite";
import { diffLines, summarizeDiff, type ThesisStatus } from "@chaosland/cognition";
import { type Currency, compareDecimal, type Decimal, type Instant, parseDecimal, parseInstant } from "@chaosland/kernel";
import { diffHoldings, type HoldingSummary, holdingsAt, resolveHiddenAccountsAt, type ViewPolicy } from "@chaosland/ledger";
import type { ThesisConversationDraftPatch, ThesisConversationHistoryEntry, ThesisConversationOutput } from "./ai-bridge.js";
import type { LedgerMode } from "./desktop-protocol.js";
import { collectCaptureDates, localDateTimeToInstant } from "./portfolio-view.js";

// Pure read-only holding-change detection and thesis conversation drafting helpers.
// Never writes to SQLite or disk; nothing is persisted until the user explicitly confirms.

export type HoldingChangeKind = "new_holding" | "unrecorded" | "increased" | "decreased" | "closed";

export type HoldingChangePrompt = {
  readonly instrument: string;
  readonly displayName: string;
  readonly kind: HoldingChangeKind;
  readonly kindLabel: string;
  readonly hasNote: boolean;
  readonly summary: string;
  readonly openingQuestion: string;
  readonly marketValueUsd: number | null;
  readonly changePercent: number | null;
  readonly latestDate: string;
  readonly prevDate: string | null;
};

export type HoldingChangesResult = {
  readonly ledgerMode: LedgerMode;
  readonly changes: readonly HoldingChangePrompt[];
};

export type ThesisDraftValues = {
  readonly instrument: string;
  readonly status: ThesisStatus;
  readonly reviewBy: string | null;
  readonly falsifiers: readonly string[];
  readonly buyThesis: string;
  readonly assumptions: string;
  readonly sellCriteria: string;
};

export type NoteDiffLineShape = {
  readonly op: "equal" | "add" | "remove";
  readonly text: string;
  readonly oldLine: number | null;
  readonly newLine: number | null;
};

export type NoteConverseResult = {
  readonly ledgerMode: LedgerMode;
  readonly instrument: string;
  readonly displayName: string;
  readonly mode: "create" | "update";
  readonly baseRevision: number;
  readonly reply: string;
  readonly sourceLabel: string;
  readonly isDemo: boolean;
  readonly draft: ThesisDraftValues | null;
  readonly draftSummary: string | null;
  readonly previewLines: readonly NoteDiffLineShape[];
  readonly added: number;
  readonly removed: number;
  readonly hasChanges: boolean;
};

export type ActiveNoteSnapshot = {
  readonly revision: number;
  readonly recordedAt: string;
  readonly status: ThesisStatus | null;
};

const ZERO = parseDecimal("0").ok ? ("0" as Decimal) : ("0" as Decimal);
const USD = "USD" as Currency;
const MAX_CHANGE_PROMPTS = 8;
const QUANTITY_CHANGE_THRESHOLD = 0.2;

const CASH_LIKE_SYMBOLS = new Set([
  "CASH",
  "USD",
  "HKD",
  "CNY",
  "RMB",
  "EUR",
  "JPY",
  "GBP",
  "SGD",
  "AUD",
  "CAD",
  "CHF",
  "USDT",
  "USDC",
  "DAI",
  "FDUSD",
  "TUSD",
]);

const CASH_FUND_NAME_RE = /现金|货币基金|货币市场|余额宝|现金宝|零钱通|活期|money\s*market|cash\s*fund/i;

function isCashLikeHolding(holding: HoldingSummary): boolean {
  if (holding.instrumentClass === "cash") return true;
  const symbol = (holding.symbol ?? "").trim().toUpperCase();
  if (!symbol) return true;
  if (
    CASH_LIKE_SYMBOLS.has(symbol) &&
    (holding.instrumentClass === "fund" || holding.instrumentClass === "other" || holding.instrumentClass === null)
  ) {
    return true;
  }
  const name = holding.name ?? "";
  if (
    CASH_FUND_NAME_RE.test(name) &&
    (holding.instrumentClass === "fund" || holding.instrumentClass === "etf" || holding.instrumentClass === "other")
  ) {
    return true;
  }
  return false;
}

function mustInstant(value: string): Instant {
  const parsed = parseInstant(value);
  if (!parsed.ok) throw new Error(`invalid instant: ${value}`);
  return parsed.value;
}

function buildReadOnlyPolicy(db: DatabaseSync, timeZone: string, cutoff: Instant): ViewPolicy {
  return {
    staleRule: "market-calendar",
    manualMaxAgeDays: 7,
    captureMaxAgeHours: 36,
    hidden: resolveHiddenAccountsAt(db, cutoff),
    display: USD,
    dayTz: timeZone,
  };
}

function cutoffForLocalDate(db: DatabaseSync, date: string, timeZone: string): Instant {
  const endOfDay = localDateTimeToInstant(date, "23:59", timeZone, 59, 999);
  const startOfDay = localDateTimeToInstant(date, "00:00", timeZone, 0, 0);
  let latestMs = Date.parse(endOfDay);
  try {
    const slotRow = db.prepare("SELECT MAX(as_of) AS ts FROM capture WHERE slot = ?").get(date) as
      | { ts: string | null }
      | undefined;
    if (slotRow?.ts) {
      const ms = Date.parse(slotRow.ts);
      if (!Number.isNaN(ms) && ms > latestMs && ms <= Date.parse(endOfDay)) latestMs = ms;
    }
    const dayRow = db.prepare("SELECT MAX(as_of) AS ts FROM capture WHERE as_of >= ? AND as_of <= ?").get(startOfDay, endOfDay) as
      | { ts: string | null }
      | undefined;
    if (dayRow?.ts) {
      const ms = Date.parse(dayRow.ts);
      if (!Number.isNaN(ms) && ms > latestMs) latestMs = ms;
    }
  } catch {
    // Fallback to local end-of-day cutoff.
  }
  return mustInstant(new Date(latestMs).toISOString());
}

type AggregatedHolding = {
  readonly instrument: string;
  readonly displayName: string;
  readonly qty: number;
  readonly marketValueUsd: number | null;
  readonly latestCaptureAt: string | null;
  readonly instrumentIds: number[];
};

function aggregateHoldings(holdings: readonly HoldingSummary[]): Map<string, AggregatedHolding> {
  const map = new Map<
    string,
    {
      instrument: string;
      name: string | null;
      qty: number;
      usd: number;
      hasUsd: boolean;
      latestCaptureAt: string | null;
      instrumentIds: Set<number>;
    }
  >();
  for (const h of holdings) {
    if (isCashLikeHolding(h)) continue;
    const symbol = (h.symbol ?? "").trim().toUpperCase();
    if (!symbol) continue;
    if (compareDecimal(h.qty, ZERO) <= 0) continue;
    const qtyNum = Number(h.qty);
    if (!Number.isFinite(qtyNum) || qtyNum <= 0) continue;
    const usdNum = h.usd !== null ? Number(h.usd) : null;
    let latestCaptureAt: string | null = null;
    for (const line of h.lines) {
      let ts = line.captureAsOf;
      if (line.captureRecordedAt > ts) ts = line.captureRecordedAt;
      if (latestCaptureAt === null || ts > latestCaptureAt) latestCaptureAt = ts;
    }
    const cur = map.get(symbol);
    if (!cur) {
      map.set(symbol, {
        instrument: symbol,
        name: h.name,
        qty: qtyNum,
        usd: usdNum !== null && Number.isFinite(usdNum) ? usdNum : 0,
        hasUsd: usdNum !== null && Number.isFinite(usdNum),
        latestCaptureAt,
        instrumentIds: new Set(h.instrumentId !== null ? [h.instrumentId] : []),
      });
    } else {
      cur.qty += qtyNum;
      if (usdNum !== null && Number.isFinite(usdNum)) {
        cur.usd += usdNum;
        cur.hasUsd = true;
      }
      if (!cur.name && h.name) cur.name = h.name;
      if (latestCaptureAt && (!cur.latestCaptureAt || latestCaptureAt > cur.latestCaptureAt)) {
        cur.latestCaptureAt = latestCaptureAt;
      }
      if (h.instrumentId !== null) cur.instrumentIds.add(h.instrumentId);
    }
  }
  const out = new Map<string, AggregatedHolding>();
  for (const [symbol, v] of map) {
    out.set(symbol, {
      instrument: symbol,
      displayName: v.name && v.name.toUpperCase() !== symbol ? `${v.name}（${symbol}）` : symbol,
      qty: v.qty,
      marketValueUsd: v.hasUsd ? v.usd : null,
      latestCaptureAt: v.latestCaptureAt,
      instrumentIds: [...v.instrumentIds],
    });
  }
  return out;
}

const CHANGE_KIND_PRIORITY: Readonly<Record<HoldingChangeKind, number>> = {
  new_holding: 0,
  increased: 1,
  decreased: 2,
  closed: 3,
  unrecorded: 4,
};

const CHANGE_KIND_LABELS: Readonly<Record<HoldingChangeKind, string>> = {
  new_holding: "新买入",
  unrecorded: "待记录",
  increased: "明显加仓",
  decreased: "明显减仓",
  closed: "已清仓",
};

/**
 * Pure read-only detector: finds held instruments without an active thesis, and instruments whose quantity moved
 * significantly (>= 20% or exited) since the previous snapshot without a newer thesis update.
 */
export function detectHoldingChanges(options: {
  readonly mode: LedgerMode;
  readonly db: DatabaseSync;
  readonly timeZone: string;
  readonly activeNotes: ReadonlyMap<string, ActiveNoteSnapshot>;
}): HoldingChangesResult {
  const { mode, db, timeZone, activeNotes } = options;
  let dates: string[];
  try {
    dates = collectCaptureDates(db, timeZone);
  } catch {
    return { ledgerMode: mode, changes: [] };
  }
  const latestDate = dates[dates.length - 1];
  if (!latestDate) return { ledgerMode: mode, changes: [] };
  const prevDate = dates.length >= 2 ? (dates[dates.length - 2] ?? null) : null;

  const latestCutoff = cutoffForLocalDate(db, latestDate, timeZone);
  const currView = holdingsAt(db, {
    cutoff: latestCutoff,
    knownAt: null,
    mode: "day",
    policy: buildReadOnlyPolicy(db, timeZone, latestCutoff),
  });
  const currMap = aggregateHoldings(currView.holdings);

  let prevMap = new Map<string, AggregatedHolding>();
  const suspectedSplitInstrumentIds = new Set<number>();
  const splitFactorByInstrumentId = new Map<number, number>();
  let latestSnapshotTime = latestCutoff as string;

  if (prevDate) {
    const prevCutoff = cutoffForLocalDate(db, prevDate, timeZone);
    const prevView = holdingsAt(db, {
      cutoff: prevCutoff,
      knownAt: null,
      mode: "day",
      policy: buildReadOnlyPolicy(db, timeZone, prevCutoff),
    });
    prevMap = aggregateHoldings(prevView.holdings);

    // Collect confirmed splits between prevDate and latestDate so a split is never mistaken for adding shares.
    for (const ca of currView.knownCorporateActions ?? []) {
      if (ca.effectiveDate <= prevDate || ca.effectiveDate > latestDate) continue;
      if (ca.kind !== "split" && ca.kind !== "reverse-split") continue;
      const num = Number(ca.ratioNum);
      const den = Number(ca.ratioDen);
      if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) continue;
      const prevFactor = splitFactorByInstrumentId.get(ca.instrumentId) ?? 1;
      splitFactorByInstrumentId.set(ca.instrumentId, prevFactor * (num / den));
    }

    try {
      const diff = diffHoldings(prevView, currView);
      for (const item of diff.changes) {
        if (item.reason === "suspected-corporate-action" && item.holding.instrumentId !== null) {
          suspectedSplitInstrumentIds.add(item.holding.instrumentId);
        }
      }
    } catch {
      // Diff is best-effort for split filtering.
    }

    // Determine latest actual capture timestamp on latestDate for closed positions.
    try {
      const row = db
        .prepare("SELECT MAX(recorded_at) AS ts FROM capture WHERE status IN ('ok', 'partial') AND as_of <= ?")
        .get(latestCutoff) as { ts: string | null } | undefined;
      if (row?.ts) latestSnapshotTime = row.ts;
    } catch {
      // Keep cutoff fallback.
    }
  }

  const allSymbols = new Set<string>([...currMap.keys(), ...prevMap.keys()]);
  const prompts: HoldingChangePrompt[] = [];

  for (const symbol of allSymbols) {
    const curr = currMap.get(symbol) ?? null;
    const prev = prevMap.get(symbol) ?? null;
    const active = activeNotes.get(symbol) ?? null;

    if (curr && !active) {
      const isNew = prevDate !== null && prev === null;
      const kind: HoldingChangeKind = isNew ? "new_holding" : "unrecorded";
      prompts.push({
        instrument: symbol,
        displayName: curr.displayName,
        kind,
        kindLabel: CHANGE_KIND_LABELS[kind],
        hasNote: false,
        summary: isNew ? "新买入持仓，还没有记录买入逻辑" : "当前持有，还没有记录买入逻辑",
        openingQuestion: isNew
          ? `看到你新买了 ${curr.displayName}，聊聊当初是怎么看中它的？打算什么情况下卖？`
          : `看到你持有 ${curr.displayName}，还没有记录买入逻辑。聊聊当初是怎么看中它的？`,
        marketValueUsd: curr.marketValueUsd,
        changePercent: null,
        latestDate,
        prevDate,
      });
      continue;
    }

    if (!prevDate || !prev || !active) continue;

    // Closed position (was held previously, now zero) with an active non-exited note older than the change.
    if (!curr) {
      if (active.status === "exited") continue;
      if (active.recordedAt >= latestSnapshotTime) continue;
      prompts.push({
        instrument: symbol,
        displayName: prev.displayName,
        kind: "closed",
        kindLabel: CHANGE_KIND_LABELS.closed,
        hasNote: true,
        summary: "已清仓退出，要记录一下卖出原因吗？",
        openingQuestion: `看到你已经清仓 ${prev.displayName}，方便聊聊这次卖出的原因和复盘吗？`,
        marketValueUsd: prev.marketValueUsd,
        changePercent: -100,
        latestDate,
        prevDate,
      });
      continue;
    }

    // Check if user already updated this thesis after the latest snapshot was recorded.
    const changeRecordedAt = curr.latestCaptureAt ?? latestSnapshotTime;
    if (active.recordedAt >= changeRecordedAt) continue;

    // Skip suspected or confirmed split moves that explain the quantity change.
    const isSuspectedSplit = curr.instrumentIds.some((id) => suspectedSplitInstrumentIds.has(id));
    if (isSuspectedSplit) continue;
    let splitFactor = 1;
    for (const id of curr.instrumentIds) {
      const f = splitFactorByInstrumentId.get(id);
      if (f !== undefined) {
        splitFactor = f;
        break;
      }
    }
    const adjustedPrevQty = prev.qty * splitFactor;
    if (adjustedPrevQty <= 0) continue;

    const ratio = (curr.qty - adjustedPrevQty) / adjustedPrevQty;
    if (Math.abs(ratio) < QUANTITY_CHANGE_THRESHOLD) continue;

    const pct = Math.round(ratio * 100);
    const absPct = Math.abs(pct);
    const kind: HoldingChangeKind = ratio > 0 ? "increased" : "decreased";
    prompts.push({
      instrument: symbol,
      displayName: curr.displayName,
      kind,
      kindLabel: CHANGE_KIND_LABELS[kind],
      hasNote: true,
      summary:
        kind === "increased" ? `较上次加仓约 ${absPct}%，要补充一下原因吗？` : `较上次减仓约 ${absPct}%，要更新一下看法吗？`,
      openingQuestion:
        kind === "increased"
          ? `看到你对 ${curr.displayName} 加仓了约 ${absPct}%，聊聊这次加仓看到了什么新变化？`
          : `看到你对 ${curr.displayName} 减仓了约 ${absPct}%，方便聊聊减仓的原因，顺便更新一下持仓逻辑吗？`,
      marketValueUsd: curr.marketValueUsd,
      changePercent: pct,
      latestDate,
      prevDate,
    });
  }

  prompts.sort((a, b) => {
    const valA = a.marketValueUsd ?? -1;
    const valB = b.marketValueUsd ?? -1;
    if (valA !== valB) return valB - valA;
    const prioDiff = CHANGE_KIND_PRIORITY[a.kind] - CHANGE_KIND_PRIORITY[b.kind];
    if (prioDiff !== 0) return prioDiff;
    return a.instrument.localeCompare(b.instrument);
  });

  return { ledgerMode: mode, changes: prompts.slice(0, MAX_CHANGE_PROMPTS) };
}

/** Short plain-Chinese holding summary for one instrument (used as read-only context for thesis conversation). */
export function summarizeHoldingForInstrument(db: DatabaseSync, timeZone: string, instrument: string): string | null {
  try {
    const dates = collectCaptureDates(db, timeZone);
    const latestDate = dates[dates.length - 1];
    if (!latestDate) return null;
    const cutoff = cutoffForLocalDate(db, latestDate, timeZone);
    const view = holdingsAt(db, {
      cutoff,
      knownAt: null,
      mode: "day",
      policy: buildReadOnlyPolicy(db, timeZone, cutoff),
    });
    const map = aggregateHoldings(view.holdings);
    const entry = map.get(instrument.trim().toUpperCase());
    if (!entry) return null;
    const qtyText = Number.isInteger(entry.qty) ? String(entry.qty) : entry.qty.toFixed(4).replace(/\.?0+$/, "");
    const usdText =
      entry.marketValueUsd !== null ? `，参考市值约 ${Math.round(entry.marketValueUsd).toLocaleString("en-US")} 美元` : "";
    return `截至 ${latestDate} 持有数量 ${qtyText}${usdText}`;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Local / demo natural-language thesis distillation & draft merging
// ---------------------------------------------------------------------------------------------------------------

function shiftDateDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function shiftDateMonths(isoDate: string, months: number): string {
  const d = new Date(`${isoDate}T00:00:00.000Z`);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d.toISOString().slice(0, 10);
}

function parseReviewDateFromText(text: string, today: string): string | undefined {
  const iso = /\b(20\d{2})-([01]\d)-([0-3]\d)\b/.exec(text);
  if (iso) {
    const candidate = `${iso[1]}-${iso[2]}-${iso[3]}`;
    const parsed = new Date(`${candidate}T00:00:00.000Z`);
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === candidate) return candidate;
  }
  const cnDate = /(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?/.exec(text);
  if (cnDate) {
    const y = cnDate[1];
    const m = String(Number(cnDate[2])).padStart(2, "0");
    const d = String(Number(cnDate[3])).padStart(2, "0");
    const candidate = `${y}-${m}-${d}`;
    const parsed = new Date(`${candidate}T00:00:00.000Z`);
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === candidate) return candidate;
  }
  if (/半年后|六个月后|6\s*个月后/.test(text)) return shiftDateMonths(today, 6);
  if (/一年后|1\s*年后|明年复看|改到明年|明年再看/.test(text)) return shiftDateMonths(today, 12);
  if (/三个月后|3\s*个月后|一季度后|下个季度/.test(text)) return shiftDateMonths(today, 3);
  if (/两个月后|2\s*个月后/.test(text)) return shiftDateMonths(today, 2);
  if (/一个月后|1\s*个月后|下个月/.test(text)) return shiftDateMonths(today, 1);
  if (/两周后|2\s*周后/.test(text)) return shiftDateDays(today, 14);
  if (/一周后|1\s*周后|下周/.test(text)) return shiftDateDays(today, 7);
  const numMonths = /(\d{1,2})\s*个月后/.exec(text);
  if (numMonths) {
    const n = Number(numMonths[1]);
    if (n >= 1 && n <= 36) return shiftDateMonths(today, n);
  }
  if (/复看日期/.test(text) && /(?:清空|取消|不设|去掉)/.test(text)) return "";
  return undefined;
}

function parseStatusFromText(text: string): ThesisStatus | undefined {
  if (
    /(?:状态|改为|改成|设为|变成|调整为|现在是)[^，。；\n]{0,8}(?:观察中|观望|先观察)/.test(text) ||
    /^观察中$/.test(text.trim())
  ) {
    return "watching";
  }
  if (/(?:状态|改为|改成|设为|变成|调整为|已经)[^，。；\n]{0,8}(?:已结束|已清仓|清仓了|退出|卖完了)/.test(text)) {
    return "exited";
  }
  if (/(?:状态|改为|改成|设为|变成|调整为)[^，。；\n]{0,8}(?:持有中|继续持有)/.test(text)) {
    return "holding";
  }
  return undefined;
}

function splitCleanItems(raw: string): string[] {
  return raw
    .split(/[；;、\n]|(?:以及|还有|或者)(?=\s*[^，。]{2,})/)
    .map((s) => s.replace(/^[：:，,。.\-\s·]+|[：:，,。.\s]+$/g, "").trim())
    .filter((s) => s.length >= 2 && s.length <= 180);
}

function isPureGuidanceRequest(message: string): boolean {
  const m = message.trim();
  if (m.length === 0) return true;
  if (
    /^(?:帮我一步步梳理(?:一下)?(?:买入)?逻辑|帮我梳理(?:一下)?(?:买入)?逻辑|帮我梳理一下|我先说说为什么买|聊聊|不知道怎么写|帮我定个复看日期|补充一条证伪条件|调整卖出条件|改一下复看日期|怎么写|开始吧)[？?。！!]*$/.test(
      m,
    )
  ) {
    return true;
  }
  return m.length <= 10 && /^(?:你好|嗨|hi|hello|开始|帮我|请问)/i.test(m);
}

function dedupeStrings(items: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function extractClause(text: string, regex: RegExp): string | null {
  const m = regex.exec(text);
  const val = m?.[1]?.replace(/^[：:，,\s]+|[，,。.;；\s]+$/g, "").trim();
  return val && val.length > 0 ? val : null;
}

/**
 * Deterministic local natural-language distillation used in demo mode and when no local assistant is ready.
 * Never writes anything; returns a friendly Chinese reply and an optional draft patch for user confirmation.
 */
export function converseThesisLocally(input: {
  readonly instrument: string;
  readonly displayName: string;
  readonly today: string;
  readonly existingForm: ThesisDraftValues | null;
  readonly history: readonly ThesisConversationHistoryEntry[];
  readonly message: string;
  readonly sourceContext: string | null;
}): ThesisConversationOutput {
  const existing = input.existingForm;
  const rawMessage = input.message.trim();
  const hasSourceContext = Boolean(input.sourceContext && input.sourceContext.trim().length > 0);

  // Pure conversational prompts without concrete content yet: ask gentle guiding questions first.
  if (!hasSourceContext && isPureGuidanceRequest(rawMessage)) {
    if (!existing) {
      if (rawMessage.includes("复看日期")) {
        return {
          reply: `没问题，你打算多久后复看 ${input.displayName}？比如「三个月后」「半年后」或者直接说一个日期，顺便也可以说说你最看中它的哪一点。`,
          ready: false,
          summary: null,
          draft: null,
        };
      }
      if (rawMessage.includes("为什么买")) {
        return {
          reply: `好呀，用大白话跟我说说你当初看中 ${input.displayName} 的理由就行，比如生意模式、现金流、增长点，或者打算什么时候卖。`,
          ready: false,
          summary: null,
          draft: null,
        };
      }
      return {
        reply: `我们一步步来聊 ${input.displayName}：\n1. 你当初最看中它的核心理由是什么？\n2. 什么情况发生时，你会考虑减仓或卖出？\n随便说几句就行，我帮你整理成清晰的持仓逻辑，你确认后再保存。`,
        ready: false,
        summary: null,
        draft: null,
      };
    }
    if (rawMessage.includes("证伪")) {
      return {
        reply: `好，直接告诉我什么指标或情况出现就说明你对 ${input.displayName} 的判断错了（比如「毛利率低于 40%」或「营收增速低于 10%」），我来帮你加进证伪条件。`,
        ready: false,
        summary: null,
        draft: null,
      };
    }
    if (rawMessage.includes("卖出")) {
      return {
        reply: `说说在什么情况下你会减仓或卖出 ${input.displayName}（比如估值偏高、竞争格局恶化或达到目标价），我帮你整理好改动预览。`,
        ready: false,
        summary: null,
        draft: null,
      };
    }
    if (rawMessage.includes("复看")) {
      return {
        reply: `想把 ${input.displayName} 的复看日期改到什么时候？可以说「三个月后」「半年后」或具体日期（如 2027-06-01）。`,
        ready: false,
        summary: null,
        draft: null,
      };
    }
    return {
      reply: `告诉我你想怎么调整 ${input.displayName} 的持仓逻辑，比如补充买入理由、修改卖出条件、加上证伪条件，或者调整状态和复看日期。`,
      ready: false,
      summary: null,
      draft: null,
    };
  }

  // Combine source context (from global advisor chat) + current message + recent user history if creating.
  const combinedText = hasSourceContext ? `${input.sourceContext?.trim() ?? ""}\n${rawMessage}`.trim() : rawMessage;
  const userHistoryText = !existing
    ? input.history
        .filter((h) => h.role === "user" && !isPureGuidanceRequest(h.text))
        .map((h) => h.text.trim())
        .join("\n")
    : "";
  const workingText = userHistoryText ? `${userHistoryText}\n${combinedText}` : combinedText;

  const statusParsed = parseStatusFromText(rawMessage) ?? (hasSourceContext ? parseStatusFromText(workingText) : undefined);
  const reviewDateRaw =
    parseReviewDateFromText(rawMessage, input.today) ??
    (hasSourceContext ? parseReviewDateFromText(workingText, input.today) : undefined);
  const reviewByParsed = reviewDateRaw === undefined ? undefined : reviewDateRaw === "" ? null : reviewDateRaw;

  const patch: {
    status?: ThesisStatus;
    reviewBy?: string | null;
    falsifiers?: string[];
    buyThesis?: string;
    assumptions?: string;
    sellCriteria?: string;
  } = {};
  const summaryParts: string[] = [];

  if (statusParsed !== undefined) {
    patch.status = statusParsed;
    summaryParts.push(`状态改为${statusParsed === "holding" ? "持有中" : statusParsed === "watching" ? "观察中" : "已结束"}`);
  }
  if (reviewByParsed !== undefined) {
    patch.reviewBy = reviewByParsed;
    summaryParts.push(reviewByParsed ? `复看日期设为 ${reviewByParsed}` : "清除复看日期");
  }

  // Extract falsifiers (replace vs append).
  const replaceFalsifier = extractClause(
    rawMessage,
    /(?:把)?证伪条件(?:改为|改成|设为|替换成|换成|调整为)[：:\s]*([^。；;\n]+?)(?=(?:[，,]\s*(?:状态|复看|卖出|关键假设|买入逻辑|为什么买))|$)/,
  );
  const addFalsifier = extractClause(
    rawMessage,
    /(?:补充|加上|新增|添加|增加)(?:一条|几条)?证伪条件[：:为是\s]*([^。；;\n]+?)(?=(?:[，,]\s*(?:状态|复看|卖出|关键假设|买入逻辑|为什么买))|$)/,
  );
  const inlineFalsifierMatches: string[] = [];
  for (const m of workingText.matchAll(
    /(?:(?:毛利率|净利率|营收增速|收入增速|利润增速|现金流|市场份额|市盈率|P\/E|PE|PEG|ROE|ROIC)\s*(?:低于|小于|高于|大于|跌破|超过|掉到|[<>]=?)\s*[^，,。.;；\n]{1,24})/gi,
  )) {
    const clean = m[0].replace(/(?:以下|以上)?(?:就|则|时).*$/, "").trim();
    if (clean.length >= 3) inlineFalsifierMatches.push(clean);
  }

  if (replaceFalsifier) {
    const items = splitCleanItems(replaceFalsifier);
    if (items.length > 0) {
      patch.falsifiers = dedupeStrings(items);
      summaryParts.push("更新证伪条件");
    }
  } else if (addFalsifier) {
    const items = splitCleanItems(addFalsifier);
    if (items.length > 0) {
      patch.falsifiers = dedupeStrings([...(existing?.falsifiers ?? []), ...items]);
      summaryParts.push("补充证伪条件");
    }
  } else if (!existing && inlineFalsifierMatches.length > 0) {
    patch.falsifiers = dedupeStrings(inlineFalsifierMatches).slice(0, 6);
  } else if (existing && inlineFalsifierMatches.length > 0 && /证伪|判断错|不成立/.test(rawMessage)) {
    patch.falsifiers = dedupeStrings([...existing.falsifiers, ...inlineFalsifierMatches]).slice(0, 10);
    summaryParts.push("更新证伪条件");
  }

  // Extract sell criteria.
  const replaceSell = extractClause(
    rawMessage,
    /(?:把)?(?:卖出条件|什么时候卖)(?:改为|改成|设为|调整为)[：:\s]*([^。；;\n]+?)(?=(?:[，,]\s*(?:状态|复看|证伪|关键假设|买入逻辑))|$)/,
  );
  const addSell = extractClause(
    rawMessage,
    /(?:补充|加上|新增|添加)(?:一条)?(?:卖出条件|什么时候卖)[：:为是\s]*([^。；;\n]+?)(?=(?:[，,]\s*(?:状态|复看|证伪|关键假设|买入逻辑))|$)/,
  );
  const naturalSell =
    extractClause(workingText, /(?:但如果|如果|一旦|当)([^。；;\n]{4,120}?(?:减仓|卖出|清仓|止损|止盈|退出|不拿了))/) ??
    extractClause(workingText, /(?:打算|计划|准备)([^。；;\n]{4,100}?(?:减仓|卖出|清仓|退出))/);

  if (replaceSell) {
    patch.sellCriteria = replaceSell;
    summaryParts.push("修改卖出条件");
  } else if (addSell) {
    patch.sellCriteria = existing?.sellCriteria ? `${existing.sellCriteria}\n${addSell}` : addSell;
    summaryParts.push("补充卖出条件");
  } else if (!existing && naturalSell) {
    patch.sellCriteria = naturalSell.startsWith("如果") || naturalSell.startsWith("当") ? naturalSell : `如果${naturalSell}`;
  } else if (existing && naturalSell && /(?:卖出|减仓|清仓|止盈|止损)/.test(rawMessage)) {
    const line = naturalSell.startsWith("如果") || naturalSell.startsWith("当") ? naturalSell : `如果${naturalSell}`;
    patch.sellCriteria =
      existing.sellCriteria && !existing.sellCriteria.includes(line) ? `${existing.sellCriteria}\n${line}` : line;
    summaryParts.push("更新卖出条件");
  }

  // Extract assumptions.
  const replaceAssumptions = extractClause(
    rawMessage,
    /(?:把)?关键假设(?:改为|改成|设为|调整为)[：:\s]*([^。；;\n]+?)(?=(?:[，,]\s*(?:状态|复看|证伪|卖出|买入逻辑))|$)/,
  );
  const addAssumptions = extractClause(
    rawMessage,
    /(?:补充|加上|新增|添加)(?:一条)?关键假设[：:为是\s]*([^。；;\n]+?)(?=(?:[，,]\s*(?:状态|复看|证伪|卖出|买入逻辑))|$)/,
  );
  const naturalAssumptions = extractClause(workingText, /(?:前提是|关键假设是|核心假设是|假设)([^。；;\n]{4,140})/);

  if (replaceAssumptions) {
    patch.assumptions = replaceAssumptions;
    summaryParts.push("修改关键假设");
  } else if (addAssumptions) {
    patch.assumptions = existing?.assumptions ? `${existing.assumptions}\n${addAssumptions}` : addAssumptions;
    summaryParts.push("补充关键假设");
  } else if (!existing && naturalAssumptions) {
    patch.assumptions = naturalAssumptions;
  }

  // Extract buy thesis.
  const replaceBuy = extractClause(
    rawMessage,
    /(?:把)?(?:买入逻辑|为什么买|核心理由)(?:改为|改成|设为|调整为)[：:\s]*([^。；;\n]+?)(?=(?:[，,]\s*(?:状态|复看|证伪|卖出|关键假设))|$)/,
  );
  const addBuy = extractClause(
    rawMessage,
    /(?:补充|加上|新增|添加)(?:一条)?(?:买入逻辑|为什么买|买入理由)[：:为是\s]*([^。；;\n]+?)(?=(?:[，,]\s*(?:状态|复看|证伪|卖出|关键假设))|$)/,
  );

  if (replaceBuy) {
    patch.buyThesis = replaceBuy;
    summaryParts.push("修改买入逻辑");
  } else if (addBuy) {
    patch.buyThesis = existing?.buyThesis ? `${existing.buyThesis}\n${addBuy}` : addBuy;
    summaryParts.push("补充买入逻辑");
  } else if (!existing) {
    // Build a clean buy thesis from the user's natural statement (or advisor conversation).
    const sentences = workingText
      .split(/[。！？\n]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .filter((s) => !/^(?:把)?(?:状态|复看日期|证伪条件)/.test(s))
      .filter((s) => !/^(?:请?帮我)?(?:根据(?:刚才的)?对话)?提炼(?:为)?持仓逻辑$/.test(s));
    const buyParts: string[] = [];
    for (const s of sentences) {
      // Trim trailing sell/review clauses from the same sentence so "为什么买" stays crisp.
      const head = s
        .replace(/[，,]\s*(?:但如果|如果|一旦|半年后|三个月后|一年后|下个月|状态改为|复看日期).*$/, "")
        .replace(/^(?:用户|助手|你|AI\s*助手)[：:]\s*/, "")
        .trim();
      if (head.length >= 4 && !/^(?:卖出|清仓|减仓)/.test(head)) buyParts.push(head);
    }
    const cleanBuy = dedupeStrings(buyParts).slice(0, 4).join("\n");
    if (cleanBuy) patch.buyThesis = cleanBuy;
    else if (rawMessage.length >= 4 && !hasSourceContext) patch.buyThesis = rawMessage;
  } else if (existing && Object.keys(patch).length === 0) {
    // Existing thesis + freeform note or advisor conversation context: extract concise points to append.
    const cleanSource = hasSourceContext ? (input.sourceContext ?? "").trim() : rawMessage;
    const lines = cleanSource
      .split(/[。！？\n]+/)
      .map((s) => s.replace(/^(?:用户|助手|你|AI\s*助手)[：:]\s*/, "").trim())
      .filter((s) => s.length >= 4)
      .filter((s) => !/^(?:请?帮我)?(?:根据(?:刚才的)?对话)?提炼(?:为)?持仓逻辑$/.test(s))
      .filter((s) => !existing.buyThesis.includes(s));
    const additions = dedupeStrings(lines).slice(0, 3);
    if (additions.length > 0) {
      patch.buyThesis = existing.buyThesis ? `${existing.buyThesis}\n${additions.join("\n")}` : additions.join("\n");
      summaryParts.push("补充对话中的观点");
    }
    if (hasSourceContext && inlineFalsifierMatches.length > 0) {
      const nextFalsifiers = dedupeStrings([...existing.falsifiers, ...inlineFalsifierMatches]).slice(0, 10);
      if (nextFalsifiers.length > existing.falsifiers.length) {
        patch.falsifiers = nextFalsifiers;
        summaryParts.push("补充证伪条件");
      }
    }
    if (hasSourceContext && naturalSell && !existing.sellCriteria.includes(naturalSell)) {
      const sellLine = naturalSell.startsWith("如果") || naturalSell.startsWith("当") ? naturalSell : `如果${naturalSell}`;
      patch.sellCriteria = existing.sellCriteria ? `${existing.sellCriteria}\n${sellLine}` : sellLine;
      summaryParts.push("补充卖出条件");
    }
  }

  if (!existing) {
    const finalDraft: ThesisConversationDraftPatch = {
      status: patch.status ?? "holding",
      reviewBy: patch.reviewBy ?? null,
      falsifiers: patch.falsifiers ?? [],
      buyThesis: patch.buyThesis ?? (rawMessage.length >= 4 ? rawMessage : ""),
      assumptions: patch.assumptions ?? "",
      sellCriteria: patch.sellCriteria ?? "",
    };
    if (
      !finalDraft.buyThesis &&
      !finalDraft.sellCriteria &&
      !finalDraft.assumptions &&
      (finalDraft.falsifiers?.length ?? 0) === 0
    ) {
      return {
        reply: `还差一点具体看法，跟我说说你为什么关注 ${input.displayName}，或者打算什么情况下卖，我就帮你整理好预览。`,
        ready: false,
        summary: null,
        draft: null,
      };
    }
    return {
      reply: `我根据你刚才说的，把 ${input.displayName} 的持仓逻辑整理好了。你可以看看下面的预览，没问题点「记下来」就会保存，想补充或修改直接继续跟我说。`,
      ready: true,
      summary: summaryParts.length > 0 ? summaryParts.join("，") : `提炼 ${input.displayName} 持仓逻辑`,
      draft: finalDraft,
    };
  }

  if (Object.keys(patch).length === 0) {
    return {
      reply: `我还不太确定你想改哪一块。可以直接说，比如「把证伪条件改成毛利率低于 40%」「状态改为观察中」或「复看日期改到半年后」。`,
      ready: false,
      summary: null,
      draft: null,
    };
  }

  return {
    reply: `已经按你的要求整理好修改预览（${summaryParts.join("、") || "更新内容"}）。确认无误后点「采纳更新」才会保存，也可以继续微调。`,
    ready: true,
    summary: summaryParts.join("、") || `更新 ${input.displayName} 持仓逻辑`,
    draft: patch,
  };
}

/**
 * Merges a conversation draft patch with any existing thesis, formats preview diff lines when updating, and returns
 * the final unpersisted result for user confirmation.
 */
export function buildConverseResult(options: {
  readonly mode: LedgerMode;
  readonly instrument: string;
  readonly displayName: string;
  readonly today: string;
  readonly baseRevision: number;
  readonly existingForm: ThesisDraftValues | null;
  readonly existingContent: string | null;
  readonly output: ThesisConversationOutput;
  readonly sourceLabel: string;
  readonly isDemo: boolean;
  readonly serialize: (draft: ThesisDraftValues, since: string) => string;
  readonly presentDiff: (lines: ReturnType<typeof diffLines>) => readonly NoteDiffLineShape[];
  readonly existingSince: string | null;
}): NoteConverseResult {
  const isUpdate = options.existingForm !== null && options.existingContent !== null;
  if (!options.output.ready || !options.output.draft) {
    return {
      ledgerMode: options.mode,
      instrument: options.instrument,
      displayName: options.displayName,
      mode: isUpdate ? "update" : "create",
      baseRevision: options.baseRevision,
      reply: options.output.reply,
      sourceLabel: options.sourceLabel,
      isDemo: options.isDemo,
      draft: null,
      draftSummary: null,
      previewLines: [],
      added: 0,
      removed: 0,
      hasChanges: false,
    };
  }

  const patch = options.output.draft;
  const base: ThesisDraftValues = options.existingForm ?? {
    instrument: options.instrument,
    status: "holding",
    reviewBy: null,
    falsifiers: [],
    buyThesis: "",
    assumptions: "",
    sellCriteria: "",
  };

  const merged: ThesisDraftValues = {
    instrument: options.instrument,
    status: patch.status ?? base.status,
    reviewBy: patch.reviewBy !== undefined ? patch.reviewBy : base.reviewBy,
    falsifiers: patch.falsifiers !== undefined ? dedupeStrings(patch.falsifiers).slice(0, 20) : [...base.falsifiers],
    buyThesis: patch.buyThesis !== undefined ? patch.buyThesis.trim() : base.buyThesis,
    assumptions: patch.assumptions !== undefined ? patch.assumptions.trim() : base.assumptions,
    sellCriteria: patch.sellCriteria !== undefined ? patch.sellCriteria.trim() : base.sellCriteria,
  };

  if (!isUpdate) {
    const hasContent =
      merged.buyThesis.length > 0 ||
      merged.assumptions.length > 0 ||
      merged.sellCriteria.length > 0 ||
      merged.falsifiers.length > 0;
    return {
      ledgerMode: options.mode,
      instrument: options.instrument,
      displayName: options.displayName,
      mode: "create",
      baseRevision: options.baseRevision,
      reply: options.output.reply,
      sourceLabel: options.sourceLabel,
      isDemo: options.isDemo,
      draft: hasContent ? merged : null,
      draftSummary: hasContent ? (options.output.summary ?? `新建 ${options.displayName} 持仓逻辑`) : null,
      previewLines: [],
      added: 0,
      removed: 0,
      hasChanges: hasContent,
    };
  }

  const nextContent = options.serialize(merged, options.existingSince ?? options.today);
  const rawDiff = diffLines(options.existingContent, nextContent);
  const summary = summarizeDiff(rawDiff);
  const hasChanges = summary.added > 0 || summary.removed > 0;
  return {
    ledgerMode: options.mode,
    instrument: options.instrument,
    displayName: options.displayName,
    mode: "update",
    baseRevision: options.baseRevision,
    reply: hasChanges
      ? options.output.reply
      : "你说的和当前这份持仓逻辑内容一致，没有需要改动的地方。可以继续告诉我具体想调整哪一点。",
    sourceLabel: options.sourceLabel,
    isDemo: options.isDemo,
    draft: hasChanges ? merged : null,
    draftSummary: hasChanges ? (options.output.summary ?? `更新 ${options.displayName} 持仓逻辑`) : null,
    previewLines: hasChanges ? options.presentDiff(rawDiff) : [],
    added: summary.added,
    removed: summary.removed,
    hasChanges,
  };
}
