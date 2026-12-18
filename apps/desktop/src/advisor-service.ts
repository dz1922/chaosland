import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { HostCommandError } from "@chaosland/host/protocol";
import { type Currency, type Instant, instantFromDate } from "@chaosland/kernel";
import type { LynchCategory } from "@chaosland/lynch";
import { evaluateLynchView, formatAmount, type LynchView, type QaAnswer, QaEngine } from "./advisor-engine.js";
import { formatLocalTime, localDate } from "./cognition-service.js";
import { readStructuredFile, writeStructuredFileAtomic } from "./data-layout.js";
import type { LedgerMode } from "./desktop-protocol.js";

// Saved advisor reports and 定时分析任务. Reports and the task list are written only by `chaosland-host`
// (atomic file replace); `chaosland-reader` lists and opens them read-only.

export type SavedReport =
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
    };

export type ReportSummary = {
  readonly id: string;
  readonly kind: "lynch" | "question";
  readonly title: string;
  readonly savedTime: string;
  readonly knownTime: string;
  readonly headline: string;
  readonly fromTask: boolean;
};

export type ReportListResult = { readonly ledgerMode: LedgerMode; readonly reports: readonly ReportSummary[] };

export type AnalysisTask = {
  readonly id: string;
  readonly kind: "lynch" | "question";
  readonly instrumentId: number | null;
  readonly instrumentLabel: string | null;
  readonly category: LynchCategory | null;
  readonly question: string | null;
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
        ((t as AnalysisTask).kind === "lynch" || (t as AnalysisTask).kind === "question") &&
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
    ((r.kind === "lynch" && typeof (r as { view?: unknown }).view === "object") ||
      (r.kind === "question" && typeof (r as { answer?: unknown }).answer === "object"))
  );
}

function taskTitle(t: AnalysisTask): string {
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

/** Headline score of a saved Lynch report on the 10-point scale (older reports stored a 100-point figure). */
function lynchHeadlineScore(view: LynchView): string {
  if (typeof view.scoreText === "string" && view.scoreText.length > 0) return view.scoreText;
  const legacy = (view as { score100?: unknown }).score100;
  if (typeof legacy === "string" && /^\d+$/.test(legacy)) return formatAmount(String(Number(legacy) / 10), 1);
  return "—";
}

function summarize(r: SavedReport, timeZone: string): ReportSummary {
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    savedTime: formatLocalTime(r.savedAt, timeZone),
    knownTime: formatLocalTime(r.knownAt, timeZone),
    headline:
      r.kind === "lynch"
        ? `总分 ${lynchHeadlineScore(r.view)} / 10 分 · ${r.view.verdictLabel}`
        : r.answer.answered
          ? "已回答"
          : "未能回答",
    fromTask: r.taskId !== null,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Reader side
// ---------------------------------------------------------------------------------------------------------------

export function listReports(mode: LedgerMode, reportsDir: string, timeZone: string): ReportListResult {
  if (!existsSync(reportsDir)) return { ledgerMode: mode, reports: [] };
  const reports: SavedReport[] = [];
  for (const name of readdirSync(reportsDir)) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (!REPORT_ID_RE.test(id)) continue;
    const r = readReportFile(reportsDir, id);
    if (r) reports.push(r);
  }
  reports.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  return { ledgerMode: mode, reports: reports.slice(0, MAX_REPORTS_LISTED).map((r) => summarize(r, timeZone)) };
}

function readReportFile(reportsDir: string, id: string): SavedReport | null {
  const path = join(reportsDir, `${id}.json`);
  try {
    if (!lstatSync(path).isFile()) return null;
  } catch {
    return null;
  }
  const r = readStructuredFile<SavedReport | null>(path, null, (v): v is SavedReport | null => v === null || isSavedReport(v));
  return r && r.id === id ? r : null;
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
  if (!r) throw new HostCommandError("notice", "找不到这份报告，可能已经被删除");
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
  /** Test seam: a failure injected right after a planned run's report was saved (simulates a crash). */
  readonly afterSlotReportSaved?: (slotKey: string) => void;
};

export class AdvisorHostService {
  readonly #o: AdvisorHostOptions;
  readonly #now: () => Date;
  #readOnly: DatabaseSync | null = null;
  #running = new Set<string>();
  #dueRunning: Promise<number> | null = null;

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
    if (!view.verified || view.blocked) throw new HostCommandError("notice", "这份评估没有通过出处核对，不能保存");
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

  /** The local fixed-rule answer (read-only handle; never any outside service). */
  answerOffline(question: string): Promise<QaAnswer> {
    const engine = new QaEngine({
      db: this.#ro(),
      mode: this.#o.mode,
      timeZone: this.#o.timeZone,
      displayCurrency: this.#o.displayCurrency(),
    });
    return engine.answer(question, this.#nowInstant());
  }

  async saveQuestionReport(
    question: string,
    taskId: string | null = null,
    slot: { readonly date: string; readonly catchUp: boolean; readonly reportId: string } | null = null,
  ): Promise<ReportSummary> {
    const knownAt = this.#nowInstant();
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
    kind: "lynch" | "question";
    instrumentId: number | null;
    category: LynchCategory | null;
    question: string | null;
    time: string;
  }): TaskListResult {
    const tasks = this.#tasks();
    if (tasks.length >= MAX_TASKS) throw new HostCommandError("notice", `最多只能保存 ${MAX_TASKS} 个定时任务`);
    let instrumentLabel: string | null = null;
    if (input.kind === "lynch") {
      if (input.instrumentId === null) throw new HostCommandError("notice", "请选择要评估的标的");
      const row = this.#o.db.prepare("SELECT symbol, name, class FROM instrument WHERE id = ?").get(input.instrumentId) as
        | { symbol: string; name: string | null; class: string }
        | undefined;
      if (row?.class !== "equity") throw new HostCommandError("notice", "这个标的暂时不支持彼得·林奇评估");
      instrumentLabel = row.name ? `${row.name}（${row.symbol}）` : row.symbol;
    } else if (!input.question || input.question.trim().length === 0) {
      throw new HostCommandError("notice", "请填写要定时回答的问题");
    }
    tasks.push({
      id: `t${Date.now().toString(36)}${randomUUID().slice(0, 6)}`,
      kind: input.kind,
      instrumentId: input.kind === "lynch" ? input.instrumentId : null,
      instrumentLabel,
      category: input.kind === "lynch" ? input.category : null,
      question: input.kind === "question" ? (input.question?.trim() ?? null) : null,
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
    if (this.#running.has(id)) throw new HostCommandError("notice", "这个任务正在运行，请稍候");
    this.#running.add(id);
    let report: ReportSummary | null = null;
    let message: string;
    try {
      report =
        task.kind === "lynch"
          ? this.saveLynchReport({ instrumentId: task.instrumentId ?? -1, category: task.category, knownAt: null }, task.id)
          : await this.saveQuestionReport(task.question ?? "", task.id);
      message = "已完成，报告已保存到历史列表";
    } catch (error) {
      message = error instanceof HostCommandError && error.code === "notice" ? error.message : "运行失败，请稍后再试";
    } finally {
      this.#running.delete(id);
    }
    const now = this.#now();
    const tasks = this.#tasks().map((t) =>
      t.id === id ? { ...t, lastRunAt: instantFromDate(now), lastResult: `试跑：${message}` } : t,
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
        let message = catchUp ? "补跑完成，报告已保存到历史列表" : "已完成，报告已保存到历史列表";
        try {
          const slot = { date: slotDate, catchUp, reportId };
          if (task.kind === "lynch") {
            // A late run evaluates the ledger as it was at the planned time (never data recorded afterwards).
            this.saveLynchReport(
              {
                instrumentId: task.instrumentId ?? -1,
                category: task.category,
                knownAt: catchUp ? instantFromDate(new Date(planned)) : null,
              },
              task.id,
              slot,
            );
          } else {
            await this.saveQuestionReport(task.question ?? "", task.id, slot);
          }
          this.#o.afterSlotReportSaved?.(key);
        } catch (error) {
          if (error instanceof SimulatedCrash) throw error;
          status = "failed";
          message = error instanceof HostCommandError && error.code === "notice" ? error.message : "运行失败，请稍后再试";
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
