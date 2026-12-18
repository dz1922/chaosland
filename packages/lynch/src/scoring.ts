import { compareDecimal, type Decimal } from "@chaosland/kernel";
import {
  type ExactLike,
  type ExactScore,
  exAdd,
  exact,
  exClamp,
  exCmp,
  exDiv,
  exMin,
  exMul,
  exRound,
  exSign,
  exSub,
  toExact,
} from "./exact.js";
import { defaultLynchManifest, type LynchManifest, type LynchMethodConstantKey } from "./manifest.js";

// ---------------------------------------------------------------------------
// Vocabulary (lynch-source.md §2, §3)
// ---------------------------------------------------------------------------

export type Mark = "yes" | "partial" | "no";

export const MARK_LABELS: Readonly<Record<Mark, string>> = { yes: "符合", partial: "部分符合", no: "不符合" };

const MARK_CONSTANT: Readonly<Record<Mark, LynchMethodConstantKey>> = {
  yes: "mark_yes",
  partial: "mark_partial",
  no: "mark_no",
};

export const LYNCH_CATEGORIES = ["fast_grower", "stalwart", "cyclical", "asset_play", "slow_grower", "turnaround"] as const;
export type LynchCategory = (typeof LYNCH_CATEGORIES)[number];

export const LYNCH_CATEGORY_LABELS: Readonly<Record<LynchCategory, string>> = {
  fast_grower: "快速成长",
  stalwart: "稳健股",
  cyclical: "周期股",
  asset_play: "资产隐藏",
  slow_grower: "慢成长",
  turnaround: "困境反转",
};

export const BLOCK_A_ITEMS = [
  { id: "A1_net_cash_low_lev", label: "净现金/低杠杆" },
  { id: "A2_earnings_quality", label: "利润质量" },
  { id: "A3_no_customer_conc", label: "无大客户依赖" },
  { id: "A4_moat_niche", label: "利基/护城河" },
  { id: "A5_recurring", label: "重复购买" },
  { id: "A6_buyback", label: "回购" },
] as const;
export type BlockAItemId = (typeof BLOCK_A_ITEMS)[number]["id"];

export const BLOCK_B_ITEMS = [
  { id: "B1_rev_growth", label: "营收增速" },
  { id: "B2_earn_ge_rev", label: "利润增速不低于营收增速" },
  { id: "B3_roic", label: "资本回报（ROIC/ROE）" },
  { id: "B4_fcf", label: "现金流" },
  { id: "B5_inventory", label: "存货健康" },
] as const;
export type BlockBItemId = (typeof BLOCK_B_ITEMS)[number]["id"];

export const BLOCK_K_ITEMS = [
  { id: "K1_dull_name", label: "名字无聊/可笑" },
  { id: "K2_dull_business", label: "业务无聊" },
  { id: "K3_disagreeable", label: "业务令人反感" },
  { id: "K4_spinoff", label: "分拆股" },
  { id: "K5_no_institutions", label: "机构不持有、分析师不跟踪" },
  { id: "K6_rumored_shunned", label: "流言缠身、被嫌弃" },
  { id: "K7_depressing", label: "让人压抑" },
  { id: "K8_no_growth_industry", label: "零增长行业" },
  { id: "K9_tech_user", label: "技术的使用者" },
  { id: "K10_insider_buying", label: "内幕人买入" },
] as const;
export type BlockKItemId = (typeof BLOCK_K_ITEMS)[number]["id"];

export type LynchVerdict = "typical" | "partial_strong" | "neutral" | "skip";

export const LYNCH_VERDICT_LABELS: Readonly<Record<LynchVerdict, string>> = {
  typical: "典型",
  partial_strong: "部分符合（偏强）",
  neutral: "中性，等催化剂或更好价位",
  skip: "不符合，跳过",
};

export class LynchInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LynchInputError";
  }
}

/** Accepts only the six categories score.py can score. Story Stock (the "7th" in old tool docs) and anything else is rejected. */
export function parseLynchCategory(raw: string): LynchCategory {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if ((LYNCH_CATEGORIES as readonly string[]).includes(normalized)) return normalized as LynchCategory;
  for (const [key, label] of Object.entries(LYNCH_CATEGORY_LABELS)) {
    if (raw.trim() === label) return key as LynchCategory;
  }
  throw new LynchInputError(`未定义的股票类别「${raw}」：只接受快速成长、稳健股、周期股、资产隐藏、慢成长、困境反转六类`);
}

// ---------------------------------------------------------------------------
// Method constant access
// ---------------------------------------------------------------------------

export function methodValue(key: LynchMethodConstantKey, manifest: LynchManifest = defaultLynchManifest()): Decimal {
  return manifest.constants[key].value;
}

function m(key: LynchMethodConstantKey, manifest: LynchManifest): ExactScore {
  return exact(manifest.constants[key].value);
}

export function markValue(mark: Mark, manifest: LynchManifest = defaultLynchManifest()): ExactScore {
  return m(MARK_CONSTANT[mark], manifest);
}

// ---------------------------------------------------------------------------
// Block C valuation rulers (lynch-source.md §3)
// ---------------------------------------------------------------------------

type Breakpoint = { readonly x: ExactScore; readonly y: ExactScore };

/** Piecewise linear: x ≤ first.x → first.y; x ≥ last.x → last.y; linear in between. Exact rational. */
function piecewiseLinear(x: ExactScore, points: readonly Breakpoint[]): ExactScore {
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) throw new Error("piecewiseLinear requires breakpoints");
  if (exCmp(x, first.x) <= 0) return first.y;
  if (exCmp(x, last.x) >= 0) return last.y;
  for (let i = 0; i + 1 < points.length; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    if (!a || !b) continue;
    if (exCmp(x, b.x) <= 0) {
      const t = exDiv(exSub(x, a.x), exSub(b.x, a.x));
      return exAdd(a.y, exMul(exSub(b.y, a.y), t));
    }
  }
  return last.y;
}

/** `_ratio_band(x, cheap, mid, rich)`: x ≤ cheap → 10, x = mid → 5, x ≥ rich → 0, piecewise linear between. */
export function ratioBand(
  x: ExactLike,
  cheap: Decimal,
  mid: Decimal,
  rich: Decimal,
  manifest: LynchManifest = defaultLynchManifest(),
): ExactScore {
  if (!(compareDecimal(cheap, mid) < 0 && compareDecimal(mid, rich) < 0)) {
    throw new LynchInputError("区间估值标准要求 便宜端 < 中位 < 昂贵端");
  }
  return piecewiseLinear(toExact(x), [
    { x: exact(cheap), y: m("c_band_cheap_score", manifest) },
    { x: exact(mid), y: m("c_band_mid_score", manifest) },
    { x: exact(rich), y: m("c_band_rich_score", manifest) },
  ]);
}

/** Fast Grower PEG ruler: ≤0.5→10; 0.5–1: 10→6; 1–1.5: 6→3; 1.5–2: 3→1; 2–3: 1→0; ≥3 → 0. PEG must be > 0. */
export function pegScore(pegInput: ExactLike, manifest: LynchManifest = defaultLynchManifest()): ExactScore {
  const peg = toExact(pegInput);
  if (exSign(peg) <= 0) {
    throw new LynchInputError("PEG 必须为正数（盈利不增长时 PEG 不适用）");
  }
  return piecewiseLinear(peg, [
    { x: m("c_fast_peg_bp1", manifest), y: m("c_fast_score_bp1", manifest) },
    { x: m("c_fast_peg_bp2", manifest), y: m("c_fast_score_bp2", manifest) },
    { x: m("c_fast_peg_bp3", manifest), y: m("c_fast_score_bp3", manifest) },
    { x: m("c_fast_peg_bp4", manifest), y: m("c_fast_score_bp4", manifest) },
    { x: m("c_fast_peg_bp5", manifest), y: m("c_fast_score_bp5", manifest) },
  ]);
}

/** Valuation inputs; exact rationals are accepted so price ratios are never rounded before the ruler. */
export type ValuationInputs = {
  readonly peg?: ExactLike;
  /** Stalwart: current P/E percentile within its own history, 0–1. */
  readonly pePctile?: ExactLike;
  readonly pb?: ExactLike;
  /** Cyclical: 0 = trough, 1 = peak. Defaults to method constant. */
  readonly cyclePos?: ExactLike;
  readonly pNav?: ExactLike;
  /** Slow Grower: dividend yield in percent units (4.5 means 4.5%). */
  readonly divYieldPct?: ExactLike;
  /** Slow Grower: payout coverage 0–1. Defaults to method constant. */
  readonly payoutCover?: ExactLike;
  /** Turnaround: survivability 0–1. */
  readonly survivability?: ExactLike;
  /** Turnaround: EV / normalized earnings. Defaults to method constant. */
  readonly evNormEarn?: ExactLike;
};

export type ValuationScore = {
  readonly category: LynchCategory;
  readonly score: ExactScore;
  /** Human formula (no digits) e.g. "PEG 分段线性". */
  readonly ruler: string;
  /** Inputs actually used (after defaults). */
  readonly used: ValuationInputs;
  /** Which optional inputs fell back to a manifest default. */
  readonly defaultsUsed: readonly LynchMethodConstantKey[];
  /** All method constants this ruler depends on. */
  readonly constantKeys: readonly LynchMethodConstantKey[];
};

function requireInput(value: ExactLike | undefined, name: string, category: LynchCategory): ExactScore {
  if (value === undefined) {
    throw new LynchInputError(`${LYNCH_CATEGORY_LABELS[category]}估值缺少必需输入 ${name}`);
  }
  return toExact(value);
}

const EX_ZERO = exact("0" as Decimal);
const EX_ONE = exact("1" as Decimal);

function requireUnitInterval(value: ExactScore, name: string): void {
  if (exCmp(value, EX_ZERO) < 0 || exCmp(value, EX_ONE) > 0) {
    throw new LynchInputError(`${name} 必须在零到一之间`);
  }
}

function requirePositive(value: ExactScore, name: string): void {
  if (exSign(value) <= 0) throw new LynchInputError(`${name} 必须为正数`);
}

export const VALUATION_RULER_CONSTANTS: Readonly<Record<LynchCategory, readonly LynchMethodConstantKey[]>> = {
  fast_grower: [
    "c_fast_peg_bp1",
    "c_fast_score_bp1",
    "c_fast_peg_bp2",
    "c_fast_score_bp2",
    "c_fast_peg_bp3",
    "c_fast_score_bp3",
    "c_fast_peg_bp4",
    "c_fast_score_bp4",
    "c_fast_peg_bp5",
    "c_fast_score_bp5",
  ],
  stalwart: ["c_stalwart_scale"],
  cyclical: [
    "c_cyclical_pb_cheap",
    "c_cyclical_pb_mid",
    "c_cyclical_pb_rich",
    "c_band_cheap_score",
    "c_band_mid_score",
    "c_band_rich_score",
    "c_cyclical_w_pb",
    "c_cyclical_w_cycle",
    "c_cyclical_cycle_pos_default",
  ],
  asset_play: [
    "c_asset_pnav_cheap",
    "c_asset_pnav_mid",
    "c_asset_pnav_rich",
    "c_band_cheap_score",
    "c_band_mid_score",
    "c_band_rich_score",
  ],
  slow_grower: ["c_slow_div_yield_cap", "c_slow_w_div", "c_slow_w_cover", "c_slow_cover_default", "block_scale"],
  turnaround: [
    "c_turn_w_surv",
    "c_turn_w_ev",
    "c_turn_ev_cheap",
    "c_turn_ev_mid",
    "c_turn_ev_rich",
    "c_turn_ev_default",
    "c_band_cheap_score",
    "c_band_mid_score",
    "c_band_rich_score",
    "block_scale",
  ],
};

/** `valuation_score(category, inp)` (tools/score.py:100-142), exact. */
export function computeValuationScore(
  categoryRaw: LynchCategory | string,
  inputs: ValuationInputs,
  manifest: LynchManifest = defaultLynchManifest(),
): ValuationScore {
  const category = parseLynchCategory(categoryRaw);
  const ten = m("block_scale", manifest);
  const lo = m("score_min", manifest);
  const hi = m("score_max", manifest);
  const c = (k: LynchMethodConstantKey) => manifest.constants[k].value;
  const defaultsUsed: LynchMethodConstantKey[] = [];
  const constantKeys = VALUATION_RULER_CONSTANTS[category];

  switch (category) {
    case "fast_grower": {
      const peg = requireInput(inputs.peg, "PEG", category);
      return { category, score: pegScore(peg, manifest), ruler: "PEG 分段线性", used: { peg }, defaultsUsed, constantKeys };
    }
    case "stalwart": {
      const pePctile = requireInput(inputs.pePctile, "市盈率历史分位", category);
      requireUnitInterval(pePctile, "市盈率历史分位");
      const scale = m("c_stalwart_scale", manifest);
      const score = exClamp(exSub(scale, exMul(pePctile, scale)), lo, hi);
      return { category, score, ruler: "满分减去市盈率历史分位乘满分", used: { pePctile }, defaultsUsed, constantKeys };
    }
    case "cyclical": {
      const pb = requireInput(inputs.pb, "市净率", category);
      requirePositive(pb, "市净率");
      let cyclePosIn = inputs.cyclePos;
      if (cyclePosIn === undefined) {
        cyclePosIn = c("c_cyclical_cycle_pos_default");
        defaultsUsed.push("c_cyclical_cycle_pos_default");
      }
      const cyclePos = toExact(cyclePosIn);
      requireUnitInterval(cyclePos, "周期位置");
      const band = ratioBand(pb, c("c_cyclical_pb_cheap"), c("c_cyclical_pb_mid"), c("c_cyclical_pb_rich"), manifest);
      const cycle = exSub(ten, exMul(cyclePos, ten));
      const score = exAdd(exMul(m("c_cyclical_w_pb", manifest), band), exMul(m("c_cyclical_w_cycle", manifest), cycle));
      return {
        category,
        score: exClamp(score, lo, hi),
        ruler: "市净率区间与周期位置加权",
        used: { pb, cyclePos },
        defaultsUsed,
        constantKeys,
      };
    }
    case "asset_play": {
      const pNav = requireInput(inputs.pNav, "P/NAV", category);
      requirePositive(pNav, "P/NAV");
      const score = ratioBand(pNav, c("c_asset_pnav_cheap"), c("c_asset_pnav_mid"), c("c_asset_pnav_rich"), manifest);
      return { category, score, ruler: "P/NAV 区间", used: { pNav }, defaultsUsed, constantKeys };
    }
    case "slow_grower": {
      const divYieldPct = requireInput(inputs.divYieldPct, "股息率", category);
      if (exSign(divYieldPct) < 0) throw new LynchInputError("股息率不能为负");
      let payoutCoverIn = inputs.payoutCover;
      if (payoutCoverIn === undefined) {
        payoutCoverIn = c("c_slow_cover_default");
        defaultsUsed.push("c_slow_cover_default");
      }
      const payoutCover = toExact(payoutCoverIn);
      requireUnitInterval(payoutCover, "派息覆盖");
      const yieldPart = exMin(exMul(exDiv(divYieldPct, m("c_slow_div_yield_cap", manifest)), ten), ten);
      const score = exAdd(
        exMul(m("c_slow_w_div", manifest), yieldPart),
        exMul(m("c_slow_w_cover", manifest), exMul(payoutCover, ten)),
      );
      return {
        category,
        score: exClamp(score, lo, hi),
        ruler: "股息率封顶与派息覆盖加权",
        used: { divYieldPct, payoutCover },
        defaultsUsed,
        constantKeys,
      };
    }
    case "turnaround": {
      const survivability = requireInput(inputs.survivability, "存活力", category);
      requireUnitInterval(survivability, "存活力");
      let evNormEarnIn = inputs.evNormEarn;
      if (evNormEarnIn === undefined) {
        evNormEarnIn = c("c_turn_ev_default");
        defaultsUsed.push("c_turn_ev_default");
      }
      const evNormEarn = toExact(evNormEarnIn);
      requirePositive(evNormEarn, "EV/正常化盈利");
      const band = ratioBand(evNormEarn, c("c_turn_ev_cheap"), c("c_turn_ev_mid"), c("c_turn_ev_rich"), manifest);
      const score = exAdd(
        exMul(m("c_turn_w_surv", manifest), exMul(survivability, ten)),
        exMul(m("c_turn_w_ev", manifest), band),
      );
      return {
        category,
        score: exClamp(score, lo, hi),
        ruler: "存活力与 EV/正常化盈利区间加权",
        used: { survivability, evNormEarn },
        defaultsUsed,
        constantKeys,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Block B from ledger fundamentals (lynch-source.md §2 Block B; fixes §6 B4/B5 weaknesses)
// ---------------------------------------------------------------------------

export type BlockBFundamentals = {
  /** Annual (or TTM / same-quarter) revenue growth, percent units. Exact rationals are accepted so no rounding happens before a threshold. */
  readonly revenueGrowthPct?: ExactLike | null;
  /** Net-income (or EPS) growth for the SAME financial period as revenue growth, percent units. */
  readonly earningsGrowthPct?: ExactLike | null;
  /** `false` when earnings and revenue growth come from different periods (B2 is then marked missing, never compared). */
  readonly earningsRevenueAligned?: boolean;
  readonly roePct?: ExactLike | null;
  readonly roicPct?: ExactLike | null;
  /** Operating cash flow, base currency units (already scaled). */
  readonly operatingCashFlow?: ExactLike | null;
  /** Capital expenditure as a positive outflow magnitude, same currency/scale/period as OCF. */
  readonly capex?: ExactLike | null;
  /** `false` when capex is present but not from the same period / as-of as OCF: B4 falls back to OCF with an explicit note. */
  readonly capexAligned?: boolean;
  /** Inventory growth, percent units. `null` with `inventoryNotApplicable` for companies without inventory. */
  readonly inventoryGrowthPct?: ExactLike | null;
  /** `false` when inventory growth and revenue growth come from different periods. */
  readonly inventoryRevenueAligned?: boolean;
  readonly inventoryNotApplicable?: boolean;
};

export type MissingDataItem = {
  readonly key: string;
  /** Chinese label, digit free. */
  readonly label: string;
  /** What this gap affects, digit free. */
  readonly affects: string;
};

export type BlockBItemResult = {
  readonly id: BlockBItemId;
  readonly label: string;
  readonly mark: Mark;
  /** Data basis (口径) note, digit free. */
  readonly basis: string;
  /** Which comparison decided the mark. */
  readonly rule: "threshold" | "compare_growth" | "fcf" | "ocf_fallback" | "inventory_vs_revenue" | "not_applicable" | "missing";
  /** Exact values used (percent units for rates). Never pre-rounded. */
  readonly values: Readonly<Record<string, ExactScore>>;
  readonly constantKeys: readonly LynchMethodConstantKey[];
};

export type BlockBResult = {
  readonly items: readonly BlockBItemResult[];
  readonly missing: readonly MissingDataItem[];
};

function present(value: ExactLike | null | undefined): value is ExactLike {
  return value !== undefined && value !== null;
}

function missingItem(id: BlockBItemId, label: string, basis = "缺数据，按部分符合计"): BlockBItemResult {
  return { id, label, mark: "partial", basis, rule: "missing", values: {}, constantKeys: [] };
}

/**
 * Block B from ledger fundamentals (lynch-source.md §2 Block B). Every threshold is compared on the exact rational
 * value, so `15.000000001%` is above the B3 line and a `0.0000001` free cash flow is positive.
 */
export function computeBlockBFromFundamentals(
  f: BlockBFundamentals,
  manifest: LynchManifest = defaultLynchManifest(),
): BlockBResult {
  const c = (k: LynchMethodConstantKey) => m(k, manifest);
  const missing: MissingDataItem[] = [];
  const items: BlockBItemResult[] = [];
  const rev = present(f.revenueGrowthPct) ? toExact(f.revenueGrowthPct) : null;
  const earn = present(f.earningsGrowthPct) ? toExact(f.earningsGrowthPct) : null;

  // B1 revenue growth: ≥15 yes, 5–15 partial, <5 no; missing → partial.
  if (rev !== null) {
    const mark: Mark =
      exCmp(rev, c("b1_rev_growth_yes_min")) >= 0 ? "yes" : exCmp(rev, c("b1_rev_growth_partial_min")) >= 0 ? "partial" : "no";
    items.push({
      id: "B1_rev_growth",
      label: "营收增速",
      mark,
      basis: "营收同比",
      rule: "threshold",
      values: { revenueGrowthPct: rev },
      constantKeys: ["b1_rev_growth_yes_min", "b1_rev_growth_partial_min"],
    });
  } else {
    missing.push({ key: "revenue_growth", label: "营收增速（或上年同期营收）", affects: "营收增速、利润增速对比、存货对比" });
    items.push(missingItem("B1_rev_growth", "营收增速"));
  }

  // B2 (lynch-source.md §2): earnings growth not positive → no (checked FIRST, so −1% vs −2% is never a "yes");
  // otherwise ≥ revenue growth → yes; positive but lower → partial. Only same-period figures are compared.
  if (earn !== null && rev !== null && f.earningsRevenueAligned !== false) {
    const mark: Mark = exCmp(earn, c("b2_earn_growth_floor")) <= 0 ? "no" : exCmp(earn, rev) >= 0 ? "yes" : "partial";
    items.push({
      id: "B2_earn_ge_rev",
      label: "利润增速不低于营收增速",
      mark,
      basis: "同一财报期间的利润同比对比营收同比",
      rule: "compare_growth",
      values: { earningsGrowthPct: earn, revenueGrowthPct: rev },
      constantKeys: ["b2_earn_growth_floor"],
    });
  } else {
    if (earn === null) {
      missing.push({ key: "earnings_growth", label: "利润增速（或上年同期利润）", affects: "利润增速对比" });
    } else if (rev !== null) {
      missing.push({
        key: "earnings_revenue_period",
        label: "同一财报期间的利润增速和营收增速（两者期间不一致，不能直接比较）",
        affects: "利润增速对比",
      });
    }
    items.push(
      missingItem(
        "B2_earn_ge_rev",
        "利润增速不低于营收增速",
        earn !== null && rev !== null ? "利润和营收的财报期间不一致，按部分符合计" : "缺数据，按部分符合计",
      ),
    );
  }

  // B3 ROIC/ROE: exact average of available; >15 yes, 8–15 partial, <8 no.
  if (present(f.roePct) || present(f.roicPct)) {
    const parts = [f.roePct, f.roicPct].filter(present).map(toExact);
    const avg = exDiv(
      parts.reduce((acc, v) => exAdd(acc, v), exact("0" as Decimal)),
      exact(String(parts.length) as Decimal),
    );
    const mark: Mark =
      exCmp(avg, c("b3_return_yes_above")) > 0 ? "yes" : exCmp(avg, c("b3_return_partial_min")) >= 0 ? "partial" : "no";
    const basis = parts.length === 2 ? "ROE 与 ROIC 取平均" : present(f.roePct) ? "只有 ROE" : "只有 ROIC";
    items.push({
      id: "B3_roic",
      label: "资本回报（ROIC/ROE）",
      mark,
      basis,
      rule: "threshold",
      values: { returnPct: avg },
      constantKeys: ["b3_return_yes_above", "b3_return_partial_min"],
    });
  } else {
    missing.push({ key: "roe_roic", label: "ROE 或 ROIC", affects: "资本回报" });
    items.push(missingItem("B3_roic", "资本回报（ROIC/ROE）"));
  }

  // B4 free cash flow = OCF − |capex| > 0 (same period only); falls back to OCF (labelled) when capex is missing or misaligned.
  if (present(f.operatingCashFlow) && present(f.capex) && f.capexAligned !== false) {
    const capex = toExact(f.capex);
    const capexAbs = exSign(capex) < 0 ? exSub(exact("0" as Decimal), capex) : capex;
    const fcf = exSub(toExact(f.operatingCashFlow), capexAbs);
    items.push({
      id: "B4_fcf",
      label: "现金流",
      mark: exCmp(fcf, c("b4_cash_flow_floor")) > 0 ? "yes" : "no",
      basis: "同期经营现金流减资本开支",
      rule: "fcf",
      values: { freeCashFlow: fcf },
      constantKeys: ["b4_cash_flow_floor"],
    });
  } else if (present(f.operatingCashFlow)) {
    const misaligned = present(f.capex) && f.capexAligned === false;
    missing.push(
      misaligned
        ? {
            key: "capex_ttm",
            label: "与经营现金流同一期间的资本开支（现有资本开支期间不一致）",
            affects: "现金流（只能用经营现金流代替自由现金流）",
          }
        : { key: "capex_ttm", label: "资本开支", affects: "现金流（只能用经营现金流代替自由现金流）" },
    );
    const ocf = toExact(f.operatingCashFlow);
    items.push({
      id: "B4_fcf",
      label: "现金流",
      mark: exCmp(ocf, c("b4_cash_flow_floor")) > 0 ? "yes" : "no",
      basis: misaligned
        ? "口径回退：资本开支和经营现金流不是同一期间，暂用经营现金流代替自由现金流"
        : "口径回退：缺资本开支，暂用经营现金流代替自由现金流",
      rule: "ocf_fallback",
      values: { operatingCashFlow: ocf },
      constantKeys: ["b4_cash_flow_floor"],
    });
  } else {
    missing.push({ key: "operating_cash_flow_ttm", label: "经营现金流", affects: "现金流" });
    if (!present(f.capex)) missing.push({ key: "capex_ttm", label: "资本开支", affects: "现金流" });
    items.push(missingItem("B4_fcf", "现金流"));
  }

  // B5 inventory growth ≤ revenue growth (same period) → yes, else no; missing / misaligned → partial.
  if (f.inventoryNotApplicable === true) {
    items.push({
      id: "B5_inventory",
      label: "存货健康",
      mark: "partial",
      basis: "公司没有可比存货，按部分符合计",
      rule: "not_applicable",
      values: {},
      constantKeys: [],
    });
  } else if (present(f.inventoryGrowthPct) && rev !== null && f.inventoryRevenueAligned !== false) {
    const inv = toExact(f.inventoryGrowthPct);
    items.push({
      id: "B5_inventory",
      label: "存货健康",
      mark: exCmp(inv, rev) <= 0 ? "yes" : "no",
      basis: "同一期间的存货增速对比营收增速",
      rule: "inventory_vs_revenue",
      values: { inventoryGrowthPct: inv, revenueGrowthPct: rev },
      constantKeys: [],
    });
  } else {
    const misaligned = present(f.inventoryGrowthPct) && rev !== null;
    if (!present(f.inventoryGrowthPct)) {
      missing.push({ key: "inventory_growth", label: "当期和上年同期存货", affects: "存货健康" });
    } else if (misaligned) {
      missing.push({
        key: "inventory_revenue_period",
        label: "同一期间的存货增速和营收增速（两者期间不一致，不能直接比较）",
        affects: "存货健康",
      });
    }
    items.push(
      missingItem("B5_inventory", "存货健康", misaligned ? "存货和营收的期间不一致，按部分符合计" : "缺数据，按部分符合计"),
    );
  }

  return { items, missing };
}

/** A1 from Net Debt / EBITDA (exact comparison): <1 yes, 1–2.5 partial, >2.5 no. */
export function markA1FromNetDebtToEbitda(ratio: ExactLike, manifest: LynchManifest = defaultLynchManifest()): Mark {
  const x = toExact(ratio);
  if (exCmp(x, m("a1_nd_ebitda_yes_below", manifest)) < 0) return "yes";
  if (exCmp(x, m("a1_nd_ebitda_no_above", manifest)) > 0) return "no";
  return "partial";
}

// ---------------------------------------------------------------------------
// Composite (tools/score.py:215-265)
// ---------------------------------------------------------------------------

export type LynchScoreInput = {
  readonly blockA: Readonly<Record<BlockAItemId, Mark>>;
  readonly blockB: Readonly<Record<BlockBItemId, Mark>>;
  readonly blockK: Readonly<Record<BlockKItemId, Mark>>;
  readonly valuationScore: ExactScore;
};

export type LynchScore = {
  readonly aSum: ExactScore;
  readonly aSub: ExactScore;
  readonly bSum: ExactScore;
  readonly bSub: ExactScore;
  readonly c: ExactScore;
  readonly kSum: ExactScore;
  readonly kSub: ExactScore;
  readonly financial: ExactScore;
  /** `0.90×财务 + 0.10×特征` clamped, before rounding. */
  readonly compositeExact: ExactScore;
  /** `round(…, 1)` with ROUND_HALF_UP on the exact rational value. */
  readonly composite: Decimal;
  readonly verdict: LynchVerdict;
  readonly verdictLabel: string;
};

function sumMarks<Id extends string>(
  ids: readonly { readonly id: Id }[],
  marks: Readonly<Record<Id, Mark>>,
  manifest: LynchManifest,
): ExactScore {
  let total = exact("0" as Decimal);
  for (const { id } of ids) {
    const mark = marks[id];
    if (mark !== "yes" && mark !== "partial" && mark !== "no") {
      throw new LynchInputError(`清单项 ${id} 缺少有效标记`);
    }
    total = exAdd(total, markValue(mark, manifest));
  }
  return total;
}

export function verdictFor(composite: Decimal, manifest: LynchManifest = defaultLynchManifest()): LynchVerdict {
  if (compareDecimal(composite, manifest.constants.verdict_typical_min.value) >= 0) return "typical";
  if (compareDecimal(composite, manifest.constants.verdict_partial_strong_min.value) >= 0) return "partial_strong";
  if (compareDecimal(composite, manifest.constants.verdict_neutral_min.value) >= 0) return "neutral";
  return "skip";
}

export function computeLynchScore(input: LynchScoreInput, manifest: LynchManifest = defaultLynchManifest()): LynchScore {
  const scale = m("block_scale", manifest);
  const lo = m("score_min", manifest);
  const hi = m("score_max", manifest);
  const aSum = sumMarks(BLOCK_A_ITEMS, input.blockA, manifest);
  const bSum = sumMarks(BLOCK_B_ITEMS, input.blockB, manifest);
  const kSum = sumMarks(BLOCK_K_ITEMS, input.blockK, manifest);
  const aSub = exMul(exDiv(aSum, m("block_a_item_count", manifest)), scale);
  const bSub = exMul(exDiv(bSum, m("block_b_item_count", manifest)), scale);
  const kSub = exMul(exDiv(kSum, m("block_k_item_count", manifest)), scale);
  const c = exClamp(input.valuationScore, lo, hi);
  const financial = exClamp(
    exAdd(exAdd(exMul(m("w_fin_a", manifest), aSub), exMul(m("w_fin_b", manifest), bSub)), exMul(m("w_fin_c", manifest), c)),
    lo,
    hi,
  );
  const compositeExact = exClamp(
    exAdd(exMul(m("w_comp_fin", manifest), financial), exMul(m("w_comp_k", manifest), kSub)),
    lo,
    hi,
  );
  const composite = exRound(compositeExact, 1);
  const verdict = verdictFor(composite, manifest);
  return {
    aSum,
    aSub,
    bSum,
    bSub,
    c,
    kSum,
    kSub,
    financial,
    compositeExact,
    composite,
    verdict,
    verdictLabel: LYNCH_VERDICT_LABELS[verdict],
  };
}
