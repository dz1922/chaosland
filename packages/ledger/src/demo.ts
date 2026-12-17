import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  addDecimal,
  asUntrusted,
  type Currency,
  compareDecimal,
  type Decimal,
  type Instant,
  parseCurrency,
  parseDecimal,
  parseInstant,
  roundDecimal,
  subDecimal,
  sumDecimals,
} from "@chaosland/kernel";
import { parseCalendarDate } from "./calendar.js";
import { diffHoldings, type HoldingChange } from "./diff.js";
import { type Gap, holdingsAt, type ViewKey } from "./holdings.js";
import { openLedgerReader, openLedgerWriter } from "./repository.js";

type DemoArgs = {
  readonly date: string;
  readonly prev: string;
  readonly display: Currency;
};

function dec(v: string): Decimal {
  const r = parseDecimal(v);
  if (!r.ok) throw new Error(`无效十进制数: ${v}`);
  return r.value;
}

function ccy(v: string): Currency {
  const r = parseCurrency(v);
  if (!r.ok) throw new Error(`无效币种: ${v}`);
  return r.value;
}

function inst(v: string): Instant {
  const r = parseInstant(v);
  if (!r.ok) throw new Error(`无效时间戳: ${v}`);
  return r.value;
}

function shiftCalendarDate(isoDate: string, deltaDays: number): string {
  const { year, month, day } = parseCalendarDate(isoDate, "date");
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  const y = String(shifted.getUTCFullYear()).padStart(4, "0");
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseCliArgs(argv: readonly string[]): DemoArgs {
  let date = "2026-06-17";
  let prev: string | null = null;
  let displayRaw = "USD";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--") continue;

    if (arg === "--date") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("--date 需要提供 YYYY-MM-DD 格式的日期参数");
      }
      date = next;
      i += 1;
    } else if (arg.startsWith("--date=")) {
      const val = arg.slice("--date=".length);
      if (val.length === 0) {
        throw new Error("--date= 需要提供 YYYY-MM-DD 格式的日期参数");
      }
      date = val;
    } else if (arg === "--prev") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("--prev 需要提供 YYYY-MM-DD 格式的日期参数");
      }
      prev = next;
      i += 1;
    } else if (arg.startsWith("--prev=")) {
      const val = arg.slice("--prev=".length);
      if (val.length === 0) {
        throw new Error("--prev= 需要提供 YYYY-MM-DD 格式的日期参数");
      }
      prev = val;
    } else if (arg === "--display") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("--display 需要提供币种参数（USD | HKD | CNY）");
      }
      displayRaw = next.toUpperCase();
      i += 1;
    } else if (arg.startsWith("--display=")) {
      const val = arg.slice("--display=".length);
      if (val.length === 0) {
        throw new Error("--display= 需要提供币种参数（USD | HKD | CNY）");
      }
      displayRaw = val.toUpperCase();
    } else if (arg === "--help" || arg === "-h") {
      console.log("用法: pnpm demo:p1 -- [--date YYYY-MM-DD] [--prev YYYY-MM-DD] [--display USD|HKD|CNY]");
      process.exit(0);
    } else {
      throw new Error(
        `未知参数: ${arg}（用法: pnpm demo:p1 -- [--date YYYY-MM-DD] [--prev YYYY-MM-DD] [--display USD|HKD|CNY]）`,
      );
    }
  }

  parseCalendarDate(date, "--date");
  const resolvedPrev = prev ?? shiftCalendarDate(date, -1);
  parseCalendarDate(resolvedPrev, "--prev");
  if (resolvedPrev >= date) {
    throw new Error(`--prev（${resolvedPrev}）必须早于 --date（${date}）`);
  }
  if (displayRaw !== "USD" && displayRaw !== "HKD" && displayRaw !== "CNY") {
    throw new Error(`--display 仅支持 USD | HKD | CNY，收到: ${displayRaw}`);
  }
  return { date, prev: resolvedPrev, display: ccy(displayRaw) };
}

function round2(amount: Decimal): Decimal {
  const res = roundDecimal(amount, 2, "half-even");
  if (!res.ok) return amount;
  return res.value;
}

function formatMoney(amount: Decimal | null | undefined, currency: string): string {
  if (amount == null) return "（无法估值）";
  const rounded = round2(amount);
  const num = Number(rounded);
  const formatted = Number.isFinite(num)
    ? num.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : rounded;
  return `${formatted} ${currency}`;
}

function formatSignedMoney(amount: Decimal | null | undefined, currency: string): string {
  if (amount == null) return "（无法估值）";
  const rounded = round2(amount);
  const sign = compareDecimal(rounded, dec("0")) > 0 ? "+" : "";
  return `${sign}${formatMoney(rounded, currency)}`;
}

function describeAccountStatus(status: string): string {
  switch (status) {
    case "ok":
      return "正常";
    case "partial":
      return "部分同步";
    case "carried-forward":
      return "沿用前日快照";
    case "failed-no-history":
      return "同步失败（无历史）";
    case "never-captured":
      return "从未同步";
    default:
      return status;
  }
}

function describeGap(gap: Gap, accountLabels: ReadonlyMap<number, string>, symbolByInst: ReadonlyMap<number, string>): string {
  switch (gap.kind) {
    case "source-failed": {
      const name = accountLabels.get(gap.accountId) ?? `账户#${gap.accountId}`;
      const carry = gap.carriedForwardCaptureId
        ? `，已沿用历史快照 #${gap.carriedForwardCaptureId}（绝不当作 0）`
        : "，且无历史快照可沿用";
      return `[数据源失败] ${name}：${gap.error.message || gap.error.code}${carry}`;
    }
    case "missed-slot": {
      const name = accountLabels.get(gap.accountId) ?? `账户#${gap.accountId}`;
      return `[当日定时缺席] ${name}（时段 ${gap.slot}，原因：${gap.reason}）`;
    }
    case "capture-old": {
      const name = accountLabels.get(gap.accountId) ?? `账户#${gap.accountId}`;
      return `[快照过期] ${name}：最近有效快照时间 ${gap.lastAsOf}`;
    }
    case "stale-price": {
      const sym = symbolByInst.get(gap.instrumentId) ?? `标的#${gap.instrumentId}`;
      return `[行情过期] ${sym}（${gap.market} 市场，最新报价 ${gap.lastAsOf}）`;
    }
    case "missing-price": {
      const sym = symbolByInst.get(gap.instrumentId) ?? `标的#${gap.instrumentId}`;
      return `[缺少行情] ${sym} 暂无可用市场报价`;
    }
    case "missing-fx":
      return `[缺少汇率] 币种 ${gap.currency} 暂无可用美元汇率（${gap.reason}）`;
    case "source-partial": {
      const name = accountLabels.get(gap.accountId) ?? `账户#${gap.accountId}`;
      return `[部分缺失] ${name} 的 ${gap.bucket} 分桶同步失败`;
    }
    case "source-old": {
      const name = accountLabels.get(gap.accountId) ?? `账户#${gap.accountId}`;
      return `[源数据时间偏旧] ${name} 的券商报价时间滞后，已改用市场行情估值`;
    }
    case "unbound-alias": {
      const name = accountLabels.get(gap.accountId) ?? `账户#${gap.accountId}`;
      return `[未绑定代码] ${name} 第 ${gap.lineNo} 行代码尚未绑定标准标的`;
    }
    case "never-captured": {
      const name = accountLabels.get(gap.accountId) ?? `账户#${gap.accountId}`;
      return `[尚未同步] ${name} 尚无持仓快照`;
    }
    case "price-fetch-failed": {
      const sym = symbolByInst.get(gap.instrumentId) ?? `标的#${gap.instrumentId}`;
      return `[行情拉取失败] ${sym}：${gap.error.message || gap.error.code}`;
    }
    case "suspected-corporate-action": {
      const sym = symbolByInst.get(gap.instrumentId) ?? `标的#${gap.instrumentId}`;
      return `[疑似拆股] ${sym} 价格跳变约 ${gap.suspectedRatio[0]}:${gap.suspectedRatio[1]}`;
    }
  }
}

function describeChange(
  change: HoldingChange,
  accountLabels: ReadonlyMap<number, string>,
): { readonly label: string; readonly detail: string } {
  switch (change.reason) {
    case "price":
    case "quantity":
    case "mixed": {
      const acct = accountLabels.get(change.holding.accountId) ?? `账户#${change.holding.accountId}`;
      const sym = change.holding.symbol ?? `代码#${change.holding.aliasId}`;
      const kindMap = { price: "价格/汇率波动", quantity: "数量变动", mixed: "数量+价格综合变动" } as const;
      return {
        label: `${sym}（${acct}）`,
        detail: `${kindMap[change.reason]} | 数量 ${change.beforeQty} -> ${change.afterQty} | 数量效应 ${formatSignedMoney(change.quantityEffect, "USD")}，价格效应 ${formatSignedMoney(change.priceEffect, "USD")}，汇率效应 ${formatSignedMoney(change.fxEffect, "USD")}`,
      };
    }
    case "opened": {
      const acct = accountLabels.get(change.holding.accountId) ?? `账户#${change.holding.accountId}`;
      return { label: `${change.holding.symbol ?? "未知"}（${acct}）`, detail: `新建仓，数量 ${change.afterQty}` };
    }
    case "closed": {
      const acct = accountLabels.get(change.holding.accountId) ?? `账户#${change.holding.accountId}`;
      return { label: `${change.holding.symbol ?? "未知"}（${acct}）`, detail: `已清仓，原数量 ${change.beforeQty}` };
    }
    case "tracking-started": {
      const acct = accountLabels.get(change.holding.accountId) ?? `账户#${change.holding.accountId}`;
      return { label: `${change.holding.symbol ?? "未知"}（${acct}）`, detail: `账户首次纳入统计，数量 ${change.afterQty}` };
    }
    case "display-fx":
      return {
        label: `显示币种汇率（${change.displayCurrency}）`,
        detail: `前日美元总额按汇率变化折算（${change.beforeUsdPerDisplay} -> ${change.afterUsdPerDisplay} USD/${change.displayCurrency}）`,
      };
    case "valuation-source": {
      const acct = accountLabels.get(change.holding.accountId) ?? `账户#${change.holding.accountId}`;
      return {
        label: `${change.holding.symbol ?? "未知"}（${acct}）`,
        detail: `估值口径切换（${change.fromSource} -> ${change.toSource}）`,
      };
    }
    case "source-missing": {
      const acct = accountLabels.get(change.accountId) ?? `账户#${change.accountId}`;
      return { label: acct, detail: `数据源缺失（影响 ${change.lostPositionCount} 项持仓）` };
    }
    case "priced":
      return { label: `${change.holding.symbol ?? "未知"}`, detail: "从无价恢复为可估值" };
    case "unpriced":
      return { label: `${change.holding.symbol ?? "未知"}`, detail: `暂时无法估值（${change.why}）` };
    case "currency-changed":
      return {
        label: `${change.holding.symbol ?? "未知"}`,
        detail: `计价币种变化（${change.fromCurrency} -> ${change.toCurrency}）`,
      };
    case "instrument-changed":
      return { label: `${change.afterSymbol ?? "未知"}`, detail: "标的绑定发生变化" };
    case "visibility-changed":
      return { label: `账户#${change.accountId}`, detail: `账户可见性变化（${change.direction}）` };
    case "suspected-corporate-action":
      return { label: `${change.holding.symbol ?? "未知"}`, detail: `疑似拆股（${change.ratio[0]}:${change.ratio[1]}）` };
    case "rounding-adjustment":
      return { label: "舍入尾差调整", detail: change.note };
  }
}

async function seedDemoLedger(
  dbPath: string,
  prevDate: string,
  currDate: string,
): Promise<{
  readonly accountLabels: ReadonlyMap<number, string>;
  readonly symbolByInst: ReadonlyMap<number, string>;
}> {
  const baseDate = shiftCalendarDate(prevDate, -1);
  const createdDate = shiftCalendarDate(baseDate, -14);
  const writer = await openLedgerWriter(dbPath, {
    now: () => inst(`${baseDate}T00:00:00.000Z`),
  });

  try {
    const { repo } = writer;

    // 1. 标的（美股 USD、港股 HKD、A 股 CNY、加密 CRYPTO、多币种现金）
    const instUsd = repo.insertInstrument({
      class: "cash",
      symbol: "USD",
      market: "OTHER",
      currency: ccy("USD"),
      name: "美元现金",
    });
    const instHkd = repo.insertInstrument({
      class: "cash",
      symbol: "HKD",
      market: "OTHER",
      currency: ccy("HKD"),
      name: "港元现金",
    });
    const instCny = repo.insertInstrument({
      class: "cash",
      symbol: "CNY",
      market: "OTHER",
      currency: ccy("CNY"),
      name: "人民币现金",
    });
    const instAapl = repo.insertInstrument({
      class: "equity",
      symbol: "AAPL",
      venue: "NASDAQ",
      market: "US",
      currency: ccy("USD"),
      name: "示例科技 A（演示 2:1 拆股）",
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

    // 2. 账户（连接器账户 + 手动截图账户 + 缺口演示账户）
    const accGlobal = repo.insertAccount({
      source: { kind: "connector", connectorId: 101, externalKey: "demo-broker-global" },
      label: "美港综合券商（连接器）",
      institution: "示例海外券商",
      maskedNumber: "****1001",
      createdAt: inst(`${createdDate}T00:00:00.000Z`),
    });
    const accManualUs = repo.insertAccount({
      source: { kind: "manual" },
      label: "长期美股账户（手动截图）",
      institution: "示例美股托管",
      maskedNumber: "****2002",
      createdAt: inst(`${createdDate}T00:00:00.000Z`),
    });
    const accCn = repo.insertAccount({
      source: { kind: "connector", connectorId: 102, externalKey: "demo-broker-cn" },
      label: "A 股证券账户（连接器·含缺口演示）",
      institution: "示例内地券商",
      maskedNumber: "****3003",
      createdAt: inst(`${createdDate}T00:00:00.000Z`),
    });
    const accCrypto = repo.insertAccount({
      source: { kind: "connector", connectorId: 103, externalKey: "demo-exchange-crypto" },
      label: "加密资产账户（只读连接器）",
      institution: "示例交易所",
      maskedNumber: "****4004",
      createdAt: inst(`${createdDate}T00:00:00.000Z`),
    });

    // 3. 代码别名与绑定
    const bindAt = inst(`${createdDate}T01:00:00.000Z`);
    const aliasMsft = repo.insertAlias({
      scope: { kind: "connector", ref: "101" },
      rawKey: "US.MSFT",
      rawName: asUntrusted("MSFT"),
    });
    repo.insertAliasBinding({ aliasId: aliasMsft.id, recordedAt: bindAt, instrumentId: instMsft.id, by: { kind: "user" } });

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
      rawName: asUntrusted("Apple Demo"),
    });
    repo.insertAliasBinding({ aliasId: aliasManualAapl.id, recordedAt: bindAt, instrumentId: instAapl.id, by: { kind: "user" } });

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

    // 4. 拆股公司行动：AAPL 在对比当日执行 2:1 拆股（原始不复权价从 220 变为 113）
    repo.insertCorporateAction({
      instrumentId: instAapl.id,
      effectiveDate: currDate,
      recordedAt: inst(`${currDate}T06:00:00.000Z`),
      kind: "split",
      ratioNum: dec("2"),
      ratioDen: dec("1"),
      connectorId: 201,
      note: "2-for-1 demo split",
    });

    // 5. 连续 3 日市场行情与汇率（原始不复权价）
    const marketDays = [
      {
        slot: baseDate,
        asOf: inst(`${baseDate}T21:00:00.000Z`),
        aapl: "216",
        msft: "430",
        hk0700: "385",
        cn600519: "1520",
        btc: "64000",
        hkdToUsd: "0.1282",
        cnyToUsd: "0.1385",
      },
      {
        slot: prevDate,
        asOf: inst(`${prevDate}T21:00:00.000Z`),
        aapl: "220",
        msft: "438",
        hk0700: "392",
        cn600519: "1535",
        btc: "65500",
        hkdToUsd: "0.1280",
        cnyToUsd: "0.1382",
      },
      {
        slot: currDate,
        asOf: inst(`${currDate}T21:00:00.000Z`),
        aapl: "113", // 2:1 拆股后不复权价（相当于拆股前 226，上涨约 2.73%）
        msft: "445",
        hk0700: "404",
        cn600519: "1550",
        btc: "67200",
        hkdToUsd: "0.1285",
        cnyToUsd: "0.1390",
      },
    ] as const;

    // 手动截图账户仅在基准日录入 100 股 AAPL；到拆股日自动按拆股调整为 200 股
    repo.insertCapture({
      accountId: accManualUs.id,
      asOf: inst(`${baseDate}T20:30:00.000Z`),
      recordedAt: inst(`${baseDate}T20:35:00.000Z`),
      origin: { kind: "import", draftId: `demo-draft-manual-us-${baseDate}` },
      outcome: {
        status: "ok",
        lines: [{ aliasId: aliasManualAapl.id, bucket: "main", qty: dec("100") }],
      },
    });

    for (const day of marketDays) {
      // 行情与汇率
      repo.insertPricePoint({
        instrumentId: instAapl.id,
        asOf: day.asOf,
        connectorId: 201,
        recordedAt: day.asOf,
        price: { amount: dec(day.aapl), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: instMsft.id,
        asOf: day.asOf,
        connectorId: 201,
        recordedAt: day.asOf,
        price: { amount: dec(day.msft), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: inst0700.id,
        asOf: day.asOf,
        connectorId: 201,
        recordedAt: day.asOf,
        price: { amount: dec(day.hk0700), currency: ccy("HKD") },
      });
      repo.insertPricePoint({
        instrumentId: inst600519.id,
        asOf: day.asOf,
        connectorId: 201,
        recordedAt: day.asOf,
        price: { amount: dec(day.cn600519), currency: ccy("CNY") },
      });
      repo.insertPricePoint({
        instrumentId: instBtc.id,
        asOf: day.asOf,
        connectorId: 202,
        recordedAt: day.asOf,
        price: { amount: dec(day.btc), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: instHkd.id,
        asOf: day.asOf,
        connectorId: 201,
        recordedAt: day.asOf,
        price: { amount: dec(day.hkdToUsd), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: instCny.id,
        asOf: day.asOf,
        connectorId: 201,
        recordedAt: day.asOf,
        price: { amount: dec(day.cnyToUsd), currency: ccy("USD") },
      });

      const run = repo.insertRun({
        scheduleId: "daily-close",
        slot: day.slot,
        attempt: 1,
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: day.asOf,
        endedAt: day.asOf,
      });

      // 美港综合券商：当日增持 5 股 MSFT，并动用部分 USD 现金
      const msftQty = day.slot === currDate ? "45" : "40";
      const usdCashQty = day.slot === currDate ? "7800" : "10000";
      repo.insertCapture({
        accountId: accGlobal.id,
        asOf: day.asOf,
        recordedAt: day.asOf,
        slot: day.slot,
        sourceAsOf: day.asOf,
        origin: { kind: "run", runId: run.id },
        outcome: {
          status: "ok",
          lines: [
            { aliasId: aliasMsft.id, bucket: "stock", qty: dec(msftQty) },
            { aliasId: alias0700.id, bucket: "stock", qty: dec("300") },
            { aliasId: aliasUsd.id, bucket: "cash", qty: dec(usdCashQty) },
          ],
        },
      });

      // A 股券商：当日模拟接口超时失败，验证「失败不当 0，沿用前日持仓并明确报缺口」
      if (day.slot === currDate) {
        repo.insertCapture({
          accountId: accCn.id,
          asOf: day.asOf,
          recordedAt: day.asOf,
          slot: day.slot,
          origin: { kind: "run", runId: run.id },
          outcome: {
            status: "failed",
            error: { code: "BROKER_TIMEOUT", message: "连接券商接口超时，保留上一交易日持仓" },
          },
        });
      } else {
        repo.insertCapture({
          accountId: accCn.id,
          asOf: day.asOf,
          recordedAt: day.asOf,
          slot: day.slot,
          sourceAsOf: day.asOf,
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

      // 加密账户：每日稳定持有 0.5 BTC
      repo.insertCapture({
        accountId: accCrypto.id,
        asOf: day.asOf,
        recordedAt: day.asOf,
        slot: day.slot,
        sourceAsOf: day.asOf,
        origin: { kind: "run", runId: run.id },
        outcome: {
          status: "ok",
          lines: [{ aliasId: aliasBtc.id, bucket: "spot", qty: dec("0.5") }],
        },
      });
    }

    const accountLabels = new Map<number, string>([
      [accGlobal.id, accGlobal.label],
      [accManualUs.id, accManualUs.label],
      [accCn.id, accCn.label],
      [accCrypto.id, accCrypto.label],
    ]);
    const symbolByInst = new Map<number, string>([
      [instUsd.id, instUsd.symbol],
      [instHkd.id, instHkd.symbol],
      [instCny.id, instCny.symbol],
      [instAapl.id, instAapl.symbol],
      [instMsft.id, instMsft.symbol],
      [inst0700.id, inst0700.symbol],
      [inst600519.id, inst600519.symbol],
      [instBtc.id, instBtc.symbol],
    ]);

    return { accountLabels, symbolByInst };
  } finally {
    writer.close();
  }
}

export async function runP1Demo(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const args = parseCliArgs(argv);
  const workDir = mkdtempSync(join(tmpdir(), "chaosland-p1-demo-"));
  const dbPath = join(workDir, "demo-ledger.db");

  try {
    const { accountLabels, symbolByInst } = await seedDemoLedger(dbPath, args.prev, args.date);
    const reader = openLedgerReader(dbPath);
    try {
      const policy = {
        staleRule: "market-calendar" as const,
        manualMaxAgeDays: 14,
        captureMaxAgeHours: 36,
        hidden: [] as number[],
        display: args.display,
        dayTz: "UTC",
      };

      const prevKey: ViewKey = {
        cutoff: inst(`${args.prev}T23:59:59.000Z`),
        knownAt: null,
        mode: "day",
        slot: args.prev,
        policy,
      };
      const currKey: ViewKey = {
        cutoff: inst(`${args.date}T23:59:59.000Z`),
        knownAt: null,
        mode: "day",
        slot: args.date,
        policy,
      };

      const prevView = holdingsAt(reader, prevKey);
      const currView = holdingsAt(reader, currKey);
      const diff = diffHoldings(prevView, currView, { displayScale: 2 });

      console.log("========================================================================");
      console.log(`chaosland P1 账本核心演示 | 对比日期：${args.prev} -> ${args.date} | 显示币种：${args.display}`);
      console.log("========================================================================\n");

      console.log("一、合并持仓汇总与逐账户状态");
      console.log(
        `  总市值（基准 USD）：${formatMoney(currView.total.usd, "USD")}` +
          (args.display !== "USD"
            ? ` | 总市值（显示 ${args.display}）：${formatMoney(currView.total.display?.amount, args.display)}`
            : "") +
          ` | 完整度：${currView.incomplete ? "含缺口（已标注，不将失败记为 0）" : "完整"}`,
      );
      console.log("\n  逐账户状态：");
      for (const acct of currView.accounts) {
        const displayPart = args.display !== "USD" ? ` | ${formatMoney(acct.display?.amount, args.display)}` : "";
        console.log(
          `    - ${acct.label}：状态=${describeAccountStatus(acct.status)} | 持仓数=${acct.positionCount} | ${formatMoney(acct.usd, "USD")}${displayPart}`,
        );
      }

      console.log("\n  合并持仓明细：");
      for (const h of currView.holdings) {
        const splitTag =
          h.corporateActionAdjustments.length > 0
            ? ` [${h.corporateActionAdjustments.map((a) => `${a.label} ${a.ratioNum}:${a.ratioDen}`).join(", ")}，原数 ${h.rawQty} -> 调后 ${h.qty}]`
            : "";
        const displayPart = args.display !== "USD" ? ` | ${formatMoney(h.display?.amount, args.display)}` : "";
        console.log(
          `    - ${h.symbol ?? "未绑定"}（${h.market ?? "OTHER"} / ${h.currency ?? "-"}）：数量=${h.qty}${splitTag} | ${formatMoney(h.usd, "USD")}${displayPart}`,
        );
      }

      console.log("\n二、缺口说明");
      if (currView.gaps.length === 0) {
        console.log("  无缺口，全部账户与行情均已就绪。");
      } else {
        for (const gap of currView.gaps) {
          console.log(`  - ${describeGap(gap, accountLabels, symbolByInst)}`);
        }
      }

      console.log("\n三、每日变化逐项分解（含 §8-F 显示层最大余数法舍入）");
      console.log(
        `  基准 USD 变化：${formatMoney(diff.total.beforeUsd, "USD")} -> ${formatMoney(diff.total.afterUsd, "USD")}（净变化 ${formatSignedMoney(diff.total.usdDelta, "USD")}）`,
      );
      if (args.display !== "USD") {
        console.log(
          `  显示 ${args.display} 变化：${formatMoney(diff.total.beforeDisplay?.amount, args.display)} -> ${formatMoney(diff.total.afterDisplay?.amount, args.display)}（净变化 ${formatSignedMoney(diff.total.displayDelta?.amount, args.display)}）`,
        );
      }

      for (let i = 0; i < diff.changes.length; i += 1) {
        const change = diff.changes[i];
        if (!change) continue;
        const { label, detail } = describeChange(change, accountLabels);
        const roundedUsd = diff.rounded.usd.rows[i];
        const roundedDisp = diff.rounded.display?.rows[i];
        const dispText =
          args.display !== "USD" && roundedDisp ? ` | 显示层舍入 ${formatSignedMoney(roundedDisp.amount, args.display)}` : "";
        console.log(`  ${String(i + 1).padStart(2, " ")}. ${label}：USD 舍入 ${formatSignedMoney(roundedUsd, "USD")}${dispText}`);
        console.log(`      ${detail}`);
      }

      // 四、自动核验三大核心不变量
      const sumUsdEffects = sumDecimals(diff.changes.map((c) => c.usdEffect));
      const directUsdDelta = subDecimal(diff.total.afterUsd, diff.total.beforeUsd);
      const usdConserved =
        compareDecimal(sumUsdEffects, diff.total.usdDelta) === 0 && compareDecimal(directUsdDelta, diff.total.usdDelta) === 0;

      let displayConserved = true;
      if (diff.total.displayDelta !== null && diff.total.beforeDisplay !== null && diff.total.afterDisplay !== null) {
        const displayEffects = diff.changes.map((c) => c.displayEffect?.amount ?? dec("0"));
        const sumDisplayEffects = sumDecimals(displayEffects);
        const directDisplayDelta = subDecimal(diff.total.afterDisplay.amount, diff.total.beforeDisplay.amount);
        // §8-E: exact conservation when rational exact, or within 1e-20 tolerance for repeating FX decimals
        const diffA = subDecimal(sumDisplayEffects, diff.total.displayDelta.amount);
        const diffB = subDecimal(directDisplayDelta, diff.total.displayDelta.amount);
        const zero = dec("0");
        const tol = dec("0.00000000000000000001");
        const absA = compareDecimal(diffA, zero) < 0 ? subDecimal(zero, diffA) : diffA;
        const absB = compareDecimal(diffB, zero) < 0 ? subDecimal(zero, diffB) : diffB;
        displayConserved = compareDecimal(absA, tol) <= 0 && compareDecimal(absB, tol) <= 0;
      }

      const sumRoundedUsd = diff.rounded.usd.rows.reduce((acc, v) => addDecimal(acc, v), dec("0"));
      const usdRoundingConserved = compareDecimal(sumRoundedUsd, diff.rounded.usd.totalDelta) === 0;

      let displayRoundingConserved = true;
      if (diff.rounded.display !== null) {
        const sumRoundedDisp = diff.rounded.display.rows.reduce((acc, m) => addDecimal(acc, m.amount), dec("0"));
        displayRoundingConserved = compareDecimal(sumRoundedDisp, diff.rounded.display.totalDelta.amount) === 0;
      }

      console.log("\n四、自动不变量校验结论");
      console.log(`  1. USD 总额变化守恒：${usdConserved ? "PASS（逐项精确相等）" : "FAIL"}`);
      console.log(
        `  2. §8-E 显示币种变化守恒（${args.display}）：${displayConserved ? "PASS（含 display-fx 精确守恒）" : "FAIL"}`,
      );
      console.log(
        `  3. §8-F 显示层最大余数法舍入守恒：${usdRoundingConserved && displayRoundingConserved ? "PASS（分位零尾差）" : "FAIL"}`,
      );

      if (!usdConserved || !displayConserved || !usdRoundingConserved || !displayRoundingConserved) {
        throw new Error("不变量核验未通过！");
      }
    } finally {
      reader.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

const isDirectEntry = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectEntry) {
  runP1Demo().catch((error: unknown) => {
    console.error("P1 演示运行失败：", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
