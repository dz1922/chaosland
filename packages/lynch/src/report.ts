import {
  type FactRecord,
  type ProvenanceVerificationResult,
  type SessionFactRegistry,
  verifyNumericProvenance,
} from "@chaosland/ai";
import { compareDecimal, type Decimal, divDecimal, type Instant, roundDecimal } from "@chaosland/kernel";
import { padDecimal } from "./exact.js";
import type { BlockBOutcome, LynchEvaluation } from "./ledger-eval.js";
import {
  defaultLynchManifest,
  type LynchManifest,
  type LynchMethodConstantKey,
  toMethodConstantDeclarations,
} from "./manifest.js";
import { LYNCH_CATEGORY_LABELS, type LynchCategory, type LynchVerdict, MARK_LABELS } from "./scoring.js";
import { symbolSpellings } from "./symbols.js";
import {
  checkFalsifiers,
  citeUserNumbers,
  FALSIFIER_METRIC_LABELS,
  FALSIFIER_OPERATOR_SYMBOLS,
  FALSIFIER_STATUS_LABELS,
  type FalsifierCheck,
  type LynchThesisInput,
  NOTE_REF_RE,
  THESIS_STATUS_LABELS,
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

export type LynchReport = {
  readonly text: string;
  readonly sections: readonly { readonly key: LynchReportSectionKey; readonly title: string; readonly body: string }[];
  readonly falsifierChecks: readonly FalsifierCheck[];
  readonly noteRefs: readonly string[];
  readonly knownTickers: readonly string[];
  readonly sessionId: string;
  readonly knownAt: Instant;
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

/** Every displayed number is rounded to exactly the fact's declared precision, so the V8 verifier can re-derive it. */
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

function quoteThesisLine(
  thesis: LynchThesisInput,
  line: ThesisLine,
  register: (line: ThesisLine, tokenValue: Decimal, unit: string, precision: number) => string,
  knownTickers: readonly string[],
): string {
  const cited = citeUserNumbers(line.text, knownTickers, (t) => register(line, t.value, t.unit, t.precision));
  return `「${cited}」（${thesisLineRef(thesis, line.lineNo)}）`;
}

function blockBLine(item: BlockBOutcome, manifest: LynchManifest): string {
  const mark = MARK_LABELS[item.mark];
  const f = item.valueFacts;
  switch (item.rule) {
    case "threshold":
      if (item.id === "B1_rev_growth" && f.revenueGrowthPct) {
        return `营收增速 ${citeFact(f.revenueGrowthPct)}：${mark}（达到 ${method(manifest, "b1_rev_growth_yes_min")} 记符合，达到 ${method(manifest, "b1_rev_growth_partial_min")} 记部分符合，更低记不符合）`;
      }
      if (item.id === "B3_roic" && f.returnPct) {
        return `资本回报 ${citeFact(f.returnPct)}（${item.basis}）：${mark}（高于 ${method(manifest, "b3_return_yes_above")} 记符合，不低于 ${method(manifest, "b3_return_partial_min")} 记部分符合，更低记不符合）`;
      }
      break;
    case "compare_growth":
      if (f.earningsGrowthPct && f.revenueGrowthPct) {
        return `利润增速 ${citeFact(f.earningsGrowthPct)} 对比营收增速 ${citeFact(f.revenueGrowthPct)}：${mark}（${item.basis}；不低于营收增速记符合，为正但更低记部分符合，不为正记不符合）`;
      }
      break;
    case "fcf":
      if (f.freeCashFlow) {
        return `自由现金流 ${citeFact(f.freeCashFlow)}：${mark}（${item.basis}；高于 ${method(manifest, "b4_cash_flow_floor")} 记符合）`;
      }
      break;
    case "ocf_fallback":
      if (f.operatingCashFlow) {
        return `经营现金流 ${citeFact(f.operatingCashFlow)}：${mark}（${item.basis}；高于 ${method(manifest, "b4_cash_flow_floor")} 记符合）`;
      }
      break;
    case "inventory_vs_revenue":
      if (f.inventoryGrowthPct && f.revenueGrowthPct) {
        return `存货增速 ${citeFact(f.inventoryGrowthPct)} 对比营收增速 ${citeFact(f.revenueGrowthPct)}：${mark}（存货增速不高于营收增速记符合）`;
      }
      break;
    default:
      break;
  }
  return `${item.label}：${mark}（${item.basis}）`;
}

export function buildLynchReport(evaluation: LynchEvaluation, options: BuildLynchReportOptions): LynchReport {
  const manifest = options.manifest ?? defaultLynchManifest();
  const thesis = options.thesis ?? null;
  if (thesis) validateThesisInput(thesis);
  const ev = evaluation;
  const sf = ev.scoreFacts;
  const knownTickers = [...symbolSpellings(ev.instrument.normalized), ev.instrument.symbol];
  const displayName = ev.instrument.name ?? ev.instrument.normalized.canonical;
  const categoryLabel = LYNCH_CATEGORY_LABELS[ev.category];

  const registerThesisNumber = (line: ThesisLine, value: Decimal, unit: string, precision: number): string => {
    if (!thesis) throw new Error("no thesis");
    return options.registry.register({
      value,
      unit,
      precision,
      sessionId: ev.sessionId,
      toolCallId: options.thesisToolCallId ?? "thesis_get",
      toolName: "thesis_get",
      knownAt: ev.knownAt,
      label: `持仓逻辑 ${thesis.notePath} 第${line.lineNo}行`,
      lineage: {
        kind: "derived",
        sourceTable: "note_revision",
        sourceIds: { note_path: thesis.notePath, revision: thesis.revision, line: line.lineNo },
        note: "持仓逻辑原文中的数字",
      },
    }).factId;
  };

  const falsifierChecks = thesis ? checkFalsifiers(thesis, ev.comparable) : [];
  const triggered = falsifierChecks.filter((c) => c.status === "triggered");

  // ---- 一、结论 ----
  const conclusion: string[] = [];
  conclusion.push(
    `按「${categoryLabel}」衡量，综合得分 ${citeNumber(sf.composite)}（满分 ${method(manifest, "score_max")}），判定「${ev.score.verdictLabel}」。${VERDICT_SENTENCES[ev.score.verdict]}`,
  );
  conclusion.push(`财务得分 ${citeNumber(sf.financial)}，特征得分 ${citeNumber(sf.kSub)}。`);
  if (ev.valuation.status === "missing") {
    conclusion.push(
      `注意：估值输入缺数据（${ev.valuation.missingReason ?? "原因未知"}），估值分保守按 ${method(manifest, "c_missing_score")} 计，补齐数据后分数会变化。`,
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
  const finHigh = compareDecimal(sf.financial.value, manifest.constants.verdict_partial_strong_min.value) >= 0;
  const kHigh = compareDecimal(sf.kSub.value, manifest.constants.verdict_neutral_min.value) >= 0;
  const legs = finHigh
    ? kHigh
      ? "财务腿和特征腿都强：是被冷落的好生意，方法最偏好的情形。"
      : "财务腿强、特征腿弱：是被市场热捧的好生意，买的是质量或动量，缺少逆向安全垫。"
    : kHigh
      ? "财务腿一般、特征腿强：它便宜主要是因为被冷落，需要确认生意本身没有变坏。"
      : "财务腿和特征腿都不突出：既不是明显的好生意，也没有逆向安全垫。";
  thesisSection.push(`- 两条腿：${legs}`);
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

  const valuationInputs = ev.valuation.inputs.map((i) => {
    if (i.origin === "default" && i.methodKey) return `${i.label}按默认值 ${method(manifest, i.methodKey)}`;
    if (!i.fact) return `${i.label}缺失`;
    const shown = citeFact(i.fact);
    return i.origin === "judgment" ? `${i.label} ${shown}（模型判断）` : `${i.label} ${shown}（账本重算）`;
  });
  if (ev.valuation.status === "ok") {
    evidence.push(
      `- 估值（${categoryLabel}尺子：${ev.valuation.ruler}）：${valuationInputs.join("，")}，估值分 ${citeNumber(sf.c)}。`,
    );
  } else {
    evidence.push(
      `- 估值（${categoryLabel}尺子）：缺数据（${ev.valuation.missingReason ?? "原因未知"}）${valuationInputs.length > 0 ? `；已有输入：${valuationInputs.join("，")}` : ""}，估值分按 ${method(manifest, "c_missing_score")} 计为 ${citeNumber(sf.c)}。`,
    );
  }
  if (ev.category === "fast_grower") {
    evidence.push(
      `- 快速成长尺子分段：PEG 不高于 ${method(manifest, "c_fast_peg_bp1")} 记 ${method(manifest, "c_fast_score_bp1")}，到 ${method(manifest, "c_fast_peg_bp2")} 记 ${method(manifest, "c_fast_score_bp2")}，到 ${method(manifest, "c_fast_peg_bp3")} 记 ${method(manifest, "c_fast_score_bp3")}，到 ${method(manifest, "c_fast_peg_bp4")} 记 ${method(manifest, "c_fast_score_bp4")}，到 ${method(manifest, "c_fast_peg_bp5")} 及以上记 ${method(manifest, "c_fast_score_bp5")}，中间线性。`,
    );
  }

  const markRule = `每项符合记 ${method(manifest, "mark_yes")}，部分符合记 ${method(manifest, "mark_partial")}，不符合记 ${method(manifest, "mark_no")}`;
  evidence.push(
    `- 质量/业务：合计 ${citeNumber(sf.aSum)}，共 ${method(manifest, "block_a_item_count")} 项，子分 ${citeNumber(sf.aSub)}（${markRule}）。`,
  );
  for (const item of ev.blockA) {
    if (item.source === "ledger" && m.net_debt_to_ebitda) {
      evidence.push(
        `  - ${item.label}：${MARK_LABELS[item.mark]}（净负债/EBITDA ${citeNumber(factOf(options.registry, ev, m.net_debt_to_ebitda.factId))}，低于 ${method(manifest, "a1_nd_ebitda_yes_below")} 记符合，高于 ${method(manifest, "a1_nd_ebitda_no_above")} 记不符合）`,
      );
    } else {
      evidence.push(
        `  - ${item.label}：${MARK_LABELS[item.mark]}（${item.source === "judgment" ? `模型判断：${item.reason}` : item.reason}）`,
      );
    }
  }
  evidence.push(
    `- 量化指标：合计 ${citeNumber(sf.bSum)}，共 ${method(manifest, "block_b_item_count")} 项，子分 ${citeNumber(sf.bSub)}，全部由账本数据自动判定。`,
  );
  for (const item of ev.blockB) evidence.push(`  - ${blockBLine(item, manifest)}`);
  evidence.push(
    `- 特征：合计 ${citeNumber(sf.kSum)}，共 ${method(manifest, "block_k_item_count")} 项，特征分 ${citeNumber(sf.kSub)}。`,
  );
  for (const item of ev.blockK) {
    evidence.push(
      `  - ${item.label}：${MARK_LABELS[item.mark]}（${item.source === "judgment" ? `模型判断：${item.reason}` : item.reason}）`,
    );
  }
  evidence.push(
    `- 公式：财务 = ${method(manifest, "w_fin_a")} × 质量/业务子分 + ${method(manifest, "w_fin_b")} × 量化指标子分 + ${method(manifest, "w_fin_c")} × 估值分；综合 = ${method(manifest, "w_comp_fin")} × 财务 + ${method(manifest, "w_comp_k")} × 特征分，限制在 ${method(manifest, "score_min")} 到 ${method(manifest, "score_max")} 之间，四舍五入到一位小数。`,
  );
  evidence.push(
    `- 判定档位：不低于 ${method(manifest, "verdict_typical_min")} 为典型；不低于 ${method(manifest, "verdict_partial_strong_min")} 为部分符合（偏强）；不低于 ${method(manifest, "verdict_neutral_min")} 为中性；更低为不符合。`,
  );

  // ---- 四、风险 ----
  const risks: string[] = [];
  for (const item of ev.blockB) {
    if (item.mark === "no") risks.push(`- 量化指标不达标：${blockBLine(item, manifest)}`);
  }
  for (const item of ev.blockA) {
    if (item.mark === "no") {
      risks.push(
        item.source === "ledger" && m.net_debt_to_ebitda
          ? `- 杠杆偏高：净负债/EBITDA ${citeNumber(factOf(options.registry, ev, m.net_debt_to_ebitda.factId))} 高于 ${method(manifest, "a1_nd_ebitda_no_above")}。`
          : `- ${item.label}不符合：${item.reason}。`,
      );
    }
  }
  if (ev.valuation.status === "ok" && compareDecimal(sf.c.value, manifest.constants.c_band_mid_score.value) < 0) {
    risks.push(
      `- 估值偏贵：估值分 ${citeNumber(sf.c)} 低于尺子中位 ${method(manifest, "c_band_mid_score")}，价格没有给出安全边际。`,
    );
  }
  if (compareDecimal(sf.kSub.value, sf.financial.value) < 0) {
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
    falsifierLines.push(`- 你的持仓逻辑（${thesisLineRef(thesis, firstLine(thesis))}）里没有写证伪条件，建议补上。`);
  } else {
    for (const check of falsifierChecks) {
      const line = thesis.falsifiers.find((l) => l.lineNo === check.lineNo) as ThesisLine;
      const quoted = quoteThesisLine(thesis, line, registerThesisNumber, knownTickers);
      let detail: string;
      if (check.parsed.kind === "quantitative" && check.actual) {
        const fact = factOf(options.registry, ev, check.actual.factId);
        detail = `当前 ${FALSIFIER_METRIC_LABELS[check.parsed.metric]} ${citeFact(fact)}，条件为「${FALSIFIER_METRIC_LABELS[check.parsed.metric]} ${FALSIFIER_OPERATOR_SYMBOLS[check.parsed.operator]} 阈值」。`;
      } else if (check.parsed.kind === "quantitative") {
        detail = `账本里暂时算不出${FALSIFIER_METRIC_LABELS[check.parsed.metric]}，补齐数据后会自动核对。`;
      } else {
        detail = "账本里没有可以直接比较的指标，请你对照最新财报和新闻自己判断。";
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

  const header = `# Lynch 建议：${displayName}（${ev.instrument.normalized.canonical}）\n\n数据截至 ${ev.knownAt}。`;
  const sections = LYNCH_REPORT_SECTIONS.map((s) => ({ key: s.key, title: s.title, body: bodies[s.key] }));
  const text = [header, ...sections.map((s) => `## ${s.title}\n\n${s.body}`)].join("\n\n");
  const noteRefs = Array.from(text.matchAll(NOTE_REF_RE), (match) => match[0]);

  return {
    text: `${text}\n`,
    sections,
    falsifierChecks,
    noteRefs,
    knownTickers,
    sessionId: ev.sessionId,
    knownAt: ev.knownAt,
  };
}

function firstLine(thesis: LynchThesisInput): number {
  const all = [...thesis.buyThesis, ...thesis.sellCriteria];
  return all.length > 0 ? Math.min(...all.map((l) => l.lineNo)) : 1;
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

export type NoteRefError = {
  readonly ref: string;
  readonly reason: string;
};

export type LynchReportVerification = {
  readonly valid: boolean;
  readonly provenance: ProvenanceVerificationResult;
  readonly noteRefErrors: readonly NoteRefError[];
  readonly sectionTitles: readonly string[];
  readonly structureOk: boolean;
};

/**
 * Closes the C9 + C11 + V8 loop:
 * 1. every `note://theses/…@rev#Lline` reference must point at a real line of the supplied thesis revision;
 * 2. note references are citations (§8-T), so their digits are masked before the numeric scan;
 * 3. every remaining number must pass `verifyNumericProvenance` against this session's facts and the manifest constants;
 * 4. the six fixed sections must appear exactly once, in order.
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
  },
): LynchReportVerification {
  const text = typeof reportOrText === "string" ? reportOrText : reportOrText.text;
  const knownTickers = options.knownTickers ?? (typeof reportOrText === "string" ? [] : reportOrText.knownTickers);
  const theses = options.theses ?? [];
  const noteRefErrors: NoteRefError[] = [];
  let masked = "";
  let cursor = 0;
  for (const match of text.matchAll(NOTE_REF_RE)) {
    const start = match.index ?? 0;
    const [ref, notePath = "", revRaw = "", lineRaw = ""] = match;
    const thesis = theses.find((t) => t.notePath === notePath);
    const rev = Number.parseInt(revRaw, 10);
    const lineNo = Number.parseInt(lineRaw, 10);
    if (!thesis) {
      noteRefErrors.push({ ref, reason: "引用的持仓逻辑不存在" });
    } else if (thesis.revision !== rev) {
      noteRefErrors.push({ ref, reason: "引用的版本和读取的版本不一致" });
    } else if (![...thesis.buyThesis, ...thesis.sellCriteria, ...thesis.falsifiers].some((l) => l.lineNo === lineNo)) {
      noteRefErrors.push({ ref, reason: "引用的行在该版本里不存在" });
    }
    masked += `${text.slice(cursor, start)}${"_".repeat(ref.length)}`;
    cursor = start + ref.length;
  }
  masked += text.slice(cursor);

  const provenance = verifyNumericProvenance(masked, registry, {
    sessionId: options.sessionId,
    maxKnownAt: options.knownAt,
    knownTickers,
    declaredMethodConstants: toMethodConstantDeclarations(options.manifest ?? defaultLynchManifest()),
  });
  const sectionTitles = parseReportSections(text).map((s) => s.title);
  const expected = LYNCH_REPORT_SECTIONS.map((s) => s.title);
  const structureOk = sectionTitles.length === expected.length && sectionTitles.every((t, i) => t === expected[i]);
  return {
    valid: provenance.valid && noteRefErrors.length === 0 && structureOk,
    provenance,
    noteRefErrors,
    sectionTitles,
    structureOk,
  };
}
