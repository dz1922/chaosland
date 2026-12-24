import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { HostCommandError } from "@chaosland/host/protocol";
import { type Currency, type Instant, instantFromDate } from "@chaosland/kernel";
import type { LynchCategory } from "@chaosland/lynch";
import {
  describeFormula,
  evaluateLynchView,
  evaluatePortfolioReview,
  type FactDrawerDetail,
  formatAmount,
  type LynchBlockView,
  type LynchView,
  type PortfolioAiNarrativeInput,
  type PortfolioAiNarrativeResult,
  type PortfolioReviewView,
  type QaAnswer,
  QaEngine,
} from "./advisor-engine.js";
import type { ProgressSink } from "./chat-progress.js";
import { formatLocalTime, localDate } from "./cognition-service.js";
import { readStructuredFile, writeStructuredFileAtomic } from "./data-layout.js";
import type { LedgerMode } from "./desktop-protocol.js";
import { evaluateMasterOffline, type MasterEvaluationView } from "./master-evaluator.js";
import type { NonLynchMasterId } from "./master-personas.js";

// Saved advisor reports and 定时分析任务. Reports and the task list are written only by `chaosland-host`
// (atomic file replace); `chaosland-reader` lists and opens them read-only.

export type SavedReport =
  | {
      readonly kind: "portfolio";
      readonly id: string;
      readonly title: string;
      readonly savedAt: string;
      readonly knownAt: string;
      readonly taskId: string | null;
      readonly slot?: { readonly date: string; readonly catchUp: boolean } | null;
      readonly review: PortfolioReviewView;
    }
  | {
      readonly kind: "lynch";
      readonly id: string;
      readonly title: string;
      readonly savedAt: string;
      readonly knownAt: string;
      readonly taskId: string | null;
      /** Set for a scheduled run: the planned day it belongs to, and whether it ran late (补跑). */
      readonly slot?: { readonly date: string; readonly catchUp: boolean } | null;
      readonly view: LynchView;
    }
  | {
      readonly kind: "question";
      readonly id: string;
      readonly title: string;
      readonly savedAt: string;
      readonly knownAt: string;
      readonly taskId: string | null;
      readonly slot?: { readonly date: string; readonly catchUp: boolean } | null;
      readonly answer: QaAnswer;
    }
  | {
      readonly kind: "master";
      readonly id: string;
      readonly title: string;
      readonly savedAt: string;
      readonly knownAt: string;
      readonly taskId: string | null;
      readonly slot?: { readonly date: string; readonly catchUp: boolean } | null;
      readonly view: MasterEvaluationView;
    };

export type ReportSummary = {
  readonly id: string;
  readonly kind: "portfolio" | "lynch" | "question" | "master";
  readonly title: string;
  readonly savedTime: string;
  readonly knownTime: string;
  readonly headline: string;
  readonly fromTask: boolean;
  readonly masterId?: NonLynchMasterId;
  readonly masterName?: string;
};

export type LatestScheduledReportResult = {
  readonly ledgerMode: LedgerMode;
  readonly hasReport: boolean;
  readonly id: string | null;
  readonly title: string | null;
  readonly savedTime: string | null;
  readonly knownTime: string | null;
  readonly headline: string | null;
  readonly highlights: readonly string[];
  readonly slotDate: string | null;
  readonly catchUp: boolean;
  readonly modeLabel: string | null;
};

export type ReportListResult = { readonly ledgerMode: LedgerMode; readonly reports: readonly ReportSummary[] };

export type AnalysisTask = {
  readonly id: string;
  readonly kind: "portfolio" | "lynch" | "question";
  readonly instrumentId: number | null;
  readonly instrumentLabel: string | null;
  readonly category: LynchCategory | null;
  readonly question: string | null;
  readonly focus?: string | null;
  readonly time: string;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly lastRunAt: string | null;
  readonly lastRunDate: string | null;
  readonly lastResult: string | null;
};

export type TaskRunStatus = "pending" | "running" | "ok" | "missed" | "failed";

/** One planned run of a scheduled task. `slotKey` = `${taskId}:${slotDate}` is the de-duplication key. */
export type TaskRunRecord = {
  readonly slotKey: string;
  readonly taskId: string;
  readonly slotDate: string;
  readonly status: TaskRunStatus;
  readonly catchUp: boolean;
  readonly reportId: string | null;
  readonly updatedAt: string;
  readonly message: string | null;
};

export type TaskRunView = {
  readonly slotDate: string;
  readonly status: TaskRunStatus;
  readonly statusLabel: string;
};

export type TaskView = AnalysisTask & {
  readonly title: string;
  readonly lastRunTime: string | null;
  readonly scheduleLabel: string;
  readonly recentRuns: readonly TaskRunView[];
};

const RUN_STATUS_LABELS: Readonly<Record<TaskRunStatus, string>> = {
  pending: "等待运行",
  running: "正在运行",
  ok: "已完成",
  missed: "已跳过（休眠错过）",
  failed: "运行失败",
};

/**
 * Planned runs missed while the computer slept or was off are caught up (labelled 补跑) when they are at most this
 * old; older ones are recorded as missed so a long absence cannot flood the history.
 */
export const CATCH_UP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** A run that starts this long after its planned time is labelled 补跑. */
const LATE_AFTER_MS = 10 * 60 * 1000;
const MAX_SLOTS_PER_PASS = 400;

export function slotKeyOf(taskId: string, slotDate: string): string {
  return `${taskId}:${slotDate}`;
}

/** Deterministic report id of one planned run: saving it twice can only overwrite, never duplicate. */
export function slotReportId(taskId: string, slotDate: string): string {
  return `s-${taskId}-${slotDate}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 80);
}

function isRunList(value: unknown): value is TaskRunRecord[] {
  return (
    Array.isArray(value) &&
    value.every(
      (r) =>
        typeof r === "object" &&
        r !== null &&
        typeof (r as TaskRunRecord).slotKey === "string" &&
        typeof (r as TaskRunRecord).taskId === "string" &&
        typeof (r as TaskRunRecord).slotDate === "string" &&
        typeof (r as TaskRunRecord).status === "string",
    )
  );
}

export function readTaskRuns(runsFile: string): TaskRunRecord[] {
  return readStructuredFile<TaskRunRecord[]>(runsFile, [], isRunList);
}

/** Calendar helpers in the user's time zone. */
function addDaysLocal(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function tzOffsetMs(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(at));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? "0");
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
  return asUtc - Math.floor(at / 1000) * 1000;
}

/** The instant of `HH:MM` on a local calendar day in `timeZone`. */
export function localSlotInstant(slotDate: string, time: string, timeZone: string): number {
  const [y, m, d] = slotDate.split("-").map(Number) as [number, number, number];
  const [hh, mm] = time.split(":").map(Number) as [number, number];
  const naive = Date.UTC(y, m - 1, d, hh, mm);
  let guess = naive - tzOffsetMs(naive, timeZone);
  guess = naive - tzOffsetMs(guess, timeZone);
  return guess;
}

/** The data cut-off of a planned run: its planned time (milliseconds), as a ledger instant. */
export function scheduledKnownAt(plannedMs: number): Instant {
  return instantFromDate(new Date(plannedMs));
}

export type TaskListResult = { readonly ledgerMode: LedgerMode; readonly tasks: readonly TaskView[] };

const REPORT_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_REPORTS_LISTED = 200;
const MAX_TASKS = 50;

function isTaskList(value: unknown): value is AnalysisTask[] {
  return (
    Array.isArray(value) &&
    value.every(
      (t) =>
        typeof t === "object" &&
        t !== null &&
        typeof (t as AnalysisTask).id === "string" &&
        ((t as AnalysisTask).kind === "portfolio" ||
          (t as AnalysisTask).kind === "lynch" ||
          (t as AnalysisTask).kind === "question") &&
        typeof (t as AnalysisTask).time === "string" &&
        typeof (t as AnalysisTask).enabled === "boolean",
    )
  );
}

function isSavedReport(value: unknown): value is SavedReport {
  if (typeof value !== "object" || value === null) return false;
  const r = value as SavedReport;
  return (
    typeof r.id === "string" &&
    typeof r.title === "string" &&
    ((r.kind === "portfolio" &&
      typeof (r as { review?: unknown }).review === "object" &&
      (r as { review?: unknown }).review !== null) ||
      (r.kind === "lynch" && typeof (r as { view?: unknown }).view === "object" && (r as { view?: unknown }).view !== null) ||
      (r.kind === "question" &&
        typeof (r as { answer?: unknown }).answer === "object" &&
        (r as { answer?: unknown }).answer !== null) ||
      (r.kind === "master" && typeof (r as { view?: unknown }).view === "object" && (r as { view?: unknown }).view !== null))
  );
}

function taskTitle(t: AnalysisTask): string {
  if (t.kind === "portfolio") {
    const focus = typeof t.focus === "string" ? t.focus.trim() : "";
    return focus.length > 0 ? `整体持仓定期分析：${focus}` : "整体持仓定期分析";
  }
  return t.kind === "lynch" ? `彼得·林奇评估：${t.instrumentLabel ?? "未知标的"}` : `持仓问答：${t.question ?? ""}`;
}

function toTaskView(t: AnalysisTask, timeZone: string, runs: readonly TaskRunRecord[] = []): TaskView {
  return {
    ...t,
    title: taskTitle(t),
    lastRunTime: t.lastRunAt ? formatLocalTime(t.lastRunAt, timeZone) : null,
    scheduleLabel: `${t.enabled ? "每天" : "已暂停，原定每天"} ${t.time}`,
    recentRuns: runs
      .filter((r) => r.taskId === t.id)
      .sort((a, b) => b.slotDate.localeCompare(a.slotDate))
      .slice(0, 5)
      .map((r) => ({
        slotDate: r.slotDate,
        status: r.status,
        statusLabel: r.status === "ok" && r.catchUp ? "已补跑" : RUN_STATUS_LABELS[r.status],
      })),
  };
}

/** Headline score of a saved Lynch report on the 10-point scale (always read from the migrated view). */
function lynchHeadlineScore(view: LynchView): string {
  return typeof view.scoreText === "string" && view.scoreText.length > 0 ? view.scoreText : "—";
}

export const LEGACY_REPORT_NOTICE = "旧版报告，已按当前口径显示。";
export const LEGACY_REPORT_UNVERIFIABLE = "旧版报告无法核对出处，未显示评分。请重新评估。";

const TEN_POINT_RE = /^(\d+(?:\.\d+)?)$/;

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function arr<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

/** First plain number in a text ("4.9 倍" → 4.9), or null. */
function leadingNumber(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const m = /-?\d+(?:\.\d+)?/.exec(text.replace(/,/g, ""));
  return m ? Number(m[0]) : null;
}

/** A score on the 10-point scale as it is shown everywhere now ("4.9"), from any older form; null if unknown. */
function tenPointText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const t = value.replace(/\s*\/\s*10\s*分\s*$/, "").trim();
  return TEN_POINT_RE.test(t) ? formatAmount(t, 1) : null;
}

/** Rewrites one source drawer's breakdown into the current wording (formulas always as plain Chinese text). */
function migrateFactDetail(detail: unknown): FactDrawerDetail | null {
  if (typeof detail !== "object" || detail === null) return null;
  const d = detail as Record<string, unknown>;
  if (typeof d.title !== "string" || typeof d.summary !== "string") return null;
  const breakdown = arr<Record<string, unknown>>(d.breakdown)
    .filter((b) => typeof b === "object" && b !== null && typeof b.label === "string" && typeof b.value === "string")
    .map((b) => ({
      label: b.label as string,
      value:
        b.label === "计算方式" && /[A-Za-z_]/.test(b.value as string) ? describeFormula(b.value as string) : (b.value as string),
    }));
  return {
    title: d.title,
    summary: d.summary,
    refLabel: str(d.refLabel),
    sourceLabel: str(d.sourceLabel, "账本数据"),
    accountName: str(d.accountName),
    recordedTime: str(d.recordedTime, "—"),
    dataTime: str(d.dataTime, "—"),
    pricingLabel: str(d.pricingLabel),
    fxLabel: null,
    accounts: arr(d.accounts),
    breakdown,
    note: typeof d.note === "string" ? d.note : null,
    inputFactIds: arr<unknown>(d.inputFactIds).filter((x): x is string => typeof x === "string"),
  };
}

function migrateFactDetails(raw: unknown): { details: Record<string, FactDrawerDetail>; broken: boolean } {
  const details: Record<string, FactDrawerDetail> = {};
  let broken = typeof raw !== "object" || raw === null;
  for (const [id, detail] of Object.entries((raw ?? {}) as Record<string, unknown>)) {
    const migrated = migrateFactDetail(detail);
    if (migrated) details[id] = migrated;
    else broken = true;
  }
  return { details, broken };
}

/** A legacy view whose sources cannot be checked: only the reason is shown (nothing unchecked). */
function unverifiableLegacyView(v: Record<string, unknown>): LynchView {
  return {
    ledgerMode: (v.ledgerMode === "demo" ? "demo" : "live") as LedgerMode,
    instrumentId: typeof v.instrumentId === "number" ? v.instrumentId : 0,
    symbol: str(v.symbol),
    displayName: str(v.displayName, str(v.symbol, "未知标的")),
    knownAt: str(v.knownAt),
    knownTime: str(v.knownTime, "—"),
    scoreText: "—",
    scoreUnit: "/ 10 分",
    scoreFactId: "",
    verdictLabel: "旧报告无法核对出处",
    category: (typeof v.category === "string" ? v.category : "stalwart") as LynchCategory,
    categoryLabel: str(v.categoryLabel),
    categoryAuto: v.categoryAuto === true,
    categoryNote: "",
    categoryCheckLabel: "",
    judgmentNote: "",
    blocks: [],
    valuationNote: "",
    sections: [],
    falsifiers: [],
    hasThesis: v.hasThesis === true,
    thesisRevision: null,
    missing: [],
    verified: false,
    blocked: true,
    blockedReason: LEGACY_REPORT_UNVERIFIABLE,
    verifyIssues: ["旧版本报告缺少核对出处所需的信息"],
    factDetails: {},
    footer: str(v.footer),
    legacy: "unverifiable",
  };
}

/**
 * Brings a saved Lynch evaluation to the current presentation, for the list and the detail alike: the headline and
 * every block score read "x / 10 分", the score drawers show the very same value and unit, and every 计算方式 is plain
 * Chinese. A report saved before these rules whose sources cannot be matched reliably (no score source, a score that
 * disagrees with its source, damaged source entries) is shown only as "please evaluate again".
 */
export function migrateLynchView(raw: unknown): LynchView {
  const v = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  if (v.blocked === true) {
    const { score100: _dropped, ...rest } = v;
    return {
      ...(rest as unknown as LynchView),
      scoreText: "—",
      scoreUnit: "/ 10 分",
      blocks: [],
      sections: [],
      falsifiers: [],
      factDetails: {},
      verifyIssues: arr<unknown>(v.verifyIssues).filter((x): x is string => typeof x === "string"),
      blockedReason: str(v.blockedReason, "数字出处核对未通过，未显示"),
      footer: str(v.footer),
    };
  }
  const legacyScore100 = typeof v.score100 === "string" && /^\d+$/.test(v.score100) ? v.score100 : null;
  // A genuine legacy report comes strictly from the older 0–100 schema (`score100` present, neither `scoreText` nor
  // `scoreUnit` present). An unexpected `scoreUnit` (e.g. "倍") or malformed block unit on a current-format report
  // is never downgraded into legacy migration — it is blocked immediately (P2-3).
  if (v.scoreUnit !== undefined && v.scoreUnit !== "/ 10 分") return unverifiableLegacyView(v);
  const isLegacy = legacyScore100 !== null && v.scoreText === undefined && v.scoreUnit === undefined;
  if (!isLegacy && (typeof v.scoreText !== "string" || v.scoreUnit !== "/ 10 分")) return unverifiableLegacyView(v);
  const { details, broken } = migrateFactDetails(v.factDetails);
  const scoreText = isLegacy ? tenPointText(formatAmount(String(Number(legacyScore100) / 10), 1)) : tenPointText(v.scoreText);
  const scoreFactId = str(v.scoreFactId);
  const composite = scoreFactId ? details[scoreFactId] : undefined;
  const legacySummaryOk = (s: string) => /^\d+(?:\.\d)?(?:\s*(?:倍|\/\s*10\s*分))?$/.test(s.trim());
  // Every saved report (legacy or current) must have its headline and every block backed by its own source with the
  // same value; current-format reports must already carry the `/ 10 分` unit on both display fields and score sources.
  if (scoreText === null || !composite || broken || leadingNumber(composite.summary) === null) {
    return unverifiableLegacyView(v);
  }
  if (!composite.title.endsWith("综合得分") || composite.inputFactIds.length !== 2) return unverifiableLegacyView(v);
  const [financialId, expectedKId] = composite.inputFactIds;
  const financial = financialId ? details[financialId] : undefined;
  if (!financialId || !financial?.title.endsWith("财务得分") || financial.inputFactIds.length !== 3) {
    return unverifiableLegacyView(v);
  }
  const [expectedAId, expectedBId, expectedCId] = financial.inputFactIds;
  if (
    !expectedAId ||
    !expectedBId ||
    !expectedCId ||
    !expectedKId ||
    new Set([scoreFactId, financialId, expectedAId, expectedBId, expectedCId, expectedKId]).size !== 6
  ) {
    return unverifiableLegacyView(v);
  }
  const finNum = leadingNumber(financial.summary);
  if (finNum === null) return unverifiableLegacyView(v);
  const finText = formatAmount(String(finNum), 1);
  if (isLegacy ? !legacySummaryOk(financial.summary) : financial.summary !== `${finText} / 10 分`) {
    return unverifiableLegacyView(v);
  }
  details[financialId] = { ...financial, summary: `${finText} / 10 分` };
  if (Math.abs((leadingNumber(composite.summary) as number) - Number(scoreText)) > 0.05) return unverifiableLegacyView(v);
  if (isLegacy ? !legacySummaryOk(composite.summary) : composite.summary !== `${scoreText} / 10 分`) {
    return unverifiableLegacyView(v);
  }
  details[scoreFactId] = { ...composite, summary: `${scoreText} / 10 分` };
  const rawBlocks = arr<Record<string, unknown>>(v.blocks);
  const expectedBlocks: readonly {
    readonly prefix: string;
    readonly factId: string;
    readonly detailSuffix: string;
  }[] = [
    { prefix: "质量与业务", factId: expectedAId, detailSuffix: "质量/业务子分" },
    { prefix: "财务表现", factId: expectedBId, detailSuffix: "量化指标子分" },
    { prefix: "估值", factId: expectedCId, detailSuffix: "估值分" },
    { prefix: "林奇特征", factId: expectedKId, detailSuffix: "特征分" },
  ];
  if (rawBlocks.length !== expectedBlocks.length) return unverifiableLegacyView(v);
  const blocks: LynchBlockView[] = [];
  for (let idx = 0; idx < expectedBlocks.length; idx += 1) {
    const b = rawBlocks[idx] as Record<string, unknown>;
    const expected = expectedBlocks[idx];
    if (!expected) return unverifiableLegacyView(v);
    const blockTitle = str(b?.title);
    const rawBlockScore = typeof b?.scoreText === "string" ? b.scoreText.trim() : "";
    const text = tenPointText(rawBlockScore);
    const factId = str(b?.scoreFactId);
    const detail = factId ? details[factId] : undefined;
    if (
      !blockTitle.startsWith(expected.prefix) ||
      factId !== expected.factId ||
      text === null ||
      !detail ||
      !detail.title.endsWith(expected.detailSuffix) ||
      leadingNumber(detail.summary) === null
    ) {
      return unverifiableLegacyView(v);
    }
    if (Math.abs((leadingNumber(detail.summary) as number) - Number(text)) > 0.05) return unverifiableLegacyView(v);
    if (isLegacy) {
      if (!/^\d+(?:\.\d)?(?:\s*\/\s*10\s*分)?$/.test(rawBlockScore) || !legacySummaryOk(detail.summary)) {
        return unverifiableLegacyView(v);
      }
    } else if (rawBlockScore !== `${text} / 10 分` || detail.summary !== `${text} / 10 分`) {
      return unverifiableLegacyView(v);
    }
    details[factId] = { ...detail, summary: `${text} / 10 分` };
    blocks.push({
      title: blockTitle,
      scoreText: `${text} / 10 分`,
      scoreFactId: factId,
      items: arr<Record<string, unknown>>(b.items).map((i) => ({
        label: str(i?.label),
        markLabel: str(i?.markLabel, str(i?.mark)),
        mark: str(i?.mark),
        reason: str(i?.reason),
        sourceLabel: str(i?.sourceLabel, "账本数据"),
        factIds: arr<unknown>(i?.factIds).filter((x): x is string => typeof x === "string" && x in details),
      })),
    });
  }
  const view: LynchView = {
    ...(v as unknown as LynchView),
    scoreText,
    scoreUnit: "/ 10 分",
    scoreFactId,
    blocks,
    factDetails: details,
    categoryNote: str(v.categoryNote),
    categoryCheckLabel: str(v.categoryCheckLabel),
    judgmentNote: str(v.judgmentNote),
    valuationNote: str(v.valuationNote),
    sections: arr(v.sections),
    falsifiers: arr(v.falsifiers),
    missing: arr(v.missing),
    verifyIssues: arr<unknown>(v.verifyIssues).filter((x): x is string => typeof x === "string"),
    verified: v.verified === true,
    blocked: false,
    blockedReason: null,
    footer: isLegacy ? `${str(v.footer)} · ${LEGACY_REPORT_NOTICE}` : str(v.footer),
    ...(isLegacy ? { legacy: "migrated" as const } : {}),
  };
  delete (view as { score100?: unknown }).score100;
  return view;
}

/** Saved answers: every source drawer is brought to the current wording (formulas as plain Chinese). */
export function migrateQaAnswer(raw: QaAnswer): QaAnswer {
  const { details } = migrateFactDetails(raw.factDetails);
  return { ...raw, factDetails: details };
}

/** Saved master evaluations: migrate every source drawer to current plain-Chinese wording. */
export function migrateMasterView(raw: MasterEvaluationView): MasterEvaluationView {
  const { details } = migrateFactDetails(raw.factDetails);
  return { ...raw, factDetails: details };
}

/** Portfolio review reports: normalize source drawers to the current plain-Chinese wording. */
export function migratePortfolioReview(raw: PortfolioReviewView): PortfolioReviewView {
  const { details } = migrateFactDetails(raw.factDetails);
  return {
    ...raw,
    headline: str(raw.headline, "整体持仓定期体检"),
    highlights: arr<unknown>(raw.highlights).filter((x): x is string => typeof x === "string"),
    metrics: arr(raw.metrics),
    topHoldings: arr(raw.topHoldings),
    distributions: arr(raw.distributions),
    alerts: arr(raw.alerts),
    sections: arr(raw.sections),
    factDetails: details,
  };
}

/** Every saved report is shown in the current presentation, in the list and in the detail alike. */
export function migrateSavedReport(r: SavedReport): SavedReport {
  if (r.kind === "portfolio") return { ...r, review: migratePortfolioReview(r.review) };
  if (r.kind === "lynch") return { ...r, view: migrateLynchView(r.view) };
  if (r.kind === "master") return { ...r, view: migrateMasterView(r.view) };
  return { ...r, answer: migrateQaAnswer(r.answer) };
}

function summarize(r: SavedReport, timeZone: string): ReportSummary {
  if (r.kind === "master") {
    return {
      id: r.id,
      kind: "master",
      title: r.title,
      savedTime: formatLocalTime(r.savedAt, timeZone),
      knownTime: formatLocalTime(r.knownAt, timeZone),
      headline: r.view.blocked
        ? `${r.view.masterName} · 出处核对未通过`
        : `${r.view.masterName} · ${r.view.verdictLabel} · ${r.view.engine === "assistant" ? "本机 AI" : "本地框架"}`,
      fromTask: r.taskId !== null,
      masterId: r.view.masterId,
      masterName: r.view.masterName,
    };
  }
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    savedTime: formatLocalTime(r.savedAt, timeZone),
    knownTime: formatLocalTime(r.knownAt, timeZone),
    headline:
      r.kind === "portfolio"
        ? r.review.headline
        : r.kind === "lynch"
          ? r.view.blocked
            ? `评分未显示 · ${r.view.verdictLabel}`
            : `总分 ${lynchHeadlineScore(r.view)} / 10 分 · ${r.view.verdictLabel}`
          : r.answer.answered
            ? "已回答"
            : "未能回答",
    fromTask: r.taskId !== null,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Reader side
// ---------------------------------------------------------------------------------------------------------------

function readAllReports(reportsDir: string): SavedReport[] {
  if (!existsSync(reportsDir)) return [];
  const reports: SavedReport[] = [];
  for (const name of readdirSync(reportsDir)) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (!REPORT_ID_RE.test(id)) continue;
    const r = readReportFile(reportsDir, id);
    if (r) reports.push(r);
  }
  reports.sort((a, b) => b.savedAt.localeCompare(a.savedAt) || b.id.localeCompare(a.id));
  return reports;
}

export function listReports(mode: LedgerMode, reportsDir: string, timeZone: string): ReportListResult {
  const reports = readAllReports(reportsDir);
  return { ledgerMode: mode, reports: reports.slice(0, MAX_REPORTS_LISTED).map((r) => summarize(r, timeZone)) };
}

export function getLatestScheduledReport(mode: LedgerMode, reportsDir: string, timeZone: string): LatestScheduledReportResult {
  const latest = readAllReports(reportsDir).find(
    (r): r is Extract<SavedReport, { kind: "portfolio" }> => r.kind === "portfolio" && r.taskId !== null,
  );
  if (!latest) {
    return {
      ledgerMode: mode,
      hasReport: false,
      id: null,
      title: null,
      savedTime: null,
      knownTime: null,
      headline: null,
      highlights: [],
      slotDate: null,
      catchUp: false,
      modeLabel: null,
    };
  }
  return {
    ledgerMode: mode,
    hasReport: true,
    id: latest.id,
    title: latest.title,
    savedTime: formatLocalTime(latest.savedAt, timeZone),
    knownTime: formatLocalTime(latest.knownAt, timeZone),
    headline: latest.review.headline,
    highlights: latest.review.highlights.slice(0, 3),
    slotDate: latest.slot?.date ?? null,
    catchUp: latest.slot?.catchUp === true,
    modeLabel: latest.review.modeLabel,
  };
}

function readReportFile(reportsDir: string, id: string): SavedReport | null {
  const path = join(reportsDir, `${id}.json`);
  try {
    if (!lstatSync(path).isFile()) return null;
  } catch {
    return null;
  }
  const r = readStructuredFile<SavedReport | null>(path, null, (v): v is SavedReport | null => v === null || isSavedReport(v));
  return r && r.id === id ? migrateSavedReport(r) : null;
}

export function getReportOrNull(reportsDir: string, id: string): SavedReport | null {
  if (!REPORT_ID_RE.test(id)) return null;
  return readReportFile(reportsDir, id);
}

/** Thrown only by tests (through `afterSlotReportSaved`) to simulate a crash; never caught by the run loop. */
export class SimulatedCrash extends Error {}

function slotTitleSuffix(slot: { readonly date: string; readonly catchUp: boolean }): string {
  return slot.catchUp ? `（补跑 ${slot.date}）` : `（${slot.date}）`;
}

export function getReport(reportsDir: string, id: string): SavedReport {
  if (!REPORT_ID_RE.test(id)) throw new HostCommandError("notice", "找不到这份报告");
  const r = readReportFile(reportsDir, id);
  if (!r) throw new HostCommandError("notice", "找不到这份报告");
  return r;
}

export function listTasks(mode: LedgerMode, tasksFile: string, timeZone: string, runsFile?: string): TaskListResult {
  const tasks = readStructuredFile<AnalysisTask[]>(tasksFile, [], isTaskList);
  const runs = runsFile ? readTaskRuns(runsFile) : [];
  return { ledgerMode: mode, tasks: tasks.map((t) => toTaskView(t, timeZone, runs)) };
}

// ---------------------------------------------------------------------------------------------------------------
// Host side
// ---------------------------------------------------------------------------------------------------------------

export type AdvisorHostOptions = {
  readonly mode: LedgerMode;
  /** Writer handle; used here only for reads (Lynch evaluation is read-only). */
  readonly db: DatabaseSync;
  /** Read-only handle for the question engine (which refuses writable handles). */
  readonly openReadOnly: () => DatabaseSync;
  readonly reportsDir: string;
  readonly tasksFile: string;
  readonly taskRunsFile: string;
  readonly timeZone: string;
  readonly displayCurrency: () => Currency;
  readonly now?: () => Date;
  /** Optional live-mode AI risk narrative generator (falls back cleanly when unready or unavailable). */
  readonly aiPortfolioNarrative?: (input: PortfolioAiNarrativeInput) => Promise<PortfolioAiNarrativeResult | null>;
  /** Test seam: a failure injected right after a planned run's report was saved (simulates a crash). */
  readonly afterSlotReportSaved?: (slotKey: string) => void;
};

export class AdvisorHostService {
  readonly #o: AdvisorHostOptions;
  readonly #now: () => Date;
  #readOnly: DatabaseSync | null = null;
  #running = new Set<string>();
  #dueRunning: Promise<number> | null = null;
  readonly #verifiedMasters = new Map<string, MasterEvaluationView>();

  constructor(options: AdvisorHostOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
  }

  #nowInstant(): Instant {
    return instantFromDate(this.#now());
  }

  #ro(): DatabaseSync {
    if (!this.#readOnly) this.#readOnly = this.#o.openReadOnly();
    return this.#readOnly;
  }

  #write(report: SavedReport): ReportSummary {
    writeStructuredFileAtomic(join(this.#o.reportsDir, `${report.id}.json`), report);
    return summarize(report, this.#o.timeZone);
  }

  #knownAt(requested: string | null): Instant {
    const now = this.#nowInstant();
    if (requested === null) return now;
    if (requested > now) throw new HostCommandError("notice", "不能保存未来时间点的报告");
    return requested as Instant;
  }

  /** Recomputes a read-only Lynch evaluation at the current instant (used by unified master entry). */
  evaluateLynch(instrumentId: number, category: LynchCategory | null): LynchView {
    return evaluateLynchView(this.#o.db, {
      mode: this.#o.mode,
      instrumentId,
      knownAt: this.#nowInstant(),
      category,
      timeZone: this.#o.timeZone,
    });
  }

  /** Recomputes the evaluation deterministically at the requested cut-off; renderer-supplied report text is never trusted. */
  saveLynchReport(
    input: { instrumentId: number; category: LynchCategory | null; knownAt: string | null },
    taskId: string | null = null,
    slot: { readonly date: string; readonly catchUp: boolean; readonly reportId: string } | null = null,
  ) {
    const knownAt = this.#knownAt(input.knownAt);
    const view = evaluateLynchView(this.#o.db, {
      mode: this.#o.mode,
      instrumentId: input.instrumentId,
      knownAt,
      category: input.category,
      timeZone: this.#o.timeZone,
    });
    if (!view.verified || view.blocked) throw new HostCommandError("notice", "出处核对未通过，不能保存");
    return this.#write({
      kind: "lynch",
      id: slot?.reportId ?? `r${Date.now().toString(36)}${randomUUID().slice(0, 8)}`,
      title: `彼得·林奇评估：${view.displayName}${slot ? slotTitleSuffix(slot) : ""}`,
      savedAt: this.#nowInstant(),
      knownAt,
      taskId,
      slot: slot ? { date: slot.date, catchUp: slot.catchUp } : null,
      view,
    });
  }

  /** Deterministic, read-only local master evaluation (used in demo mode or when local AI is unavailable). */
  evaluateMasterOffline(input: {
    readonly masterId: NonLynchMasterId;
    readonly instrumentId: number;
    readonly knownAt?: string | null;
    readonly fallbackNotice?: string | null;
    readonly usage?: string;
  }): MasterEvaluationView {
    const knownAt = this.#knownAt(input.knownAt ?? null);
    const view = evaluateMasterOffline(this.#ro(), {
      mode: this.#o.mode,
      masterId: input.masterId,
      instrumentId: input.instrumentId,
      knownAt,
      timeZone: this.#o.timeZone,
      displayCurrency: this.#o.displayCurrency(),
      ...(input.fallbackNotice !== undefined ? { fallbackNotice: input.fallbackNotice } : {}),
      ...(input.usage !== undefined ? { usage: input.usage } : {}),
    });
    this.rememberVerifiedMaster(view);
    return view;
  }

  /** Caches a server-verified master evaluation so saving never trusts renderer-supplied report text. */
  rememberVerifiedMaster(view: MasterEvaluationView): void {
    if (!view.verified || view.blocked || !view.evaluationId || view.ledgerMode !== this.#o.mode) return;
    if (this.#verifiedMasters.has(view.evaluationId)) this.#verifiedMasters.delete(view.evaluationId);
    this.#verifiedMasters.set(view.evaluationId, view);
    while (this.#verifiedMasters.size > 40) {
      const oldest = this.#verifiedMasters.keys().next().value;
      if (oldest === undefined) break;
      this.#verifiedMasters.delete(oldest);
    }
  }

  /**
   * Saves a verified master evaluation report. Always reads from the host-side verified cache or recomputes locally;
   * renderer-supplied text or numbers are never trusted.
   */
  saveMasterReport(input: {
    readonly evaluationId: string | null;
    readonly masterId: NonLynchMasterId;
    readonly instrumentId: number;
    readonly knownAt: string | null;
  }): ReportSummary {
    const cached = input.evaluationId ? (this.#verifiedMasters.get(input.evaluationId) ?? null) : null;
    let view: MasterEvaluationView;
    if (cached && cached.masterId === input.masterId && cached.instrumentId === input.instrumentId) {
      view = cached;
    } else {
      const knownAt = this.#knownAt(input.knownAt);
      view = evaluateMasterOffline(this.#ro(), {
        mode: this.#o.mode,
        masterId: input.masterId,
        instrumentId: input.instrumentId,
        knownAt,
        timeZone: this.#o.timeZone,
        displayCurrency: this.#o.displayCurrency(),
      });
    }
    if (!view.verified || view.blocked) throw new HostCommandError("notice", "出处核对未通过，不能保存");
    return this.#write({
      kind: "master",
      id: `m${Date.now().toString(36)}${randomUUID().slice(0, 8)}`,
      title: `${view.masterName}评估：${view.displayName}`,
      savedAt: this.#nowInstant(),
      knownAt: view.knownAt,
      taskId: null,
      slot: null,
      view,
    });
  }

  async savePortfolioReport(
    input: { focus?: string | null; knownAt: string | null },
    taskId: string | null = null,
    slot: { readonly date: string; readonly catchUp: boolean; readonly reportId: string } | null = null,
  ): Promise<ReportSummary> {
    const knownAt = this.#knownAt(input.knownAt);
    const focus = input.focus?.trim() ? input.focus.trim() : null;
    const review = await evaluatePortfolioReview({
      db: this.#ro(),
      mode: this.#o.mode,
      knownAt,
      timeZone: this.#o.timeZone,
      displayCurrency: this.#o.displayCurrency(),
      focus,
      ...(this.#o.mode === "live" && this.#o.aiPortfolioNarrative ? { aiNarrative: this.#o.aiPortfolioNarrative } : {}),
    });
    const baseTitle = focus ? `整体持仓定期分析：${focus}` : "整体持仓定期分析";
    return this.#write({
      kind: "portfolio",
      id: slot?.reportId ?? `r${Date.now().toString(36)}${randomUUID().slice(0, 8)}`,
      title: `${baseTitle}${slot ? slotTitleSuffix(slot) : ""}`,
      savedAt: this.#nowInstant(),
      knownAt,
      taskId,
      slot: slot ? { date: slot.date, catchUp: slot.catchUp } : null,
      review,
    });
  }

  /** The local fixed-rule answer (read-only handle; never any outside service). */
  answerOffline(question: string, cutoff?: Instant, progress?: ProgressSink): Promise<QaAnswer> {
    const engine = new QaEngine({
      db: this.#ro(),
      mode: this.#o.mode,
      timeZone: this.#o.timeZone,
      displayCurrency: this.#o.displayCurrency(),
    });
    return engine.answer(question, this.#nowInstant(), cutoff, progress);
  }

  async saveQuestionReport(
    question: string,
    taskId: string | null = null,
    slot: { readonly date: string; readonly catchUp: boolean; readonly reportId: string } | null = null,
    requestedKnownAt: string | null = null,
  ): Promise<ReportSummary> {
    const knownAt = this.#knownAt(requestedKnownAt);
    const engine = new QaEngine({
      db: this.#ro(),
      mode: this.#o.mode,
      timeZone: this.#o.timeZone,
      displayCurrency: this.#o.displayCurrency(),
    });
    const answer = await engine.answer(question, knownAt);
    return this.#write({
      kind: "question",
      id: slot?.reportId ?? `r${Date.now().toString(36)}${randomUUID().slice(0, 8)}`,
      title: `持仓问答：${question}${slot ? slotTitleSuffix(slot) : ""}`,
      savedAt: this.#nowInstant(),
      knownAt,
      taskId,
      slot: slot ? { date: slot.date, catchUp: slot.catchUp } : null,
      answer,
    });
  }

  #tasks(): AnalysisTask[] {
    return readStructuredFile<AnalysisTask[]>(this.#o.tasksFile, [], isTaskList);
  }

  #saveTasks(tasks: readonly AnalysisTask[]): TaskListResult {
    writeStructuredFileAtomic(this.#o.tasksFile, tasks);
    const runs = readTaskRuns(this.#o.taskRunsFile);
    return { ledgerMode: this.#o.mode, tasks: tasks.map((t) => toTaskView(t, this.#o.timeZone, runs)) };
  }

  #putRun(record: TaskRunRecord): void {
    const runs = readTaskRuns(this.#o.taskRunsFile).filter((r) => r.slotKey !== record.slotKey);
    runs.push(record);
    // Keep the file small: newest 2000 records.
    runs.sort((a, b) => a.slotDate.localeCompare(b.slotDate));
    writeStructuredFileAtomic(this.#o.taskRunsFile, runs.slice(-2000));
  }

  taskRuns(): TaskRunRecord[] {
    return readTaskRuns(this.#o.taskRunsFile);
  }

  addTask(input: {
    kind: "portfolio" | "lynch" | "question";
    instrumentId?: number | null;
    category?: LynchCategory | null;
    question?: string | null;
    focus?: string | null;
    time: string;
  }): TaskListResult {
    const tasks = this.#tasks();
    if (tasks.length >= MAX_TASKS) throw new HostCommandError("notice", `最多 ${MAX_TASKS} 个定时任务`);
    let instrumentLabel: string | null = null;
    if (input.kind === "lynch") {
      const instrumentId = input.instrumentId ?? null;
      if (instrumentId === null) throw new HostCommandError("notice", "请选择要评估的标的");
      const row = this.#o.db.prepare("SELECT symbol, name, class FROM instrument WHERE id = ?").get(instrumentId) as
        | { symbol: string; name: string | null; class: string }
        | undefined;
      if (row?.class !== "equity") throw new HostCommandError("notice", "林奇评估只支持股票");
      instrumentLabel = row.name ? `${row.name}（${row.symbol}）` : row.symbol;
    } else if (input.kind === "question") {
      if (!input.question || input.question.trim().length === 0) {
        throw new HostCommandError("notice", "请填写问题");
      }
    }
    const focus = input.kind === "portfolio" ? input.focus?.trim() || null : null;
    tasks.push({
      id: `t${Date.now().toString(36)}${randomUUID().slice(0, 6)}`,
      kind: input.kind,
      instrumentId: input.kind === "lynch" ? (input.instrumentId ?? null) : null,
      instrumentLabel,
      category: input.kind === "lynch" ? (input.category ?? null) : null,
      question: input.kind === "question" ? (input.question?.trim() ?? null) : null,
      ...(focus !== null ? { focus } : {}),
      time: input.time,
      enabled: true,
      createdAt: this.#nowInstant(),
      lastRunAt: null,
      lastRunDate: null,
      lastResult: null,
    });
    return this.#saveTasks(tasks);
  }

  setTaskEnabled(id: string, enabled: boolean): TaskListResult {
    const tasks = this.#tasks();
    const idx = tasks.findIndex((t) => t.id === id);
    if (idx < 0) throw new HostCommandError("notice", "找不到这个定时任务");
    tasks[idx] = { ...(tasks[idx] as AnalysisTask), enabled };
    return this.#saveTasks(tasks);
  }

  deleteTask(id: string): TaskListResult {
    const tasks = this.#tasks();
    if (!tasks.some((t) => t.id === id)) throw new HostCommandError("notice", "找不到这个定时任务");
    return this.#saveTasks(tasks.filter((t) => t.id !== id));
  }

  async runTask(
    id: string,
  ): Promise<{ readonly tasks: TaskListResult; readonly report: ReportSummary | null; readonly message: string }> {
    const task = this.#tasks().find((t) => t.id === id);
    if (!task) throw new HostCommandError("notice", "找不到这个定时任务");
    if (this.#running.has(id)) throw new HostCommandError("notice", "任务运行中，请稍候");
    this.#running.add(id);
    let report: ReportSummary | null = null;
    let message: string;
    try {
      report =
        task.kind === "portfolio"
          ? await this.savePortfolioReport({ focus: task.focus ?? null, knownAt: null }, task.id)
          : task.kind === "lynch"
            ? this.saveLynchReport({ instrumentId: task.instrumentId ?? -1, category: task.category, knownAt: null }, task.id)
            : await this.saveQuestionReport(task.question ?? "", task.id);
      message = "已完成，报告已保存";
    } catch (error) {
      message = error instanceof HostCommandError && error.code === "notice" ? error.message : "运行失败，请重试";
    } finally {
      this.#running.delete(id);
    }
    const now = this.#now();
    const tasks = this.#tasks().map((t) =>
      t.id === id ? { ...t, lastRunAt: instantFromDate(now), lastResult: `立即运行：${message}` } : t,
    );
    return { tasks: this.#saveTasks(tasks), report, message };
  }

  /**
   * Processes every planned run (`taskId + day`) from the last processed day up to now, e.g. after the computer slept
   * for several days:
   * - a planned run within the catch-up window runs now (labelled 补跑 when late);
   * - older ones are recorded as 已跳过（休眠错过）;
   * - each planned run has one fixed report id, and an existing report for it is never generated again, so a crash
   *   between saving the report and updating the records cannot produce a second report.
   */
  runDueTasks(): Promise<number> {
    if (this.#dueRunning) return this.#dueRunning;
    const run = this.#runDueTasks().finally(() => {
      this.#dueRunning = null;
    });
    this.#dueRunning = run;
    return run;
  }

  async #runDueTasks(): Promise<number> {
    const now = this.#now();
    const nowMs = now.getTime();
    const tz = this.#o.timeZone;
    const today = localDate(now, tz);
    let ran = 0;
    for (const task of this.#tasks()) {
      if (!task.enabled) continue;
      const runs = readTaskRuns(this.#o.taskRunsFile).filter((r) => r.taskId === task.id);
      const terminal = runs.filter((r) => r.status === "ok" || r.status === "missed" || r.status === "failed");
      const lastDone = terminal.reduce<string | null>((acc, r) => (acc === null || r.slotDate > acc ? r.slotDate : acc), null);
      const createdDate = localDate(new Date(task.createdAt), tz);
      let day = lastDone ? addDaysLocal(lastDone, 1) : createdDate;
      // Older task files (before per-run records) only remember the last planned day they ran.
      if (runs.length === 0 && task.lastRunDate && task.lastRunDate >= day) day = addDaysLocal(task.lastRunDate, 1);
      let guardCount = 0;
      while (day <= today && guardCount < MAX_SLOTS_PER_PASS) {
        guardCount += 1;
        const slotDate = day;
        day = addDaysLocal(day, 1);
        const planned = localSlotInstant(slotDate, task.time, tz);
        if (planned > nowMs) break;
        if (planned < Date.parse(task.createdAt)) continue;
        const key = slotKeyOf(task.id, slotDate);
        const existing = runs.find((r) => r.slotKey === key);
        if (existing && (existing.status === "ok" || existing.status === "missed" || existing.status === "failed")) continue;
        const reportId = slotReportId(task.id, slotDate);
        const at = instantFromDate(this.#now());
        if (getReportOrNull(this.#o.reportsDir, reportId)) {
          // The report of this planned run was already saved (e.g. crash right after saving): never run it again.
          this.#putRun({
            slotKey: key,
            taskId: task.id,
            slotDate,
            status: "ok",
            catchUp: existing?.catchUp ?? false,
            reportId,
            updatedAt: at,
            message: "已完成",
          });
          continue;
        }
        if (nowMs - planned > CATCH_UP_WINDOW_MS) {
          this.#putRun({
            slotKey: key,
            taskId: task.id,
            slotDate,
            status: "missed",
            catchUp: false,
            reportId: null,
            updatedAt: at,
            message: "电脑休眠或关机错过了这次运行，超过补跑时限，已跳过",
          });
          continue;
        }
        const catchUp = nowMs - planned > LATE_AFTER_MS;
        this.#putRun({
          slotKey: key,
          taskId: task.id,
          slotDate,
          status: "running",
          catchUp,
          reportId,
          updatedAt: at,
          message: null,
        });
        let status: TaskRunStatus = "ok";
        let message = catchUp ? "补跑完成，报告已保存到历史列表" : "已完成，报告已保存";
        try {
          const slot = { date: slotDate, catchUp, reportId };
          // Every planned run reads the ledger exactly as it was at its planned time — on time, a few minutes late or
          // caught up days later — so it never sees data recorded afterwards. (Only 「立即试跑」 uses the current time.)
          const plannedAt = scheduledKnownAt(planned);
          if (task.kind === "portfolio") {
            await this.savePortfolioReport({ focus: task.focus ?? null, knownAt: plannedAt }, task.id, slot);
          } else if (task.kind === "lynch") {
            this.saveLynchReport(
              { instrumentId: task.instrumentId ?? -1, category: task.category, knownAt: plannedAt },
              task.id,
              slot,
            );
          } else {
            await this.saveQuestionReport(task.question ?? "", task.id, slot, plannedAt);
          }
          this.#o.afterSlotReportSaved?.(key);
        } catch (error) {
          if (error instanceof SimulatedCrash) throw error;
          status = "failed";
          message = error instanceof HostCommandError && error.code === "notice" ? error.message : "运行失败，请重试";
        }
        this.#putRun({
          slotKey: key,
          taskId: task.id,
          slotDate,
          status,
          catchUp,
          reportId: status === "ok" ? reportId : null,
          updatedAt: instantFromDate(this.#now()),
          message,
        });
        const doneAt = this.#now();
        const tasks = this.#tasks().map((t) =>
          t.id === task.id ? { ...t, lastRunAt: instantFromDate(doneAt), lastRunDate: slotDate, lastResult: message } : t,
        );
        writeStructuredFileAtomic(this.#o.tasksFile, tasks);
        ran += 1;
      }
    }
    return ran;
  }

  close(): void {
    try {
      this.#readOnly?.close();
    } catch {
      // ignore
    }
    this.#readOnly = null;
  }
}
