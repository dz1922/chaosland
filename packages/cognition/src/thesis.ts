/**
 * The "持仓逻辑" file format (04b §1): a small structured header between `---` lines followed by the user's own words.
 *
 *   ---
 *   instrument: NVDA
 *   status: holding            # watching | holding | exited
 *   since: 2026-03-02
 *   review_by: 2027-03-01      # or null
 *   falsifiers:
 *     - "数据中心营收连续两季同比下滑"
 *   ---
 *   ## 为什么买
 *   ……
 *
 * Only this fixed subset is understood (no general YAML); unknown header keys are preserved verbatim.
 */

import { CognitionError } from "./errors.js";

export type ThesisStatus = "watching" | "holding" | "exited";
export const THESIS_STATUSES: readonly ThesisStatus[] = ["watching", "holding", "exited"];

export type ThesisFrontmatter = {
  readonly instrument: string;
  readonly status: ThesisStatus;
  /** `YYYY-MM-DD`. */
  readonly since: string;
  /** `YYYY-MM-DD` or null. */
  readonly reviewBy: string | null;
  readonly falsifiers: readonly string[];
};

export type ThesisFieldKey = "instrument" | "status" | "since" | "review_by" | "falsifiers";
export const THESIS_FIELD_KEYS: readonly ThesisFieldKey[] = ["instrument", "status", "since", "review_by", "falsifiers"];

export type LineSpan = { readonly startLine: number; readonly endLine: number };

export type ThesisSection = {
  readonly heading: string;
  readonly level: number;
  /** 1-based line of the heading. */
  readonly line: number;
  /** 1-based last line belonging to the section (inclusive). */
  readonly endLine: number;
};

export type ParsedThesis = {
  readonly frontmatter: ThesisFrontmatter;
  /** 1-based line spans of each known header key (value line plus list items). */
  readonly fields: Readonly<Partial<Record<ThesisFieldKey, LineSpan>>>;
  /** 1-based line of each falsifier, in the same order as `frontmatter.falsifiers`. */
  readonly falsifierLines: readonly number[];
  /** Unknown header keys, preserved verbatim. */
  readonly extraKeys: readonly { readonly key: string; readonly span: LineSpan }[];
  /** 1-based line of the closing `---`. */
  readonly frontmatterEndLine: number;
  /** 1-based first line of the free-text part (may be `lineCount + 1` when empty). */
  readonly bodyStartLine: number;
  readonly body: string;
  readonly sections: readonly ThesisSection[];
  readonly lines: readonly string[];
};

export type ThesisParseResult =
  | { readonly ok: true; readonly value: ParsedThesis }
  | { readonly ok: false; readonly error: { readonly message: string; readonly line: number } };

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const KEY_LINE = /^([A-Za-z_][A-Za-z0-9_]*)\s*:(.*)$/;
const LIST_ITEM = /^\s+-(?:\s+(.*))?$/;
const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(2000, 0, 1));
  probe.setUTCFullYear(year, month - 1, day);
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/** Splits file content into lines (1-based by index + 1); a single trailing newline does not create an extra line. */
export function splitLines(content: string): string[] {
  if (content.length === 0) return [];
  const raw = content.split("\n");
  if (raw[raw.length - 1] === "") raw.pop();
  return raw.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function stripComment(text: string): string {
  // A comment starts at '#' preceded by whitespace (or at the very start).
  const match = /(^|\s)#/.exec(text);
  return (match ? text.slice(0, match.index) : text).trim();
}

/**
 * Like `stripComment`, but a '#' inside a double- or single-quoted part (e.g. `["第 #1 条", 'a # b']`) is text,
 * not the start of a comment. Returns null if a quote is left open.
 */
function stripCommentOutsideQuotes(text: string): string | null {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === '"') {
      if (ch === "\\") i += 1;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(text[i - 1] ?? ""))) return text.slice(0, i).trim();
  }
  return quote === null ? text.trim() : null;
}

/** Plain-language names of the header keys, used in messages for ordinary users. */
const FIELD_LABELS: Readonly<Record<ThesisFieldKey, string>> = {
  instrument: "证券代码",
  status: "状态",
  since: "开始日期",
  review_by: "复看日期",
  falsifiers: "证伪条件",
};

const STATUS_HINT = "状态只能填写 watching（观察中）、holding（持有中）或 exited（已结束）";

type ScalarResult = { readonly ok: true; readonly value: string | null } | { readonly ok: false };

/** Parses a scalar header value: double-quoted (JSON escapes), single-quoted ('' escape), or plain (with `# comment`). */
function parseScalar(rawValue: string): ScalarResult {
  const text = rawValue.trim();
  if (text.startsWith('"')) {
    let i = 1;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') break;
      i += 1;
    }
    if (i >= text.length) return { ok: false };
    const rest = text.slice(i + 1).trim();
    if (rest.length > 0 && !rest.startsWith("#")) return { ok: false };
    try {
      const parsed = JSON.parse(text.slice(0, i + 1)) as unknown;
      return typeof parsed === "string" ? { ok: true, value: parsed } : { ok: false };
    } catch {
      return { ok: false };
    }
  }
  if (text.startsWith("'")) {
    let out = "";
    let i = 1;
    for (;;) {
      if (i >= text.length) return { ok: false };
      const ch = text[i];
      if (ch === "'") {
        if (text[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        break;
      }
      out += ch;
      i += 1;
    }
    const rest = text.slice(i + 1).trim();
    if (rest.length > 0 && !rest.startsWith("#")) return { ok: false };
    return { ok: true, value: out };
  }
  const plain = stripComment(text);
  if (plain === "" || plain === "~" || plain === "null") return { ok: true, value: null };
  return { ok: true, value: plain };
}

function fail(message: string, line: number): ThesisParseResult {
  return { ok: false, error: { message, line } };
}

function findSections(lines: readonly string[], bodyStartLine: number): ThesisSection[] {
  const headings: Array<{ heading: string; level: number; line: number }> = [];
  for (let i = bodyStartLine - 1; i < lines.length; i += 1) {
    const match = HEADING.exec(lines[i] ?? "");
    if (match) headings.push({ heading: (match[2] ?? "").trim(), level: (match[1] ?? "").length, line: i + 1 });
  }
  return headings.map((h, idx) => {
    let endLine = lines.length;
    for (let j = idx + 1; j < headings.length; j += 1) {
      const next = headings[j];
      if (next && next.level <= h.level) {
        endLine = next.line - 1;
        break;
      }
    }
    return { ...h, endLine };
  });
}

export function parseThesis(content: string): ThesisParseResult {
  if (typeof content !== "string") return fail("内容不是文字", 1);
  const lines = splitLines(content);
  if (lines[0]?.trim() !== "---") return fail("开头缺少基本信息：第一行应该只有三个短横线", 1);
  let closing = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if ((lines[i] ?? "").trim() === "---") {
      closing = i;
      break;
    }
  }
  if (closing < 0) return fail("基本信息没有结束：基本信息之后应有一行只有三个短横线", lines.length);

  const fields: Partial<Record<ThesisFieldKey, LineSpan>> = {};
  const values: Partial<Record<Exclude<ThesisFieldKey, "falsifiers">, string | null>> = {};
  const falsifiers: string[] = [];
  const falsifierLines: number[] = [];
  const extraKeys: Array<{ key: string; span: LineSpan }> = [];

  let i = 1;
  while (i < closing) {
    const lineNo = i + 1;
    const line = lines[i] ?? "";
    if (line.trim() === "" || line.trim().startsWith("#")) {
      i += 1;
      continue;
    }
    const match = KEY_LINE.exec(line);
    if (!match || /^\s/.test(line)) return fail(`第 ${lineNo} 行看不懂，请检查这一行的写法`, lineNo);
    const key = match[1] ?? "";
    const rest = match[2] ?? "";
    // Collect indented continuation lines (list items / comments) that belong to this key.
    let end = i;
    while (end + 1 < closing) {
      const next = lines[end + 1] ?? "";
      if (next.trim() === "" || /^\s/.test(next)) {
        end += 1;
        continue;
      }
      break;
    }
    // Trim trailing blank lines from the span.
    while (end > i && (lines[end] ?? "").trim() === "") end -= 1;
    const span: LineSpan = { startLine: lineNo, endLine: end + 1 };

    if (!(THESIS_FIELD_KEYS as readonly string[]).includes(key)) {
      extraKeys.push({ key, span });
      i = end + 1;
      continue;
    }
    const fieldKey = key as ThesisFieldKey;
    if (fields[fieldKey]) return fail(`第 ${lineNo} 行重复填写了${FIELD_LABELS[fieldKey]}`, lineNo);
    fields[fieldKey] = span;

    if (fieldKey === "falsifiers") {
      const inline = stripCommentOutsideQuotes(rest);
      if (inline === null) return fail(`第 ${lineNo} 行的证伪条件少了一个引号`, lineNo);
      if (inline !== "") {
        if (inline === "[]") {
          // explicit empty list
        } else {
          let parsed: unknown;
          try {
            parsed = JSON.parse(inline);
          } catch {
            return fail(`第 ${lineNo} 行的证伪条件写法看不懂，请写成一行一条`, lineNo);
          }
          if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string")) {
            return fail(`第 ${lineNo} 行的证伪条件写法看不懂，请写成一行一条`, lineNo);
          }
          for (const v of parsed as string[]) {
            falsifiers.push(v);
            falsifierLines.push(lineNo);
          }
        }
        for (let k = i + 1; k <= end; k += 1) {
          const extra = (lines[k] ?? "").trim();
          if (extra !== "" && !extra.startsWith("#")) return fail(`第 ${k + 1} 行看不懂，请检查这一行的写法`, k + 1);
        }
      } else {
        for (let k = i + 1; k <= end; k += 1) {
          const itemLine = lines[k] ?? "";
          if (itemLine.trim() === "" || itemLine.trim().startsWith("#")) continue;
          const item = LIST_ITEM.exec(itemLine);
          if (!item) return fail(`第 ${k + 1} 行的证伪条件写法看不懂，请写成一行一条`, k + 1);
          const scalar = parseScalar(item[1] ?? "");
          if (!scalar.ok || scalar.value === null || scalar.value.trim() === "") {
            return fail(`第 ${k + 1} 行的证伪条件是空的，或写法看不懂`, k + 1);
          }
          falsifiers.push(scalar.value);
          falsifierLines.push(k + 1);
        }
      }
    } else {
      for (let k = i + 1; k <= end; k += 1) {
        const extra = (lines[k] ?? "").trim();
        if (extra !== "" && !extra.startsWith("#")) return fail(`第 ${k + 1} 行看不懂，请检查这一行的写法`, k + 1);
      }
      const scalar = parseScalar(rest);
      if (!scalar.ok) return fail(`第 ${lineNo} 行的${FIELD_LABELS[fieldKey]}写法看不懂`, lineNo);
      values[fieldKey] = scalar.value;
    }
    i = end + 1;
  }

  const instrument = values.instrument;
  if (typeof instrument !== "string" || instrument.trim() === "") {
    return fail("缺少证券代码", fields.instrument?.startLine ?? 1);
  }
  const status = values.status;
  if (typeof status !== "string" || !(THESIS_STATUSES as readonly string[]).includes(status)) {
    return fail(STATUS_HINT, fields.status?.startLine ?? 1);
  }
  const since = values.since;
  if (!isCalendarDate(since)) {
    return fail("开始日期应写成 年-月-日，例如 2026-03-02", fields.since?.startLine ?? 1);
  }
  const reviewBy = values.review_by ?? null;
  if (reviewBy !== null && !isCalendarDate(reviewBy)) {
    return fail("复看日期应写成 年-月-日，或者留空", fields.review_by?.startLine ?? 1);
  }

  const bodyStartLine = closing + 2;
  const bodyLines = lines.slice(closing + 1);
  return {
    ok: true,
    value: {
      frontmatter: {
        instrument: instrument.trim(),
        status: status as ThesisStatus,
        since,
        reviewBy,
        falsifiers,
      },
      fields,
      falsifierLines,
      extraKeys,
      frontmatterEndLine: closing + 1,
      bodyStartLine,
      body: bodyLines.length > 0 ? `${bodyLines.join("\n")}\n` : "",
      sections: findSections(lines, bodyStartLine),
      lines,
    },
  };
}

function quote(value: string): string {
  return JSON.stringify(value);
}

function invalid(message: string): CognitionError {
  return new CognitionError("INVALID_THESIS", message);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what we reject
const CONTROL_CHARS = /[\u0000-\u001f\u007f\u2028\u2029]/;
const INSTRUMENT_TEXT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,30}[A-Za-z0-9])?$/;

/** Checks the value of one header key before it is written, so a save can never produce an unreadable header. */
function validateField(key: ThesisFieldKey, fm: ThesisFrontmatter): void {
  switch (key) {
    case "instrument":
      if (typeof fm.instrument !== "string" || !INSTRUMENT_TEXT.test(fm.instrument)) throw invalid("证券代码不正确");
      return;
    case "status":
      if (!(THESIS_STATUSES as readonly string[]).includes(fm.status)) throw invalid(STATUS_HINT);
      return;
    case "since":
      if (!isCalendarDate(fm.since)) throw invalid("开始日期应写成 年-月-日，例如 2026-03-02");
      return;
    case "review_by":
      if (fm.reviewBy !== null && !isCalendarDate(fm.reviewBy)) throw invalid("复看日期应写成 年-月-日，或者留空");
      return;
    case "falsifiers":
      if (
        !Array.isArray(fm.falsifiers) ||
        fm.falsifiers.length > 50 ||
        !fm.falsifiers.every((f) => typeof f === "string" && f.trim() !== "" && f.length <= 500 && !CONTROL_CHARS.test(f))
      ) {
        throw invalid("每条证伪条件应为不空的一行文字");
      }
      return;
  }
}

/** Canonical header lines for one key (the value is checked first). */
export function serializeField(key: ThesisFieldKey, fm: ThesisFrontmatter): string[] {
  validateField(key, fm);
  switch (key) {
    case "instrument":
      return [`instrument: ${fm.instrument}`];
    case "status":
      return [`status: ${fm.status}`];
    case "since":
      return [`since: ${fm.since}`];
    case "review_by":
      return [`review_by: ${fm.reviewBy ?? "null"}`];
    case "falsifiers":
      return fm.falsifiers.length === 0 ? ["falsifiers: []"] : ["falsifiers:", ...fm.falsifiers.map((f) => `  - ${quote(f)}`)];
  }
}

export function validateFrontmatter(fm: ThesisFrontmatter): void {
  for (const key of THESIS_FIELD_KEYS) validateField(key, fm);
}

/** Canonical file content for a thesis. `body` is kept verbatim (a trailing newline is ensured). */
export function serializeThesis(fm: ThesisFrontmatter, body: string): string {
  validateFrontmatter(fm);
  if (typeof body !== "string" || body.includes("\u0000") || /^---\s*$/m.test(body)) {
    throw invalid("正文里不能有只含三个短横线的一行");
  }
  const header = THESIS_FIELD_KEYS.flatMap((key) => serializeField(key, fm));
  const normalizedBody = body.length === 0 || body.endsWith("\n") ? body : `${body}\n`;
  return `---\n${header.join("\n")}\n---\n${normalizedBody}`;
}
