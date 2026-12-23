import type { Instant } from "@chaosland/kernel";
import {
  type B2PageTranscription,
  type Cell,
  lookupSymbolCandidates,
  type OtherColumn,
  type PositionField,
  parseScreenNumber,
  recognizeCurrency,
  type ScreenMarket,
  sha256Hex,
  type TranscribedPosition,
} from "@chaosland/screenshot";

// Deterministic reader for holdings the user typed or pasted into the chat: plain sentences, lists and pasted tables.
// It only copies what is written. A figure whose meaning is not clear is kept as "待确认" (which blocks the row until
// the user types it in), a missing figure stays missing, and text without any holding gives no rows at all.

export const TEXT_RULES_MODEL = "文字录入";
export const TEXT_RULES_VERSION = "text-rules-1";
/** Label of the extra column that keeps a code written next to a name. */
export const CODE_COLUMN_LABEL = "代码";
const MAX_ROWS = 200;

export type FreeformHoldings = {
  /** The account the text names, only ever a suggestion for the user. */
  readonly accountHint: string | null;
  /** Every different account named in the text (more than one means the text cannot go into one draft). */
  readonly accountHints: readonly string[];
  /** Amounts written without saying what they are, booked as market value (told to the user). */
  readonly assumedMarketValues: number;
  /** Lines or parts with figures that were not read as a holding (told to the user, never dropped silently). */
  readonly unreadParts: number;
  readonly transcription: B2PageTranscription;
};

const cell = (raw: string | null, legible = true): Cell => ({ raw, parsed: null, decimals: null, source: "screen", legible });

export function codeColumn(code: string): OtherColumn {
  return { label: CODE_COLUMN_LABEL, cell: cell(code) };
}

// ---------------------------------------------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------------------------------------------

const DIGITS = String.raw`(?<![\d.])(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?!,?\d)(?!\.\d)`;
const NUM = String.raw`${DIGITS}\s*(?:万亿|亿|万)?`;
const CUR_BEFORE = String.raw`(?:US\$|HK\$|CN¥|USDT|USDC|USD|HKD|CNY|RMB|\$|¥)`;
const CUR_AFTER = "(?:USDT|USDC|USD|HKD|CNY|RMB|美元|美金|港元|港币|人民币|日元|欧元|英镑|元|块钱|块)(?![A-Z])";
const AMOUNT = String.raw`(?:${CUR_BEFORE}\s*)?${NUM}(?:\s*${CUR_AFTER})?`;
const LINK = " ?(?:(?:大概|大约|约|[:=]|是|为|在|有) ?){0,3}";
const QTY_UNIT = String.raw`(?:股|份|枚|个|SHARES?\b|SHS\b|UNITS?\b)`;
const VAGUE_QTY = String.raw`(?:${DIGITS}\s*(?:万|千|百)?\s*(?:多|来|几)\s*|${DIGITS}\s*(?:千|百)\s*|几?[一二两三四五六七八九十百千万半几]+多?\s*)股|${NUM}\s*手(?!\S*机)`;

const PRICE_WORD = "(?:当前价|最新价|现在价|现价|市价|股价|单价|价格|每股|@|PRICE|\\bAT\\b)";
const VALUE_WORD = "(?:持仓市值|最新市值|总市值|市值|总价值|价值|总值|MARKET VALUE|VALUE)";
const COST_WORD = "(?:持仓成本价|买入均价|成本均价|成本价|买入价|均价|成本|AVG COST|COST)";
const QTY_WORD = "(?:持仓数量|持股数量|持股数|数量|股数|持股|QUANTITY|QTY|SHARES)";

/** Text without 「，」-style ambiguity: full-width digits and signs become plain, sentence marks become line-safe. */
function plain(text: string): string {
  return text
    .replace(/(?<=[0-9０-９])，(?=[0-9０-９]{3}(?![0-9０-９]))/g, ",")
    .replace(/[，；;。、]/g, "\ue000")
    .normalize("NFKC")
    .replace(/[​‎‏﻿]/g, "")
    .replace(/[−‒–﹣]/g, "-")
    .replace(/ /g, " ");
}

const upper = (s: string) => s.toUpperCase();
const squeeze = (s: string) => s.replace(/[ \t]+/g, " ").trim();

type Known = { readonly market: ScreenMarket; readonly symbol: string };

/** Names and codes of the bundled table that this very text stands for (never a partial match). */
function knownInstruments(name: string): readonly Known[] {
  const s = name.trim();
  if (s.length === 0) return [];
  const byName = lookupSymbolCandidates({ name: s }).filter((c) => c.confidence >= 0.85);
  const hits = byName.length > 0 ? byName : lookupSymbolCandidates({ code: s }).filter((c) => c.matchedBy === "code");
  return hits.map((h) => ({ market: h.market, symbol: h.symbol }));
}

const TICKER = /^[A-Z]{1,5}(?:[.-][A-Z])?$/;
const SUFFIX_CODE = /^[A-Z0-9-]{1,8}\.(HK|SS|SH|SZ|US)$/;

/** Market a written code itself names, or null. */
function marketOfCode(code: string): ScreenMarket | null {
  const c = upper(code.trim());
  const suffix = SUFFIX_CODE.exec(c)?.[1];
  if (suffix === "HK") return "HK";
  if (suffix === "US") return "US";
  if (suffix) return "CN";
  if (/^\d{6}$/.test(c)) return "CN";
  if (/^\d{4,5}$/.test(c)) return "HK";
  const known = new Set(lookupSymbolCandidates({ code: c }).flatMap((k) => (k.matchedBy === "code" ? [k.market] : [])));
  if (known.size === 1) return [...known][0] ?? null;
  return TICKER.test(c) ? "US" : null;
}

const MARKET_WORDS: readonly (readonly [RegExp, ScreenMarket])[] = [
  [/港股通|港股|香港/, "HK"],
  [/美股|美国/, "US"],
  [/A\s?股|沪深|沪市|深市|上海|深圳/, "CN"],
  [/加密货币|数字货币|数字资产|加密|币圈/, "CRYPTO"],
];

/** Market from a column or a remark such as 「港股」. */
function marketWord(text: string): ScreenMarket | null {
  const t = upper(text);
  for (const [re, market] of MARKET_WORDS) if (re.test(t)) return market;
  if (/^(US|HK|CN|CRYPTO)$/.test(t.trim())) return t.trim() as ScreenMarket;
  return null;
}

type Draft = {
  name: string | null;
  code: string | null;
  market: ScreenMarket | null;
  currency: string | null;
  fields: Partial<Record<PositionField, Cell>>;
  other: OtherColumn[];
};

const newDraft = (): Draft => ({ name: null, code: null, market: null, currency: null, fields: {}, other: [] });

/** Figures keep the way they were written, minus colloquial units the number reader does not know. */
const figure = (raw: string) => squeeze(raw).replace(/\s*块钱?$/, "");

const CURRENCY_OF_MARKET: Readonly<Record<ScreenMarket, string | null>> = {
  US: "USD",
  HK: "HKD",
  CN: "CNY",
  CRYPTO: "USD",
  OTHER: null,
};

const markersOf = (d: Draft) =>
  (["price", "marketValue", "cost"] as const).flatMap((f) => {
    const raw = d.fields[f]?.raw;
    return raw ? [raw] : [];
  });

/** Settles market and currency of one row from what is written; returns null when the row has no holding figure. */
function finish(d: Draft): TranscribedPosition | null {
  const hasFigure = d.fields.qty || d.fields.price || d.fields.marketValue;
  if (!hasFigure) return null;
  const raws = markersOf(d);
  const named = new Set(raws.map((r) => recognizeCurrency(r)).filter((c) => c !== null));
  const written = d.currency ?? (named.size === 1 ? String([...named][0]) : null);

  let market = d.market ?? (d.code ? marketOfCode(d.code) : null);
  if (market === null && d.name) {
    const known = knownInstruments(d.name);
    const fitting = written
      ? known.filter((k) => CURRENCY_OF_MARKET[k.market] === (written === "USDT" ? "USD" : written))
      : known;
    const markets = new Set((fitting.length > 0 ? fitting : known).map((k) => k.market));
    if (markets.size === 1) market = [...markets][0] ?? null;
    if (fitting.length === 0 && written && market !== null) {
      // 「阿里巴巴 … 港元」: the same company is listed elsewhere in the currency that is written.
      const listed = lookupSymbolCandidates({ name: d.name }).find((c) => c.currency === written);
      if (listed) market = listed.market;
    }
    if (markets.size === 0 && TICKER.test(upper(d.name)) && /^[A-Z.-]+$/.test(d.name)) market = "US";
  }
  if (market === null) {
    if (written === "HKD") market = "HK";
    else if (written === "USD") market = "US";
    else if (written === "CNY") market = "CN";
    else market = "OTHER";
  }
  // 「元」 next to a Hong Kong or US holding can mean either currency: the user has to say which one.
  const bareYuan = written === null && market !== "CN" && raws.some((r) => /(?:元|块)$/.test(r) && recognizeCurrency(r) === null);
  const currency = written ?? (named.size > 1 || bareYuan ? null : CURRENCY_OF_MARKET[market]);
  const name = d.name ?? d.code;
  const other = d.code && d.name && d.code !== d.name ? [codeColumn(d.code), ...d.other] : d.other;
  return {
    market,
    nameShown: name,
    nameLegible: name !== null,
    currency,
    fields: { ...d.fields, ...(other.length > 0 ? { otherCols: other } : {}) },
  };
}

function numberOf(raw: string): number | null {
  const p = parseScreenNumber(figure(raw));
  return p.kind === "value" && !p.percent ? Number(p.value) : null;
}

const fits = (q: number, p: number, v: number) => v !== 0 && Math.abs(q * p - v) <= Math.abs(v) * 0.005;

/**
 * Books figures that carry no label. Three figures where the first two multiply to the third are 数量, 现价 and 市值;
 * one amount with a currency is the market value; everything else is kept as 「待确认」, never guessed.
 */
function placeBare(d: Draft, bare: readonly string[], onAssumed: () => void): void {
  let rest = [...bare];
  if (!d.fields.qty) {
    const first = rest.findIndex((r) => !new RegExp(`${CUR_BEFORE}|${CUR_AFTER}`, "i").test(r));
    if (first >= 0) {
      d.fields.qty = cell(squeeze(rest[first] ?? ""));
      rest = rest.filter((_, i) => i !== first);
    }
  }
  if (rest.length === 0) return;
  const qty = d.fields.qty?.legible && d.fields.qty.raw ? numberOf(d.fields.qty.raw) : null;
  if (rest.length >= 2 && qty !== null && !d.fields.price && !d.fields.marketValue) {
    const pairs: [number, number][] = [];
    for (let i = 0; i < rest.length; i += 1) {
      for (let j = i + 1; j < rest.length; j += 1) {
        const p = numberOf(rest[i] ?? "");
        const v = numberOf(rest[j] ?? "");
        if (p !== null && v !== null && fits(qty, p, v)) pairs.push([i, j]);
      }
    }
    const only = pairs.length === 1 ? pairs[0] : undefined;
    if (only) {
      d.fields.price = cell(figure(rest[only[0]] ?? ""));
      d.fields.marketValue = cell(figure(rest[only[1]] ?? ""));
      for (const [i, raw] of rest.entries()) if (!only.includes(i)) d.other.push({ label: "没写明的数字", cell: cell(raw) });
      return;
    }
  }
  const target = !d.fields.marketValue ? "marketValue" : !d.fields.price ? "price" : null;
  if (target === null) {
    for (const raw of rest) d.other.push({ label: "没写明的数字", cell: cell(raw) });
    return;
  }
  const single = rest.length === 1 ? (rest[0] ?? "") : null;
  if (single !== null && target === "marketValue" && new RegExp(`${CUR_BEFORE}|${CUR_AFTER}`, "i").test(single)) {
    d.fields.marketValue = cell(figure(single));
    onAssumed();
    return;
  }
  if (single !== null && target === "marketValue" && d.fields.price?.raw && qty !== null) {
    const p = numberOf(d.fields.price.raw);
    const v = numberOf(single);
    if (p !== null && v !== null && fits(qty, p, v)) {
      d.fields.marketValue = cell(figure(single));
      return;
    }
  }
  d.fields[target] = cell(squeeze(rest.join(" / ")).slice(0, 40), false);
}

// ---------------------------------------------------------------------------------------------------------------
// Account words
// ---------------------------------------------------------------------------------------------------------------

const BROKERS =
  "富途牛牛|富途|老虎证券|老虎|盈透证券|盈透|长桥证券|长桥|雪盈证券|雪盈|微牛|嘉信理财|嘉信|第一证券|罗宾汉|东方财富|同花顺|涨乐财富通|币安|欧易|蚂蚁财富|天天基金|支付宝|雪球";
const ACCOUNT_VERB =
  /^(?:请|麻烦)?(?:你)?(?:帮我|给我|替我|帮忙)?(?:把|将)?(?:再|继续)?(?:录入|导入|上传|更新|添加|登记|记录|补充|追加|新增|录|记|加)?(?:一下|下|上)?(?:[一两几]?[条个行笔])?(?:这是|以下是|下面是)?(?:我)?(?:的)?(?:在)?/;
const ACCOUNT_TAIL =
  /(?:的)?(?:账户|账号|帐户|帐号)?(?:里面|里|中|上)?(?:的)?(?:最新|当前|目前|现在|全部|所有)?(?:的)?(?:持仓|仓位|股票|资产)?(?:如下|明细|清单|列表|情况|有|是|数据|表)*$/;
const NOT_ACCOUNT =
  /^(?:我|我们|今天|昨天|现在|目前|当前|以下|下面|手动|新|这个|那个|全部|所有|合计|总计|持仓|股票|名称|代码|备注|注|说明|港股|美股|A股|基金)?$/;
const FIELD_LABEL_END = new RegExp(
  `(?:${PRICE_WORD}|${VALUE_WORD}|${COST_WORD}|${QTY_WORD}|名称|代码|币种|市场|盈亏|备注)\\s*$`,
  "i",
);

/** 「帮我录富途持仓」 → 「富途」; null when the words do not name an account. */
function accountName(lead: string): string | null {
  const s = squeeze(lead.replace(/\ue000/g, " "));
  const core = s.replace(ACCOUNT_VERB, "").replace(ACCOUNT_TAIL, "").trim();
  if (core.length < 2 || core.length > 20 || NOT_ACCOUNT.test(core)) return null;
  if (knownInstruments(core).length > 0) return null;
  return core;
}

const HAS_QTY = new RegExp(`${NUM}\\s*${QTY_UNIT}|${VAGUE_QTY}`, "i");
const LEADS_WITH_FIGURE = new RegExp(`^\\s*(?:${CUR_BEFORE}\\s*)?\\d`, "i");
const INLINE_ACCOUNT = new RegExp(
  `^(?:我)?(?:现在|目前)?(?:在|的)?(${BROKERS}|[\\u4e00-\\u9fa5]{2,8}证券)(?:账户|账号)?(?:里面|里|中|上)?(?:的)?(?:还)?(?:一共|总共)?(?:持有|持仓|买了|有)(?:的是|是)?\\s*`,
);

type Split = { readonly account: string | null; readonly rest: string };

/** Splits an account lead (「平安证券：…」, 「我在富途有…」) from the holdings behind it. */
function splitAccount(line: string): Split {
  const colon = line.indexOf(":");
  if (colon > 0 && colon <= 30) {
    const lead = line.slice(0, colon);
    const rest = line.slice(colon + 1);
    if (!HAS_QTY.test(lead) && !FIELD_LABEL_END.test(lead) && !LEADS_WITH_FIGURE.test(rest) && !lead.includes("\ue000")) {
      if (knownInstruments(lead).length === 0) return { account: accountName(lead), rest };
      // 「招行：招商银行 100 股」 names an account; 「腾讯：现价 400，300 股」 names the holding.
      if (readPart(parts(rest)[0] ?? "").draft.name !== null) return { account: squeeze(lead), rest };
      return { account: null, rest: `${lead} ${rest}` };
    }
  }
  const inline = INLINE_ACCOUNT.exec(line);
  if (inline?.[1]) return { account: inline[1], rest: line.slice(inline[0].length) };
  const bare = /\d/.test(line) ? null : new RegExp(`${BROKERS}|证券|账户|账号`).exec(line);
  if (bare && line.length <= 30) return { account: accountName(line), rest: "" };
  return { account: null, rest: line };
}

// ---------------------------------------------------------------------------------------------------------------
// Pasted tables
// ---------------------------------------------------------------------------------------------------------------

type Column = PositionField | "name" | "code" | "market" | "currency" | "other";

const HEADERS: readonly (readonly [RegExp, Column])[] = [
  [/^(?:证券|股票|基金|产品|标的|资产)?(?:名称|简称)$|^(?:标的|股票|证券|品种|NAME|SECURITY|DESCRIPTION|股票名)$/, "name"],
  [/^(?:证券|股票|基金|标的)?代码$|^(?:SYMBOL|TICKER|CODE)$/, "code"],
  [
    /^(?:持仓|持股|证券|股份|当前|总)?(?:数量|股数|余额|份额)$|^(?:持仓|持股|股数|QUANTITY|QTY|SHARES|UNITS|POSITION|股份余额|证券余额)$/,
    "qty",
  ],
  [/^(?:可用|可卖)(?:数量|股数|余额|股份)?$|^AVAILABLE$/, "available"],
  [
    /^(?:持仓|买入|摊薄|参考)?成本(?:价|均价)$|^(?:均价|买入价|买入均价|成本|AVG COST|AVERAGE COST|COST PRICE|AVG PRICE)$/,
    "cost",
  ],
  [/^(?:现价|最新价|最新价格|当前价|当前价格|市价|价格|收盘价|单价|PRICE|LAST|LAST PRICE|MARKET PRICE)$/, "price"],
  [/^(?:持仓|最新|参考|证券|股票|当前|总)?市值$|^(?:MARKET VALUE|VALUE|MKT VALUE)$/, "marketValue"],
  [/^币种$|^货币$|^CURRENCY$|^CCY$/, "currency"],
  [/^(?:交易)?市场$|^MARKET$|^EXCHANGE$/, "market"],
];

type Header = { readonly column: Column; readonly label: string; readonly currency: string | null };

function headerOf(text: string): Header | null {
  const label = squeeze(text);
  const note = /\(([^)]*)\)/.exec(label)?.[1] ?? "";
  const key = upper(
    label
      .replace(/\([^)]*\)/g, "")
      .replace(/\s+/g, /[a-z]/i.test(label) ? " " : "")
      .trim(),
  );
  for (const [re, column] of HEADERS) {
    if (re.test(key)) return { column, label, currency: note ? (recognizeCurrency(note) as string | null) : null };
  }
  return null;
}

type Separator = "tab" | "pipe" | "comma" | "spaces";

function cellsOf(line: string, sep: Separator): string[] {
  if (sep === "tab") return line.split("\t").map(squeeze);
  if (sep === "pipe") {
    return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(squeeze);
  }
  if (sep === "spaces")
    return line
      .trim()
      .split(/\s{2,}|\t/)
      .map(squeeze);
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (const ch of line) {
    if (ch === '"') quoted = !quoted;
    else if ((ch === "," || ch === "\ue000") && !quoted) {
      out.push(squeeze(current));
      current = "";
    } else current += ch;
  }
  out.push(squeeze(current));
  return out;
}

const SEPARATORS: readonly Separator[] = ["tab", "pipe", "comma", "spaces"];
const TOTAL_ROW = /^(?:合计|总计|小计|汇总|总市值|总资产|TOTAL)/i;
const RULE_ROW = /^[\s|:+=-]+$/;

/** A header line needs a name or code column, a quantity and one more known column. */
function tableHeader(line: string): { readonly sep: Separator; readonly headers: readonly (Header | null)[] } | null {
  for (const sep of [...SEPARATORS, "single" as const]) {
    const cells = sep === "single" ? line.trim().split(/\s+/) : cellsOf(line, sep);
    if (cells.length < 2) continue;
    const headers = cells.map(headerOf);
    const has = (c: Column) => headers.some((h) => h?.column === c);
    if ((has("name") || has("code")) && (has("qty") || has("marketValue") || has("price"))) {
      return { sep: sep === "single" ? "spaces" : sep, headers };
    }
  }
  return null;
}

const stripUnit = (raw: string) => raw.replace(new RegExp(`(?<=[\\d万亿])\\s*${QTY_UNIT}$`, "i"), "").trim();

function tableRow(cells: readonly string[], headers: readonly (Header | null)[]): TranscribedPosition | null {
  const d = newDraft();
  let headerCurrency: string | null = null;
  for (const [i, value] of cells.entries()) {
    if (value.length === 0) continue;
    const h = headers[i];
    if (!h || h.column === "other") {
      d.other.push({ label: h?.label ?? "其他", cell: cell(value) });
    } else if (h.column === "name") d.name = value.slice(0, 60);
    else if (h.column === "code") d.code = value.slice(0, 20);
    else if (h.column === "market") d.market = marketWord(value);
    else if (h.column === "currency") d.currency = (recognizeCurrency(value) as string | null) ?? value;
    else {
      // Anything that is not plainly a number keeps its text and is reported by the draft checks.
      d.fields[h.column] = cell((h.column === "qty" || h.column === "available" ? stripUnit(value) : figure(value)).slice(0, 40));
      headerCurrency ??= h.currency;
    }
  }
  d.currency ??= headerCurrency;
  if (d.name === null && d.code === null) return null;
  if (TOTAL_ROW.test(d.name ?? d.code ?? "")) return null;
  return finish(d);
}

const BARE_CELL = new RegExp(`^[+-]?${AMOUNT}$`, "i");
const QTY_CELL = new RegExp(`^(${NUM})\\s*${QTY_UNIT}$`, "i");

/** A row of a pasted table without header: a name first, then only figures. Returns undefined when it is not one. */
function headlessRow(line: string, onAssumed: () => void): TranscribedPosition | null | undefined {
  for (const sep of SEPARATORS) {
    const cells = cellsOf(line, sep).filter((c) => c.length > 0);
    if (cells.length < 3) continue;
    const d = newDraft();
    const bare: string[] = [];
    let ok = true;
    for (const [i, value] of cells.entries()) {
      const qty = QTY_CELL.exec(value);
      if (i === 0) {
        if (BARE_CELL.test(value) && !isCode(value)) ok = false;
        else if (new RegExp(`${NUM}`).test(value) && HAS_QTY.test(value)) ok = false;
        else if (isCode(value)) d.code = value;
        else d.name = value;
      } else if (i === 1 && d.code && !BARE_CELL.test(value) && !qty) d.name = value;
      else if (i === 1 && !d.code && (isCode(value) || TICKER.test(value)) && cells.length > 2) d.code = value;
      else if (qty?.[1] && !d.fields.qty) d.fields.qty = cell(qty[1].trim());
      else if (BARE_CELL.test(value)) bare.push(value);
      else if (/^[+-]?[\d.,]+\s*%$/.test(value)) d.other.push({ label: "比例", cell: cell(value) });
      else if (recognizeCurrency(value) !== null && !/\d/.test(value)) d.currency = String(recognizeCurrency(value));
      else if (marketWord(value) !== null && !/\d/.test(value)) d.market = marketWord(value);
      else if (/^[-—]+$/.test(value)) continue;
      else ok = false;
      if (!ok) break;
    }
    if (!ok || (d.fields.qty === undefined && bare.length === 0)) continue;
    if (TOTAL_ROW.test(d.name ?? "")) return null;
    placeBare(d, bare, onAssumed);
    return finish(d);
  }
  return undefined;
}

/** A listed code written in digits, or with its exchange. Plain figures are never taken for a code. */
function isCode(token: string): boolean {
  const t = upper(token.trim());
  if (SUFFIX_CODE.test(t)) return true;
  if (/^0\d{3,5}$/.test(t)) return true;
  return /^\d{6}$/.test(t) && lookupSymbolCandidates({ code: t }).some((c) => c.matchedBy === "code");
}

// ---------------------------------------------------------------------------------------------------------------
// Sentences and lists
// ---------------------------------------------------------------------------------------------------------------

const BULLET = /^\s*(?:[-*•·▪◦]\s*|\(\d{1,2}\)\s*|\d{1,2}[.)]\s+(?=\S)|\d{1,2}[.)\ue000](?=[^\d\s]))/;
/** Trades and denials are not holdings. */
const NOT_HELD = /卖出|卖掉|卖光|减仓|清仓|加仓|做空|没有|不再持有|已经没/;
const JOINERS = new RegExp(
  `(?<=${QTY_UNIT}|元|币|美金|[A-Z]|\\d|万|亿)\\s*(?:和|以及|还有|另外|外加|跟|\\bAND\\b)\\s*(?=[^\\s])`,
  "i",
);

/** Cuts a line into parts at sentence marks and at commas that are not thousands separators. */
function parts(line: string): string[] {
  return line
    .split(/\ue000|,(?!\d{3}(?!\d))|(?<!\d),|\s[/|]\s/)
    .flatMap((p) => p.split(new RegExp(JOINERS.source, "gi")))
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

const LEAD_WORDS =
  /^(?:(?:I\s+(?:HAVE|OWN|HOLD)|MY|OF|SHARES)\s+|的\s*|(?:请|麻烦|帮我|给我|替我|帮忙|录入|录一下|录|导入|上传|添加|登记|记录|记一下|再加一条|加一条|再加|追加|补充|新增|另外|还有|以及|其中|分别是|包括|持仓|持有|买入|买了|约|大约|大概|一共|总共)\s*|(?:我|咱|现在|目前|手里|手上|手头|还|也|一共|总共)+(?:持有|买了|拿着|有)(?:着|了)?\s*|(?:我|和|跟|有|是|在|共|:)\s+|[:=\-–—·*•()[\]"'“”《》]\s*)/i;
const TAIL_WORDS =
  /(?:\s*(?:左右|股票|这只|一共|总共|总计|合计|目前|现在|大约|大概|约|了|的|吧|哦|谢谢)|\s+(?:是|有|为|在|和|共|价)|[:=\-–—·*•()[\]"'“”《》@/\s])$/;

/** What is left of a part once every figure is taken out: the name, without filler words around it. */
function cleanName(raw: string): string {
  let s = squeeze(raw);
  for (let i = 0; i < 12; i += 1) {
    if (s.length === 0 || knownInstruments(s).length > 0) return s;
    const next = squeeze(s.replace(LEAD_WORDS, "").replace(TAIL_WORDS, ""));
    if (next === s) break;
    s = next;
  }
  return s;
}

type Part = {
  readonly draft: Draft;
  readonly bare: readonly string[];
  readonly strong: boolean;
  readonly text: string;
  readonly skippedLong: boolean;
};

/** Reads one part: labelled figures first, then the quantity, then whatever figures are left. */
function readPart(source: string): Part {
  const d = newDraft();
  const normalized = squeeze(source);
  if (normalized.length > 240) return { draft: d, bare: [], strong: false, text: source, skippedLong: true };
  let s = ` ${normalized} `;
  const bare: string[] = [];
  let strong = false;
  const take = (re: RegExp, use: (m: RegExpExecArray) => void) => {
    const m = re.exec(s);
    if (!m) return;
    use(m);
    s = `${s.slice(0, m.index)}  ${s.slice(m.index + m[0].length)}`;
  };
  const labelled = (word: string, field: PositionField) =>
    take(new RegExp(`${word}${LINK}((?:(?<=^|[\\s:：=一-龥])-)?${AMOUNT})`, "i"), (m) => {
      const raw = figure(m[1] ?? "").slice(0, 40);
      d.fields[field] = cell(raw, !raw.startsWith("-"));
      strong = true;
    });
  // Changes and shares of the portfolio are kept as they are, never used as a price or a value.
  take(
    new RegExp(`(?:总成本|成本金额|投入|本金|浮动盈亏|持仓盈亏|盈亏|浮盈|浮亏|盈利|亏损|赚了|亏了)${LINK}[+-]?${AMOUNT}`, "i"),
    (m) => d.other.push({ label: "其他说明", cell: cell(squeeze(m[0]).slice(0, 40)) }),
  );
  for (let i = 0; i < 3; i += 1) {
    take(/(?:占比|仓位|涨幅|跌幅|涨了?|跌了?|盈亏比例|比例)?\s*[+-]?\d[\d.,]*\s*%/, (m) =>
      d.other.push({ label: "比例", cell: cell(squeeze(m[0]).slice(0, 40)) }),
    );
  }
  labelled(COST_WORD, "cost");
  labelled(VALUE_WORD, "marketValue");
  take(new RegExp(`(${AMOUNT})\\s*(?:/|每|一)\\s*(?:股|份|枚)`, "i"), (m) => {
    d.fields.price = cell(figure(m[1] ?? "").slice(0, 40));
    strong = true;
  });
  if (!d.fields.price) labelled(PRICE_WORD, "price");
  take(new RegExp(`((?:(?<=^|[\\s:：=一-龥])-)?${NUM})\\s*(股|份|枚|个|SHARES?\\b|SHS\\b|UNITS?\\b)`, "i"), (m) => {
    const raw = squeeze(m[1] ?? "").slice(0, 40);
    d.fields.qty = cell(raw, !raw.startsWith("-"));
    strong ||= !/^[个份枚]$/.test(m[2] ?? "");
  });
  if (!d.fields.qty) {
    take(new RegExp(`${QTY_WORD}${LINK}((?:(?<=^|[\\s:：=一-龥])-)?${NUM})`, "i"), (m) => {
      const raw = squeeze(m[1] ?? "").slice(0, 40);
      d.fields.qty = cell(raw, !raw.startsWith("-"));
      strong = true;
    });
  }
  if (!d.fields.qty) {
    take(new RegExp(VAGUE_QTY, "i"), (m) => {
      d.fields.qty = cell(squeeze(m[0]).slice(0, 40), false);
      strong = true;
    });
  }
  // A second quantity in the same part would silently lose one of them.
  if (d.fields.qty && HAS_QTY.test(s)) {
    take(HAS_QTY, (m) => {
      d.fields.qty = cell(`${d.fields.qty?.raw ?? ""} / ${squeeze(m[0])}`.slice(0, 40), false);
    });
  }
  // Amounts with a currency, then figures standing on their own between spaces.
  const priced = new RegExp(`${CUR_BEFORE}\\s*${NUM}(?:\\s*${CUR_AFTER})?|${NUM}\\s*${CUR_AFTER}`, "i");
  for (let i = 0; i < 6 && priced.test(s); i += 1) {
    take(priced, (m) => {
      bare.push(squeeze(m[0]));
    });
  }
  const words: string[] = [];
  for (const token of s.split(/\s+/)) {
    if (token.length === 0) continue;
    if (d.code === null && isCode(token.replace(/^\(|\)$/g, ""))) d.code = token.replace(/^\(|\)$/g, "");
    else if (new RegExp(`^${NUM}$`).test(token)) {
      const hkCode = d.code === null && d.fields.qty && /^\d{4,5}$/.test(token) && lookupSymbolCandidates({ code: token })[0];
      if (hkCode && hkCode.matchedBy === "code") d.code = token;
      else bare.push(token);
    } else words.push(token);
  }
  let text = words.join(" ");
  const codeInside = /\(([A-Z0-9.]{1,10})\)/i.exec(text);
  if (codeInside?.[1] && d.code === null && marketOfCode(codeInside[1]) !== null) {
    d.code = codeInside[1];
    text = text.replace(codeInside[0], " ");
  }
  const market = /(?:^|[\s(])(港股通|港股|美股|A股)(?=$|[\s):])|^(港股|美股|A股)的?/.exec(text);
  if (market) {
    d.market = marketWord(market[0]);
    text = text.replace(market[0], " ");
  }
  const name = cleanName(text);
  if (name.length > 0) {
    // 「AAPL 苹果」: a ticker next to a name is its code.
    const tokens = name.split(" ");
    const ticker =
      tokens.length > 1 && d.code === null ? tokens.find((t) => TICKER.test(t) && marketOfCode(t) !== null) : undefined;
    const others = ticker ? tokens.filter((t) => t !== ticker).join(" ") : "";
    if (ticker && /[一-龥]/.test(others)) {
      d.code = ticker;
      d.name = others.slice(0, 60);
    } else d.name = name.slice(0, 60);
  } else {
    // 「USDT 1000」: the currency word is the holding itself.
    const coin = bare.length === 1 ? /^(?:(USDT|USDC)\s*(.+)|(.+?)\s*(USDT|USDC))$/i.exec(bare[0] ?? "") : null;
    const symbol = coin?.[1] ?? coin?.[4];
    const amount = coin?.[2] ?? coin?.[3];
    if (symbol && amount && d.fields.qty === undefined && d.code === null) {
      d.name = upper(symbol);
      d.fields.qty = cell(amount.trim());
      bare.length = 0;
      strong = true;
    }
  }
  return { draft: d, bare, strong, text: source, skippedLong: false };
}

const FUND_WORDS = /ETF|LOF|REIT|基金|指数|联接|债/i;

/** A name that plainly stands for something one can hold. */
function plausible(name: string | null): boolean {
  if (!name) return false;
  return knownInstruments(name).length > 0 || TICKER.test(name) || FUND_WORDS.test(name);
}

const FIELDS: readonly PositionField[] = ["qty", "price", "marketValue", "cost"];

function readSentences(line: string, onAssumed: () => void, onUnread: () => void): TranscribedPosition[] {
  const drafts: { draft: Draft; bare: string[]; strong: boolean }[] = [];
  let waitingName: string | null = null;
  // A listed name without any figure is kept (「苹果，腾讯 300 股」): dropping it silently would hide a gap.
  const keepWaiting = () => {
    if (waitingName !== null && knownInstruments(waitingName).length > 0) {
      const draft = newDraft();
      draft.name = waitingName;
      draft.fields.qty = cell(null, false);
      drafts.push({ draft, bare: [], strong: false });
    }
    waitingName = null;
  };
  for (const text of parts(line)) {
    if (NOT_HELD.test(text)) {
      if (/\d/.test(text)) onUnread();
      waitingName = null;
      continue;
    }
    const part = readPart(text);
    if (part.skippedLong) {
      keepWaiting();
      onUnread();
      continue;
    }
    const { draft } = part;
    const figures = FIELDS.some((f) => draft.fields[f]) || part.bare.length > 0;
    if (!figures && draft.other.length === 0) {
      keepWaiting();
      waitingName = draft.name ?? draft.code;
      continue;
    }
    const last = drafts[drafts.length - 1];
    if (draft.name === null && draft.code === null) {
      if (waitingName !== null) {
        draft.name = waitingName;
        waitingName = null;
      } else if (last && FIELDS.every((f) => !draft.fields[f] || !last.draft.fields[f])) {
        Object.assign(last.draft.fields, draft.fields);
        last.draft.other.push(...draft.other);
        last.bare.push(...part.bare);
        last.strong ||= part.strong;
        continue;
      }
    }
    keepWaiting();
    drafts.push({ draft, bare: [...part.bare], strong: part.strong });
  }
  if (drafts.length > 0) keepWaiting();
  const rows: TranscribedPosition[] = [];
  for (const { draft, bare, strong } of drafts) {
    const known = draft.code !== null || plausible(draft.name);
    // Loose figures next to ordinary words（「3 个问题」「10 点」）are not a holding.
    const holding =
      (known || strong || (draft.name !== null && bare.length >= 2 && /^\S+$/.test(draft.name))) &&
      (known || draft.fields.qty !== undefined || bare.length > 0);
    if (draft.name && TOTAL_ROW.test(draft.name)) continue;
    if (holding) placeBare(draft, bare, onAssumed);
    const row = holding ? finish(draft) : null;
    if (row) rows.push(row);
    else onUnread();
  }
  return rows.some((r) => FIELDS.some((f) => r.fields[f]?.raw)) ? rows : [];
}

// ---------------------------------------------------------------------------------------------------------------

/**
 * Reads holdings from free text or a pasted table. Pure and deterministic; the result goes through exactly the same
 * checks as a screenshot page and every row still has to be confirmed by the user.
 */
export function parseFreeformHoldingsText(text: string, at: Instant): FreeformHoldings {
  const accounts: string[] = [];
  const positions: TranscribedPosition[] = [];
  let assumed = 0;
  let unread = 0;
  const onUnread = () => {
    unread += 1;
  };
  const onAssumed = () => {
    assumed += 1;
  };
  const noteAccount = (name: string | null) => {
    if (name && !accounts.includes(name)) accounts.push(name);
  };
  let table: ReturnType<typeof tableHeader> = null;
  for (const rawLine of plain(text).split(/\r\n|\r|\n/)) {
    if (rawLine.trim().length === 0) {
      table = null;
      continue;
    }
    if (positions.length >= MAX_ROWS) break;
    if (RULE_ROW.test(rawLine)) continue;
    const header = tableHeader(rawLine);
    if (header) {
      table = header;
      continue;
    }
    if (table) {
      let cells = cellsOf(rawLine, table.sep);
      if (cells.length < 2 && table.sep === "spaces") cells = rawLine.trim().split(/\s+/);
      else if (table.sep === "spaces" && cells.length !== table.headers.length) {
        const loose = rawLine.trim().split(/\s+/);
        if (loose.length === table.headers.length) cells = loose;
      }
      // A figure split by its own thousands comma can no longer be told apart: the row is left to the user.
      if (
        cells.length === table.headers.length ||
        (cells.length > 1 && cells.length < table.headers.length && table.sep !== "comma")
      ) {
        const row = tableRow(cells, table.headers);
        if (row) positions.push(row);
        else if (!TOTAL_ROW.test(rawLine.replace(/^[\s|]+/, "")) && /\d/.test(rawLine)) onUnread();
        continue;
      }
      if (cells.length > table.headers.length) {
        const nameAt = table.headers.findIndex((h) => h?.column === "name" || h?.column === "code");
        positions.push(unclearRow(cells[nameAt] ?? null));
        continue;
      }
    }
    const line = rawLine.replace(BULLET, "");
    const headless = headlessRow(line, onAssumed);
    if (headless !== undefined) {
      if (headless) positions.push(headless);
      continue;
    }
    const { account, rest } = splitAccount(line.trim());
    noteAccount(account);
    if (rest.trim().length === 0) continue;
    const inner = account === null ? undefined : headlessRow(rest, onAssumed);
    if (inner) positions.push(inner);
    else positions.push(...readSentences(rest, onAssumed, onUnread));
  }
  return {
    accountHint: accounts[0] ?? null,
    accountHints: accounts,
    assumedMarketValues: assumed,
    unreadParts: unread,
    transcription: {
      source: {
        kind: "text",
        fileSha256: sha256Hex(Buffer.from(text, "utf8")),
        extractedAt: at,
        model: TEXT_RULES_MODEL,
        promptVersion: TEXT_RULES_VERSION,
      },
      account: { brokerShown: null, accountShown: null, accountTypeShown: null, currencyShown: null },
      summary: {},
      positions: positions.slice(0, MAX_ROWS),
    },
  };
}

/** A pasted row whose columns do not line up: kept, with every figure to be typed in by the user. */
function unclearRow(name: string | null): TranscribedPosition {
  return {
    market: "OTHER",
    nameShown: name,
    nameLegible: name !== null && name.length > 0,
    currency: null,
    fields: { qty: cell(null, false), marketValue: cell(null, false) },
  };
}
