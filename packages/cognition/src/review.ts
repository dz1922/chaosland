import type { DatabaseSync } from "node:sqlite";
import { CognitionError } from "./errors.js";
import { instrumentFromPath, noteKind } from "./paths.js";
import { collectLiveNotes } from "./scan.js";
import { isCalendarDate, parseThesis } from "./thesis.js";
import { noteUri } from "./uri.js";

export type ReviewReminderState = "overdue" | "due_today" | "upcoming";

export type ReviewReminder = {
  readonly instrument: string;
  readonly notePath: string;
  readonly revision: number;
  /** `YYYY-MM-DD`. */
  readonly reviewBy: string;
  /** Days until the review date (negative when overdue). */
  readonly daysLeft: number;
  readonly state: ReviewReminderState;
  /** Plain-language reminder for the user. */
  readonly message: string;
  /** Points at the review date line of the saved version. */
  readonly noteUri: string;
};

export type ListDueReviewsInput = {
  /** Ledger connection (a read-only reader is enough). */
  readonly db: DatabaseSync;
  readonly notesDir: string;
  /** Today's local date, `YYYY-MM-DD`. */
  readonly today: string;
  /** Remind this many days ahead of the review date. Default 7. */
  readonly leadDays?: number;
};

function dayNumber(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return Math.round(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1) / 86_400_000);
}

function reminderMessage(instrument: string, reviewBy: string, daysLeft: number): string {
  if (daysLeft < 0) {
    return `${instrument} 的持仓逻辑已经过了复看日期（${reviewBy}，已过 ${-daysLeft} 天）。建议重新看一遍，确认当初买入的理由是否还成立。`;
  }
  if (daysLeft === 0) {
    return `${instrument} 的持仓逻辑今天到了复看日期。建议重新看一遍，确认当初买入的理由是否还成立。`;
  }
  return `${instrument} 的持仓逻辑还有 ${daysLeft} 天到复看日期（${reviewBy}），到时记得重新看一遍。`;
}

/**
 * "到期复看" reminders (C11-3, 04b §4): theses that are still `holding` and whose `review_by` is past, today,
 * or within `leadDays`. Watching/exited theses and anything in `archive/` are skipped. Sorted most urgent first.
 */
export function listDueReviews(input: ListDueReviewsInput): ReviewReminder[] {
  if (!isCalendarDate(input.today)) throw new CognitionError("INVALID_DATE", "日期不正确");
  const leadDays = input.leadDays ?? 7;
  if (!Number.isSafeInteger(leadDays) || leadDays < 0 || leadDays > 3650) {
    throw new CognitionError("INVALID_DATE", "提前提醒的天数不正确");
  }
  const today = dayNumber(input.today);
  const out: ReviewReminder[] = [];
  for (const note of collectLiveNotes(input.db, input.notesDir)) {
    if (noteKind(note.notePath) !== "thesis") continue;
    const parsed = parseThesis(note.revision.content);
    if (!parsed.ok) continue;
    const { frontmatter, fields } = parsed.value;
    if (frontmatter.status !== "holding" || frontmatter.reviewBy === null) continue;
    const daysLeft = dayNumber(frontmatter.reviewBy) - today;
    if (daysLeft > leadDays) continue;
    const instrument = instrumentFromPath(note.notePath) ?? frontmatter.instrument;
    out.push({
      instrument,
      notePath: note.notePath,
      revision: note.revision.revision,
      reviewBy: frontmatter.reviewBy,
      daysLeft,
      state: daysLeft < 0 ? "overdue" : daysLeft === 0 ? "due_today" : "upcoming",
      message: reminderMessage(instrument, frontmatter.reviewBy, daysLeft),
      noteUri: noteUri(note.notePath, note.revision.revision, fields.review_by?.startLine ?? 1),
    });
  }
  return out.sort((a, b) => a.daysLeft - b.daysLeft || a.instrument.localeCompare(b.instrument));
}
