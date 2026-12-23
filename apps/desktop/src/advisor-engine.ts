import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type AiProviderId,
  cliDiscoveryOptions,
  createReadOnlyMcpTools,
  detectLocalProviders,
  type FactRecord,
  formatDataCutoffFooter,
  type LocalProviderDetection,
  locateCliPrograms,
  SessionFactRegistry,
  verifyNumericProvenance,
} from "@chaosland/ai";
import { parseThesis, splitLines, thesisPath } from "@chaosland/cognition";
import { HostCommandError } from "@chaosland/host/protocol";
import type { Currency, Instant } from "@chaosland/kernel";
import { isNoteTombstone, readNoteRevisionAt } from "@chaosland/ledger";
import {
  BLOCK_A_ITEMS,
  BLOCK_K_ITEMS,
  type BlockAItemId,
  type BlockKItemId,
  buildLynchReport,
  defaultLynchManifest,
  evaluateInstrumentFromLedger,
  FALSIFIER_STATUS_LABELS,
  LYNCH_CATEGORIES,
  LYNCH_CATEGORY_LABELS,
  type LynchCategory,
  type LynchJudgment,
  type LynchJudgments,
  type LynchThesisInput,
  MARK_LABELS,
  normalizeSymbol,
  type ThesisLine,
  verifyLynchReport,
} from "@chaosland/lynch";
import { type ProgressSink, type ToolTrace, ToolTraceLog, verificationTrace } from "./chat-progress.js";
import { formatLocalTime } from "./cognition-service.js";
import type { LedgerMode } from "./desktop-protocol.js";

// 投资顾问 engine: Peter Lynch evaluation views and the deterministic, read-only 持仓问答. Everything here only
// reads (the ledger handle may be read-only); numbers shown to the user always come with a clickable source.

// ---------------------------------------------------------------------------------------------------------------
// Shared view types
// ---------------------------------------------------------------------------------------------------------------

export type ReportSegment =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "fact"; readonly factId: string }
  | { readonly type: "method"; readonly label: string }
  | { readonly type: "note"; readonly instrument: string; readonly revision: number; readonly line: number };

/** One original ledger snapshot line behind a number (the drawer's 账户明细 cards). */
export type FactAccountDetail = {
  readonly accountName: string;
  readonly valuedDisplay: string;
  readonly snapshotRef: string;
  readonly sourceLabel: string;
  readonly recordedTime: string;
  readonly dataTime: string;
  readonly rawQty: string;
  readonly pricingLabel: string;
};

/** Exactly the shape `openLineageDrawer` in the renderer expects. */
export type FactDrawerDetail = {
  readonly title: string;
  readonly summary: string;
  readonly refLabel: string;
  readonly sourceLabel: string;
  readonly accountName: string;
  readonly recordedTime: string;
  readonly dataTime: string;
  readonly pricingLabel: string;
  readonly fxLabel: null;
  readonly instrumentSymbol?: string;
  readonly accounts: readonly FactAccountDetail[];
  readonly breakdown: readonly { readonly label: string; readonly value: string }[];
  readonly note: string | null;
  readonly inputFactIds: readonly string[];
};

const FACT_RE = /\[fact:(?:\/\/)?([A-Za-z0-9_./-]+)\]/g;
const SEGMENT_RE =
  /\[fact:(?:\/\/)?([A-Za-z0-9_./-]+)\]|\[method:(?:\/\/)?([A-Za-z0-9_./-]+)\]|（?note:\/\/theses\/([^\s@#）)\]]+)\.md@(\d+)#L(\d+)）?/g;

/** Splits report / answer text into plain text and clickable source chips; the raw markers never reach the screen. */
export function segmentize(text: string): ReportSegment[] {
  const out: ReportSegment[] = [];
  let last = 0;
  for (const m of text.matchAll(SEGMENT_RE)) {
    const start = m.index ?? 0;
    if (start > last) out.push({ type: "text", text: text.slice(last, start) });
    if (m[1]) out.push({ type: "fact", factId: m[1] });
    else if (m[2]) out.push({ type: "method", label: "方法标准" });
    else if (m[3]) out.push({ type: "note", instrument: m[3], revision: Number(m[4]), line: Number(m[5]) });
    last = start + m[0].length;
  }
  if (last < text.length) out.push({ type: "text", text: text.slice(last) });
  return out;
}

export function citedFactIds(text: string): string[] {
  return Array.from(new Set(Array.from(text.matchAll(FACT_RE), (m) => m[1] as string)));
}

// ---------------------------------------------------------------------------------------------------------------
// Number formatting (exact decimal strings, half-up rounding, thousands separators)
// ---------------------------------------------------------------------------------------------------------------

export function roundDecimal(value: string, digits: number): string {
  const neg = value.startsWith("-");
  const abs = neg ? value.slice(1) : value;
  const [intPart = "0", frac = ""] = abs.split(".");
  const padded = (frac + "0".repeat(digits + 1)).slice(0, digits + 1);
  let scaled = BigInt((intPart || "0") + padded.slice(0, digits));
  if (Number(padded[digits] ?? "0") >= 5) scaled += 1n;
  let s = scaled.toString().padStart(digits + 1, "0");
  const i = s.length - digits;
  s = digits > 0 ? `${s.slice(0, i)}.${s.slice(i)}` : s;
  return neg && /[1-9]/.test(s) ? `-${s}` : s;
}

export function formatAmount(value: string, digits: number): string {
  const r = roundDecimal(value, digits);
  const neg = r.startsWith("-");
  const [i = "0", f] = (neg ? r.slice(1) : r).split(".");
  const grouped = i.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}${grouped}${f !== undefined ? `.${f}` : ""}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Fact → plain-Chinese source detail
// ---------------------------------------------------------------------------------------------------------------

const KIND_LABELS: Readonly<Record<string, string>> = {
  holding: "持仓数据",
  change: "持仓变化",
  price: "行情价格",
  fundamental: "财报与指标数据",
  capture: "持仓快照",
  metric: "指标计算",
  derived: "按公式计算",
  health: "数据完整度",
};

const SOURCE_TABLE_LABELS: Readonly<Record<string, string>> = {
  price_point: "行情价格记录",
  fundamental_point: "财报与指标记录",
  position_line: "持仓明细记录",
  fx_rate: "汇率记录",
};

export const METRIC_LABELS: Readonly<Record<string, string>> = {
  eps_ttm: "每股收益（近四个季度）",
  eps_growth_yoy: "每股收益同比增速",
  eps_growth_forward: "预期每股收益增速",
  forward_pe: "预期市盈率",
  net_debt: "净负债",
  total_debt: "有息负债",
  cash: "现金",
  ebitda_ttm: "息税折旧摊销前利润（近四个季度）",
  revenue_ttm: "营收（近四个季度）",
  revenue_growth_yoy: "营收同比增速",
  net_income_growth_yoy: "净利润同比增速",
  roe: "净资产收益率",
  roic: "投入资本回报率",
  operating_cash_flow_ttm: "经营现金流",
  capex_ttm: "资本开支",
  inventory: "存货",
  inventory_prev_year: "上年同期存货",
  inventory_growth_yoy: "存货同比增速",
  pe_history: "历史市盈率",
  pb: "市净率",
  dividend_yield: "股息率",
  normalized_earnings: "正常化盈利",
  pe: "市盈率",
  earnings_growth: "盈利增速",
  peg: "市盈率相对盈利增长比率",
  net_debt_to_ebitda: "净负债/息税折旧摊销前利润",
  price: "最新价格",
};

const CURRENCY_WORDS: Readonly<Record<string, string>> = {
  USD: "美元",
  HKD: "港元",
  CNY: "人民币",
  EUR: "欧元",
  JPY: "日元",
  GBP: "英镑",
  SGD: "新加坡元",
  USDT: "泰达币",
  BTC: "比特币",
};

export function unitLabel(unit: string): string {
  if (CURRENCY_WORDS[unit]) return CURRENCY_WORDS[unit] as string;
  const scaled = /^([A-Z]{3})_(B|M|K)$/.exec(unit);
  if (scaled) {
    const word = CURRENCY_WORDS[scaled[1] as string] ?? (scaled[1] as string);
    return `${scaled[2] === "B" ? "十亿" : scaled[2] === "M" ? "百万" : "千"}${word}`;
  }
  const perShare = /^([A-Z]{3})\/share$/.exec(unit);
  if (perShare) return `${CURRENCY_WORDS[perShare[1] as string] ?? perShare[1]}/股`;
  switch (unit) {
    case "shares":
      return "股";
    case "percent":
      return "%";
    case "ratio":
      return "倍";
    case "score":
    case "points":
      return "分";
    case "count":
      return "个";
    default:
      return unit.replace(/_/g, " ");
  }
}

/** Turns the English / snake-case labels some tools register into plain Chinese. */
export function chineseFactLabel(record: Pick<FactRecord, "label" | "lineage">): string {
  const raw = (record.label ?? "").trim();
  let label = raw
    .replace(/^Portfolio total \(([A-Z]{3})\)$/, (_m, c: string) => `组合合计市值（${unitLabel(c)}）`)
    .replace(/\bunbound\b/g, "未匹配标的")
    .replace(/ qty$/, " 持有数量")
    .replace(/ USD value$/, " 美元市值")
    .replace(/ display value$/, " 市值（显示币种）")
    .replace(/ earnings growth \(%\)$/, " 盈利增速")
    .replace(/ Net Debt \/ EBITDA$/, " 净负债/息税折旧摊销前利润")
    .replace(/ P\/E$/, " 市盈率")
    .replace(/ PEG$/, " 市盈率相对盈利增长比率")
    .replace(/ price$/, " 最新价格");
  label = label.replace(/\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+|[a-z]+)\b/g, (word) => METRIC_LABELS[word] ?? word);
  if (label.length === 0) label = KIND_LABELS[record.lineage.kind] ?? "数据";
  return label;
}

// Formulas are shown in plain Chinese only: known method formulas have a fixed wording; anything else is translated
// word by word, and if any code-like text would remain, a plain generic description is shown instead.
const FORMULA_TEXTS: Readonly<Record<string, string>> = {
  "round(clamp(0.90*financial + 0.10*K_sub, 0, 10), 1)":
    "综合得分 ＝ 财务得分 × 0.9 ＋ 林奇特征分 × 0.1，限定在 0 到 10 分之间，保留一位小数",
  "clamp(0.40*A_sub + 0.30*B_sub + 0.30*C, 0, 10)":
    "财务得分 ＝ 质量与业务分 × 0.4 ＋ 财务表现分 × 0.3 ＋ 估值分 × 0.3，限定在 0 到 10 分之间",
  "sum(mark(A))": "质量与业务各项打分相加（符合记 1 分，部分符合记 0.5 分，不符合记 0 分）",
  "sum(mark(B))": "财务表现各项打分相加（符合记 1 分，部分符合记 0.5 分，不符合记 0 分）",
  "sum(mark(K))": "林奇特征各项打分相加（符合记 1 分，部分符合记 0.5 分，不符合记 0 分）",
  "sum(A) / count(A) * 10": "质量与业务分 ＝ 各项得分之和 ÷ 项目数 × 10",
  "sum(B) / count(B) * 10": "财务表现分 ＝ 各项得分之和 ÷ 项目数 × 10",
  "sum(K) / count(K) * 10": "林奇特征分 ＝ 各项得分之和 ÷ 项目数 × 10",
  c_missing_score: "估值缺少必要数据，按方法规定的缺数据分计入",
  judgment: "人工判断",
  "pe / earnings_growth_pct": "市盈率相对盈利增长比率 ＝ 市盈率 ÷ 盈利增速（百分数）",
  "count(pe_history < pe) / count(pe_history)": "历史上市盈率低于当前市盈率的时期占全部时期的比例",
  "price * shares_outstanding + net_debt": "企业价值 ＝ 最新价格 × 总股本 ＋ 净负债",
  "enterprise_value / normalized_earnings": "企业价值 ÷ 正常化盈利",
  "(roe + roic) / 2": "（净资产收益率 ＋ 投入资本回报率）÷ 2",
  roe: "直接取净资产收益率",
  roic: "直接取投入资本回报率",
  operating_cash_flow: "直接取经营现金流",
  "operating_cash_flow - abs(capex)（同一期间）": "经营现金流 － 资本开支（同一期间）",
};

const FORMULA_WORDS: Readonly<Record<string, string>> = {
  ...METRIC_LABELS,
  financial: "财务得分",
  A_sub: "质量与业务分",
  B_sub: "财务表现分",
  K_sub: "林奇特征分",
  C: "估值分",
  pe_history: "历史市盈率",
  operating_cash_flow: "经营现金流",
  capex: "资本开支",
  enterprise_value: "企业价值",
  shares_outstanding: "总股本",
  earnings_growth_pct: "盈利增速（百分数）",
  forward_eps: "预期每股收益",
  dps: "每股分红",
  dividend_per_share: "每股分红",
};

export function describeFormula(formula: string): string {
  const fixed = FORMULA_TEXTS[formula.trim()];
  if (fixed) return fixed;
  if (/^valuation_score\(/.test(formula)) return "按所选企业类别的估值标准，把估值指标换算成 0 到 10 分";
  let text = formula
    .replace(/\s*\(as percent\)/g, "（换算成百分数）")
    .replace(/@prior_year/g, "（上年同期）")
    .replace(/\babs\(([^()]*)\)/g, "$1 的绝对值")
    .replace(/\b(?:f|fact)_[A-Za-z0-9_]+\b/g, "输入数据")
    .replace(/\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*\b/g, (word) => FORMULA_WORDS[word] ?? word)
    .replace(/\s*\*\s*/g, " × ")
    .replace(/\s*\/\s*/g, " ÷ ")
    .replace(/\s*\+\s*/g, " ＋ ")
    .replace(/\s+-\s+/g, " － ")
    .replace(/\(/g, "（")
    .replace(/\)/g, "）");
  text = text.replace(/\s+/g, " ").trim();
  // Never show code: if anything Latin is left, fall back to a plain description.
  if (/[A-Za-z_]/.test(text) || text.length === 0) return "由下方列出的数据按固定公式计算";
  return text;
}

export function factDisplayValue(record: Pick<FactRecord, "value" | "unit" | "precision">): string {
  const unit = unitLabel(record.unit);
  const amount = formatAmount(record.value, Math.min(Math.max(record.precision, 0), 6));
  return unit === "%" ? `${amount}%` : `${amount} ${unit}`;
}

/** How a Lynch score fact is shown: 10-point scores read "4.9 / 10 分", item sums read "3.5 分" — never "倍". */
export type ScoreFactScale = "ten" | "points";

export function scoreDisplay(value: string, scale: ScoreFactScale, digits = 1): string {
  const amount = formatAmount(value, digits);
  return scale === "ten" ? `${amount} / 10 分` : `${amount} 分`;
}

export type FactDetailOptions = {
  /** Read handle for looking up the original snapshot lines behind holdings numbers. */
  readonly db?: DatabaseSync;
  /** Score facts of a Lynch evaluation and their scale. */
  readonly scoreFacts?: ReadonlyMap<string, ScoreFactScale>;
};

const CAPTURE_ORIGIN_LABELS: Readonly<Record<string, string>> = {
  run: "自动同步",
  import: "截图补录",
  correction: "更正记录",
};

/** Looks up the original ledger lines (`账户:快照:行`) behind a holdings number, grouped per account snapshot. */
export function snapshotAccountsFor(
  db: DatabaseSync,
  holdingIds: readonly string[],
  timeZone: string,
  singleInstrument: boolean,
): FactAccountDetail[] {
  const stmt = db.prepare(
    `SELECT a.label AS label, c.id AS capture_id, c.recorded_at AS recorded_at, c.as_of AS as_of,
            c.origin_kind AS origin_kind, p.qty AS qty, p.rep_value_amount AS value_amount, p.rep_value_ccy AS value_ccy
       FROM position_line p
       JOIN capture c ON c.id = p.capture_id
       JOIN account a ON a.id = c.account_id
      WHERE p.capture_id = ? AND p.line_no = ? AND c.account_id = ?`,
  );
  type Group = {
    label: string;
    captureId: number;
    recordedAt: string;
    asOf: string;
    origin: string;
    qty: string[];
    values: { amount: string; ccy: string }[];
    lines: number;
  };
  const groups = new Map<string, Group>();
  for (const hid of holdingIds.slice(0, 500)) {
    const m = /^(\d+):(\d+):(\d+)$/.exec(hid);
    if (!m) continue;
    let row:
      | {
          label: string;
          capture_id: number;
          recorded_at: string;
          as_of: string;
          origin_kind: string;
          qty: string;
          value_amount: string | null;
          value_ccy: string | null;
        }
      | undefined;
    try {
      row = stmt.get(Number(m[2]), Number(m[3]), Number(m[1])) as typeof row;
    } catch {
      row = undefined;
    }
    if (!row) continue;
    const key = `${m[1]}:${row.capture_id}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        label: row.label,
        captureId: row.capture_id,
        recordedAt: row.recorded_at,
        asOf: row.as_of,
        origin: row.origin_kind,
        qty: [],
        values: [],
        lines: 0,
      };
      groups.set(key, g);
    }
    g.lines += 1;
    g.qty.push(row.qty);
    if (row.value_amount !== null && row.value_ccy) g.values.push({ amount: row.value_amount, ccy: row.value_ccy });
  }
  const sumText = (xs: readonly string[]): string => {
    let total = 0n;
    let scale = 0;
    for (const x of xs) scale = Math.max(scale, (x.split(".")[1] ?? "").length);
    for (const x of xs) {
      const [i = "0", f = ""] = x.replace(/^-/, "").split(".");
      const v = BigInt(i + f.padEnd(scale, "0"));
      total += x.startsWith("-") ? -v : v;
    }
    const neg = total < 0n;
    const digits = (neg ? -total : total).toString().padStart(scale + 1, "0");
    const out = scale > 0 ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits;
    return `${neg ? "-" : ""}${out}`;
  };
  return Array.from(groups.values())
    .slice(0, 60)
    .map((g) => {
      const sameCcy = g.values.length === g.lines && new Set(g.values.map((v) => v.ccy)).size === 1;
      const valued = sameCcy
        ? `${formatAmount(sumText(g.values.map((v) => v.amount)), 2)} ${unitLabel(g.values[0]?.ccy ?? "")}`
        : "按最新价格折算";
      return {
        accountName: g.label,
        valuedDisplay: valued,
        snapshotRef: `第 ${g.captureId} 号持仓快照`,
        sourceLabel: CAPTURE_ORIGIN_LABELS[g.origin] ?? "本机账本",
        recordedTime: formatLocalTime(g.recordedAt, timeZone),
        dataTime: formatLocalTime(g.asOf, timeZone),
        rawQty: singleInstrument ? formatAmount(sumText(g.qty), 4).replace(/\.?0+$/, "") : `${g.lines} 行持仓`,
        pricingLabel: sameCcy ? "快照里记录的市值" : "数量取自快照，按最新价格折算",
      };
    });
}

export function factDetailView(record: FactRecord, timeZone: string, options: FactDetailOptions = {}): FactDrawerDetail {
  const lineage = record.lineage;
  const breakdown: { label: string; value: string }[] = [];
  breakdown.push({ label: "数据类型", value: KIND_LABELS[lineage.kind] ?? "数据" });
  const metric = lineage.sourceIds?.metric;
  if (typeof metric === "string") breakdown.push({ label: "指标", value: METRIC_LABELS[metric] ?? "账本指标" });
  const period = lineage.sourceIds?.period;
  if (typeof period === "string") breakdown.push({ label: "所属报告期", value: period.replace(/^FY/, "财年 ") });
  if (lineage.formula) breakdown.push({ label: "计算方式", value: describeFormula(lineage.formula) });
  for (const c of lineage.constants ?? []) breakdown.push({ label: "方法常量", value: formatAmount(c.value, 4) });
  const inputs = lineage.inputFactIds ?? [];
  if (inputs.length > 0) breakdown.push({ label: "参与计算的数据", value: `${inputs.length} 项（可在下方逐项查看）` });
  const asOf = record.asOf ?? null;
  const scale = options.scoreFacts?.get(record.factId);
  const holdingIds = lineage.kind === "holding" ? (lineage.holdingIds ?? []) : [];
  const instrumentId = lineage.sourceIds?.instrument_id;
  const singleInstrument = typeof instrumentId === "number";
  const instrumentSymbol =
    singleInstrument && options.db
      ? options.db.prepare("SELECT symbol FROM instrument WHERE id = ?").get(instrumentId)?.symbol
      : undefined;
  const accounts =
    options.db && holdingIds.length > 0 ? snapshotAccountsFor(options.db, holdingIds, timeZone, singleInstrument) : [];
  const accountName =
    accounts.length === 0
      ? lineage.kind === "holding"
        ? "合并视图"
        : "本机账本"
      : new Set(accounts.map((a) => a.accountName)).size === 1
        ? (accounts[0]?.accountName ?? "合并视图")
        : `合并视图（${new Set(accounts.map((a) => a.accountName)).size} 个账户）`;
  return {
    title: chineseFactLabel(record),
    // Same digits and unit as the score shown on the page (one decimal, 「/ 10 分」 or 「分」).
    summary: scale ? scoreDisplay(record.value, scale) : factDisplayValue(record),
    refLabel: `本次评估第 ${record.factId.replace(/\D+/g, " ").trim().split(" ").pop() ?? "—"} 项数据`,
    sourceLabel:
      (lineage.sourceTable ? SOURCE_TABLE_LABELS[lineage.sourceTable] : undefined) ?? KIND_LABELS[lineage.kind] ?? "本机账本",
    accountName,
    recordedTime: record.knownAt ? formatLocalTime(record.knownAt, timeZone) : "—",
    dataTime: asOf ? formatLocalTime(asOf, timeZone) : "—",
    pricingLabel: lineage.kind === "derived" || lineage.kind === "metric" ? "由账本数据按固定公式计算" : "直接取自本机账本",
    fxLabel: null,
    ...(typeof instrumentSymbol === "string" ? { instrumentSymbol } : {}),
    accounts,
    breakdown,
    note: "来自本机账本，只用分析时间点之前的数据。",
    inputFactIds: inputs,
  };
}

/** Collects every cited fact plus its whole input chain, as drawer details keyed by id. */
export function collectFactDetails(
  registry: SessionFactRegistry,
  roots: Iterable<string>,
  timeZone: string,
  options: FactDetailOptions = {},
): Record<string, FactDrawerDetail> {
  const out: Record<string, FactDrawerDetail> = {};
  const queue = Array.from(roots);
  while (queue.length > 0 && Object.keys(out).length < 400) {
    const id = queue.shift() as string;
    if (out[id]) continue;
    const record = registry.get(id);
    if (!record) continue;
    const detail = factDetailView(record, timeZone, options);
    out[id] = detail;
    for (const input of detail.inputFactIds) if (!out[input]) queue.push(input);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// 持仓逻辑 → Lynch thesis input (read from the ledger's note revisions, never from the renderer)
// ---------------------------------------------------------------------------------------------------------------

const RESERVED_MARKERS = ["[fact:", "[method:", "note://"];

function usableLine(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && t !== "（还没有写）" && !RESERVED_MARKERS.some((m) => t.includes(m)) && !/^#{1,6}\s/.test(t);
}

/**
 * The thesis version that was in effect at `knownAt`: the newest revision saved at or before it (never a later
 * one). When that revision is an archive / delete marker, or nothing was saved yet, there is no thesis.
 */
export function thesisInputFromLedger(db: DatabaseSync, instrument: string, knownAt: Instant): LynchThesisInput | null {
  let notePath: string;
  try {
    notePath = thesisPath(instrument);
  } catch {
    return null;
  }
  const latest = readNoteRevisionAt(db, notePath, knownAt);
  if (!latest || isNoteTombstone(latest)) return null;
  const parsed = parseThesis(latest.content);
  if (!parsed.ok) return null;
  const t = parsed.value;
  const lines = splitLines(latest.content);
  const sectionLines = (heading: string): ThesisLine[] => {
    const section = t.sections.find((s) => s.heading.trim() === heading);
    if (!section) return [];
    const out: ThesisLine[] = [];
    for (let n = section.line + 1; n <= section.endLine; n += 1) {
      const text = (lines[n - 1] ?? "").trim();
      if (usableLine(text)) out.push({ lineNo: n, text });
    }
    return out;
  };
  const falsifiers: ThesisLine[] = [];
  t.frontmatter.falsifiers.forEach((text, i) => {
    const lineNo = t.falsifierLines[i];
    if (lineNo !== undefined && usableLine(text)) falsifiers.push({ lineNo, text: text.trim() });
  });
  return {
    notePath,
    revision: latest.revision,
    instrument: t.frontmatter.instrument,
    status: t.frontmatter.status,
    reviewBy: t.frontmatter.reviewBy,
    buyThesis: [...sectionLines("为什么买"), ...sectionLines("关键假设")],
    sellCriteria: sectionLines("什么时候卖"),
    falsifiers,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Lynch evaluation view
// ---------------------------------------------------------------------------------------------------------------

export type LynchItemView = {
  readonly label: string;
  readonly markLabel: string;
  readonly mark: string;
  readonly reason: string;
  readonly sourceLabel: string;
  readonly factIds: readonly string[];
};

export type LynchBlockView = {
  readonly title: string;
  readonly scoreText: string;
  readonly scoreFactId: string;
  readonly items: readonly LynchItemView[];
};

export type LynchView = {
  readonly ledgerMode: LedgerMode;
  readonly instrumentId: number;
  readonly symbol: string;
  readonly displayName: string;
  readonly knownAt: string;
  readonly knownTime: string;
  /** Composite score on the 10-point scale (same value and unit as its source drawer), e.g. "4.9". */
  readonly scoreText: string;
  /** Always "/ 10 分". */
  readonly scoreUnit: string;
  readonly scoreFactId: string;
  readonly verdictLabel: string;
  readonly category: LynchCategory;
  readonly categoryLabel: string;
  readonly categoryAuto: boolean;
  readonly categoryNote: string;
  readonly categoryCheckLabel: string;
  readonly judgmentNote: string;
  readonly blocks: readonly LynchBlockView[];
  readonly valuationNote: string;
  readonly sections: readonly { readonly title: string; readonly segments: readonly ReportSegment[] }[];
  readonly falsifiers: readonly {
    readonly text: string;
    readonly status: string;
    readonly statusLabel: string;
    readonly line: number;
    readonly revision: number;
  }[];
  readonly hasThesis: boolean;
  readonly thesisRevision: number | null;
  readonly missing: readonly { readonly label: string; readonly affects: string }[];
  readonly verified: boolean;
  /** True when the source check failed: nothing unchecked (scores, items, text, sources) is included. */
  readonly blocked: boolean;
  readonly blockedReason: string | null;
  readonly verifyIssues: readonly string[];
  readonly factDetails: Readonly<Record<string, FactDrawerDetail>>;
  readonly footer: string;
  /**
   * Only on reports saved by an older version: "migrated" = shown in the current presentation; "unverifiable" = the
   * sources cannot be matched any more, so only the "please evaluate again" reason is shown.
   */
  readonly legacy?: "migrated" | "unverifiable";
};

export const LYNCH_BLOCKED_REASON = "数字出处核对未通过，未显示，也不能保存。请重新评估。";

export type LynchCandidate = {
  readonly instrumentId: number;
  readonly symbol: string;
  readonly displayName: string;
  readonly hasFundamentals: boolean;
};

export function listLynchCandidates(db: DatabaseSync): LynchCandidate[] {
  const rows = db
    .prepare(
      `SELECT i.id AS id, i.symbol AS symbol, i.name AS name,
              EXISTS (SELECT 1 FROM fundamental_point f WHERE f.instrument_id = i.id) AS has_f
         FROM instrument i
        WHERE i.class = 'equity'
        ORDER BY has_f DESC, i.symbol`,
    )
    .all() as { id: number; symbol: string; name: string | null; has_f: number }[];
  return rows.map((r) => ({
    instrumentId: r.id,
    symbol: r.symbol,
    displayName: r.name ? `${r.name}（${r.symbol}）` : r.symbol,
    hasFundamentals: r.has_f === 1,
  }));
}

export const CATEGORY_OPTIONS = LYNCH_CATEGORIES.map((c) => ({ value: c, label: LYNCH_CATEGORY_LABELS[c] }));

function latestFundamental(db: DatabaseSync, instrumentId: number, metric: string, knownAt: string): string | null {
  const row = db
    .prepare(
      `SELECT value FROM fundamental_point
        WHERE instrument_id = ? AND metric = ? AND recorded_at <= ? AND as_of <= ?
        ORDER BY period_end DESC, as_of DESC, recorded_at DESC LIMIT 1`,
    )
    .get(instrumentId, metric, knownAt, knownAt) as { value: string } | undefined;
  return row?.value ?? null;
}

/** Picks a starting category from the revenue growth on file (the user can always override it). */
export function autoCategory(
  db: DatabaseSync,
  instrumentId: number,
  knownAt: string,
): { category: LynchCategory; reason: string } {
  const growth = latestFundamental(db, instrumentId, "revenue_growth_yoy", knownAt);
  if (growth === null) return { category: "stalwart", reason: "没有营收增速，先按稳健股评估" };
  const manifest = defaultLynchManifest();
  const fast = Number(manifest.constants.b1_rev_growth_yes_min.value);
  const slow = Number(manifest.constants.b1_rev_growth_partial_min.value);
  const g = Number(growth);
  if (g >= fast) return { category: "fast_grower", reason: "营收增速达到快速成长的标准" };
  if (g < slow) return { category: "slow_grower", reason: "营收增速低于稳健增长的标准" };
  return { category: "stalwart", reason: "营收增速处在稳健增长区间" };
}

/** Demo-only preset judgments for the qualitative checklist items; live mode leaves them missing (scored as partial). */
export function demoJudgments(): Pick<LynchJudgments, "blockA" | "blockK"> {
  const blockA: Partial<Record<BlockAItemId, LynchJudgment>> = {};
  for (const { id, label } of BLOCK_A_ITEMS) {
    if (id === "A1_net_cash_low_lev") continue;
    const mark = id === "A2_earnings_quality" || id === "A4_moat_niche" ? "yes" : id === "A6_buyback" ? "no" : "partial";
    blockA[id] = { mark, reason: `演示判断：${label}按虚构公开资料粗略估计` };
  }
  const blockK: Partial<Record<BlockKItemId, LynchJudgment>> = {};
  for (const { id, label } of BLOCK_K_ITEMS) {
    blockK[id] = { mark: id === "K9_tech_user" ? "yes" : "no", reason: `演示判断：${label}按虚构业务描述判断` };
  }
  return { blockA, blockK };
}

const SOURCE_LABELS: Readonly<Record<string, string>> = { ledger: "账本数据", judgment: "人工判断", missing: "缺数据" };

function issueText(reason: string): string {
  return reason.replace(/\[(?:fact|method):[^\]]*\]/g, "").replace(/note:\/\/\S+/g, "笔记引用");
}

export type EvaluateViewOptions = {
  readonly mode: LedgerMode;
  readonly instrumentId: number;
  readonly knownAt: Instant;
  readonly category: LynchCategory | null;
  readonly timeZone: string;
  readonly sessionId?: string;
  /** Test seam only: replaces the source check (the real check is always used in the app). */
  readonly verifier?: typeof verifyLynchReport;
};

export function evaluateLynchView(db: DatabaseSync, options: EvaluateViewOptions): LynchView {
  const inst = db.prepare("SELECT id, symbol, name, class FROM instrument WHERE id = ?").get(options.instrumentId) as
    | { id: number; symbol: string; name: string | null; class: string }
    | undefined;
  if (inst?.class !== "equity") throw new HostCommandError("notice", "林奇评估只支持股票");
  const auto = autoCategory(db, inst.id, options.knownAt);
  const category = options.category ?? auto.category;
  const judgments: LynchJudgments = {
    category,
    categoryReason: options.category ? "按你选择的类别评估" : auto.reason,
    ...(options.mode === "demo" ? demoJudgments() : {}),
  };
  const registry = new SessionFactRegistry();
  const sessionId = options.sessionId ?? `lynch-${randomUUID()}`;
  const turn = { turnId: `${sessionId}-t1`, turnIndex: 1, turnSeq: 1 };
  let thesis: LynchThesisInput | null = null;
  try {
    thesis = thesisInputFromLedger(db, inst.symbol, options.knownAt);
    if (thesis) {
      const a = normalizeSymbol(thesis.instrument);
      const b = normalizeSymbol(inst.symbol);
      if (a.canonical !== b.canonical) thesis = null;
    }
  } catch {
    thesis = null;
  }
  let ev: ReturnType<typeof evaluateInstrumentFromLedger>;
  try {
    ev = evaluateInstrumentFromLedger(db, {
      instrumentId: inst.id,
      knownAt: options.knownAt,
      sessionId,
      registry,
      judgments,
      ...turn,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new HostCommandError("notice", `无法评估：${issueText(message)}`);
  }
  const report = buildLynchReport(ev, { thesis, registry });
  const verification = (options.verifier ?? verifyLynchReport)(report, registry, {
    sessionId,
    knownAt: options.knownAt,
    theses: thesis ? [thesis] : [],
  });
  const verifyIssues = [
    ...verification.provenance.errors.map((e) => `数字「${e.tokenText}」核对没通过`),
    ...verification.noteRefErrors.map((e) => `持仓逻辑引用有问题：${issueText(e.reason)}`),
    ...verification.bindingErrors.map((e) => `引用和本次评估不一致：${issueText(e.reason)}`),
    ...verification.methodContextErrors.map((e) => `方法标准引用位置不对：${issueText(e.reason)}`),
    ...verification.structureErrors.map((e) => `报告结构不完整：${issueText(e.reason)}`),
  ];
  const sf = ev.scoreFacts;
  const knownTime = formatLocalTime(options.knownAt, options.timeZone);
  const footer = `${formatDataCutoffFooter(options.knownAt, options.timeZone).replace("数据截至", "数据截止至")}（${knownTime}）`;
  const displayName = inst.name ? `${inst.name}（${inst.symbol}）` : inst.symbol;
  if (!verification.valid) {
    // Server-side block: nothing unchecked leaves this function.
    return {
      ledgerMode: options.mode,
      instrumentId: inst.id,
      symbol: inst.symbol,
      displayName,
      knownAt: options.knownAt,
      knownTime,
      scoreText: "—",
      scoreUnit: "/ 10 分",
      scoreFactId: "",
      verdictLabel: "出处核对未通过",
      category: ev.category,
      categoryLabel: LYNCH_CATEGORY_LABELS[ev.category],
      categoryAuto: options.category === null,
      categoryNote: "",
      categoryCheckLabel: "",
      judgmentNote: "",
      blocks: [],
      valuationNote: "",
      sections: [],
      falsifiers: [],
      hasThesis: thesis !== null,
      thesisRevision: null,
      missing: [],
      verified: false,
      blocked: true,
      blockedReason: LYNCH_BLOCKED_REASON,
      verifyIssues: [`共有 ${Math.max(verifyIssues.length, 1)} 处没有通过出处核对`],
      factDetails: {},
      footer,
    };
  }
  const scoreFacts = new Map<string, ScoreFactScale>();
  for (const [key, fact] of Object.entries(sf) as [string, FactRecord][]) {
    if (fact && typeof fact.factId === "string") scoreFacts.set(fact.factId, /Sum$/.test(key) ? "points" : "ten");
  }
  const block = (
    title: string,
    fact: FactRecord,
    items: readonly { label: string; mark: string; reason: string; source: string; factIds: readonly string[] }[],
  ): LynchBlockView => ({
    title,
    scoreText: scoreDisplay(fact.value, "ten"),
    scoreFactId: fact.factId,
    items: items.map((i) => ({
      label: i.label,
      mark: i.mark,
      markLabel: MARK_LABELS[i.mark as keyof typeof MARK_LABELS] ?? i.mark,
      reason: i.reason,
      sourceLabel: SOURCE_LABELS[i.source] ?? "账本数据",
      factIds: i.factIds,
    })),
  });
  const blocks: LynchBlockView[] = [
    block("质量与业务（满分 10 分）", sf.aSub, ev.blockA),
    block(
      "财务表现（满分 10 分）",
      sf.bSub,
      ev.blockB.map((b) => ({
        label: b.label,
        mark: b.mark,
        reason: b.basis,
        source: b.rule === "missing" ? "missing" : "ledger",
        factIds: Object.values(b.valueFacts).map((f) => f.factId),
      })),
    ),
    {
      title: "估值（满分 10 分）",
      scoreText: scoreDisplay(sf.c.value, "ten"),
      scoreFactId: sf.c.factId,
      items: ev.valuation.inputs.map((input) => ({
        label: input.label,
        mark: input.origin,
        markLabel: input.origin === "ledger" ? "账本数据" : input.origin === "judgment" ? "人工判断" : "方法默认值",
        reason: input.fact ? factDisplayValue(input.fact) : `${formatAmount(input.value, 2)}（方法默认值）`,
        sourceLabel: input.origin === "ledger" ? "账本数据" : "方法标准",
        factIds: input.fact ? [input.fact.factId] : [],
      })),
    },
    block("林奇特征（满分 10 分）", sf.kSub, ev.blockK),
  ];
  const collectRoots = new Set<string>([...ev.factIds, ...citedFactIds(report.text)]);
  const factDetails = collectFactDetails(registry, collectRoots, options.timeZone, { db, scoreFacts });
  // The headline uses exactly the verified composite fact, on its own 10-point scale (no rescaling).
  const scoreText = formatAmount(sf.composite.value, 1);
  const categoryCheckLabel =
    ev.categoryCheck.status === "plausible"
      ? "类别和账本数据吻合"
      : ev.categoryCheck.status === "questionable"
        ? `类别可能不合适：${ev.categoryCheck.reason}`
        : `类别暂时无法用数据核对：${ev.categoryCheck.reason}`;
  return {
    ledgerMode: options.mode,
    instrumentId: inst.id,
    symbol: inst.symbol,
    displayName,
    knownAt: options.knownAt,
    knownTime,
    scoreText,
    scoreUnit: "/ 10 分",
    scoreFactId: sf.composite.factId,
    verdictLabel: ev.score.verdictLabel,
    category: ev.category,
    categoryLabel: LYNCH_CATEGORY_LABELS[ev.category],
    categoryAuto: options.category === null,
    categoryNote: judgments.categoryReason ?? "",
    categoryCheckLabel,
    judgmentNote:
      options.mode === "demo" ? "演示：质量与特征使用预置判断。" : "质量与特征需人工判断，未判断项按「部分符合」计分。",
    blocks,
    valuationNote:
      ev.valuation.status === "ok"
        ? `按「${LYNCH_CATEGORY_LABELS[ev.category]}」的估值标准计算。${ev.valuation.basisNotes.join("；")}`
        : `估值缺数据：${ev.valuation.missingReason ?? "缺少必要的数据"}`,
    sections: report.sections.map((s) => ({ title: s.title, segments: segmentize(s.body) })),
    falsifiers: report.falsifierChecks.map((c) => ({
      text: c.text,
      status: c.status,
      statusLabel: c.status === "clear" ? "正常" : c.status === "triggered" ? "已触发" : FALSIFIER_STATUS_LABELS[c.status],
      line: c.lineNo,
      revision: thesis?.revision ?? 0,
    })),
    hasThesis: thesis !== null,
    thesisRevision: thesis?.revision ?? null,
    missing: ev.missingData.map((m) => ({ label: m.label, affects: m.affects })),
    verified: true,
    blocked: false,
    blockedReason: null,
    verifyIssues: [],
    factDetails,
    footer,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// 持仓问答 (deterministic, read-only, locked to one knownAt)
// ---------------------------------------------------------------------------------------------------------------

export type QaAnswer = {
  readonly ledgerMode: LedgerMode;
  readonly question: string;
  readonly answered: boolean;
  readonly paragraphs: readonly (readonly ReportSegment[])[];
  readonly factDetails: Readonly<Record<string, FactDrawerDetail>>;
  readonly footer: string;
  readonly usage: string;
  readonly modeLabel: string;
  /** "offline" = local fixed rules; "assistant" = the locked, read-only local assistant. */
  readonly engine: "offline" | "assistant";
  readonly verified: boolean;
  /** The assistant could not answer at all (the text says why): nothing to keep, the question can be sent again. */
  readonly failed?: true;
  /** What was looked up for this answer, in plain words. */
  readonly toolTraces?: readonly ToolTrace[];
};

export const OFFLINE_QA_LABEL = "本地问答（只读）";
export const ASSISTANT_QA_LABEL = "本机 AI（只读）";

type ToolPayload = Record<string, unknown>;

type HoldingRow = {
  readonly instrumentId: number | null;
  readonly instrumentClass?: string | null;
  readonly symbol: string | null;
  readonly name: string | null;
  readonly qty: { readonly value: string; readonly unit?: string; readonly factId: string };
  readonly usd: { readonly value: string; readonly factId: string } | null;
};

const QA_EXAMPLES = [
  "我现在一共有多少钱？",
  "我持有哪些股票？",
  "最大的持仓是什么？",
  "腾讯控股占我多少比例？",
  "苹果的市盈率是多少？",
];

const GREETING_RE =
  /^(?:hi|hello|hey|哈喽|哈啰|嗨|你好|您好|你们好|在吗|在么|早|早上好|上午好|中午好|下午好|晚上好|谢谢|多谢|thanks?|thank you)(?:啊|呀|呢|哦|你|您)?$/i;
const HELP_RE =
  /^(?:help|帮助|使用帮助|你是谁|(?:请问)?(?:你|这个|这里)?(?:能|会|可以|都能|都会|都可以)(?:帮我|帮忙)?(?:做|干|回答|问)(?:些|点)?(?:什么|啥|哪些(?:事|问题)?)|(?:你)?有(?:什么|哪些)功能|(?:这个)?(?:怎么|如何)(?:使用|用))$/i;

/** A greeting, thanks, or "what can you do": answered with a short guide instead of a ledger lookup. */
export function isSmallTalk(question: string): boolean {
  const q = question.replace(/[\s。.!！?？~～,，、]+/g, " ").trim();
  // 「你好，你能帮我做什么？」 is a greeting followed by a question about the assistant.
  return (
    q.length > 0 &&
    (HELP_RE.test(q) || q.split(" ").every((part) => GREETING_RE.test(part) || HELP_RE.test(part)) || GREETING_RE.test(q))
  );
}

function usd(value: string, factId: string): string {
  return `$${formatAmount(value, 2)} [fact:${factId}]`;
}

function quantity(row: HoldingRow): string {
  if (row.instrumentClass === "cash" && row.qty.unit && row.qty.unit !== "shares") {
    return `余额 ${row.qty.unit} ${formatAmount(row.qty.value, 2)} [fact:${row.qty.factId}]`;
  }
  const n = formatAmount(row.qty.value, 4).replace(/\.?0+$/, "");
  // Crypto is counted in coins, not shares.
  return row.symbol && /^(BTC|ETH|USDT|SOL)$/i.test(row.symbol)
    ? `数量 ${n} [fact:${row.qty.factId}]`
    : `${n} 股 [fact:${row.qty.factId}]`;
}

export class QaEngine {
  readonly #db: DatabaseSync;
  readonly #mode: LedgerMode;
  readonly #timeZone: string;
  readonly #displayCurrency: Currency;

  constructor(options: { db: DatabaseSync; mode: LedgerMode; timeZone: string; displayCurrency: Currency }) {
    this.#db = options.db;
    this.#mode = options.mode;
    this.#timeZone = options.timeZone;
    this.#displayCurrency = options.displayCurrency;
  }

  async answer(question: string, knownAt: Instant, cutoff?: Instant, progress?: ProgressSink): Promise<QaAnswer> {
    const registry = new SessionFactRegistry();
    const { tools } = createReadOnlyMcpTools({
      db: this.#db,
      registry,
      defaultDayTz: this.#timeZone,
      defaultDisplayCurrency: this.#displayCurrency,
    });
    const sessionId = `qa-${randomUUID()}`;
    const turn = { turnId: `${sessionId}-t1`, turnIndex: 1, turnSeq: 1, knownAt };
    let callNo = 0;
    const traces = new ToolTraceLog();
    const call = async (name: string, args: Record<string, unknown>): Promise<ToolPayload | null> => {
      const tool = tools.find((t) => t.name === name);
      if (!tool) return null;
      callNo += 1;
      const callId = `c${callNo}`;
      const label = traces.note(callId, name, null);
      if (label) progress?.stage("tool", label);
      const payload = await run(tool, args);
      traces.note(callId, name, payload !== null);
      return payload;
    };
    const run = async (tool: (typeof tools)[number], args: Record<string, unknown>): Promise<ToolPayload | null> => {
      const result = await tool.handler(args, {
        sessionId,
        knownAt,
        turnId: turn.turnId,
        turnIndex: turn.turnIndex,
        turnSeq: turn.turnSeq,
        toolCallId: `${turn.turnId}-c${callNo}`,
        isSessionActive: () => true,
      });
      const first = result.content[0];
      if (result.isError || !first || first.type !== "text") return null;
      try {
        return JSON.parse(first.text) as ToolPayload;
      } catch {
        return null;
      }
    };

    const holdingsPayload = await call("holdings_get", { mode: "day", ...(cutoff ? { date: cutoff } : {}) });
    const holdings = ((holdingsPayload?.holdings as HoldingRow[] | undefined) ?? []).filter((h) => h.symbol !== null);
    const total = holdingsPayload?.total as { usd?: { value: string; factId: string } } | undefined;
    const lines: string[] = [];
    const q = question.trim();
    const target = this.#matchHolding(q, holdings);
    const sorted = [...holdings].filter((h) => h.usd !== null).sort((a, b) => Number(b.usd?.value) - Number(a.usd?.value));

    const hasHoldings = holdingsPayload !== null && total?.usd !== undefined && holdings.length > 0;
    const smallTalk = isSmallTalk(q);
    let emptyNotice = false;

    if (smallTalk) {
      lines.push("你好！我可以帮你查账本里的持仓。");
      if (hasHoldings) {
        lines.push("可以这样问我：");
        for (const ex of QA_EXAMPLES) lines.push(`· ${ex}`);
      } else {
        lines.push("现在还没有持仓数据。先在「同步」页面连接来源，或在「截图导入」页面导入持仓截图。");
      }
      lines.push("本机装好并登录 Copilot 或 Claude 后，还可以自由聊天。");
    } else if (!holdingsPayload || !total?.usd) {
      lines.push("还没有持仓数据。先连接来源或导入截图。");
    } else if (target && /市盈率|估值|PEG|增速|盈利|负债|指标/i.test(q)) {
      const metrics =
        target.instrumentId !== null
          ? await call("metrics_get", { instrumentId: target.instrumentId, ...(cutoff ? { asOf: cutoff } : {}) })
          : null;
      const m = metrics?.metrics as
        | Record<string, { status: string; factId?: string; value?: string; precision?: number; reason?: string }>
        | undefined;
      const name = target.name ?? target.symbol ?? "这个标的";
      if (!m) {
        lines.push(`没有${name}的财报指标。`);
      } else {
        lines.push(`${name}的估值指标（按账本记录计算）：`);
        const describe = (key: string, label: string, suffix: string) => {
          const e = m[key];
          if (e && e.status === "ok" && e.factId && e.value !== undefined) {
            lines.push(`· ${label} ${formatAmount(e.value, e.precision ?? 2)}${suffix} [fact:${e.factId}]`);
          } else {
            lines.push(`· ${label}：缺少计算所需的数据`);
          }
        };
        describe("pe", "市盈率", " 倍");
        describe("earnings_growth", "盈利增速", "%");
        describe("peg", "市盈率相对盈利增长比率", "");
        describe("net_debt_to_ebitda", "净负债/息税折旧摊销前利润", " 倍");
      }
    } else if (target) {
      const name = target.name ?? target.symbol ?? "这个标的";
      lines.push(`你合计持有${name}，${quantity(target)}。`);
      if (target.usd) {
        lines.push(`按${cutoff ? "当日" : "最新"}价格折算市值 ${usd(target.usd.value, target.usd.factId)}。`);
        const share = await call("calc", {
          expression: `(${target.usd.factId} / ${total.usd.factId}) * 100`,
          factIds: [target.usd.factId, total.usd.factId],
          unit: "percent",
          displayPrecision: 2,
          label: `${name} 占合并持仓比例`,
        });
        if (share && typeof share.factId === "string" && typeof share.value === "string") {
          const pct = formatAmount(share.value, 2);
          lines.push(`占合并持仓总市值的 ${pct}% [fact:${share.factId}]。`);
        }
      } else {
        lines.push("没有价格，算不出市值。");
      }
    } else if (/多少钱|总资产|总市值|一共|合计|总共|身家/.test(q)) {
      if (holdings.length === 0) {
        emptyNotice = true;
        lines.push(
          "当前账本还没有持仓记录。你可以在「同步」页面连接来源，或在「截图导入」页面导入持仓截图，也可以先试试演示账本。",
        );
      } else {
        lines.push(`你的合并持仓总市值为 ${usd(total.usd.value, total.usd.factId)}。`);
        lines.push(`一共 ${holdings.length} 个持仓标的（含现金）。`.replace(/\d+/, (n) => n));
      }
    } else if (/最大|最多|重仓|第一/.test(q)) {
      if (sorted[0]?.usd) {
        const top = sorted[0];
        const name = top.name ?? top.symbol ?? "—";
        lines.push(`市值最大的持仓是${name}，市值 ${usd(top.usd?.value ?? "0", top.usd?.factId ?? "")}。`);
      } else {
        emptyNotice = true;
        lines.push("当前账本还没有可比较市值的持仓。先在「同步」或「截图导入」页面添加持仓，或试试演示账本。");
      }
    } else if (/持有|持仓|哪些|列表|股票|组合/.test(q)) {
      if (holdings.length === 0) {
        emptyNotice = true;
        lines.push(
          "当前账本还没有持仓记录。你可以在「同步」页面连接来源，或在「截图导入」页面导入持仓截图，也可以先试试演示账本。",
        );
      } else {
        lines.push(`按市值从高到低，你的持仓有：`);
        for (const h of sorted.slice(0, 12)) {
          lines.push(`· ${h.name ?? h.symbol}：${quantity(h)}，市值 ${usd(h.usd?.value ?? "0", h.usd?.factId ?? "")}`);
        }
        lines.push(`合计 ${usd(total.usd.value, total.usd.factId)}。`);
      }
    } else {
      lines.push("暂不支持，试试：");
      for (const ex of QA_EXAMPLES) lines.push(`· ${ex}`);
    }

    // "一共 N 个持仓标的" is a count, not a ledger number: drop it rather than show an unsourced figure.
    const text = lines.filter((l) => !/^一共 \d+ 个持仓标的/.test(l)).join("\n");
    const knownTickers = holdings.map((h) => h.symbol).filter((s): s is string => typeof s === "string");
    progress?.stage("verifying");
    const verdict = verifyNumericProvenance(text, registry, { sessionId, turn, knownTickers });
    const toolTraces = [
      ...traces.list(),
      ...verificationTrace({ passed: verdict.valid, cited: verdict.valid ? citedFactIds(text).length : 0 }),
    ];
    const answered = smallTalk || emptyNotice || citedFactIds(text).length > 0;
    const footer = `数据截止至 ${formatLocalTime(knownAt, this.#timeZone)}`;
    const modeLabel = OFFLINE_QA_LABEL;
    if (!verdict.valid) {
      return {
        ledgerMode: this.#mode,
        question: q,
        answered: false,
        paragraphs: [[{ type: "text", text: "数字出处核对未通过，未显示。" }]],
        factDetails: {},
        footer,
        usage: `本次调用 ${callNo} 次账本查询`,
        modeLabel,
        engine: "offline",
        verified: false,
        toolTraces,
      };
    }
    return {
      ledgerMode: this.#mode,
      question: q,
      answered,
      paragraphs: text.split("\n").map((line) => segmentize(line)),
      factDetails: collectFactDetails(registry, citedFactIds(text), this.#timeZone, { db: this.#db }),
      footer,
      usage: `本次调用 ${callNo} 次账本查询，未使用任何外部服务`,
      modeLabel,
      engine: "offline",
      verified: true,
      toolTraces,
    };
  }

  #matchHolding(q: string, holdings: readonly HoldingRow[]): HoldingRow | null {
    const upper = q.toUpperCase();
    const aliases: Readonly<Record<string, string>> = {
      苹果: "AAPL",
      微软: "MSFT",
      腾讯: "0700.HK",
      茅台: "600519.SH",
      比特币: "BTC",
    };
    for (const h of holdings) {
      if (h.symbol && upper.includes(h.symbol.toUpperCase())) return h;
      if (h.name && q.includes(h.name)) return h;
      const short = h.name?.replace(/(控股|集团|公司|股份|-W|-SW)$/u, "");
      if (short && short.length >= 2 && q.includes(short)) return h;
    }
    for (const [word, symbol] of Object.entries(aliases)) {
      if (q.includes(word)) {
        const hit = holdings.find((h) => h.symbol?.toUpperCase() === symbol);
        if (hit) return hit;
      }
    }
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Local AI assistant status (never touches credentials; detection runs `--version` / status commands only)
// ---------------------------------------------------------------------------------------------------------------

export type ProviderView = {
  readonly provider: string;
  readonly name: string;
  readonly statusLabel: string;
  readonly status: string;
  readonly guidance: string;
};

export type ProvidersResult = {
  readonly providers: readonly ProviderView[];
  readonly anyReady: boolean;
  readonly checkedTime: string;
};

const PROVIDER_NAMES: Readonly<Record<string, string>> = { claude: "Claude", codex: "Codex", copilot: "Copilot" };
const PROVIDER_GUIDANCE: Readonly<Record<string, string>> = {
  logged_in: "可以使用",
  not_logged_in: "在官方应用登录后刷新",
  not_installed: "需要时从官网安装",
  probe_error: "稍后刷新",
};

/** What is known about one assistant; `not_checked`: its program is there, but it was not started to ask more. */
export type ProviderDetection = Omit<LocalProviderDetection, "statusCode" | "statusLabel"> & {
  readonly statusCode: LocalProviderDetection["statusCode"] | "not_checked";
  readonly statusLabel: string;
};

export function toProviderViews(
  detections: readonly ProviderDetection[],
  now: Date,
  timeZone: string,
  /** Switched off by the user: shown as such, never as ready. */
  disabled: readonly string[] = [],
): ProvidersResult {
  const providers = detections.map((d) => {
    if (d.provider === "codex") {
      const installed = d.statusCode !== "not_installed";
      return {
        provider: d.provider,
        name: PROVIDER_NAMES[d.provider] ?? d.provider,
        status: installed ? ("not_supported" as const) : d.statusCode,
        statusLabel: installed ? "已安装 · 暂未开放" : "未安装",
        guidance: installed ? "v1 仅检测安装，暂未开放对话" : "v1 暂未开放对话",
      };
    }
    if (disabled.includes(d.provider)) {
      return {
        provider: d.provider,
        name: PROVIDER_NAMES[d.provider] ?? d.provider,
        status: "disabled" as const,
        statusLabel: "已停用",
        guidance: "可在设置的「AI 服务」里开启",
      };
    }
    return {
      provider: d.provider,
      name: PROVIDER_NAMES[d.provider] ?? d.provider,
      status: d.statusCode,
      statusLabel: d.statusLabel,
      guidance: d.statusCode === "probe_error" && d.detail ? d.detail : (PROVIDER_GUIDANCE[d.statusCode] ?? ""),
    };
  });
  return {
    providers,
    anyReady: providers.some((p) => p.status === "logged_in"),
    checkedTime: formatLocalTime(now.toISOString(), timeZone),
  };
}

export type DetectProvidersOptions = {
  readonly stub: boolean;
  /** Only these are looked at (all of them when left out). */
  readonly providers?: readonly AiProviderId[];
  /** Switched off: only checks whether the program file is there and never starts it. */
  readonly disabled?: readonly AiProviderId[];
  /** Program places chosen by the user. */
  readonly programPaths?: Readonly<Partial<Record<AiProviderId, string>>>;
  /** Test seam: the environment the programs are looked up with. */
  readonly sourceEnv?: Readonly<Record<string, string | undefined>>;
};

export async function detectProviders(options: DetectProvidersOptions): Promise<readonly ProviderDetection[]> {
  const wanted = options.providers ?? (["claude", "codex", "copilot"] as const);
  if (options.stub) {
    // Smoke / test runs never spawn the real assistants.
    return detectLocalProviders({
      providers: wanted,
      probe: async (provider) =>
        provider === "claude"
          ? { installed: true, loggedIn: true, executable: "claude" }
          : { installed: false, loggedIn: false, executable: provider },
    });
  }
  const sourceEnv = options.sourceEnv ?? process.env;
  const discovery = { ...cliDiscoveryOptions(sourceEnv), programPaths: options.programPaths ?? {} };
  const off = wanted.filter((provider) => options.disabled?.includes(provider));
  const checked = await detectLocalProviders({ sourceEnv, discovery, providers: wanted.filter((p) => !off.includes(p)) });
  const present = off.map((provider): ProviderDetection => {
    const executable = locateCliPrograms(provider, discovery)[0]?.path;
    return executable === undefined
      ? { provider, statusCode: "not_installed", statusLabel: "未安装", executable: provider }
      : { provider, statusCode: "not_checked", statusLabel: "未检测", executable };
  });
  return [...checked, ...present];
}
