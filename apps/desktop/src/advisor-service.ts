import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { HostCommandError } from "@chaosland/host/protocol";
import { type Currency, type Instant, instantFromDate } from "@chaosland/kernel";
import type { LynchCategory } from "@chaosland/lynch";
import { evaluateLynchView, type LynchView, type QaAnswer, QaEngine } from "./advisor-engine.js";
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
      readonly view: LynchView;
    }
  | {
      readonly kind: "question";
      readonly id: string;
      readonly title: string;
      readonly savedAt: string;
      readonly knownAt: string;
      readonly taskId: string | null;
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

export type TaskView = AnalysisTask & {
  readonly title: string;
  readonly lastRunTime: string | null;
  readonly scheduleLabel: string;
};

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

function toTaskView(t: AnalysisTask, timeZone: string): TaskView {
  return {
    ...t,
    title: taskTitle(t),
    lastRunTime: t.lastRunAt ? formatLocalTime(t.lastRunAt, timeZone) : null,
    scheduleLabel: `${t.enabled ? "每天" : "已暂停，原定每天"} ${t.time}`,
  };
}

function summarize(r: SavedReport, timeZone: string): ReportSummary {
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    savedTime: formatLocalTime(r.savedAt, timeZone),
    knownTime: formatLocalTime(r.knownAt, timeZone),
    headline:
      r.kind === "lynch" ? `总分 ${r.view.score100} 分 · ${r.view.verdictLabel}` : r.answer.answered ? "已回答" : "未能回答",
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

export function getReport(reportsDir: string, id: string): SavedReport {
  if (!REPORT_ID_RE.test(id)) throw new HostCommandError("notice", "找不到这份报告");
  const r = readReportFile(reportsDir, id);
  if (!r) throw new HostCommandError("notice", "找不到这份报告，可能已经被删除");
  return r;
}

export function listTasks(mode: LedgerMode, tasksFile: string, timeZone: string): TaskListResult {
  const tasks = readStructuredFile<AnalysisTask[]>(tasksFile, [], isTaskList);
  return { ledgerMode: mode, tasks: tasks.map((t) => toTaskView(t, timeZone)) };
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
  readonly timeZone: string;
  readonly displayCurrency: () => Currency;
  readonly now?: () => Date;
};

export class AdvisorHostService {
  readonly #o: AdvisorHostOptions;
  readonly #now: () => Date;
  #readOnly: DatabaseSync | null = null;
  #running = new Set<string>();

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
  ) {
    const knownAt = this.#knownAt(input.knownAt);
    const view = evaluateLynchView(this.#o.db, {
      mode: this.#o.mode,
      instrumentId: input.instrumentId,
      knownAt,
      category: input.category,
      timeZone: this.#o.timeZone,
    });
    if (!view.verified) throw new HostCommandError("notice", "这份评估没有通过出处核对，不能保存");
    return this.#write({
      kind: "lynch",
      id: `r${Date.now().toString(36)}${randomUUID().slice(0, 8)}`,
      title: `彼得·林奇评估：${view.displayName}`,
      savedAt: this.#nowInstant(),
      knownAt,
      taskId,
      view,
    });
  }

  async saveQuestionReport(question: string, taskId: string | null = null): Promise<ReportSummary> {
    const knownAt = this.#nowInstant();
    const engine = new QaEngine({
      db: this.#ro(),
      mode: this.#o.mode,
      timeZone: this.#o.timeZone,
      displayCurrency: this.#o.displayCurrency(),
    });
    const answer = await engine.answer(question, knownAt, false);
    return this.#write({
      kind: "question",
      id: `r${Date.now().toString(36)}${randomUUID().slice(0, 8)}`,
      title: `持仓问答：${question}`,
      savedAt: this.#nowInstant(),
      knownAt,
      taskId,
      answer,
    });
  }

  #tasks(): AnalysisTask[] {
    return readStructuredFile<AnalysisTask[]>(this.#o.tasksFile, [], isTaskList);
  }

  #saveTasks(tasks: readonly AnalysisTask[]): TaskListResult {
    writeStructuredFileAtomic(this.#o.tasksFile, tasks);
    return { ledgerMode: this.#o.mode, tasks: tasks.map((t) => toTaskView(t, this.#o.timeZone)) };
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
      t.id === id
        ? { ...t, lastRunAt: instantFromDate(now), lastRunDate: localDate(now, this.#o.timeZone), lastResult: message }
        : t,
    );
    return { tasks: this.#saveTasks(tasks), report, message };
  }

  /** Runs every enabled task whose daily time has passed today and that has not run yet today. */
  async runDueTasks(): Promise<number> {
    const now = this.#now();
    const today = localDate(now, this.#o.timeZone);
    const hm = new Intl.DateTimeFormat("en-GB", { timeZone: this.#o.timeZone, hour: "2-digit", minute: "2-digit", hour12: false })
      .format(now)
      .replace(/^24/, "00");
    let ran = 0;
    for (const task of this.#tasks()) {
      if (!task.enabled || task.lastRunDate === today || task.time > hm) continue;
      await this.runTask(task.id);
      ran += 1;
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
