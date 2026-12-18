import {
  type FactRecord,
  type ProvenanceVerificationResult,
  type SessionFactRegistry,
  verifyNumericProvenance,
} from "@chaosland/ai";
import { compareDecimal, type Decimal, divDecimal, type Instant, roundDecimal } from "@chaosland/kernel";
import { exact, exCmp, padDecimal } from "./exact.js";
import type { BlockBOutcome, LynchEvaluation, LynchTurnBinding } from "./ledger-eval.js";
import {
  defaultLynchManifest,
  type LynchManifest,
  type LynchMethodConstantKey,
  toMethodConstantDeclarations,
} from "./manifest.js";
import { findChineseNumericProse } from "./prose.js";
import { LYNCH_CATEGORY_LABELS, type LynchCategory, type LynchVerdict, MARK_LABELS } from "./scoring.js";
import { type LynchMarket, type NormalizedSymbol, normalizeSymbol, symbolSpellings } from "./symbols.js";
import {
  checkFalsifiers,
  citeUserNumbers,
  FALSIFIER_METRIC_LABELS,
  FALSIFIER_OPERATOR_SYMBOLS,
  FALSIFIER_STATUS_LABELS,
  type FalsifierCheck,
  type LynchThesisInput,
  NOTE_REF_RE,
  normalizeThesisText,
  THESIS_STATUS_LABELS,
  ThesisInputError,
  type ThesisLine,
  thesisLineRef,
  validateThesisInput,
} from "./thesis.js";

export const LYNCH_REPORT_SECTIONS = [
  { key: "conclusion", title: "一、结论" },
  { key: "thesis", title: "二、论点" },
  { key: "evidence", title: "三、证据" },
  { key: "risks", title: "四、风险" },
  { key: "falsifiers", title: "五、证伪条件" },
  { key: "missing", title: "六、缺失数据" },
] as const;

export type LynchReportSectionKey = (typeof LYNCH_REPORT_SECTIONS)[number]["key"];

/** Sections where the user's own 持仓逻辑 may be quoted (never as financial evidence). */
const NOTE_QUOTE_SECTIONS: ReadonlySet<LynchReportSectionKey> = new Set(["thesis", "falsifiers"]);

/** What a report is bound to: one evaluation (session + knownAt + turn), one instrument, and its own facts. */
export type LynchReportBinding = {
  readonly sessionId: string;
  readonly knownAt: Instant;
  /** Canonical instrument symbol (`AAPL`, `0700.HK`, `600519.SS`). */
  readonly instrument: string;
  readonly market: LynchMarket;
  readonly knownTickers: readonly string[];
  /** Facts registered by the evaluation and by this report's thesis quotes. Nothing else may be cited. */
  readonly factIds: readonly string[];
  readonly turn: LynchTurnBinding;
  /** Exact deterministic lines emitted by `buildLynchReport` that carry `[method:lynch/…]` citations. */
  readonly methodLines?: readonly string[];
};

export type LynchReport = {
  readonly text: string;
  readonly sections: readonly { readonly key: LynchReportSectionKey; readonly title: string; readonly body: string }[];
  readonly falsifierChecks: readonly FalsifierCheck[];
  readonly noteRefs: readonly string[];
  readonly knownTickers: readonly string[];
  readonly sessionId: string;
  readonly knownAt: Instant;
  readonly binding: LynchReportBinding;
};

export type BuildLynchReportOptions = {
  readonly thesis?: LynchThesisInput | null;
  readonly registry: SessionFactRegistry;
  readonly manifest?: LynchManifest;
  /** Tool call id the thesis was read under (thesis_get). */
  readonly thesisToolCallId?: string;
};

const CURRENCY_WORDS: Readonly<Record<string, string>> = { USD: "美元", HKD: "港元", CNY: "元" };
const YI = "100000000" as Decimal;

function roundPad(value: Decimal, digits: number): string {
  const r = roundDecimal(value, digits, "half-up");
  if (!r.ok) throw new Error(r.error.message);
  return padDecimal(r.value, digits);
}

/**
 * Every displayed number is the registered fact value rounded ONCE to the fact's declared precision (registered values
 * are either exact or already single-rounded to that precision), so the V8 verifier can re-derive it.
 */
function citeNumber(f: FactRecord): string {
  return `${roundPad(f.value, f.precision)}[fact:${f.factId}]`;
}

function citePercent(f: FactRecord): string {
  if (f.dimension.kind !== "percent") throw new Error(`fact ${f.factId} is not a percent fact`);
  return `${roundPad(f.value, f.precision)}%[fact:${f.factId}]`;
}

function citeMoney(f: FactRecord): string {
  if (f.dimension.kind !== "currency") throw new Error(`fact ${f.factId} is not a currency fact`);
  const word = CURRENCY_WORDS[f.dimension.currency] ?? f.dimension.currency;
  const abs = f.value.startsWith("-") ? (f.value.slice(1) as Decimal) : f.value;
  if (compareDecimal(abs, YI) >= 0) {
    const inYi = divDecimal(f.value, YI, { scale: 2, rounding: "half-up" });
    if (!inYi.ok) throw new Error(inYi.error.message);
    return `${padDecimal(inYi.value, 2)} 亿${word}[fact:${f.factId}]`;
  }
  return `${roundPad(f.value, f.precision)} ${word}[fact:${f.factId}]`;
}

function citeFact(f: FactRecord): string {
  if (f.dimension.kind === "percent") return citePercent(f);
  if (f.dimension.kind === "currency") return citeMoney(f);
  return citeNumber(f);
}

function method(manifest: LynchManifest, key: LynchMethodConstantKey): string {
  const c = manifest.constants[key];
  return `${c.literal}${c.unit === "percent" ? "%" : ""}[method:lynch/${key}]`;
}

// ---------------------------------------------------------------------------
// Method-constant rules: the ONLY places a `method://lynch/…` constant may appear (V8 anti-laundering)
// ---------------------------------------------------------------------------

export type LynchMethodRuleId =
  | "conclusionScale"
  | "conclusionMissing"
  | "valuationMissing"
  | "defaultCyclePos"
  | "defaultPayoutCover"
  | "defaultEvNormEarn"
  | "fastRuler"
  | "markRule"
  | "countA"
  | "countB"
  | "countK"
  | "a1Rule"
  | "b1Rule"
  | "b3Rule"
  | "b4Rule"
  | "formula"
  | "verdictBands"
  | "riskLeverage"
  | "riskValuation";

export type LynchMethodRule = {
  /** Exact rule text, including the constants' literals and citations. */
  readonly snippet: string;
  /** Must match the text between the start of the line and the snippet. */
  readonly before: RegExp;
};

const CITED = String.raw`-?\d+(?:\.\d+)?%?\[fact:[A-Za-z0-9_]+\]`;
const MARK_WORD = "(?:符合|部分符合|不符合)";

const ruleCache = new WeakMap<LynchManifest, Readonly<Record<LynchMethodRuleId, LynchMethodRule>>>();

/**
 * Every deterministic rule sentence that cites a method constant. The report builder emits these snippets verbatim and
 * the verifier accepts a `[method:lynch/…]` citation only inside one of them, on a line of the matching shape — so a
 * constant such as `score_max` or `b1_rev_growth_yes_min` can never be borrowed to back free prose like
 * 「过去 10 年亏损」 or 「实际利润率 15%」 even though the value and dimension would match.
 */
export function lynchMethodRules(
  manifest: LynchManifest = defaultLynchManifest(),
): Readonly<Record<LynchMethodRuleId, LynchMethodRule>> {
  const cached = ruleCache.get(manifest);
  if (cached) return cached;
  const M = (key: LynchMethodConstantKey) => method(manifest, key);
  const re = (source: string) => new RegExp(source);
  const valuationLine = /^- 估值（[^\n]*$/;
  const bLine = (metric: string) => re(`^(?:  - |- 量化指标不达标：)${metric} [^\\n]*：${MARK_WORD}$`);
  const rules: Record<LynchMethodRuleId, LynchMethodRule> = {
    conclusionScale: { snippet: `（满分 ${M("score_max")}）`, before: re(`^按「[^」\\n]+」衡量，综合得分 ${CITED}$`) },
    conclusionMissing: {
      snippet: `估值分保守按 ${M("c_missing_score")} 计，`,
      before: /^注意：估值输入缺数据（[^\n]*），$/,
    },
    valuationMissing: { snippet: `估值分按 ${M("c_missing_score")} 计为 `, before: valuationLine },
    defaultCyclePos: { snippet: `周期位置按默认值 ${M("c_cyclical_cycle_pos_default")}`, before: valuationLine },
    defaultPayoutCover: { snippet: `派息覆盖按默认值 ${M("c_slow_cover_default")}`, before: valuationLine },
    defaultEvNormEarn: { snippet: `EV/正常化盈利按默认值 ${M("c_turn_ev_default")}`, before: valuationLine },
    fastRuler: {
      snippet: `快速成长估值标准分段：PEG 不高于 ${M("c_fast_peg_bp1")} 记 ${M("c_fast_score_bp1")}，到 ${M("c_fast_peg_bp2")} 记 ${M("c_fast_score_bp2")}，到 ${M("c_fast_peg_bp3")} 记 ${M("c_fast_score_bp3")}，到 ${M("c_fast_peg_bp4")} 记 ${M("c_fast_score_bp4")}，到 ${M("c_fast_peg_bp5")} 及以上记 ${M("c_fast_score_bp5")}，中间线性。`,
      before: /^- $/,
    },
    markRule: {
      snippet: `（每项符合记 ${M("mark_yes")}，部分符合记 ${M("mark_partial")}，不符合记 ${M("mark_no")}）`,
      before: re(`^- 质量/业务：合计 ${CITED}，[^\\n]*子分 ${CITED}$`),
    },
    countA: { snippet: `共 ${M("block_a_item_count")} 项，子分 `, before: re(`^- 质量/业务：合计 ${CITED}，$`) },
    countB: { snippet: `共 ${M("block_b_item_count")} 项，子分 `, before: re(`^- 量化指标：合计 ${CITED}，$`) },
    countK: { snippet: `共 ${M("block_k_item_count")} 项，特征分 `, before: re(`^- 特征：合计 ${CITED}，$`) },
    a1Rule: {
      snippet: `，低于 ${M("a1_nd_ebitda_yes_below")} 记符合，高于 ${M("a1_nd_ebitda_no_above")} 记不符合）`,
      before: re(`^  - 净现金/低杠杆：${MARK_WORD}（净负债/EBITDA ${CITED}$`),
    },
    b1Rule: {
      snippet: `（达到 ${M("b1_rev_growth_yes_min")} 记符合，达到 ${M("b1_rev_growth_partial_min")} 记部分符合，更低记不符合）`,
      before: bLine("营收增速"),
    },
    b3Rule: {
      snippet: `（高于 ${M("b3_return_yes_above")} 记符合，不低于 ${M("b3_return_partial_min")} 记部分符合，更低记不符合）`,
      before: bLine("资本回报"),
    },
    b4Rule: {
      snippet: `；高于 ${M("b4_cash_flow_floor")} 记符合）`,
      before: /^(?: {2}- |- 量化指标不达标：)(?:自由现金流|经营现金流) [^\n]*$/,
    },
    formula: {
      snippet: `公式：财务 = ${M("w_fin_a")} × 质量/业务子分 + ${M("w_fin_b")} × 量化指标子分 + ${M("w_fin_c")} × 估值分；综合 = ${M("w_comp_fin")} × 财务 + ${M("w_comp_k")} × 特征分，限制在 ${M("score_min")} 到 ${M("score_max")} 之间，四舍五入到一位小数。`,
      before: /^- $/,
    },
    verdictBands: {
      snippet: `判定档位：不低于 ${M("verdict_typical_min")} 为典型；不低于 ${M("verdict_partial_strong_min")} 为部分符合（偏强）；不低于 ${M("verdict_neutral_min")} 为中性；更低为不符合。`,
      before: /^- $/,
    },
    riskLeverage: { snippet: `高于 ${M("a1_nd_ebitda_no_above")}。`, before: re(`^- 杠杆偏高：净负债/EBITDA ${CITED} $`) },
    riskValuation: {
      snippet: `低于估值标准中位 ${M("c_band_mid_score")}，价格没有给出安全边际。`,
      before: re(`^- 估值偏贵：估值分 ${CITED} $`),
    },
  };
  ruleCache.set(manifest, rules);
  return rules;
}

const VERDICT_SENTENCES: Readonly<Record<LynchVerdict, string>> = {
  typical: "各方面都贴合方法偏好的类型。",
  partial_strong: "大体符合方法，但有短板需要盯住。",
  neutral: "不差也不突出，按方法适合等催化剂或更好的价格。",
  skip: "和方法偏好的类型差距较大，按方法应当跳过。",
};

const CATEGORY_RISKS: Readonly<Record<LynchCategory, string>> = {
  fast_grower: "快速成长股一旦增速放缓，盈利预期和估值会同时下修，跌幅往往被放大。",
  stalwart: "稳健股的上行空间有限，买贵了会被很长时间的横盘吃掉收益。",
  cyclical: "周期股在景气高点看起来最便宜，周期位置判断错了会买在山顶。",
  asset_play: "资产价值要靠事件才能兑现，没有催化剂时可能长期折价。",
  slow_grower: "慢成长股主要靠分红，派息被削减时股价和收益会一起下滑。",
  turnaround: "困境反转可能失败，存活力判断错误时损失可能是全部。",
};

function thesisMatchesInstrument(thesis: Pick<LynchThesisInput, "instrument">, instrument: string, market: LynchMarket): boolean {
  try {
    const n = normalizeSymbol(thesis.instrument);
    return n.canonical === instrument && n.market === market;
  } catch {
    return false;
  }
}

function quoteThesisLine(
  thesis: LynchThesisInput,
  line: ThesisLine,
  register: (line: ThesisLine, tokenValue: Decimal, unit: string, precision: number, tokenText: string) => string,
  knownTickers: readonly string[],
): string {
  const cited = citeUserNumbers(line.text, knownTickers, (t) => register(line, t.value, t.unit, t.precision, t.tokenText));
  return `「${cited}」（${thesisLineRef(thesis, line.lineNo)}）`;
}

function blockBLine(item: BlockBOutcome, rules: Readonly<Record<LynchMethodRuleId, LynchMethodRule>>): string {
  const mark = MARK_LABELS[item.mark];
  const f = item.valueFacts;
  switch (item.rule) {
    case "threshold":
      if (item.id === "B1_rev_growth" && f.revenueGrowthPct) {
        return `营收增速 ${citeFact(f.revenueGrowthPct)}（${item.basis}）：${mark}${rules.b1Rule.snippet}`;
      }
      if (item.id === "B3_roic" && f.returnPct) {
        return `资本回报 ${citeFact(f.returnPct)}（${item.basis}）：${mark}${rules.b3Rule.snippet}`;
      }
      break;
    case "compare_growth":
      if (f.earningsGrowthPct && f.revenueGrowthPct) {
        return `利润增速 ${citeFact(f.earningsGrowthPct)} 对比营收增速 ${citeFact(f.revenueGrowthPct)}：${mark}（${item.basis}；不低于营收增速记符合，为正但更低记部分符合，不为正记不符合）`;
      }
      break;
    case "fcf":
      if (f.freeCashFlow) {
        return `自由现金流 ${citeFact(f.freeCashFlow)}：${mark}（${item.basis}${rules.b4Rule.snippet}`;
      }
      break;
    case "ocf_fallback":
      if (f.operatingCashFlow) {
        return `经营现金流 ${citeFact(f.operatingCashFlow)}：${mark}（${item.basis}${rules.b4Rule.snippet}`;
      }
      break;
    case "inventory_vs_revenue":
      if (f.inventoryGrowthPct && f.revenueGrowthPct) {
        return `存货增速 ${citeFact(f.inventoryGrowthPct)} 对比营收增速 ${citeFact(f.revenueGrowthPct)}：${mark}（${item.basis}；存货增速不高于营收增速记符合）`;
      }
      break;
    default:
      break;
  }
  return `${item.label}：${mark}（${item.basis}）`;
}

export function buildLynchReport(evaluation: LynchEvaluation, options: BuildLynchReportOptions): LynchReport {
  const manifest = options.manifest ?? defaultLynchManifest();
  const rules = lynchMethodRules(manifest);
  const thesis = options.thesis ?? null;
  const ev = evaluation;
  const normalized: NormalizedSymbol = ev.instrument.normalized;
  if (thesis) {
    validateThesisInput(thesis);
    if (!thesisMatchesInstrument(thesis, normalized.canonical, normalized.market)) {
      throw new ThesisInputError(
        `持仓逻辑「${thesis.notePath}」写的是「${thesis.instrument}」，和本次评估的「${normalized.canonical}」不是同一只标的`,
      );
    }
  }
  const sf = ev.scoreFacts;
  const knownTickers = Array.from(new Set([...symbolSpellings(normalized), ev.instrument.symbol]));
  const displayName = ev.instrument.name ?? normalized.canonical;
  const categoryLabel = LYNCH_CATEGORY_LABELS[ev.category];
  const thesisFactIds: string[] = [];
  const turnMeta = {
    ...(ev.turn.turnId !== undefined ? { turnId: ev.turn.turnId } : {}),
    ...(ev.turn.turnIndex !== undefined ? { turnIndex: ev.turn.turnIndex } : {}),
    ...(ev.turn.turnSeq !== undefined ? { turnSeq: ev.turn.turnSeq } : {}),
  };

  const registerThesisNumber = (line: ThesisLine, value: Decimal, unit: string, precision: number, tokenText: string): string => {
    if (!thesis) throw new Error("no thesis");
    const fact = options.registry.register({
      value,
      unit,
      precision,
      sessionId: ev.sessionId,
      ...turnMeta,
      toolCallId: options.thesisToolCallId ?? "thesis_get",
      toolName: "thesis_get",
      knownAt: ev.knownAt,
      label: `持仓逻辑 ${thesis.notePath} 第${line.lineNo}行`,
      lineage: {
        kind: "derived",
        sourceTable: "note_revision",
        sourceIds: {
          instrument: normalized.canonical,
          note_path: thesis.notePath,
          revision: thesis.revision,
          line: line.lineNo,
          token: tokenText,
        },
        note: "持仓逻辑原文中的数字，只能在引用原话时使用，不是财报数据",
      },
    });
    thesisFactIds.push(fact.factId);
    return fact.factId;
  };

  const falsifierChecks = thesis ? checkFalsifiers(thesis, ev.comparable) : [];
  const triggered = falsifierChecks.filter((c) => c.status === "triggered");
  const threshold = (key: LynchMethodConstantKey) => exact(manifest.constants[key].value);

  // ---- 一、结论 ----
  const conclusion: string[] = [];
  conclusion.push(
    `按「${categoryLabel}」衡量，综合得分 ${citeNumber(sf.composite)}${rules.conclusionScale.snippet}，判定「${ev.score.verdictLabel}」。${VERDICT_SENTENCES[ev.score.verdict]}`,
  );
  conclusion.push(`财务得分 ${citeNumber(sf.financial)}，特征得分 ${citeNumber(sf.kSub)}。`);
  if (ev.valuation.status === "missing") {
    conclusion.push(
      `注意：估值输入缺数据（${ev.valuation.missingReason ?? "原因未知"}），${rules.conclusionMissing.snippet}补齐数据后分数会变化。`,
    );
  }
  if (!thesis) {
    conclusion.push("你还没有为这只标的写持仓逻辑，本次只给方法打分，没有对照你的买入理由。");
  } else if (triggered.length > 0) {
    conclusion.push("你的持仓逻辑里有证伪条件已经触发，请先看第五段，再决定是否维持原来的判断。");
  } else if (falsifierChecks.some((c) => c.status === "missing_data" || c.status === "qualitative_review")) {
    conclusion.push("你的持仓逻辑里暂未发现已触发的证伪条件，但有条件缺数据或需要你自己定性核对，见第五段。");
  } else {
    conclusion.push("你的持仓逻辑里的证伪条件目前都没有触发。");
  }
  conclusion.push("以上是按方法打分的分析，不是买卖指令，最终决定由你自己做。");

  // ---- 二、论点 ----
  const thesisSection: string[] = [];
  thesisSection.push(
    `- 分类：${categoryLabel}。${ev.categoryReason ? `判断理由：${ev.categoryReason}。` : ""}数据核对：${ev.categoryCheck.reason}。`,
  );
  const finHigh = exCmp(ev.score.financial, threshold("verdict_partial_strong_min")) >= 0;
  const kHigh = exCmp(ev.score.kSub, threshold("verdict_neutral_min")) >= 0;
  const legs = finHigh
    ? kHigh
      ? "财务评分和特征评分都高：是被冷落的好生意，方法最偏好的情形。"
      : "财务评分高、特征评分低：是被市场热捧的好生意，买的是质量或动量，缺少逆向安全垫。"
    : kHigh
      ? "财务评分一般、特征评分高：它便宜主要是因为被冷落，需要确认生意本身没有变坏。"
      : "财务评分和特征评分都不突出：既不是明显的好生意，也没有逆向安全垫。";
  thesisSection.push(`- 两项评分：${legs}`);
  if (thesis) {
    thesisSection.push(
      `- 你的持仓逻辑（${THESIS_STATUS_LABELS[thesis.status]}${thesis.reviewBy ? `，复看日期 ${thesis.reviewBy}` : ""}）：`,
    );
    if (thesis.buyThesis.length === 0) thesisSection.push("  - 为什么买：你没有写。");
    for (const line of thesis.buyThesis) {
      thesisSection.push(`  - 为什么买：${quoteThesisLine(thesis, line, registerThesisNumber, knownTickers)}`);
    }
    for (const line of thesis.sellCriteria) {
      thesisSection.push(`  - 什么情况下卖：${quoteThesisLine(thesis, line, registerThesisNumber, knownTickers)}`);
    }
  } else {
    thesisSection.push("- 你的持仓逻辑：还没有写。建议写下为什么买、什么情况下卖和证伪条件，下次会逐条对照。");
  }

  // ---- 三、证据 ----
  const evidence: string[] = [];
  if (ev.priceFact) {
    evidence.push(
      `- 现价 ${citeFact(ev.priceFact)}${ev.priceFact.asOf ? `（价格时点 ${ev.priceFact.asOf}）` : ""}，按这个价格动态重算估值输入。`,
    );
  }
  const m = ev.comparable;
  const metricBits: string[] = [];
  if (m.pe) metricBits.push(`市盈率 ${citeNumber(factOf(options.registry, ev, m.pe.factId))}`);
  if (m.earnings_growth) metricBits.push(`利润增速 ${citeFact(factOf(options.registry, ev, m.earnings_growth.factId))}`);
  if (m.peg) metricBits.push(`PEG ${citeNumber(factOf(options.registry, ev, m.peg.factId))}`);
  if (m.net_debt_to_ebitda) {
    metricBits.push(`净负债/EBITDA ${citeNumber(factOf(options.registry, ev, m.net_debt_to_ebitda.factId))}`);
  }
  if (metricBits.length > 0) evidence.push(`- 账本指标：${metricBits.join("；")}。`);

  const defaultRule: Partial<Record<LynchMethodConstantKey, string>> = {
    c_cyclical_cycle_pos_default: rules.defaultCyclePos.snippet,
    c_slow_cover_default: rules.defaultPayoutCover.snippet,
    c_turn_ev_default: rules.defaultEvNormEarn.snippet,
  };
  const valuationInputs = ev.valuation.inputs.map((i) => {
    if (i.origin === "default" && i.methodKey) {
      const snippet = defaultRule[i.methodKey];
      if (!snippet) throw new Error(`no method rule for default ${i.methodKey}`);
      return snippet;
    }
    if (!i.fact) return `${i.label}缺失`;
    const shown = citeFact(i.fact);
    return i.origin === "judgment" ? `${i.label} ${shown}（模型判断）` : `${i.label} ${shown}（账本重算）`;
  });
  if (ev.valuation.status === "ok") {
    evidence.push(
      `- 估值（${categoryLabel}估值标准：${ev.valuation.ruler}）：${valuationInputs.join("，")}，估值分 ${citeNumber(sf.c)}。`,
    );
  } else {
    evidence.push(
      `- 估值（${categoryLabel}估值标准）：缺数据（${ev.valuation.missingReason ?? "原因未知"}）${valuationInputs.length > 0 ? `；已有输入：${valuationInputs.join("，")}` : ""}，${rules.valuationMissing.snippet}${citeNumber(sf.c)}。`,
    );
  }
  if (ev.valuation.basisNotes.length > 0) {
    evidence.push(`- 估值口径：${ev.valuation.basisNotes.join("；")}。`);
  }
  if (ev.category === "fast_grower") evidence.push(`- ${rules.fastRuler.snippet}`);

  evidence.push(
    `- 质量/业务：合计 ${citeNumber(sf.aSum)}，${rules.countA.snippet}${citeNumber(sf.aSub)}${rules.markRule.snippet}。`,
  );
  for (const item of ev.blockA) {
    if (item.source === "ledger" && m.net_debt_to_ebitda) {
      evidence.push(
        `  - ${item.label}：${MARK_LABELS[item.mark]}（净负债/EBITDA ${citeNumber(factOf(options.registry, ev, m.net_debt_to_ebitda.factId))}${rules.a1Rule.snippet}`,
      );
    } else {
      evidence.push(
        `  - ${item.label}：${MARK_LABELS[item.mark]}（${item.source === "judgment" ? `模型判断：${item.reason}` : item.reason}）`,
      );
    }
  }
  evidence.push(
    `- 量化指标：合计 ${citeNumber(sf.bSum)}，${rules.countB.snippet}${citeNumber(sf.bSub)}，全部由账本数据自动判定。`,
  );
  for (const item of ev.blockB) evidence.push(`  - ${blockBLine(item, rules)}`);
  evidence.push(`- 特征：合计 ${citeNumber(sf.kSum)}，${rules.countK.snippet}${citeNumber(sf.kSub)}。`);
  for (const item of ev.blockK) {
    evidence.push(
      `  - ${item.label}：${MARK_LABELS[item.mark]}（${item.source === "judgment" ? `模型判断：${item.reason}` : item.reason}）`,
    );
  }
  evidence.push(`- ${rules.formula.snippet}`);
  evidence.push(`- ${rules.verdictBands.snippet}`);

  // ---- 四、风险 ----
  const risks: string[] = [];
  for (const item of ev.blockB) {
    if (item.mark === "no") risks.push(`- 量化指标不达标：${blockBLine(item, rules)}`);
  }
  for (const item of ev.blockA) {
    if (item.mark === "no") {
      risks.push(
        item.source === "ledger" && m.net_debt_to_ebitda
          ? `- 杠杆偏高：净负债/EBITDA ${citeNumber(factOf(options.registry, ev, m.net_debt_to_ebitda.factId))} ${rules.riskLeverage.snippet}`
          : `- ${item.label}不符合：${item.reason}。`,
      );
    }
  }
  if (ev.valuation.status === "ok" && exCmp(ev.score.c, threshold("c_band_mid_score")) < 0) {
    risks.push(`- 估值偏贵：估值分 ${citeNumber(sf.c)} ${rules.riskValuation.snippet}`);
  }
  if (exCmp(ev.score.kSub, ev.score.financial) < 0) {
    risks.push(
      `- 逆向安全垫薄：特征分 ${citeNumber(sf.kSub)} 低于财务得分 ${citeNumber(sf.financial)}，市场关注度高，预期落空时回撤会更大。`,
    );
  }
  if (ev.blockA.some((i) => i.source === "judgment") || ev.blockK.some((i) => i.source === "judgment")) {
    risks.push("- 质量/业务和特征里有多项来自模型判断，不是账本数据，请结合你自己的了解复核。");
  }
  if (ev.missingData.length > 0) risks.push("- 部分数据缺失（见第六段），对应清单项按部分符合计，分数可能高估或低估。");
  risks.push(`- 类别风险：${CATEGORY_RISKS[ev.category]}`);

  // ---- 五、证伪条件 ----
  const falsifierLines: string[] = [];
  if (!thesis) {
    falsifierLines.push("- 你还没有写持仓逻辑，没有可对照的证伪条件。");
  } else if (falsifierChecks.length === 0) {
    falsifierLines.push("- 你的持仓逻辑里没有写证伪条件，建议补上。");
  } else {
    for (const check of falsifierChecks) {
      const line = thesis.falsifiers.find((l) => l.lineNo === check.lineNo) as ThesisLine;
      const quoted = quoteThesisLine(thesis, line, registerThesisNumber, knownTickers);
      let detail: string;
      if (check.parsed.kind === "quantitative" && check.actual) {
        const fact = factOf(options.registry, ev, check.actual.factId);
        detail = `当前${FALSIFIER_METRIC_LABELS[check.parsed.metric]} ${citeFact(fact)}，条件为「${FALSIFIER_METRIC_LABELS[check.parsed.metric]} ${FALSIFIER_OPERATOR_SYMBOLS[check.parsed.operator]} 阈值」。`;
      } else if (check.parsed.kind === "quantitative") {
        detail = `账本里暂时算不出${FALSIFIER_METRIC_LABELS[check.parsed.metric]}，补齐数据后会自动核对。`;
      } else {
        detail = `${check.parsed.reason}。请你对照最新财报和新闻自己判断。`;
      }
      falsifierLines.push(`- ${quoted}：${FALSIFIER_STATUS_LABELS[check.status]}。${detail}`);
    }
  }

  // ---- 六、缺失数据 ----
  const missingLines =
    ev.missingData.length === 0
      ? ["- 无：本次打分需要的数据都已在账本里。"]
      : ev.missingData.map((item) => `- ${item.label}：影响${item.affects}。`);

  const bodies: Record<LynchReportSectionKey, string> = {
    conclusion: conclusion.join("\n"),
    thesis: thesisSection.join("\n"),
    evidence: evidence.join("\n"),
    risks: risks.join("\n"),
    falsifiers: falsifierLines.join("\n"),
    missing: missingLines.join("\n"),
  };

  const header = `# Lynch 建议：${displayName}（${normalized.canonical}）\n\n数据截至 ${ev.knownAt}。`;
  const sections = LYNCH_REPORT_SECTIONS.map((s) => ({ key: s.key, title: s.title, body: bodies[s.key] }));
  const text = [header, ...sections.map((s) => `## ${s.title}\n\n${s.body}`)].join("\n\n");
  const noteRefs = Array.from(text.matchAll(NOTE_REF_RE), (match) => match[0]);
  const methodLines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /\[method:(?:\/\/)?[A-Za-z0-9_./-]+\]/.test(l));

  return {
    text: `${text}\n`,
    sections,
    falsifierChecks,
    noteRefs,
    knownTickers,
    sessionId: ev.sessionId,
    knownAt: ev.knownAt,
    binding: {
      sessionId: ev.sessionId,
      knownAt: ev.knownAt,
      instrument: normalized.canonical,
      market: normalized.market,
      knownTickers,
      factIds: [...ev.factIds, ...thesisFactIds],
      turn: ev.turn,
      methodLines,
    },
  };
}

function factOf(registry: SessionFactRegistry, ev: LynchEvaluation, factId: string): FactRecord {
  const f = registry.getForSession(ev.sessionId, factId);
  if (!f) throw new Error(`fact ${factId} missing from session ${ev.sessionId}`);
  return f;
}

/** Splits a report into its `## ` sections (titles in order). */
export function parseReportSections(text: string): { readonly title: string; readonly body: string }[] {
  const parts = text.split(/^## /m).slice(1);
  return parts.map((part) => {
    const nl = part.indexOf("\n");
    return { title: (nl === -1 ? part : part.slice(0, nl)).trim(), body: nl === -1 ? "" : part.slice(nl + 1).trim() };
  });
}

/** A verifier finding: what was cited (`ref`) and why it is rejected (Chinese, for the user). */
export type LynchReportIssue = {
  readonly ref: string;
  readonly reason: string;
};

export type NoteRefError = LynchReportIssue;

export type LynchReportVerification = {
  readonly valid: boolean;
  readonly provenance: ProvenanceVerificationResult;
  readonly noteRefErrors: readonly NoteRefError[];
  /** `method://lynch/…` citations outside their declared deterministic rule sentence. */
  readonly methodContextErrors: readonly LynchReportIssue[];
  /** Citations not bound to this evaluation (other session / knownAt / instrument / facts, thesis facts used as evidence). */
  readonly bindingErrors: readonly LynchReportIssue[];
  readonly structureErrors: readonly LynchReportIssue[];
  readonly sectionTitles: readonly string[];
  readonly structureOk: boolean;
};

const FACT_CITE_RE = /\[fact:(?:\/\/)?([A-Za-z0-9_./-]+)\]/g;
const METHOD_CITE_RE = /\[method:(?:\/\/)?([A-Za-z0-9_./-]+)\]/g;
const MIN_SECTION_CJK = 4;

type SectionSpan = {
  readonly key: LynchReportSectionKey | null;
  readonly title: string;
  readonly start: number;
  readonly end: number;
};

function sectionSpans(text: string): SectionSpan[] {
  const heads = Array.from(text.matchAll(/^## (.*)$/gm), (mm) => ({ title: (mm[1] ?? "").trim(), start: mm.index ?? 0 }));
  return heads.map((h, i) => ({
    key: LYNCH_REPORT_SECTIONS.find((s) => s.title === h.title)?.key ?? null,
    title: h.title,
    start: h.start,
    end: heads[i + 1]?.start ?? text.length,
  }));
}

function stripCitations(text: string): string {
  return text.replace(FACT_CITE_RE, "");
}

/** The quote `「…」` immediately before `（note://…）`, whose text minus fact citations equals the thesis line verbatim. */
function findVerbatimQuote(
  text: string,
  refStart: number,
  refEnd: number,
  lineText: string,
): { start: number; end: number } | null {
  if (text.slice(refStart - 2, refStart) !== "」（" || text[refEnd] !== "）") return null;
  const closeIdx = refStart - 2;
  const lineStart = text.lastIndexOf("\n", refStart - 1) + 1;
  const expected = normalizeThesisText(lineText);
  for (let p = closeIdx - 1; p >= lineStart; p -= 1) {
    if (text[p] !== "「") continue;
    if (stripCitations(text.slice(p + 1, closeIdx)) === expected) return { start: p, end: refEnd + 1 };
  }
  return null;
}

/**
 * Closes the C9 + C11 + V8 loop for a Lynch report:
 * 1. binding — the report belongs to this session, knownAt and turn, and may cite only facts its own evaluation (and its own
 *    thesis quotes) registered, so facts from a later turn or another evaluation in the same session are rejected;
 * 2. 持仓逻辑 — every thesis belongs to the evaluated instrument; every `note://theses/…@rev#Lline` points at a real line of
 *    that revision, sits in 论点 / 证伪条件, and wraps a VERBATIM quote of that line; numbers inside the quote must be
 *    thesis facts of that exact line, and thesis facts may never appear outside a quote (they are not financial evidence);
 * 3. method constants — each `[method:lynch/…]` must sit inside its declared deterministic rule sentence;
 * 4. numbers — every remaining number passes `verifyNumericProvenance` (note references are masked as citations, §8-T);
 * 5. structure — exactly the six fixed sections, in order, each with real body text and no smuggled headings.
 */
export function verifyLynchReport(
  reportOrText: LynchReport | string,
  registry: SessionFactRegistry,
  options: {
    readonly sessionId: string;
    readonly knownAt: Instant;
    readonly theses?: readonly LynchThesisInput[];
    readonly knownTickers?: readonly string[];
    readonly manifest?: LynchManifest;
    /** Required when verifying a bare string; defaults to the LynchReport's own binding. */
    readonly binding?: LynchReportBinding;
  },
): LynchReportVerification {
  const text = typeof reportOrText === "string" ? reportOrText : reportOrText.text;
  const binding = options.binding ?? (typeof reportOrText === "string" ? undefined : reportOrText.binding);
  const knownTickers = options.knownTickers ?? binding?.knownTickers ?? [];
  const manifest = options.manifest ?? defaultLynchManifest();
  const theses = options.theses ?? [];
  const noteRefErrors: NoteRefError[] = [];
  const methodContextErrors: LynchReportIssue[] = [];
  const bindingErrors: LynchReportIssue[] = [];
  const structureErrors: LynchReportIssue[] = [];

  // ---- 1. binding ----
  if (!binding) {
    bindingErrors.push({ ref: "", reason: "缺少评估绑定信息，无法确认数字来自本次评估" });
  } else {
    if (binding.sessionId !== options.sessionId) bindingErrors.push({ ref: binding.sessionId, reason: "报告属于另一个会话" });
    if (binding.knownAt !== options.knownAt)
      bindingErrors.push({ ref: binding.knownAt, reason: "校验时点和报告的数据截至时点不一致" });
  }
  for (const thesis of theses) {
    try {
      validateThesisInput(thesis);
    } catch (error) {
      noteRefErrors.push({ ref: thesis.notePath, reason: error instanceof Error ? error.message : "持仓逻辑格式不正确" });
      continue;
    }
    if (binding && !thesisMatchesInstrument(thesis, binding.instrument, binding.market)) {
      noteRefErrors.push({ ref: thesis.notePath, reason: "持仓逻辑属于另一只标的，不能用于这份建议" });
    }
  }

  // ---- 5. structure (strip HTML comments across the whole document BEFORE slicing sections) ----
  const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
  const visibleText = text.replace(HTML_COMMENT_RE, "");
  if (/<!--/.test(visibleText)) {
    structureErrors.push({ ref: "html-comment", reason: "报告里不能包含未闭合的隐藏注释" });
  }
  const spans = sectionSpans(text);
  const visibleSpans = sectionSpans(visibleText);
  const sectionTitles = visibleSpans.map((s) => s.title);
  const expected = LYNCH_REPORT_SECTIONS.map((s) => s.title);
  if (!(sectionTitles.length === expected.length && sectionTitles.every((t, i) => t === expected[i]))) {
    structureErrors.push({ ref: sectionTitles.join(" / "), reason: "必须恰好按顺序包含六个固定段落" });
  }
  const headerPart = visibleText.slice(0, visibleSpans[0]?.start ?? visibleText.length);
  const headerTrimmed = headerPart.trimStart();
  const titleLine = headerTrimmed.split("\n", 1)[0]?.trim() ?? "";
  if (!headerTrimmed.startsWith("# Lynch 建议：") || /^#{1,6}\s/m.test(headerTrimmed.slice(1))) {
    structureErrors.push({ ref: "header", reason: "报告开头必须是唯一的 Lynch 建议标题" });
  } else if (binding) {
    const titleSymMatch = /^# Lynch 建议：.+（([^（）]+)）$/.exec(titleLine);
    let titleMatches = false;
    if (titleSymMatch?.[1]) {
      try {
        titleMatches = normalizeSymbol(titleSymMatch[1], binding.market).canonical === binding.instrument;
      } catch {
        titleMatches = titleSymMatch[1].trim().toUpperCase() === binding.instrument.toUpperCase();
      }
    }
    if (!titleMatches) {
      bindingErrors.push({ ref: titleLine, reason: "报告标题里的标的和绑定标的不一致" });
    }
  }
  for (const span of visibleSpans) {
    const bodyStart = visibleText.indexOf("\n", span.start);
    const visibleBody = bodyStart === -1 || bodyStart >= span.end ? "" : visibleText.slice(bodyStart + 1, span.end);
    if (/^\s*#/m.test(visibleBody)) structureErrors.push({ ref: span.title, reason: "段落正文里不能再出现标题" });
    const substantive = visibleBody.replace(FACT_CITE_RE, "").replace(METHOD_CITE_RE, "").replace(NOTE_REF_RE, "");
    const cjk = substantive.match(/[一-鿿]/g)?.length ?? 0;
    if (cjk < MIN_SECTION_CJK) structureErrors.push({ ref: span.title, reason: "段落没有实质正文" });
  }

  // ---- 2. 持仓逻辑 references and verbatim quotes ----
  const quoteSpans: { start: number; end: number; notePath: string; revision: number; lineNo: number }[] = [];
  let masked = "";
  let cursor = 0;
  for (const match of text.matchAll(NOTE_REF_RE)) {
    const start = match.index ?? 0;
    const [ref, notePath = "", revRaw = "", lineRaw = ""] = match;
    const thesis = theses.find((t) => t.notePath === notePath);
    const rev = Number.parseInt(revRaw, 10);
    const lineNo = Number.parseInt(lineRaw, 10);
    const line = thesis
      ? [...thesis.buyThesis, ...thesis.sellCriteria, ...thesis.falsifiers].find((l) => l.lineNo === lineNo)
      : undefined;
    const section = spans.find((s) => start >= s.start && start < s.end);
    if (!thesis) {
      noteRefErrors.push({ ref, reason: "引用的持仓逻辑不存在" });
    } else if (thesis.revision !== rev) {
      noteRefErrors.push({ ref, reason: "引用的版本和读取的版本不一致" });
    } else if (!line) {
      noteRefErrors.push({ ref, reason: "引用的行在该版本里不存在" });
    } else if (!section?.key || !NOTE_QUOTE_SECTIONS.has(section.key)) {
      noteRefErrors.push({ ref, reason: "持仓逻辑只能在论点和证伪条件两段里引用" });
    } else {
      const quote = findVerbatimQuote(text, start, start + ref.length, line.text);
      if (!quote) noteRefErrors.push({ ref, reason: "引用的原话和该行原文不一致" });
      else quoteSpans.push({ ...quote, notePath, revision: rev, lineNo });
    }
    masked += `${text.slice(cursor, start)}${"_".repeat(ref.length)}`;
    cursor = start + ref.length;
  }
  masked += text.slice(cursor);

  const scope = new Set(binding?.factIds ?? []);
  for (const match of text.matchAll(FACT_CITE_RE)) {
    const pos = match.index ?? 0;
    const factId = match[1] ?? "";
    if (binding && !scope.has(factId)) {
      bindingErrors.push({ ref: match[0], reason: "引用的数字不属于本次评估（其他会话、其他轮次或其他标的的数据）" });
    }
    const record = registry.getForSession(options.sessionId, factId);
    if (!record) continue; // reported by the provenance verifier as unknown_fact
    const ids = record.lineage.sourceIds ?? {};
    const isThesisFact = record.lineage.sourceTable === "note_revision";
    const quote = quoteSpans.find((q) => pos > q.start && pos < q.end);
    if (quote) {
      const bound =
        isThesisFact &&
        ids.note_path === quote.notePath &&
        ids.revision === quote.revision &&
        ids.line === quote.lineNo &&
        ids.instrument === binding?.instrument;
      if (!bound) bindingErrors.push({ ref: match[0], reason: "持仓逻辑引用里的数字必须来自同一标的、同一版本、同一行的原文" });
    } else if (isThesisFact) {
      bindingErrors.push({ ref: match[0], reason: "持仓逻辑里的数字只能在引用原话时出现，不能当作财报证据" });
    }
  }

  // ---- 3. method constants only inside their deterministic rule sentences ----
  const covered = new Set<number>();
  for (const rule of Object.values(lynchMethodRules(manifest))) {
    let idx = text.indexOf(rule.snippet);
    while (idx !== -1) {
      const lineStart = idx === 0 ? 0 : text.lastIndexOf("\n", idx - 1) + 1;
      if (rule.before.test(text.slice(lineStart, idx))) {
        for (const mm of rule.snippet.matchAll(METHOD_CITE_RE)) covered.add(idx + (mm.index ?? 0));
      }
      idx = text.indexOf(rule.snippet, idx + 1);
    }
  }
  for (const mm of text.matchAll(METHOD_CITE_RE)) {
    if (!covered.has(mm.index ?? -1)) {
      methodContextErrors.push({ ref: mm[0], reason: "方法常量只能出现在它对应的打分规则里，不能为其他说法背书" });
    }
  }
  // Bind every line carrying a method citation to the exact deterministic lines emitted by buildLynchReport,
  // and guard comparison-direction tampering even when a caller supplies a binding without `methodLines`.
  const allowedMethodLineCounts = new Map<string, number>();
  if (binding?.methodLines) {
    for (const ml of binding.methodLines) {
      allowedMethodLineCounts.set(ml, (allowedMethodLineCounts.get(ml) ?? 0) + 1);
    }
  }
  const seenMethodLineCounts = new Map<string, number>();
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!/\[method:(?:\/\/)?[A-Za-z0-9_./-]+\]/.test(line)) continue;
    if (binding?.methodLines) {
      const allowed = allowedMethodLineCounts.get(line) ?? 0;
      const seen = (seenMethodLineCounts.get(line) ?? 0) + 1;
      seenMethodLineCounts.set(line, seen);
      if (seen > allowed) {
        methodContextErrors.push({ ref: line, reason: "含方法常量的规则行与本次确定性生成的内容不一致" });
      }
    } else {
      // Fallback directional check ONLY on risk-assertion lines (never on scoring-rule explanation lines in 证据).
      const factMatch = /\[fact:(?:\/\/)?([A-Za-z0-9_./-]+)\]/.exec(line);
      const factRec = factMatch?.[1] ? registry.getForSession(options.sessionId, factMatch[1]) : undefined;
      if (factRec && line.startsWith("- 杠杆偏高：") && line.includes("[method:lynch/a1_nd_ebitda_no_above]")) {
        if (exCmp(exact(factRec.value), exact(manifest.constants.a1_nd_ebitda_no_above.literal as Decimal)) <= 0) {
          methodContextErrors.push({ ref: line, reason: "引用的杠杆数值并未高于风险阈值" });
        }
      }
      if (factRec && line.includes("低于估值标准中位") && line.includes("[method:lynch/c_band_mid_score]")) {
        if (exCmp(exact(factRec.value), exact(manifest.constants.c_band_mid_score.literal as Decimal)) >= 0) {
          methodContextErrors.push({ ref: line, reason: "引用的估值分并未低于风险阈值" });
        }
      }
    }
  }

  // ---- 3b. reject unprovenanced Chinese-numeral quantities outside verbatim thesis quotes ----
  const ALLOWED_TEMPLATE_CN =
    /两项评分|两期(?:营收|利润|存货|数据)|三年盈利复合增速|一位小数|六类|六段|六个固定段落|第[一二三四五六]段|[一二三四五六]、(?:结论|论点|证据|风险|证伪条件|缺失数据)|亿(?:美元|港元|元)\[fact:|十点|一成不变/g;
  const nonQuoteMasked = (() => {
    let out = "";
    let pos = 0;
    const sorted = [...quoteSpans].sort((a, b) => a.start - b.start);
    for (const q of sorted) {
      if (q.start > pos) out += text.slice(pos, q.start);
      pos = Math.max(pos, q.end);
    }
    if (pos < text.length) out += text.slice(pos);
    return out;
  })();
  const proseChecked = nonQuoteMasked
    .replace(HTML_COMMENT_RE, "")
    .replace(ALLOWED_TEMPLATE_CN, "")
    .replace(FACT_CITE_RE, "")
    .replace(METHOD_CITE_RE, "")
    .replace(NOTE_REF_RE, "");
  const cnHit = findChineseNumericProse(proseChecked);
  if (cnHit) {
    bindingErrors.push({ ref: cnHit, reason: `正文里不能出现未经出处登记的中文数量「${cnHit}」` });
  }

  // ---- 4. numeric provenance ----
  const turn = binding?.turn;
  const hasTurn = turn !== undefined && (turn.turnId !== undefined || turn.turnIndex !== undefined || turn.turnSeq !== undefined);
  const provenance = verifyNumericProvenance(masked, registry, {
    sessionId: options.sessionId,
    ...(hasTurn ? { turn: { ...turn, knownAt: options.knownAt } } : { maxKnownAt: options.knownAt }),
    knownTickers,
    declaredMethodConstants: toMethodConstantDeclarations(manifest),
  });

  const structureOk = structureErrors.length === 0;
  return {
    valid:
      provenance.valid &&
      noteRefErrors.length === 0 &&
      methodContextErrors.length === 0 &&
      bindingErrors.length === 0 &&
      structureOk,
    provenance,
    noteRefErrors,
    methodContextErrors,
    bindingErrors,
    structureErrors,
    sectionTitles,
    structureOk,
  };
}
