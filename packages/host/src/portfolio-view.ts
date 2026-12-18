import type { DatabaseSync } from "node:sqlite";
import {
  absDecimal,
  addDecimal,
  allocateLargestRemainder,
  asUntrusted,
  type Currency,
  compareDecimal,
  type Decimal,
  divDecimal,
  type Instant,
  isZeroDecimal,
  mulDecimal,
  parseCurrency,
  parseDecimal,
  parseInstant,
  roundDecimal,
  sumDecimals,
} from "@chaosland/kernel";
import {
  type AccountRecord,
  createLedgerRepository,
  diffHoldings,
  type Gap,
  type HoldingChange,
  type HoldingsView,
  holdingsAt,
  type InstrumentClass,
  type LedgerRepository,
  type Market,
  migrateLedger,
  type PositionValuation,
  roundChangesForDisplay,
  type ViewKey,
  warmupLedgerReader,
} from "@chaosland/ledger";
import type {
  CurrencyOption,
  DailyChangeRowView,
  GapView,
  HoldingGroupView,
  HoldingRowView,
  LineageBreakdownItem,
  LineageDetail,
  PortfolioAccountStatusView,
  PortfolioGroupBy,
  PortfolioOverviewParams,
  PortfolioOverviewResult,
  SettingsResult,
  SettingsUpdateParams,
  SupportedDisplayCurrency,
  SyncHistoryResult,
  SyncRunView,
  SyncSourceItemView,
  SyncTriggerResult,
} from "./protocol.js";

export const SUPPORTED_CURRENCIES: readonly CurrencyOption[] = [
  { code: "USD", label: "美元 (USD)", symbol: "$" },
  { code: "CNY", label: "人民币 (CNY)", symbol: "¥" },
  { code: "HKD", label: "港元 (HKD)", symbol: "HK$" },
  { code: "EUR", label: "欧元 (EUR)", symbol: "€" },
  { code: "JPY", label: "日元 (JPY)", symbol: "JP¥" },
];

const SUPPORTED_CURRENCY_SET = new Set<string>(SUPPORTED_CURRENCIES.map((c) => c.code));
const CURRENCY_SYMBOL_MAP = new Map<string, string>(SUPPORTED_CURRENCIES.map((c) => [c.code, c.symbol]));
const CURRENCY_NAME_MAP = new Map<string, string>([
  ["USD", "美元"],
  ["CNY", "人民币"],
  ["HKD", "港元"],
  ["EUR", "欧元"],
  ["JPY", "日元"],
]);

const SETTING_DISPLAY_CURRENCY = "display_currency";
const SETTING_DAILY_SNAPSHOT_TIME = "daily_snapshot_time";
const SNAPSHOT_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const CALENDAR_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ZERO = "0" as Decimal;
const HUNDRED = "100" as Decimal;

export const FORBIDDEN_TECH_TERMS: readonly string[] = [
  "git",
  "github",
  "markdown",
  "sql",
  "sqlite",
  "json",
  "api",
  "mcp",
  "acp",
  "cli",
  "wal",
  "uuid",
  "utilityprocess",
  "socket",
  "capture",
  "slot",
];

const FORBIDDEN_TECH_TERM_REGEX = new RegExp(`\\b(${FORBIDDEN_TECH_TERMS.join("|")})\\b`, "gi");

export function findForbiddenTechnicalTerms(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(FORBIDDEN_TECH_TERM_REGEX)) {
    const token = match[1]?.toLowerCase();
    if (token) found.add(token);
  }
  return [...found].sort();
}

function dec(value: string): Decimal {
  const parsed = parseDecimal(value);
  if (!parsed.ok) throw new Error(`无效数字: ${value}`);
  return parsed.value;
}

function ccy(value: string): Currency {
  const parsed = parseCurrency(value);
  if (!parsed.ok) throw new Error(`无效币种: ${value}`);
  return parsed.value;
}

function inst(value: string): Instant {
  const parsed = parseInstant(value);
  if (!parsed.ok) throw new Error(`无效时间戳: ${value}`);
  return parsed.value;
}

function roundToScale(value: Decimal, scale: number): Decimal {
  const res = roundDecimal(value, scale, "half-even");
  return res.ok ? res.value : value;
}

function normalizeDisplayCurrency(
  input: string | undefined | null,
  fallback: SupportedDisplayCurrency,
): SupportedDisplayCurrency {
  if (!input) return fallback;
  const upper = input.trim().toUpperCase();
  if (SUPPORTED_CURRENCY_SET.has(upper)) {
    return upper as SupportedDisplayCurrency;
  }
  return fallback;
}

function normalizeGroupBy(input: string | undefined | null): PortfolioGroupBy {
  if (input === "account" || input === "market" || input === "assetClass" || input === "instrument") {
    return input;
  }
  return "instrument";
}

function formatDecimalWithCommas(value: Decimal, minDecimals = 2, maxDecimals?: number): string {
  const negative = value.startsWith("-");
  const unsigned = negative ? value.slice(1) : value;
  const dot = unsigned.indexOf(".");
  const rawInt = dot === -1 ? unsigned : unsigned.slice(0, dot);
  let rawFrac = dot === -1 ? "" : unsigned.slice(dot + 1);

  if (maxDecimals !== undefined && rawFrac.length > maxDecimals) {
    const rounded = roundToScale(value, maxDecimals);
    return formatDecimalWithCommas(rounded, minDecimals);
  }
  if (rawFrac.length < minDecimals) {
    rawFrac = rawFrac.padEnd(minDecimals, "0");
  }

  const groupedInt = rawInt.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const numberText = rawFrac.length > 0 ? `${groupedInt}.${rawFrac}` : groupedInt;
  return negative && !isZeroDecimal(value) ? `-${numberText}` : numberText;
}

export function formatCurrencyAmount(value: Decimal, currency: string, signed = false): string {
  const rounded = roundToScale(value, 2);
  const symbol = CURRENCY_SYMBOL_MAP.get(currency) ?? `${currency} `;
  const cmp = compareDecimal(rounded, ZERO);
  const absVal = absDecimal(rounded);
  const formatted = formatDecimalWithCommas(absVal, 2);
  if (cmp < 0) return `-${symbol}${formatted}`;
  if (cmp > 0 && signed) return `+${symbol}${formatted}`;
  return `${symbol}${formatted}`;
}

function formatQuantity(value: Decimal): string {
  const dot = value.indexOf(".");
  if (dot === -1) return formatDecimalWithCommas(value, 0);
  return formatDecimalWithCommas(value, 0, 6);
}

function formatUnitPrice(amount: Decimal, currency: string): string {
  const symbol = CURRENCY_SYMBOL_MAP.get(currency) ?? `${currency} `;
  const absVal = absDecimal(amount);
  const decimals = compareDecimal(absVal, dec("1")) < 0 ? 4 : 2;
  const rounded = roundToScale(amount, decimals);
  return `${symbol}${formatDecimalWithCommas(rounded, decimals)}`;
}

function formatPercentage(part: Decimal, total: Decimal): string {
  if (compareDecimal(total, ZERO) <= 0) return "0.0%";
  const ratio = divDecimal(mulDecimal(part, HUNDRED), total, { scale: 2, rounding: "half-even" });
  if (!ratio.ok) return "0.0%";
  return `${formatDecimalWithCommas(roundToScale(ratio.value, 1), 1)}%`;
}

function formatShortTime(instantValue: string | null | undefined): string {
  if (!instantValue || instantValue.length < 16) return "—";
  return `${instantValue.slice(5, 10)} ${instantValue.slice(11, 16)}`;
}

function formatFullTime(instantValue: string | null | undefined): string {
  if (!instantValue || instantValue.length < 16) return "—";
  return `${instantValue.slice(0, 10)} ${instantValue.slice(11, 16)}`;
}

function marketLabel(market: Market | null): string {
  switch (market) {
    case "US":
      return "美股";
    case "HK":
      return "港股";
    case "CN":
      return "A 股";
    case "CRYPTO":
      return "加密货币";
    default:
      return "其他市场";
  }
}

function assetClassLabel(assetClass: InstrumentClass | null): string {
  switch (assetClass) {
    case "equity":
      return "股票";
    case "etf":
      return "指数基金";
    case "fund":
      return "基金";
    case "crypto":
      return "加密货币";
    case "cash":
      return "现金";
    default:
      return "其他资产";
  }
}

function accountStatusKind(status: string): "ok" | "partial" | "carried-forward" | "failed" | "never" {
  switch (status) {
    case "ok":
      return "ok";
    case "partial":
      return "partial";
    case "carried-forward":
      return "carried-forward";
    case "failed-no-history":
      return "failed";
    default:
      return "never";
  }
}

function accountStatusLabel(status: string): string {
  switch (status) {
    case "ok":
      return "正常";
    case "partial":
      return "部分同步";
    case "carried-forward":
      return "沿用前日快照";
    case "failed-no-history":
      return "拉取失败";
    case "never-captured":
      return "尚未同步";
    default:
      return "状态未知";
  }
}

function sanitizeUserErrorMessage(raw: string | undefined | null): string {
  if (!raw || raw.trim().length === 0) return "服务暂时无响应";
  let cleaned = raw.trim();
  for (const term of FORBIDDEN_TECH_TERMS) {
    cleaned = cleaned.replace(new RegExp(`\\b${term}\\b`, "gi"), "服务");
  }
  return cleaned;
}

function formatFxRateLabel(
  fromCurrency: string,
  toCurrency: string,
  usdPerFrom: Decimal | null,
  usdPerTo: Decimal | null,
): string | null {
  if (fromCurrency === toCurrency) {
    return `原币种计价（${CURRENCY_NAME_MAP.get(toCurrency) ?? toCurrency}）`;
  }
  if (usdPerFrom !== null && usdPerTo !== null && !isZeroDecimal(usdPerTo)) {
    const cross = divDecimal(usdPerFrom, usdPerTo, { scale: 4, rounding: "half-even" });
    if (cross.ok) {
      return `换算汇率：1 ${CURRENCY_NAME_MAP.get(fromCurrency) ?? fromCurrency} ≈ ${formatDecimalWithCommas(roundToScale(cross.value, 4), 2)} ${CURRENCY_NAME_MAP.get(toCurrency) ?? toCurrency}`;
    }
  }
  return null;
}

function translateGap(
  gap: Gap,
  index: number,
  accountLabels: ReadonlyMap<number, string>,
  symbolByInst: ReadonlyMap<number, { readonly symbol: string; readonly name: string }>,
): GapView {
  const id = `gap-${index + 1}-${gap.kind}`;
  switch (gap.kind) {
    case "source-failed": {
      const accountName = accountLabels.get(gap.accountId) ?? `账户 ${gap.accountId}`;
      const cleanErr = sanitizeUserErrorMessage(gap.error.message);
      if (gap.carriedForwardCaptureId !== null) {
        return {
          id,
          severity: "warning",
          tag: "来源失败 · 已沿用旧快照",
          title: `${accountName} 本次拉取失败`,
          reason: `${cleanErr}。为避免失真，系统已沿用上一次有效快照（第 ${gap.carriedForwardCaptureId} 号），未将该账户计为 0。`,
          suggestion: "建议前往「同步」页点击「立即同步」重新拉取，或检查该账户的只读授权是否需要更新。",
        };
      }
      return {
        id,
        severity: "error",
        tag: "来源失败",
        title: `${accountName} 尚未成功拉取持仓`,
        reason: `${cleanErr}，且该账户尚无历史快照可沿用，总资产当前为不完整估算。`,
        suggestion: "建议前往「同步」页重试同步，或通过手动补录补充当前持仓。",
      };
    }
    case "source-partial": {
      const accountName = accountLabels.get(gap.accountId) ?? `账户 ${gap.accountId}`;
      return {
        id,
        severity: "warning",
        tag: "部分拉取失败",
        title: `${accountName} 有部分子账户未更新`,
        reason: `部分资产分类拉取失败（${sanitizeUserErrorMessage(gap.error.message)}），缺失部分已沿用上一次有效记录，未计为清仓。`,
        suggestion: "建议稍后在「同步」页重新同步以补齐完整资产。",
      };
    }
    case "missed-slot": {
      const accountName = accountLabels.get(gap.accountId) ?? `账户 ${gap.accountId}`;
      return {
        id,
        severity: "warning",
        tag: "当日定时未完成",
        title: `${accountName} 在 ${gap.slot} 的每日定时快照未完成`,
        reason: "当日定时同步未能成功写入该账户快照，系统已保留最近有效持仓并标明不完整。",
        suggestion: "可点击顶部「立即同步」补充最新持仓，或查看「同步」页中的详细失败说明。",
      };
    }
    case "capture-old": {
      const accountName = accountLabels.get(gap.accountId) ?? `账户 ${gap.accountId}`;
      const isManual = gap.sourceKind === "manual";
      return {
        id,
        severity: "info",
        tag: isManual ? "手动持仓待核对" : "账户久未更新",
        title: isManual ? `${accountName} 持仓数量已有一段时间未更新` : `${accountName} 超过预期时间未同步`,
        reason: `最近一次持仓记录时间为 ${formatFullTime(gap.lastAsOf)}。系统仍按最新市场行情重算估值，但数量可能已有变动。`,
        suggestion: isManual ? "若近期有买卖操作，建议补充一张最新持仓记录。" : "建议在「同步」页手动同步一次并确认账户状态。",
      };
    }
    case "stale-price": {
      const info = symbolByInst.get(gap.instrumentId);
      const label = info ? `${info.name}（${info.symbol}）` : `标的 ${gap.instrumentId}`;
      return {
        id,
        severity: "warning",
        tag: "行情时间滞后",
        title: `${label} 的价格晚于最近交易时段`,
        reason: `最新可用行情时间为 ${formatFullTime(gap.lastAsOf)}（${marketLabel(gap.market)}），可能尚未反映最新收盘价。`,
        suggestion: "建议点击「立即同步」刷新最新行情报价。",
      };
    }
    case "missing-price": {
      const info = symbolByInst.get(gap.instrumentId);
      const label = info ? `${info.name}（${info.symbol}）` : `标的 ${gap.instrumentId}`;
      return {
        id,
        severity: "error",
        tag: "缺少行情",
        title: `${label} 暂无可用报价`,
        reason: "该标的暂时缺少有效价格，系统未将其按 0 元计入，而是单独标为待补价。",
        suggestion: "请在「同步」页重试行情拉取，或检查行情服务是否正常。",
      };
    }
    case "missing-fx": {
      const name = CURRENCY_NAME_MAP.get(gap.currency) ?? gap.currency;
      return {
        id,
        severity: "warning",
        tag: "缺少汇率",
        title: `缺少 ${name}（${gap.currency}）兑换美元的汇率`,
        reason:
          gap.reason === "usd-to-display"
            ? "所选显示币种在该日期暂无历史汇率，已自动改用美元估值展示。"
            : `部分以 ${name} 计价的持仓暂时无法换算为美元估值。`,
        suggestion: "建议执行一次同步补齐该币种汇率，或先切换回美元查看。",
      };
    }
    case "source-old": {
      const accountName = accountLabels.get(gap.accountId) ?? `账户 ${gap.accountId}`;
      return {
        id,
        severity: "info",
        tag: "券商数据滞后",
        title: `${accountName} 的券商报价时间滞后`,
        reason: "券商返回的数据时间早于最近交易时段，系统已自动改用最新市场行情重新估值。",
        suggestion: "数量仍按券商快照保留，待券商更新后会自动恢复对齐。",
      };
    }
    case "unbound-alias": {
      const accountName = accountLabels.get(gap.accountId) ?? `账户 ${gap.accountId}`;
      return {
        id,
        severity: "warning",
        tag: "待确认标的",
        title: `${accountName} 第 ${gap.lineNo} 条持仓尚未确认对应标的`,
        reason: "未确认身份的持仓不会自动合并，也暂不参与市场行情重算。",
        suggestion: "请在补录草稿中核对并确认该条持仓对应的证券代码。",
      };
    }
    case "never-captured": {
      const accountName = accountLabels.get(gap.accountId) ?? `账户 ${gap.accountId}`;
      return {
        id,
        severity: "info",
        tag: "尚未同步",
        title: `${accountName} 尚无持仓记录`,
        reason: "该账户已添加，但还没有完成第一次持仓拉取或补录。",
        suggestion: "请点击「立即同步」拉取该账户的初始持仓。",
      };
    }
    case "price-fetch-failed": {
      const info = symbolByInst.get(gap.instrumentId);
      const label = info ? `${info.name}（${info.symbol}）` : `标的 ${gap.instrumentId}`;
      return {
        id,
        severity: "warning",
        tag: "行情拉取失败",
        title: `${label} 最近一次行情拉取失败`,
        reason: `${sanitizeUserErrorMessage(gap.error.message)}（时间：${formatFullTime(gap.at)}），当前先沿用之前的有效报价。`,
        suggestion: "建议稍后在「同步」页重新拉取行情。",
      };
    }
    case "suspected-corporate-action": {
      const info = symbolByInst.get(gap.instrumentId);
      const label = info ? `${info.name}（${info.symbol}）` : `标的 ${gap.instrumentId}`;
      return {
        id,
        severity: "warning",
        tag: "疑似拆股 · 待确认",
        title: `${label} 出现约 ${gap.suspectedRatio[0]}:${gap.suspectedRatio[1]} 的价格跳变`,
        reason: `价格由 ${formatUnitPrice(gap.previousPrice.amount, gap.previousPrice.currency)} 变为 ${formatUnitPrice(gap.nextPrice.amount, gap.nextPrice.currency)}，疑似发生拆股或合股，系统未将其直接算作普通涨跌。`,
        suggestion: "请核对该公司近期是否发生拆股或送股，并在确认后更新记录。",
      };
    }
  }
}

export function recommendSnapshotSchedule(
  markets: Iterable<Market>,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
): { readonly time: string; readonly reason: string; readonly marketsLabel: string } {
  const marketSet = markets instanceof Set ? markets : new Set(markets);
  const hasUs = marketSet.has("US");
  const hasHk = marketSet.has("HK");
  const hasCn = marketSet.has("CN");
  const hasCrypto = marketSet.has("CRYPTO");

  const marketNames: string[] = [];
  if (hasUs) marketNames.push("美股");
  if (hasHk) marketNames.push("港股");
  if (hasCn) marketNames.push("A 股");
  if (hasCrypto) marketNames.push("加密货币");
  const marketsLabel = marketNames.length > 0 ? marketNames.join("、") : "尚未检测到持仓市场";

  const isEastAsia =
    timeZone === "Asia/Shanghai" ||
    timeZone === "Asia/Hong_Kong" ||
    timeZone === "Asia/Taipei" ||
    timeZone === "Asia/Singapore" ||
    timeZone === "Asia/Macau" ||
    timeZone === "Asia/Chongqing";
  const isUsEast = timeZone === "America/New_York" || timeZone === "America/Toronto";
  const isEurope = timeZone.startsWith("Europe/");

  if (isEastAsia) {
    if (hasUs && (hasHk || hasCn)) {
      return {
        time: "07:00",
        reason: "你的持仓同时覆盖美股与亚太市场，本地时间早上 07:00 时美股已收盘、A 股与港股尚未开盘，所有市场均处于休市稳态。",
        marketsLabel,
      };
    }
    if (!hasUs && (hasHk || hasCn)) {
      return {
        time: "16:30",
        reason: "你的持仓主要集中在 A 股或港股，本地时间 16:30 时两地均已收盘，可准确记录当日收盘估值。",
        marketsLabel,
      };
    }
    if (hasUs) {
      return {
        time: "06:30",
        reason: "你的持仓主要为美股，本地时间 06:30 时美股常规与盘后交易均已结束，数据最完整。",
        marketsLabel,
      };
    }
    if (hasCrypto) {
      return {
        time: "08:00",
        reason: "加密货币全天 24 小时交易，建议固定在本地时间早上 08:00 拍下每日快照，便于逐日对比。",
        marketsLabel,
      };
    }
    return {
      time: "07:00",
      reason: "默认设置为本地时间 07:00，添加持仓后可按所持市场随时调整。",
      marketsLabel,
    };
  }

  if (isUsEast) {
    return {
      time: "17:30",
      reason: "在你所在时区的 17:30，美股与亚太主要市场均已收盘，适合统一生成当日持仓快照。",
      marketsLabel,
    };
  }

  if (isEurope) {
    return {
      time: "22:30",
      reason: "在你所在时区的 22:30，欧美与亚太市场均已收盘，适合统一生成当日持仓快照。",
      marketsLabel,
    };
  }

  return {
    time: "07:00",
    reason: "按美股收盘后的统一时间推荐 07:00，你可以根据日常看盘习惯随时调整。",
    marketsLabel,
  };
}

export async function ensureSeededDemoLedger(db: DatabaseSync): Promise<boolean> {
  await migrateLedger(db);
  const existing = db.prepare("SELECT COUNT(*) AS cnt FROM account").get() as { cnt: number };
  if (existing.cnt > 0) {
    return false;
  }

  const repo = createLedgerRepository(db);
  const createdDate = "2026-06-01";
  const dates = ["2026-06-15", "2026-06-16", "2026-06-17", "2026-06-18"] as const;
  const splitDate = "2026-06-17";
  const failDate = "2026-06-18";

  // 1. 标的：5 种支持币种现金 + 美股 / 港股 / A 股 / 加密
  const instUsd = repo.insertInstrument({
    class: "cash",
    symbol: "USD",
    market: "OTHER",
    currency: ccy("USD"),
    name: "美元现金",
  });
  const instCny = repo.insertInstrument({
    class: "cash",
    symbol: "CNY",
    market: "OTHER",
    currency: ccy("CNY"),
    name: "人民币现金",
  });
  const instHkd = repo.insertInstrument({
    class: "cash",
    symbol: "HKD",
    market: "OTHER",
    currency: ccy("HKD"),
    name: "港元现金",
  });
  const instEur = repo.insertInstrument({
    class: "cash",
    symbol: "EUR",
    market: "OTHER",
    currency: ccy("EUR"),
    name: "欧元现金",
  });
  const instJpy = repo.insertInstrument({
    class: "cash",
    symbol: "JPY",
    market: "OTHER",
    currency: ccy("JPY"),
    name: "日元现金",
  });

  const instAapl = repo.insertInstrument({
    class: "equity",
    symbol: "AAPL",
    venue: "NASDAQ",
    market: "US",
    currency: ccy("USD"),
    name: "示例科技 A",
  });
  const instMsft = repo.insertInstrument({
    class: "equity",
    symbol: "MSFT",
    venue: "NASDAQ",
    market: "US",
    currency: ccy("USD"),
    name: "示例云软件 B",
  });
  const inst0700 = repo.insertInstrument({
    class: "equity",
    symbol: "0700.HK",
    venue: "HKEX",
    market: "HK",
    currency: ccy("HKD"),
    name: "示例港股互联网",
  });
  const inst600519 = repo.insertInstrument({
    class: "equity",
    symbol: "600519.SS",
    venue: "SSE",
    market: "CN",
    currency: ccy("CNY"),
    name: "示例消费龙头",
  });
  const instBtc = repo.insertInstrument({
    class: "crypto",
    symbol: "BTC",
    venue: "SPOT",
    market: "CRYPTO",
    currency: ccy("USD"),
    name: "比特币",
  });

  // 2. 四个示例账户
  const accGlobal = repo.insertAccount({
    source: { kind: "connector", connectorId: 101, externalKey: "demo-broker-global" },
    label: "美港综合券商",
    institution: "示例海外券商",
    maskedNumber: "****1001",
    createdAt: inst(`${createdDate}T00:00:00.000Z`),
  });
  const accManualUs = repo.insertAccount({
    source: { kind: "manual" },
    label: "长期美股账户（手动补录）",
    institution: "示例美股托管",
    maskedNumber: "****2002",
    createdAt: inst(`${createdDate}T00:00:00.000Z`),
  });
  const accCn = repo.insertAccount({
    source: { kind: "connector", connectorId: 102, externalKey: "demo-broker-cn" },
    label: "A 股证券账户",
    institution: "示例内地券商",
    maskedNumber: "****3003",
    createdAt: inst(`${createdDate}T00:00:00.000Z`),
  });
  const accCrypto = repo.insertAccount({
    source: { kind: "connector", connectorId: 103, externalKey: "demo-exchange-crypto" },
    label: "加密资产账户（只读）",
    institution: "示例数字资产平台",
    maskedNumber: "****4004",
    createdAt: inst(`${createdDate}T00:00:00.000Z`),
  });

  // 3. 代码别名与用户确认绑定（MSFT 同时出现在两个账户以验证合并查看与按账户拆分）
  const bindAt = inst(`${createdDate}T01:00:00.000Z`);
  const aliasGlobalMsft = repo.insertAlias({
    scope: { kind: "connector", ref: "101" },
    rawKey: "US.MSFT",
    rawName: asUntrusted("MSFT"),
  });
  repo.insertAliasBinding({ aliasId: aliasGlobalMsft.id, recordedAt: bindAt, instrumentId: instMsft.id, by: { kind: "user" } });

  const alias0700 = repo.insertAlias({
    scope: { kind: "connector", ref: "101" },
    rawKey: "HK.00700",
    rawName: asUntrusted("0700.HK"),
  });
  repo.insertAliasBinding({ aliasId: alias0700.id, recordedAt: bindAt, instrumentId: inst0700.id, by: { kind: "user" } });

  const aliasUsd = repo.insertAlias({
    scope: { kind: "connector", ref: "101" },
    rawKey: "CASH.USD",
    rawName: asUntrusted("USD"),
  });
  repo.insertAliasBinding({ aliasId: aliasUsd.id, recordedAt: bindAt, instrumentId: instUsd.id, by: { kind: "user" } });

  const aliasManualAapl = repo.insertAlias({
    scope: { kind: "account", ref: String(accManualUs.id) },
    rawKey: "AAPL",
    rawName: asUntrusted("示例科技 A"),
  });
  repo.insertAliasBinding({ aliasId: aliasManualAapl.id, recordedAt: bindAt, instrumentId: instAapl.id, by: { kind: "user" } });

  const aliasManualMsft = repo.insertAlias({
    scope: { kind: "account", ref: String(accManualUs.id) },
    rawKey: "MSFT",
    rawName: asUntrusted("示例云软件 B"),
  });
  repo.insertAliasBinding({ aliasId: aliasManualMsft.id, recordedAt: bindAt, instrumentId: instMsft.id, by: { kind: "user" } });

  const alias600519 = repo.insertAlias({
    scope: { kind: "connector", ref: "102" },
    rawKey: "SH.600519",
    rawName: asUntrusted("600519.SS"),
  });
  repo.insertAliasBinding({ aliasId: alias600519.id, recordedAt: bindAt, instrumentId: inst600519.id, by: { kind: "user" } });

  const aliasCny = repo.insertAlias({
    scope: { kind: "connector", ref: "102" },
    rawKey: "CASH.CNY",
    rawName: asUntrusted("CNY"),
  });
  repo.insertAliasBinding({ aliasId: aliasCny.id, recordedAt: bindAt, instrumentId: instCny.id, by: { kind: "user" } });

  const aliasBtc = repo.insertAlias({
    scope: { kind: "connector", ref: "103" },
    rawKey: "BTC-SPOT",
    rawName: asUntrusted("Bitcoin"),
  });
  repo.insertAliasBinding({ aliasId: aliasBtc.id, recordedAt: bindAt, instrumentId: instBtc.id, by: { kind: "user" } });

  // 4. 拆股公司行动：AAPL 在 2026-06-17 执行 2:1 拆股
  repo.insertCorporateAction({
    instrumentId: instAapl.id,
    effectiveDate: splitDate,
    recordedAt: inst(`${splitDate}T06:00:00.000Z`),
    kind: "split",
    ratioNum: dec("2"),
    ratioDen: dec("1"),
    connectorId: 201,
    note: "2 比 1 拆股调整",
  });

  // 5. 手动补录账户在基准日录入 100 股 AAPL + 10 股 MSFT
  repo.insertCapture({
    accountId: accManualUs.id,
    asOf: inst(`${dates[0]}T20:30:00.000Z`),
    recordedAt: inst(`${dates[0]}T20:35:00.000Z`),
    origin: { kind: "import", draftId: `demo-manual-us-${dates[0]}` },
    outcome: {
      status: "ok",
      lines: [
        { aliasId: aliasManualAapl.id, bucket: "main", qty: dec("100") },
        { aliasId: aliasManualMsft.id, bucket: "main", qty: dec("10") },
      ],
    },
  });

  // 6. 连续 4 个交易日的行情、汇率、每日定时同步任务与快照
  const marketDays = [
    {
      day: dates[0],
      asOf: inst(`${dates[0]}T21:00:00.000Z`),
      aapl: "216.2",
      msft: "430.5",
      hk0700: "385.4",
      cn600519: "1520.5",
      btc: "64000",
      cnyToUsd: "0.1385",
      hkdToUsd: "0.1282",
      eurToUsd: "1.0815",
      jpyToUsd: "0.00638",
    },
    {
      day: dates[1],
      asOf: inst(`${dates[1]}T21:00:00.000Z`),
      aapl: "220.4",
      msft: "438.2",
      hk0700: "392.6",
      cn600519: "1535.2",
      btc: "65500",
      cnyToUsd: "0.1382",
      hkdToUsd: "0.1280",
      eurToUsd: "1.0840",
      jpyToUsd: "0.00641",
    },
    {
      day: dates[2],
      asOf: inst(`${dates[2]}T21:00:00.000Z`),
      aapl: "113.15", // 2:1 拆股后原始不复权价
      msft: "445.8",
      hk0700: "404.2",
      cn600519: "1550.8",
      btc: "67200",
      cnyToUsd: "0.1387",
      hkdToUsd: "0.1283",
      eurToUsd: "1.0865",
      jpyToUsd: "0.00645",
    },
    {
      day: dates[3],
      asOf: inst(`${dates[3]}T21:00:00.000Z`),
      aapl: "115.65",
      msft: "451.3",
      hk0700: "409.8",
      cn600519: "1568.4",
      btc: "68450",
      cnyToUsd: "0.1391",
      hkdToUsd: "0.1285",
      eurToUsd: "1.0890",
      jpyToUsd: "0.00649",
    },
  ] as const;

  for (const m of marketDays) {
    repo.insertPricePoint({
      instrumentId: instAapl.id,
      asOf: m.asOf,
      connectorId: 201,
      recordedAt: m.asOf,
      price: { amount: dec(m.aapl), currency: ccy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: instMsft.id,
      asOf: m.asOf,
      connectorId: 201,
      recordedAt: m.asOf,
      price: { amount: dec(m.msft), currency: ccy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: inst0700.id,
      asOf: m.asOf,
      connectorId: 201,
      recordedAt: m.asOf,
      price: { amount: dec(m.hk0700), currency: ccy("HKD") },
    });
    repo.insertPricePoint({
      instrumentId: inst600519.id,
      asOf: m.asOf,
      connectorId: 201,
      recordedAt: m.asOf,
      price: { amount: dec(m.cn600519), currency: ccy("CNY") },
    });
    repo.insertPricePoint({
      instrumentId: instBtc.id,
      asOf: m.asOf,
      connectorId: 202,
      recordedAt: m.asOf,
      price: { amount: dec(m.btc), currency: ccy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: instCny.id,
      asOf: m.asOf,
      connectorId: 201,
      recordedAt: m.asOf,
      price: { amount: dec(m.cnyToUsd), currency: ccy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: instHkd.id,
      asOf: m.asOf,
      connectorId: 201,
      recordedAt: m.asOf,
      price: { amount: dec(m.hkdToUsd), currency: ccy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: instEur.id,
      asOf: m.asOf,
      connectorId: 201,
      recordedAt: m.asOf,
      price: { amount: dec(m.eurToUsd), currency: ccy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: instJpy.id,
      asOf: m.asOf,
      connectorId: 201,
      recordedAt: m.asOf,
      price: { amount: dec(m.jpyToUsd), currency: ccy("USD") },
    });

    const run = repo.insertRun({
      scheduleId: "daily-close",
      slot: m.day,
      attempt: 1,
      triggerKind: "scheduled",
      state: "succeeded",
      startedAt: m.asOf,
      endedAt: m.asOf,
    });

    repo.insertPriceFetch({
      runId: run.id,
      connectorId: 201,
      at: m.asOf,
      recordedAt: m.asOf,
      outcome: {
        status: "ok",
        got: 8,
        gotInstruments: [instAapl.id, instMsft.id, inst0700.id, inst600519.id, instCny.id, instHkd.id, instEur.id, instJpy.id],
      },
    });
    repo.insertPriceFetch({
      runId: run.id,
      connectorId: 202,
      at: m.asOf,
      recordedAt: m.asOf,
      outcome: { status: "ok", got: 1, gotInstruments: [instBtc.id] },
    });

    const msftQty = m.day >= splitDate ? "45" : "40";
    const usdCashQty = m.day >= splitDate ? "7800" : "10000";
    repo.insertCapture({
      accountId: accGlobal.id,
      asOf: m.asOf,
      recordedAt: m.asOf,
      slot: m.day,
      sourceAsOf: m.asOf,
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: [
          { aliasId: aliasGlobalMsft.id, bucket: "stock", qty: dec(msftQty) },
          { aliasId: alias0700.id, bucket: "stock", qty: dec("300") },
          { aliasId: aliasUsd.id, bucket: "cash", qty: dec(usdCashQty) },
        ],
      },
    });

    if (m.day === failDate) {
      repo.insertCapture({
        accountId: accCn.id,
        asOf: m.asOf,
        recordedAt: m.asOf,
        slot: m.day,
        origin: { kind: "run", runId: run.id },
        outcome: {
          status: "failed",
          error: { code: "BROKER_TIMEOUT", message: "连接内地券商服务超时，已保留上一交易日持仓" },
        },
      });
    } else {
      repo.insertCapture({
        accountId: accCn.id,
        asOf: m.asOf,
        recordedAt: m.asOf,
        slot: m.day,
        sourceAsOf: m.asOf,
        origin: { kind: "run", runId: run.id },
        outcome: {
          status: "ok",
          lines: [
            { aliasId: alias600519.id, bucket: "stock", qty: dec("100") },
            { aliasId: aliasCny.id, bucket: "cash", qty: dec("50000") },
          ],
        },
      });
    }

    repo.insertCapture({
      accountId: accCrypto.id,
      asOf: m.asOf,
      recordedAt: m.asOf,
      slot: m.day,
      sourceAsOf: m.asOf,
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: [{ aliasId: aliasBtc.id, bucket: "spot", qty: dec("0.5") }],
      },
    });
  }

  // 默认设置
  repo.setSetting(SETTING_DISPLAY_CURRENCY, "USD");
  repo.setSetting(SETTING_DAILY_SNAPSHOT_TIME, "07:00");

  return true;
}

function queryAvailableDates(db: DatabaseSync): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT dt FROM (
         SELECT slot AS dt FROM run WHERE slot IS NOT NULL
         UNION
         SELECT substr(as_of, 1, 10) AS dt FROM price_point
       )
       WHERE dt IS NOT NULL AND length(dt) = 10
       ORDER BY dt DESC`,
    )
    .all() as { dt: string }[];
  return rows.map((r) => r.dt);
}

function queryAccountMap(db: DatabaseSync): Map<number, AccountRecord> {
  const rows = db
    .prepare(
      `SELECT id, source_kind, connector_id, external_key, label, institution, masked_number, created_at
       FROM account ORDER BY id ASC`,
    )
    .all() as {
    id: number;
    source_kind: "connector" | "manual";
    connector_id: number | null;
    external_key: string | null;
    label: string;
    institution: string | null;
    masked_number: string | null;
    created_at: Instant;
  }[];

  const map = new Map<number, AccountRecord>();
  for (const r of rows) {
    map.set(r.id, {
      id: r.id,
      source:
        r.source_kind === "connector" && r.connector_id !== null && r.external_key !== null
          ? { kind: "connector", connectorId: r.connector_id, externalKey: r.external_key }
          : { kind: "manual" },
      label: r.label,
      institution: r.institution,
      maskedNumber: r.masked_number,
      createdAt: r.created_at,
    });
  }
  return map;
}

function queryInstrumentMap(
  db: DatabaseSync,
): Map<number, { readonly symbol: string; readonly name: string; readonly market: Market; readonly class: InstrumentClass }> {
  const rows = db.prepare("SELECT id, symbol, name, market, class FROM instrument").all() as {
    id: number;
    symbol: string;
    name: string;
    market: Market;
    class: InstrumentClass;
  }[];
  const map = new Map<
    number,
    { readonly symbol: string; readonly name: string; readonly market: Market; readonly class: InstrumentClass }
  >();
  for (const r of rows) {
    map.set(r.id, { symbol: r.symbol, name: r.name, market: r.market, class: r.class });
  }
  return map;
}

function queryHeldMarkets(db: DatabaseSync): Set<Market> {
  const rows = db.prepare("SELECT DISTINCT market FROM instrument WHERE class != 'cash'").all() as { market: Market }[];
  return new Set(rows.map((r) => r.market));
}

function resolveUnitPriceInfo(lines: readonly PositionValuation[]): {
  readonly unitPrice: string | null;
  readonly priceSourceLabel: string;
  readonly dataTime: string;
  readonly stale: boolean;
  readonly unpriced: boolean;
  readonly localCurrency: string;
  readonly usdPerLocal: Decimal | null;
} {
  const first = lines[0];
  if (!first) {
    return {
      unitPrice: null,
      priceSourceLabel: "暂无报价",
      dataTime: "—",
      stale: false,
      unpriced: true,
      localCurrency: "USD",
      usdPerLocal: null,
    };
  }

  let stale = false;
  let unpriced = false;
  for (const line of lines) {
    if (line.valuation.kind === "unpriced") {
      unpriced = true;
    } else if (line.valuation.stale) {
      stale = true;
    }
  }

  const val = first.valuation;
  if (val.kind === "quoted") {
    const usdPerLocal = val.fx === "base" ? dec("1") : val.fx.price.amount;
    if (val.price === "cash-par") {
      return {
        unitPrice: formatUnitPrice(dec("1"), first.currency ?? "USD"),
        priceSourceLabel: "现金面值",
        dataTime: formatShortTime(val.fx === "base" ? first.captureAsOf : val.fx.asOf),
        stale,
        unpriced,
        localCurrency: first.currency ?? "USD",
        usdPerLocal,
      };
    }
    return {
      unitPrice: formatUnitPrice(val.price.price.amount, val.price.price.currency),
      priceSourceLabel: "市场行情",
      dataTime: formatShortTime(val.price.asOf),
      stale,
      unpriced,
      localCurrency: val.price.price.currency,
      usdPerLocal,
    };
  }

  if (val.kind === "reported") {
    const usdPerLocal = val.fx === "base" ? dec("1") : val.fx.price.amount;
    const unit = !isZeroDecimal(first.qty)
      ? divDecimal(val.localValue.amount, first.qty, { scale: 4, rounding: "half-even" })
      : null;
    return {
      unitPrice: unit?.ok ? formatUnitPrice(unit.value, val.localValue.currency) : null,
      priceSourceLabel: "券商估值",
      dataTime: formatShortTime(val.sourceAsOf),
      stale,
      unpriced,
      localCurrency: val.localValue.currency,
      usdPerLocal,
    };
  }

  return {
    unitPrice: null,
    priceSourceLabel: val.why === "unbound-alias" ? "待确认标的" : "待补价",
    dataTime: formatShortTime(first.captureAsOf),
    stale,
    unpriced: true,
    localCurrency: first.currency ?? "USD",
    usdPerLocal: null,
  };
}

type LeafRowSeed = {
  readonly groupKey: string;
  readonly groupTitle: string;
  readonly groupSubtitle: string;
  readonly rowId: string;
  readonly name: string;
  readonly symbol: string;
  readonly market: Market;
  readonly assetClass: InstrumentClass;
  readonly accountIds: readonly number[];
  readonly qty: Decimal;
  readonly rawQty: Decimal;
  readonly exactUsd: Decimal;
  readonly exactDisplay: Decimal;
  readonly lines: readonly PositionValuation[];
  readonly splitBadge: string | null;
};

function buildLineageForHolding(
  seed: LeafRowSeed,
  kind: "qty" | "value",
  roundedDisplay: Decimal,
  roundedUsd: Decimal,
  displayCurrency: SupportedDisplayCurrency,
  displayFxUsdPerUnit: Decimal | null,
  accountMap: ReadonlyMap<number, AccountRecord>,
): LineageDetail {
  const firstLine = seed.lines[0];
  const accountNames = seed.accountIds.map((id) => accountMap.get(id)?.label ?? `账户 ${id}`);
  const accountSummary = accountNames.join("、");
  const priceInfo = resolveUnitPriceInfo(seed.lines);

  const captureRefs = [...new Set(seed.lines.map((l) => `第 ${l.captureId} 号快照（第 ${l.lineNo} 项）`))].join("、");
  const sourceKinds = [
    ...new Set(
      seed.accountIds.map((id) => {
        const acct = accountMap.get(id);
        return acct?.source.kind === "manual" ? "手动补录记录" : "账户自动同步";
      }),
    ),
  ].join(" + ");

  const fxLabel = formatFxRateLabel(priceInfo.localCurrency, displayCurrency, priceInfo.usdPerLocal, displayFxUsdPerUnit);

  const breakdown: LineageBreakdownItem[] = [];
  if (seed.lines.length > 1) {
    for (const line of seed.lines) {
      const acctName = accountMap.get(line.accountId)?.label ?? `账户 ${line.accountId}`;
      const lineDisp = line.display?.amount ?? line.usd ?? ZERO;
      breakdown.push({
        label: `${acctName}（第 ${line.captureId} 号快照）`,
        value: `数量 ${formatQuantity(line.qty)} · 估值 ${formatCurrencyAmount(lineDisp, displayCurrency)}`,
      });
    }
  } else if (firstLine) {
    breakdown.push({ label: "原始记录数量", value: formatQuantity(firstLine.rawQty) });
    if (firstLine.corporateActionAdjustments.length > 0) {
      const adjText = firstLine.corporateActionAdjustments
        .map((a) => `${a.effectiveDate} 按 ${a.ratioNum}:${a.ratioDen} 拆股调整`)
        .join("；");
      breakdown.push({ label: "拆股调整后数量", value: `${formatQuantity(firstLine.qty)}（${adjText}）` });
    }
    if (priceInfo.unitPrice) {
      breakdown.push({ label: `参考单价（${priceInfo.priceSourceLabel}）`, value: priceInfo.unitPrice });
    }
    breakdown.push({ label: "基准美元估值", value: formatCurrencyAmount(roundedUsd, "USD") });
    if (displayCurrency !== "USD") {
      breakdown.push({
        label: `折算为${CURRENCY_NAME_MAP.get(displayCurrency) ?? displayCurrency}`,
        value: formatCurrencyAmount(roundedDisplay, displayCurrency),
      });
    }
  }

  let note: string | null = null;
  if (firstLine?.carriedForwardFromCaptureId !== null && firstLine?.carriedForwardFromCaptureId !== undefined) {
    note = `该账户当日拉取失败，当前数字沿用第 ${firstLine.carriedForwardFromCaptureId} 号历史有效快照，未计为 0。`;
  } else if (seed.splitBadge) {
    note = `该手动补录持仓已根据公司拆股记录自动调整数量（${seed.splitBadge}），并按拆股后原始行情估值。`;
  } else if (seed.lines.length > 1) {
    note = `由 ${seed.lines.length} 个账户的同名持仓合并计算，可切换「按账户」查看各账户明细。`;
  }

  return {
    id: `${seed.rowId}-${kind}`,
    title: `${seed.name}（${seed.symbol}）`,
    summary:
      kind === "qty"
        ? `当前持仓数量：${formatQuantity(seed.qty)}`
        : `当前显示市值：${formatCurrencyAmount(roundedDisplay, displayCurrency)}`,
    refLabel: captureRefs || "无快照编号",
    sourceLabel: sourceKinds || "账户记录",
    accountName: accountSummary,
    recordedTime: formatFullTime(firstLine?.captureRecordedAt),
    dataTime: priceInfo.dataTime,
    pricingLabel: `${priceInfo.priceSourceLabel}（${priceInfo.localCurrency}）`,
    fxLabel,
    breakdown,
    note,
  };
}

function buildHoldingGroups(
  view: HoldingsView,
  groupBy: PortfolioGroupBy,
  displayCurrency: SupportedDisplayCurrency,
  accountMap: ReadonlyMap<number, AccountRecord>,
  instMap: ReadonlyMap<
    number,
    { readonly symbol: string; readonly name: string; readonly market: Market; readonly class: InstrumentClass }
  >,
): {
  readonly groups: readonly HoldingGroupView[];
  readonly totalDisplayDecimal: Decimal;
  readonly totalUsdDecimal: Decimal;
} {
  const displayFxUsdPerUnit =
    view.total.displayFx === "base" ? dec("1") : view.total.displayFx ? view.total.displayFx.price.amount : null;

  const seeds: LeafRowSeed[] = [];

  if (groupBy === "account") {
    for (const pos of view.positions) {
      const acct = accountMap.get(pos.accountId);
      const instInfo = pos.instrumentId !== null ? instMap.get(pos.instrumentId) : undefined;
      const symbol = pos.symbol ?? `未绑定-${pos.aliasId}`;
      const name = instInfo?.name ?? symbol;
      const market = pos.market ?? "OTHER";
      const assetClass = pos.instrumentClass ?? "other";
      const exactUsd = pos.usd ?? ZERO;
      const exactDisplay = displayCurrency === "USD" ? exactUsd : (pos.display?.amount ?? exactUsd);
      const splitBadge =
        pos.corporateActionAdjustments.length > 0
          ? pos.corporateActionAdjustments.map((a) => `按 ${a.ratioNum}:${a.ratioDen} 拆股调整`).join("、")
          : null;

      seeds.push({
        groupKey: `account-${pos.accountId}`,
        groupTitle: acct?.label ?? `账户 ${pos.accountId}`,
        groupSubtitle: acct?.source.kind === "manual" ? "手动补录账户" : "自动同步账户",
        rowId: `acct-${pos.accountId}-c${pos.captureId}-l${pos.lineNo}`,
        name,
        symbol,
        market,
        assetClass,
        accountIds: [pos.accountId],
        qty: pos.qty,
        rawQty: pos.rawQty,
        exactUsd,
        exactDisplay,
        lines: [pos],
        splitBadge,
      });
    }
  } else {
    // instrument / market / assetClass 均在组内按标的合并（复用 view.holdings）
    for (const h of view.holdings) {
      const market = h.market ?? "OTHER";
      const assetClass = h.instrumentClass ?? "other";
      const symbol = h.symbol ?? `未绑定-${h.lines[0]?.aliasId ?? 0}`;
      const name = h.name ?? symbol;
      const exactUsd = h.usd ?? ZERO;
      const exactDisplay = displayCurrency === "USD" ? exactUsd : (h.display?.amount ?? exactUsd);
      const splitBadge =
        h.corporateActionAdjustments.length > 0
          ? h.corporateActionAdjustments.map((a) => `按 ${a.ratioNum}:${a.ratioDen} 拆股调整`).join("、")
          : null;

      let groupKey = "all-instruments";
      let groupTitle = "全部合并持仓";
      let groupSubtitle = "跨账户同名标的已自动合并";

      if (groupBy === "market") {
        groupKey = `market-${market}`;
        groupTitle = marketLabel(market);
        groupSubtitle = `${marketLabel(market)}合并持仓`;
      } else if (groupBy === "assetClass") {
        groupKey = `class-${assetClass}`;
        groupTitle = assetClassLabel(assetClass);
        groupSubtitle = `${assetClassLabel(assetClass)}资产汇总`;
      }

      seeds.push({
        groupKey,
        groupTitle,
        groupSubtitle,
        rowId: `inst-${h.instrumentId ?? `u-${h.lines[0]?.captureId ?? 0}-${h.lines[0]?.lineNo ?? 0}`}`,
        name,
        symbol,
        market,
        assetClass,
        accountIds: h.accounts,
        qty: h.qty,
        rawQty: h.rawQty,
        exactUsd,
        exactDisplay,
        lines: h.lines,
        splitBadge,
      });
    }
  }

  // 对所有叶子行使用最大余数法分配 2 位小数显示金额，保证行和 = 组和 = 总资产
  const exactDisplayList = seeds.map((s) => s.exactDisplay);
  const exactUsdList = seeds.map((s) => s.exactUsd);
  const allocDisplay = allocateLargestRemainder(exactDisplayList, 2);
  const allocUsd = allocateLargestRemainder(exactUsdList, 2);
  const roundedDisplayList = allocDisplay.ok ? allocDisplay.value : exactDisplayList.map((d) => roundToScale(d, 2));
  const roundedUsdList = allocUsd.ok ? allocUsd.value : exactUsdList.map((d) => roundToScale(d, 2));

  const totalDisplayDecimal = roundedDisplayList.length > 0 ? sumDecimals(roundedDisplayList) : roundToScale(ZERO, 2);
  const totalUsdDecimal = roundedUsdList.length > 0 ? sumDecimals(roundedUsdList) : roundToScale(ZERO, 2);

  const groupBucket = new Map<
    string,
    {
      readonly groupKey: string;
      readonly groupTitle: string;
      readonly subtitle: string;
      readonly rows: HoldingRowView[];
      displaySum: Decimal;
      usdSum: Decimal;
    }
  >();

  for (let i = 0; i < seeds.length; i += 1) {
    const seed = seeds[i];
    if (!seed) continue;
    const rowDisplay = roundedDisplayList[i] ?? ZERO;
    const rowUsd = roundedUsdList[i] ?? ZERO;
    const priceInfo = resolveUnitPriceInfo(seed.lines);
    const accountNames = seed.accountIds.map((id) => accountMap.get(id)?.label ?? `账户 ${id}`);
    const accountLabel = accountNames.length > 1 ? `${accountNames.length} 个账户合并` : (accountNames[0] ?? "未知账户");

    const row: HoldingRowView = {
      rowId: seed.rowId,
      name: seed.name,
      symbol: seed.symbol,
      market: seed.market,
      marketLabel: marketLabel(seed.market),
      assetClass: seed.assetClass,
      assetClassLabel: assetClassLabel(seed.assetClass),
      accountNames,
      accountLabel,
      qty: formatQuantity(seed.qty),
      rawQty: formatQuantity(seed.rawQty),
      splitBadge: seed.splitBadge,
      unitPrice: priceInfo.unitPrice,
      priceSourceLabel: priceInfo.priceSourceLabel,
      dataTime: priceInfo.dataTime,
      valueDisplay: priceInfo.unpriced ? "待补价" : formatCurrencyAmount(rowDisplay, displayCurrency),
      valueDisplayDecimal: rowDisplay,
      valueUsd: priceInfo.unpriced ? "待补价" : formatCurrencyAmount(rowUsd, "USD"),
      valueUsdDecimal: rowUsd,
      weightPct: priceInfo.unpriced ? "—" : formatPercentage(rowDisplay, totalDisplayDecimal),
      stale: priceInfo.stale,
      unpriced: priceInfo.unpriced,
      qtyLineage: buildLineageForHolding(seed, "qty", rowDisplay, rowUsd, displayCurrency, displayFxUsdPerUnit, accountMap),
      valueLineage: buildLineageForHolding(seed, "value", rowDisplay, rowUsd, displayCurrency, displayFxUsdPerUnit, accountMap),
    };

    const existing = groupBucket.get(seed.groupKey);
    if (existing) {
      existing.rows.push(row);
      existing.displaySum = addDecimal(existing.displaySum, rowDisplay);
      existing.usdSum = addDecimal(existing.usdSum, rowUsd);
    } else {
      groupBucket.set(seed.groupKey, {
        groupKey: seed.groupKey,
        groupTitle: seed.groupTitle,
        subtitle: seed.groupSubtitle,
        rows: [row],
        displaySum: rowDisplay,
        usdSum: rowUsd,
      });
    }
  }

  const groups: HoldingGroupView[] = [...groupBucket.values()]
    .map((g) => {
      g.rows.sort((a, b) => compareDecimal(dec(b.valueDisplayDecimal), dec(a.valueDisplayDecimal)));
      return {
        groupKey: g.groupKey,
        groupTitle: g.groupTitle,
        subtitle: g.subtitle,
        itemCount: g.rows.length,
        totalDisplay: formatCurrencyAmount(g.displaySum, displayCurrency),
        totalDisplayDecimal: g.displaySum,
        totalUsd: formatCurrencyAmount(g.usdSum, "USD"),
        totalUsdDecimal: g.usdSum,
        weightPct: formatPercentage(g.displaySum, totalDisplayDecimal),
        rows: g.rows,
      };
    })
    .sort((a, b) => compareDecimal(dec(b.totalDisplayDecimal), dec(a.totalDisplayDecimal)));

  return { groups, totalDisplayDecimal, totalUsdDecimal };
}

function buildDailyChangeRow(
  change: HoldingChange,
  index: number,
  roundedDisplay: Decimal,
  roundedUsd: Decimal,
  displayCurrency: SupportedDisplayCurrency,
  prevDate: string,
  currDate: string,
  accountMap: ReadonlyMap<number, AccountRecord>,
  instMap: ReadonlyMap<
    number,
    { readonly symbol: string; readonly name: string; readonly market: Market; readonly class: InstrumentClass }
  >,
): DailyChangeRowView {
  const direction: "up" | "down" | "flat" =
    compareDecimal(roundedDisplay, ZERO) > 0 ? "up" : compareDecimal(roundedDisplay, ZERO) < 0 ? "down" : "flat";
  const deltaDisplay = formatCurrencyAmount(roundedDisplay, displayCurrency, true);
  const deltaUsd = formatCurrencyAmount(roundedUsd, "USD", true);
  const rowId = `chg-${index + 1}-${change.reason}`;

  const lookupHoldingTitle = (symbol: string | null, instrumentId: number | null, aliasId: number): string => {
    const info = instrumentId !== null ? instMap.get(instrumentId) : undefined;
    if (info) return `${info.name}（${info.symbol}）`;
    return symbol ?? `未绑定代码 ${aliasId}`;
  };

  switch (change.reason) {
    case "price":
    case "quantity":
    case "mixed": {
      const accountName = accountMap.get(change.holding.accountId)?.label ?? `账户 ${change.holding.accountId}`;
      const title = lookupHoldingTitle(change.holding.symbol, change.holding.instrumentId, change.holding.aliasId);
      const reasonLabel = change.reason === "price" ? "价格变动" : change.reason === "quantity" ? "数量变动" : "价格与数量变动";
      const qtyPart =
        change.beforeQty !== change.afterQty
          ? `数量 ${formatQuantity(change.beforeQty)} → ${formatQuantity(change.afterQty)}`
          : `数量保持 ${formatQuantity(change.afterQty)}`;
      const pricePart =
        change.beforeUnitPrice && change.afterUnitPrice
          ? `单价 ${formatUnitPrice(change.beforeUnitPrice, change.localCurrency)} → ${formatUnitPrice(change.afterUnitPrice, change.localCurrency)}`
          : "按市值变化计算";

      const breakdown: LineageBreakdownItem[] = [
        { label: "对比日期", value: `${prevDate} → ${currDate}` },
        { label: "持仓数量变化", value: qtyPart },
        { label: "单价变化", value: pricePart },
        { label: "数量变动影响（美元）", value: formatCurrencyAmount(change.quantityEffect, "USD", true) },
        { label: "价格变动影响（美元）", value: formatCurrencyAmount(change.priceEffect, "USD", true) },
        { label: "原币种汇率影响（美元）", value: formatCurrencyAmount(change.fxEffect, "USD", true) },
        { label: "当日净变化（显示币种）", value: deltaDisplay },
      ];

      return {
        rowId,
        title,
        accountLabel: accountName,
        reasonCode: change.reason,
        reasonLabel,
        detail: `${qtyPart} · ${pricePart}`,
        deltaDisplay,
        deltaDisplayDecimal: roundedDisplay,
        deltaUsd,
        deltaUsdDecimal: roundedUsd,
        direction,
        lineage: {
          id: `${rowId}-lineage`,
          title: `${title} · 每日变化`,
          summary: `净变化 ${deltaDisplay}（美元 ${deltaUsd}）`,
          refLabel: `第 ${change.holding.beforeCaptureId ?? "—"} 号快照 → 第 ${change.holding.afterCaptureId ?? "—"} 号快照`,
          sourceLabel: change.valuationSource === "market" ? "市场行情估值对比" : "券商估值对比",
          accountName,
          recordedTime: `${prevDate} → ${currDate}`,
          dataTime: `${currDate} 收盘估值`,
          pricingLabel: `${change.valuationSource === "market" ? "市场行情" : "券商自报"}（${change.localCurrency}）`,
          fxLabel: `汇率 ${formatDecimalWithCommas(roundToScale(change.beforeFx, 4), 4)} → ${formatDecimalWithCommas(roundToScale(change.afterFx, 4), 4)}`,
          breakdown,
          note: change.note ? sanitizeUserErrorMessage(change.note) : null,
        },
      };
    }

    case "display-fx": {
      const currencyName = CURRENCY_NAME_MAP.get(change.displayCurrency) ?? change.displayCurrency;
      return {
        rowId,
        title: `显示币种汇率变动（${currencyName}）`,
        accountLabel: "全部账户汇总",
        reasonCode: "display-fx",
        reasonLabel: "汇率影响",
        detail: `前日美元总资产 ${formatCurrencyAmount(change.beforeTotalUsd, "USD")} 受${currencyName}汇率波动折算影响`,
        deltaDisplay,
        deltaDisplayDecimal: roundedDisplay,
        deltaUsd,
        deltaUsdDecimal: roundedUsd,
        direction,
        lineage: {
          id: `${rowId}-lineage`,
          title: `显示币种汇率影响（${currencyName}）`,
          summary: `折算净影响 ${deltaDisplay}`,
          refLabel: `${prevDate} → ${currDate} 汇率对比`,
          sourceLabel: "每日汇率行情",
          accountName: "全部账户",
          recordedTime: `${prevDate} → ${currDate}`,
          dataTime: `${currDate} 汇率`,
          pricingLabel: `美元与${currencyName}换算`,
          fxLabel: `1 ${currencyName} = ${formatDecimalWithCommas(roundToScale(change.beforeUsdPerDisplay, 4), 4)} → ${formatDecimalWithCommas(roundToScale(change.afterUsdPerDisplay, 4), 4)} 美元`,
          breakdown: [
            { label: "前日基准美元总资产", value: formatCurrencyAmount(change.beforeTotalUsd, "USD") },
            {
              label: "前日汇率",
              value: `${formatDecimalWithCommas(roundToScale(change.beforeUsdPerDisplay, 4), 4)} USD/${change.displayCurrency}`,
            },
            {
              label: "当日汇率",
              value: `${formatDecimalWithCommas(roundToScale(change.afterUsdPerDisplay, 4), 4)} USD/${change.displayCurrency}`,
            },
            { label: "折算净影响", value: deltaDisplay },
          ],
          note: "当显示币种不是美元时，前一日总资产随汇率波动产生的变化会单独列明，确保各项变化之和严格等于显示总额变化。",
        },
      };
    }

    case "opened":
    case "closed":
    case "tracking-started": {
      const accountName = accountMap.get(change.holding.accountId)?.label ?? `账户 ${change.holding.accountId}`;
      const title = lookupHoldingTitle(change.holding.symbol, change.holding.instrumentId, change.holding.aliasId);
      const reasonLabel = change.reason === "opened" ? "新建仓" : change.reason === "closed" ? "已清仓" : "首次纳入统计";
      const detail =
        change.reason === "opened"
          ? `当日新增持仓，数量 ${formatQuantity(change.afterQty)}`
          : change.reason === "closed"
            ? `当日已卖出清仓，原数量 ${formatQuantity(change.beforeQty)}`
            : `账户首次同步纳入统计，数量 ${formatQuantity(change.afterQty)}`;
      return {
        rowId,
        title,
        accountLabel: accountName,
        reasonCode: change.reason,
        reasonLabel,
        detail,
        deltaDisplay,
        deltaDisplayDecimal: roundedDisplay,
        deltaUsd,
        deltaUsdDecimal: roundedUsd,
        direction,
        lineage: {
          id: `${rowId}-lineage`,
          title: `${title} · ${reasonLabel}`,
          summary: `净变化 ${deltaDisplay}`,
          refLabel: `第 ${change.holding.afterCaptureId ?? change.holding.beforeCaptureId ?? "—"} 号快照`,
          sourceLabel: "账户持仓快照",
          accountName,
          recordedTime: `${prevDate} → ${currDate}`,
          dataTime: currDate,
          pricingLabel: "持仓变动",
          fxLabel: null,
          breakdown: [
            { label: "变化类型", value: reasonLabel },
            { label: "明细说明", value: detail },
            { label: "净影响", value: deltaDisplay },
          ],
          note: null,
        },
      };
    }

    case "valuation-source": {
      const accountName = accountMap.get(change.holding.accountId)?.label ?? `账户 ${change.holding.accountId}`;
      const title = lookupHoldingTitle(change.holding.symbol, change.holding.instrumentId, change.holding.aliasId);
      const fromText = change.fromSource === "market" ? "市场行情" : "券商估值";
      const toText = change.toSource === "market" ? "市场行情" : "券商估值";
      return {
        rowId,
        title,
        accountLabel: accountName,
        reasonCode: "valuation-source",
        reasonLabel: "估值来源切换",
        detail: `估值方式由${fromText}切换为${toText}，单独列示不混入价格涨跌`,
        deltaDisplay,
        deltaDisplayDecimal: roundedDisplay,
        deltaUsd,
        deltaUsdDecimal: roundedUsd,
        direction,
        lineage: {
          id: `${rowId}-lineage`,
          title: `${title} · 估值来源切换`,
          summary: `净变化 ${deltaDisplay}`,
          refLabel: `第 ${change.holding.beforeCaptureId ?? "—"} 号 → 第 ${change.holding.afterCaptureId ?? "—"} 号快照`,
          sourceLabel: `${fromText} → ${toText}`,
          accountName,
          recordedTime: `${prevDate} → ${currDate}`,
          dataTime: currDate,
          pricingLabel: `${fromText} 切换至 ${toText}`,
          fxLabel: null,
          breakdown: [
            { label: "前一日美元估值", value: formatCurrencyAmount(change.beforeUsd, "USD") },
            { label: "当日美元估值", value: formatCurrencyAmount(change.afterUsd, "USD") },
            { label: "口径差异净影响", value: deltaDisplay },
          ],
          note: "当相邻两天采用的估值口径不同时，系统将其单独标为「估值来源切换」，避免误计为市场涨跌。",
        },
      };
    }

    case "source-missing": {
      const accountName = accountMap.get(change.accountId)?.label ?? `账户 ${change.accountId}`;
      return {
        rowId,
        title: accountName,
        accountLabel: accountName,
        reasonCode: "source-missing",
        reasonLabel: "来源缺失",
        detail: `该账户有 ${change.lostPositionCount} 项持仓暂缺最新快照`,
        deltaDisplay,
        deltaDisplayDecimal: roundedDisplay,
        deltaUsd,
        deltaUsdDecimal: roundedUsd,
        direction,
        lineage: {
          id: `${rowId}-lineage`,
          title: `${accountName} · 来源缺失`,
          summary: `影响金额 ${deltaDisplay}`,
          refLabel: change.failureCaptureId ? `第 ${change.failureCaptureId} 号失败记录` : "当日无成功快照",
          sourceLabel: "账户同步记录",
          accountName,
          recordedTime: `${prevDate} → ${currDate}`,
          dataTime: currDate,
          pricingLabel: "来源缺失",
          fxLabel: null,
          breakdown: [
            { label: "受影响持仓数", value: `${change.lostPositionCount} 项` },
            { label: "估值变化", value: deltaDisplay },
          ],
          note: "请前往「同步」页重新拉取该账户数据。",
        },
      };
    }

    case "suspected-corporate-action": {
      const accountName = accountMap.get(change.holding.accountId)?.label ?? `账户 ${change.holding.accountId}`;
      const title = lookupHoldingTitle(change.holding.symbol, change.holding.instrumentId, change.holding.aliasId);
      const dirLabel = change.direction === "split" ? "疑似拆股" : "疑似合股";
      return {
        rowId,
        title,
        accountLabel: accountName,
        reasonCode: "suspected-corporate-action",
        reasonLabel: dirLabel,
        detail: `数量按约 ${change.ratio[0]}:${change.ratio[1]} 变化（${formatQuantity(change.beforeQty)} → ${formatQuantity(change.afterQty)}），总市值接近不变`,
        deltaDisplay,
        deltaDisplayDecimal: roundedDisplay,
        deltaUsd,
        deltaUsdDecimal: roundedUsd,
        direction,
        lineage: {
          id: `${rowId}-lineage`,
          title: `${title} · ${dirLabel}`,
          summary: `净变化 ${deltaDisplay}`,
          refLabel: `第 ${change.holding.beforeCaptureId ?? "—"} 号 → 第 ${change.holding.afterCaptureId ?? "—"} 号快照`,
          sourceLabel: "持仓数量与市值比对",
          accountName,
          recordedTime: `${prevDate} → ${currDate}`,
          dataTime: currDate,
          pricingLabel: dirLabel,
          fxLabel: null,
          breakdown: [
            { label: "变化前数量", value: formatQuantity(change.beforeQty) },
            { label: "变化后数量", value: formatQuantity(change.afterQty) },
            { label: "疑似比例", value: `${change.ratio[0]}:${change.ratio[1]}` },
            { label: "净影响", value: deltaDisplay },
          ],
          note: "系统检测到数量呈简单整数倍变动且总市值接近，已单独提示，未误判为大额买卖。",
        },
      };
    }

    case "priced":
    case "unpriced":
    case "currency-changed":
    case "instrument-changed":
    case "visibility-changed":
    case "rounding-adjustment": {
      const reasonMap: Record<string, string> = {
        priced: "恢复估值",
        unpriced: "暂无报价",
        "currency-changed": "计价币种变更",
        "instrument-changed": "标的绑定变更",
        "visibility-changed": "账户显示变更",
        "rounding-adjustment": "尾差调整",
      };
      const reasonLabel = reasonMap[change.reason] ?? "其他变化";
      const title =
        "holding" in change
          ? lookupHoldingTitle(change.holding.symbol, change.holding.instrumentId, change.holding.aliasId)
          : change.reason === "visibility-changed"
            ? (accountMap.get(change.accountId)?.label ?? `账户 ${change.accountId}`)
            : "舍入尾差调整";
      const accountName =
        "holding" in change
          ? (accountMap.get(change.holding.accountId)?.label ?? `账户 ${change.holding.accountId}`)
          : change.reason === "visibility-changed"
            ? (accountMap.get(change.accountId)?.label ?? `账户 ${change.accountId}`)
            : "全部账户";

      return {
        rowId,
        title,
        accountLabel: accountName,
        reasonCode: change.reason,
        reasonLabel,
        detail: "note" in change && change.note ? sanitizeUserErrorMessage(change.note) : reasonLabel,
        deltaDisplay,
        deltaDisplayDecimal: roundedDisplay,
        deltaUsd,
        deltaUsdDecimal: roundedUsd,
        direction,
        lineage: {
          id: `${rowId}-lineage`,
          title: `${title} · ${reasonLabel}`,
          summary: `净变化 ${deltaDisplay}`,
          refLabel: `${prevDate} → ${currDate}`,
          sourceLabel: "账本对比",
          accountName,
          recordedTime: `${prevDate} → ${currDate}`,
          dataTime: currDate,
          pricingLabel: reasonLabel,
          fxLabel: null,
          breakdown: [{ label: "当日净变化", value: deltaDisplay }],
          note: null,
        },
      };
    }
  }
}

export type SyncExecutor = (context: {
  readonly db: DatabaseSync;
  readonly repo: LedgerRepository;
  readonly runId: number;
  readonly startedAt: Instant;
}) => Promise<{ readonly succeededCount: number; readonly failedCount: number; readonly summary: string }>;

async function defaultMockSyncExecutor(context: {
  readonly db: DatabaseSync;
  readonly repo: LedgerRepository;
  readonly runId: number;
  readonly startedAt: Instant;
}): Promise<{ readonly succeededCount: number; readonly failedCount: number; readonly summary: string }> {
  const { db, repo, runId, startedAt } = context;
  const connectorAccounts = db
    .prepare("SELECT id, label, connector_id FROM account WHERE source_kind = 'connector' ORDER BY id ASC")
    .all() as { id: number; label: string; connector_id: number }[];

  let succeededCount = 0;
  for (const acct of connectorAccounts) {
    // 复用该账户最近一次有效快照中的持仓行，生成一次新的手动快照（slot 为空，不占用每日定时位置）
    const lastOk = db
      .prepare(
        `SELECT id FROM capture
         WHERE account_id = ? AND status IN ('ok', 'partial')
         ORDER BY as_of DESC, recorded_at DESC, id DESC
         LIMIT 1`,
      )
      .get(acct.id) as { id: number } | undefined;

    const lines = lastOk
      ? (db
          .prepare("SELECT alias_id, bucket, qty FROM position_line WHERE capture_id = ? ORDER BY line_no ASC")
          .all(lastOk.id) as { alias_id: number; bucket: string; qty: Decimal }[])
      : [];

    repo.insertCapture({
      accountId: acct.id,
      asOf: startedAt,
      recordedAt: startedAt,
      slot: null,
      sourceAsOf: startedAt,
      origin: { kind: "run", runId },
      outcome: {
        status: "ok",
        lines: lines.map((line) => ({
          aliasId: line.alias_id,
          bucket: line.bucket,
          qty: line.qty,
        })),
      },
    });
    succeededCount += 1;
  }

  const instIds = (db.prepare("SELECT id FROM instrument ORDER BY id ASC").all() as { id: number }[]).map((r) => r.id);
  repo.insertPriceFetch({
    runId,
    connectorId: 201,
    at: startedAt,
    recordedAt: startedAt,
    outcome: { status: "ok", got: instIds.length, gotInstruments: instIds },
  });

  return {
    succeededCount,
    failedCount: 0,
    summary: `本次手动同步已完成：${succeededCount} 个自动同步账户均已更新，行情报价已刷新。`,
  };
}

export type HostPortfolioServiceOptions = {
  readonly timeZone?: string;
  readonly now?: () => Date;
  readonly syncExecutor?: SyncExecutor;
};

export type HostPortfolioService = {
  getPortfolioOverview(params?: PortfolioOverviewParams): PortfolioOverviewResult;
  getSyncHistory(): SyncHistoryResult;
  triggerSync(): Promise<SyncTriggerResult>;
  getSettings(): SettingsResult;
  updateSettings(params: SettingsUpdateParams): SettingsResult;
};

export async function createHostPortfolioService(
  writerDb: DatabaseSync,
  readerDb: DatabaseSync = writerDb,
  options: HostPortfolioServiceOptions = {},
): Promise<HostPortfolioService> {
  await ensureSeededDemoLedger(writerDb);
  warmupLedgerReader(readerDb);

  const repo = createLedgerRepository(writerDb);
  const getNow = options.now ?? (() => new Date());
  const syncExecutor = options.syncExecutor ?? defaultMockSyncExecutor;
  let activeSync: { readonly runId: number; readonly startedAt: Instant } | null = null;
  let lastManualInstantMs = 0;

  function nextMonotonicInstant(): Instant {
    const rawMs = getNow().getTime();
    const ms = rawMs > lastManualInstantMs ? rawMs : lastManualInstantMs + 1;
    lastManualInstantMs = ms;
    return inst(new Date(ms).toISOString());
  }

  function readStoredDisplayCurrency(): SupportedDisplayCurrency {
    return normalizeDisplayCurrency(repo.getSetting(SETTING_DISPLAY_CURRENCY), "USD");
  }

  function readStoredSnapshotTime(recommended: string): string {
    const stored = repo.getSetting(SETTING_DAILY_SNAPSHOT_TIME);
    if (stored && SNAPSHOT_TIME_RE.test(stored)) {
      return stored;
    }
    return recommended;
  }

  function getSettings(): SettingsResult {
    const markets = queryHeldMarkets(readerDb);
    const recommendation = recommendSnapshotSchedule(markets, options.timeZone);
    const displayCurrency = readStoredDisplayCurrency();
    const dailySnapshotTime = readStoredSnapshotTime(recommendation.time);

    return {
      displayCurrency,
      dailySnapshotTime,
      recommendedSnapshotTime: recommendation.time,
      recommendationReason: recommendation.reason,
      detectedMarketsLabel: recommendation.marketsLabel,
      backupTitle: "本地备份与时间机器（Time Machine）",
      backupNotice:
        "你的全部持仓记录与设置仅保存在本机，不会上传到任何外部服务器。每天定时快照完成后，应用会自动保留最近 7 份每日副本与每月月初副本；如果你在系统设置中开启了 macOS 时间机器（Time Machine），这些本地数据也会随电脑自动备份。",
      purgeNotice: "如需彻底清除某个账户，应用会删除本机所有相关记录与副本，但无法改动时间机器中已经留存的历史备份。",
      supportedCurrencies: SUPPORTED_CURRENCIES,
    };
  }

  function updateSettings(params: SettingsUpdateParams): SettingsResult {
    if (params.displayCurrency !== undefined) {
      const upper = params.displayCurrency.trim().toUpperCase();
      if (!SUPPORTED_CURRENCY_SET.has(upper)) {
        throw new Error(`不支持的显示币种：${params.displayCurrency}`);
      }
      repo.setSetting(SETTING_DISPLAY_CURRENCY, upper);
    }
    if (params.dailySnapshotTime !== undefined) {
      const trimmed = params.dailySnapshotTime.trim();
      if (!SNAPSHOT_TIME_RE.test(trimmed)) {
        throw new Error("每日快照时间格式不正确，请使用 24 小时制（例如 07:00）");
      }
      repo.setSetting(SETTING_DAILY_SNAPSHOT_TIME, trimmed);
    }
    return getSettings();
  }

  function getPortfolioOverview(params: PortfolioOverviewParams = {}): PortfolioOverviewResult {
    const availableDates = queryAvailableDates(readerDb);
    if (availableDates.length === 0) {
      throw new Error("当前账本尚无任何日期记录");
    }

    const storedCurrency = readStoredDisplayCurrency();
    const displayCurrency = normalizeDisplayCurrency(params.displayCurrency, storedCurrency);
    const groupBy = normalizeGroupBy(params.groupBy);

    const requestedDate = params.date && CALENDAR_DATE_RE.test(params.date) ? params.date : null;
    const selectedDate =
      requestedDate && availableDates.includes(requestedDate) ? requestedDate : (availableDates[0] ?? "2026-06-18");

    const selectedIndex = availableDates.indexOf(selectedDate);
    const defaultPrevDate =
      selectedIndex >= 0 && selectedIndex + 1 < availableDates.length ? (availableDates[selectedIndex + 1] ?? null) : null;
    const requestedPrev =
      params.prevDate && CALENDAR_DATE_RE.test(params.prevDate) && params.prevDate < selectedDate ? params.prevDate : null;
    const prevDate = requestedPrev ?? defaultPrevDate;

    const policy = {
      staleRule: "market-calendar" as const,
      manualMaxAgeDays: 30,
      captureMaxAgeHours: 36,
      hidden: [] as number[],
      display: ccy(displayCurrency),
      dayTz: "UTC",
    };

    const currKey: ViewKey = {
      cutoff: inst(`${selectedDate}T23:59:59.000Z`),
      knownAt: null,
      mode: "day",
      slot: selectedDate,
      policy,
    };

    const currView = holdingsAt(readerDb, currKey);
    const prevView = prevDate
      ? holdingsAt(readerDb, {
          cutoff: inst(`${prevDate}T23:59:59.000Z`),
          knownAt: null,
          mode: "day",
          slot: prevDate,
          policy,
        })
      : null;

    const accountMap = queryAccountMap(readerDb);
    const accountLabels = new Map<number, string>([...accountMap.entries()].map(([id, acct]) => [id, acct.label]));
    const instMap = queryInstrumentMap(readerDb);

    const effectiveDisplayCurrency: SupportedDisplayCurrency =
      displayCurrency === "USD" || currView.total.display !== null ? displayCurrency : "USD";

    const { groups, totalDisplayDecimal, totalUsdDecimal } = buildHoldingGroups(
      currView,
      groupBy,
      effectiveDisplayCurrency,
      accountMap,
      instMap,
    );

    const gaps: GapView[] = currView.gaps.map((g, idx) => translateGap(g, idx, accountLabels, instMap));

    let changeRows: DailyChangeRowView[] = [];
    let sumDisplayDecimal = roundToScale(ZERO, 2);
    let totalDeltaDisplayDecimal = roundToScale(ZERO, 2);
    let sumUsdDecimal = roundToScale(ZERO, 2);
    let totalDeltaUsdDecimal = roundToScale(ZERO, 2);
    let dailyChangeDisplay: string | null = null;
    let dailyChangeDisplayDecimal: string | null = null;
    let dailyChangeUsd: string | null = null;
    let dailyChangePct: string | null = null;
    let dailyChangeDirection: "up" | "down" | "flat" = "flat";

    if (prevView && prevDate) {
      const diff = diffHoldings(prevView, currView, { displayScale: 2 });

      // 显式调用 roundChangesForDisplay，确保显示层各项之和严格等于显示总额变化（V2 §8-F）
      const useDisplayTrack =
        effectiveDisplayCurrency !== "USD" && diff.rounded.display !== null && diff.total.displayDelta !== null;
      const usdRounded = roundChangesForDisplay(
        diff.changes.map((c) => c.usdEffect),
        2,
      );
      const displayRounded = useDisplayTrack
        ? roundChangesForDisplay(
            diff.changes.map((c) => c.displayEffect?.amount ?? ZERO),
            2,
          )
        : usdRounded;

      changeRows = diff.changes.map((change, i) =>
        buildDailyChangeRow(
          change,
          i,
          displayRounded.rows[i] ?? ZERO,
          usdRounded.rows[i] ?? ZERO,
          effectiveDisplayCurrency,
          prevDate,
          selectedDate,
          accountMap,
          instMap,
        ),
      );

      sumDisplayDecimal = displayRounded.rows.length > 0 ? sumDecimals(displayRounded.rows) : roundToScale(ZERO, 2);
      totalDeltaDisplayDecimal = displayRounded.totalDelta;
      sumUsdDecimal = usdRounded.rows.length > 0 ? sumDecimals(usdRounded.rows) : roundToScale(ZERO, 2);
      totalDeltaUsdDecimal = usdRounded.totalDelta;

      dailyChangeDisplay = formatCurrencyAmount(totalDeltaDisplayDecimal, effectiveDisplayCurrency, true);
      dailyChangeDisplayDecimal = totalDeltaDisplayDecimal;
      dailyChangeUsd = formatCurrencyAmount(totalDeltaUsdDecimal, "USD", true);
      dailyChangeDirection =
        compareDecimal(totalDeltaDisplayDecimal, ZERO) > 0
          ? "up"
          : compareDecimal(totalDeltaDisplayDecimal, ZERO) < 0
            ? "down"
            : "flat";

      const beforeBase = useDisplayTrack ? (diff.total.beforeDisplay?.amount ?? ZERO) : diff.total.beforeUsd;
      if (compareDecimal(beforeBase, ZERO) > 0) {
        const pct = divDecimal(mulDecimal(totalDeltaDisplayDecimal, HUNDRED), beforeBase, {
          scale: 2,
          rounding: "half-even",
        });
        if (pct.ok) {
          const roundedPct = roundToScale(pct.value, 2);
          const sign = compareDecimal(roundedPct, ZERO) > 0 ? "+" : "";
          dailyChangePct = `${sign}${formatDecimalWithCommas(roundedPct, 2)}%`;
        }
      }
    }

    const sumMatchesTotal = compareDecimal(sumDisplayDecimal, totalDeltaDisplayDecimal) === 0;

    let displayFxNote: string | null = null;
    if (displayCurrency !== "USD") {
      if (currView.total.displayFx && currView.total.displayFx !== "base") {
        const usdPerDisplay = currView.total.displayFx.price.amount;
        const perUsd = divDecimal(dec("1"), usdPerDisplay, { scale: 4, rounding: "half-even" });
        const currencyName = CURRENCY_NAME_MAP.get(displayCurrency) ?? displayCurrency;
        if (perUsd.ok) {
          displayFxNote = `已按当日汇率折算为${currencyName}（1 美元 ≈ ${formatDecimalWithCommas(roundToScale(perUsd.value, 2), 2)} ${currencyName}）`;
        }
      } else if (currView.total.display === null) {
        displayFxNote = `当日缺少${CURRENCY_NAME_MAP.get(displayCurrency) ?? displayCurrency}历史汇率，已自动以美元展示。`;
      }
    }

    const accounts: PortfolioAccountStatusView[] = currView.accounts.map((acct) => {
      const acctDisplay = effectiveDisplayCurrency === "USD" ? acct.usd : (acct.display?.amount ?? acct.usd);
      return {
        accountId: acct.accountId,
        label: acct.label,
        sourceKindLabel: acct.source.kind === "manual" ? "手动补录" : "自动同步",
        statusKind: accountStatusKind(acct.status),
        statusLabel: accountStatusLabel(acct.status),
        positionCount: acct.positionCount,
        totalDisplay: formatCurrencyAmount(acctDisplay, effectiveDisplayCurrency),
        lastUpdated: formatFullTime(acct.captureAsOf),
      };
    });

    return {
      selectedDate,
      prevDate,
      availableDates,
      displayCurrency: effectiveDisplayCurrency,
      supportedCurrencies: SUPPORTED_CURRENCIES,
      groupBy,
      summary: {
        totalDisplay: formatCurrencyAmount(totalDisplayDecimal, effectiveDisplayCurrency),
        totalDisplayDecimal,
        totalUsd: formatCurrencyAmount(totalUsdDecimal, "USD"),
        totalUsdDecimal,
        dailyChangeDisplay,
        dailyChangeDisplayDecimal,
        dailyChangeUsd,
        dailyChangePct,
        dailyChangeDirection,
        incomplete: currView.incomplete,
        completenessLabel: currView.incomplete ? "数据不完整 · 已标注缺口，未将失败计为 0" : "数据完整",
        accountCount: currView.accounts.length,
        holdingCount: currView.holdings.length,
        displayFxNote,
      },
      gaps,
      groups,
      dailyChanges: {
        prevDate,
        currDate: selectedDate,
        rows: changeRows,
        sumDisplayDecimal,
        totalDeltaDisplayDecimal,
        totalDeltaDisplay: formatCurrencyAmount(totalDeltaDisplayDecimal, effectiveDisplayCurrency, true),
        sumMatchesTotal,
        sumUsdDecimal,
        totalDeltaUsdDecimal,
        roundingNote: prevDate ? "各项合计与总额变化完全一致（零尾差）" : "当前为最早历史日期，暂无前一日对比变化",
      },
      accounts,
    };
  }

  function getSyncHistory(): SyncHistoryResult {
    const accountMap = queryAccountMap(readerDb);
    const runRows = readerDb
      .prepare(
        `SELECT id, schedule_id, slot, attempt, trigger_kind, state, started_at, ended_at, error_json
         FROM run
         ORDER BY started_at DESC, id DESC
         LIMIT 20`,
      )
      .all() as {
      id: number;
      schedule_id: string | null;
      slot: string | null;
      attempt: number;
      trigger_kind: "scheduled" | "catch-up" | "manual";
      state: "running" | "succeeded" | "failed" | "abandoned" | "missed";
      started_at: Instant;
      ended_at: Instant | null;
      error_json: string | null;
    }[];

    const runs: SyncRunView[] = runRows.map((run) => {
      const captures = readerDb
        .prepare(
          `SELECT id, account_id, as_of, recorded_at, status, line_count, missing_json, error_json
           FROM capture
           WHERE run_id = ?
           ORDER BY account_id ASC, id ASC`,
        )
        .all(run.id) as {
        id: number;
        account_id: number;
        as_of: Instant;
        recorded_at: Instant;
        status: "ok" | "partial" | "failed";
        line_count: number;
        missing_json: string | null;
        error_json: string | null;
      }[];

      const priceFetches = readerDb
        .prepare(
          `SELECT id, connector_id, at, status, got, error_json
           FROM price_fetch
           WHERE run_id = ?
           ORDER BY id ASC`,
        )
        .all(run.id) as {
        id: number;
        connector_id: number;
        at: Instant;
        status: "ok" | "failed";
        got: number | null;
        error_json: string | null;
      }[];

      const sources: SyncSourceItemView[] = [];
      let succeededCount = 0;
      let partialCount = 0;
      let failedCount = 0;

      for (const cap of captures) {
        const accountName = accountMap.get(cap.account_id)?.label ?? `账户 ${cap.account_id}`;
        let reason: string | null = null;
        let suggestion: string | null = null;
        if (cap.status === "failed") {
          failedCount += 1;
          if (cap.error_json) {
            try {
              const parsedErr = JSON.parse(cap.error_json) as { message?: string };
              reason = sanitizeUserErrorMessage(parsedErr.message);
            } catch {
              reason = "拉取失败";
            }
          } else {
            reason = "拉取失败";
          }
          suggestion = "建议点击「立即同步」重试；若持续失败，请检查账户授权是否过期。";
        } else if (cap.status === "partial") {
          partialCount += 1;
          reason = "部分子账户未能拉取，其余持仓已正常更新。";
          suggestion = "建议稍后再次同步以补全缺失部分。";
        } else {
          succeededCount += 1;
        }

        sources.push({
          id: `run-${run.id}-cap-${cap.id}`,
          sourceName: accountName,
          kindLabel: "持仓账户",
          status: cap.status,
          statusLabel: cap.status === "ok" ? "成功" : cap.status === "partial" ? "部分成功" : "失败",
          itemSummary: cap.status === "failed" ? "沿用上次有效快照" : `同步 ${cap.line_count} 项持仓`,
          recordedTime: formatFullTime(cap.recorded_at),
          reason,
          suggestion,
        });
      }

      for (const pf of priceFetches) {
        const sourceName = pf.connector_id === 202 ? "加密行情服务" : "多市场行情与汇率服务";
        let reason: string | null = null;
        let suggestion: string | null = null;
        if (pf.status === "failed") {
          failedCount += 1;
          if (pf.error_json) {
            try {
              const parsedErr = JSON.parse(pf.error_json) as { message?: string };
              reason = sanitizeUserErrorMessage(parsedErr.message);
            } catch {
              reason = "行情拉取失败";
            }
          }
          suggestion = "建议检查网络连接后重新同步。";
        } else {
          succeededCount += 1;
        }

        sources.push({
          id: `run-${run.id}-pf-${pf.id}`,
          sourceName,
          kindLabel: "行情与汇率",
          status: pf.status,
          statusLabel: pf.status === "ok" ? "成功" : "失败",
          itemSummary: pf.status === "ok" ? `获取 ${pf.got ?? 0} 条报价` : "沿用上一有效报价",
          recordedTime: formatFullTime(pf.at),
          reason,
          suggestion,
        });
      }

      if (run.state === "running" && sources.length === 0) {
        const connectorAccts = [...accountMap.values()].filter((a) => a.source.kind === "connector");
        for (const acct of connectorAccts) {
          sources.push({
            id: `run-${run.id}-wait-${acct.id}`,
            sourceName: acct.label,
            kindLabel: "持仓账户",
            status: "running",
            statusLabel: "拉取中",
            itemSummary: "正在拉取最新持仓",
            recordedTime: formatFullTime(run.started_at),
            reason: null,
            suggestion: null,
          });
        }
      }

      let status: "waiting" | "running" | "ok" | "partial" | "failed";
      let statusLabel: string;
      if (run.state === "running") {
        status = "running";
        statusLabel = "拉取中";
      } else if (run.state === "failed" || run.state === "abandoned" || run.state === "missed") {
        status = "failed";
        statusLabel = run.state === "missed" ? "未运行" : "失败";
      } else if (failedCount > 0 || partialCount > 0) {
        status = "partial";
        statusLabel = "部分成功";
      } else {
        status = "ok";
        statusLabel = "成功";
      }

      const triggerLabel =
        run.trigger_kind === "manual" ? "手动立即同步" : run.trigger_kind === "catch-up" ? "唤醒补跑" : "每日定时同步";
      const slotLabel = run.slot ? `${run.slot} 定时批次` : "即时更新（不占用定时位置）";
      const summary =
        status === "running"
          ? "正在拉取各来源数据…"
          : failedCount > 0
            ? `${succeededCount} 个来源成功，${failedCount} 个失败（失败账户已保留历史持仓）`
            : partialCount > 0
              ? `${succeededCount} 个来源成功，${partialCount} 个部分成功`
              : `全部 ${succeededCount} 个来源同步成功`;

      return {
        runId: run.id,
        triggerLabel,
        slotLabel,
        status,
        statusLabel,
        startedTime: formatFullTime(run.started_at),
        endedTime: run.ended_at ? formatFullTime(run.ended_at) : null,
        summary,
        succeededCount,
        partialCount,
        failedCount,
        sources,
      };
    });

    const runningRow = runRows.find((r) => r.state === "running");
    const activeRunId = activeSync?.runId ?? runningRow?.id ?? null;
    const lastCompleted = runs.find((r) => r.status !== "running");

    return {
      isSyncing: activeRunId !== null,
      activeRunId,
      lastCompletedSummary: lastCompleted ? `${lastCompleted.startedTime} · ${lastCompleted.summary}` : "暂无同步记录",
      runs,
    };
  }

  async function triggerSync(): Promise<SyncTriggerResult> {
    if (activeSync !== null) {
      return {
        reused: true,
        runId: activeSync.runId,
        status: "running",
        statusLabel: "拉取中",
        summary: "已有同步任务正在进行，已为你展示当前任务进度，不会重复发起。",
        succeededCount: 0,
        failedCount: 0,
        startedTime: formatFullTime(activeSync.startedAt),
        endedTime: null,
      };
    }

    const dbRunning = readerDb.prepare("SELECT id, started_at FROM run WHERE state = 'running' ORDER BY id DESC LIMIT 1").get() as
      | { id: number; started_at: Instant }
      | undefined;
    if (dbRunning) {
      return {
        reused: true,
        runId: dbRunning.id,
        status: "running",
        statusLabel: "拉取中",
        summary: "已有同步任务正在进行，已为你展示当前任务进度，不会重复发起。",
        succeededCount: 0,
        failedCount: 0,
        startedTime: formatFullTime(dbRunning.started_at),
        endedTime: null,
      };
    }

    const startedAt = nextMonotonicInstant();
    const run = repo.insertRun({
      triggerKind: "manual",
      state: "running",
      startedAt,
    });

    activeSync = { runId: run.id, startedAt };
    try {
      const outcome = await syncExecutor({ db: writerDb, repo, runId: run.id, startedAt });
      const endedAt = nextMonotonicInstant();
      repo.finishRun({
        id: run.id,
        state: "succeeded",
        endedAt,
      });

      const status = outcome.failedCount > 0 ? "partial" : "ok";
      return {
        reused: false,
        runId: run.id,
        status,
        statusLabel: status === "ok" ? "成功" : "部分成功",
        summary: outcome.summary,
        succeededCount: outcome.succeededCount,
        failedCount: outcome.failedCount,
        startedTime: formatFullTime(startedAt),
        endedTime: formatFullTime(endedAt),
      };
    } catch (error) {
      const endedAt = nextMonotonicInstant();
      const message = sanitizeUserErrorMessage(error instanceof Error ? error.message : String(error));
      repo.finishRun({
        id: run.id,
        state: "failed",
        endedAt,
        error: { code: "SYNC_FAILED", message },
      });
      return {
        reused: false,
        runId: run.id,
        status: "failed",
        statusLabel: "失败",
        summary: `本次手动同步未完成：${message}`,
        succeededCount: 0,
        failedCount: 1,
        startedTime: formatFullTime(startedAt),
        endedTime: formatFullTime(endedAt),
      };
    } finally {
      activeSync = null;
    }
  }

  return {
    getPortfolioOverview,
    getSyncHistory,
    triggerSync,
    getSettings,
    updateSettings,
  };
}
