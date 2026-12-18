import type { Currency } from "@chaosland/kernel";
import type { InstrumentClass } from "@chaosland/ledger";
import type { InstrumentKey, ScreenMarket, SymbolCandidate } from "./types.js";

/**
 * Offline reference table bundled with the app (§5: names → codes for A-shares and HK stocks,
 * plus common US names, ETFs and major crypto). Public listing data only: codes, venues and
 * exchange names. No network access, ever — updates ship with the app (N1, §8-K).
 */
export type SymbolTableEntry = InstrumentKey & { readonly aliases: readonly string[] };

type Row = readonly [
  symbol: string,
  market: ScreenMarket,
  ccy: string,
  cls: InstrumentClass,
  venue: string,
  name: string,
  aliases: string,
];

const ROWS: readonly Row[] = [
  // US equities
  ["AAPL", "US", "USD", "equity", "XNAS", "苹果", "Apple|苹果公司|APPLE INC"],
  ["MSFT", "US", "USD", "equity", "XNAS", "微软", "Microsoft|微软公司"],
  ["NVDA", "US", "USD", "equity", "XNAS", "英伟达", "NVIDIA|辉达"],
  ["GOOGL", "US", "USD", "equity", "XNAS", "谷歌-A", "Alphabet-A|谷歌A|Alphabet Class A"],
  ["GOOG", "US", "USD", "equity", "XNAS", "谷歌-C", "Alphabet-C|谷歌C|Alphabet Class C"],
  ["AMZN", "US", "USD", "equity", "XNAS", "亚马逊", "Amazon"],
  ["META", "US", "USD", "equity", "XNAS", "Meta Platforms", "脸书|Meta"],
  ["TSLA", "US", "USD", "equity", "XNAS", "特斯拉", "Tesla"],
  ["BRK.B", "US", "USD", "equity", "XNYS", "伯克希尔-B", "伯克希尔哈撒韦-B|Berkshire Hathaway B"],
  ["JPM", "US", "USD", "equity", "XNYS", "摩根大通", "JPMorgan Chase"],
  ["V", "US", "USD", "equity", "XNYS", "Visa", "维萨"],
  ["KO", "US", "USD", "equity", "XNYS", "可口可乐", "Coca-Cola"],
  ["BABA", "US", "USD", "equity", "XNYS", "阿里巴巴", "Alibaba ADR|阿里巴巴(美股)"],
  ["PDD", "US", "USD", "equity", "XNAS", "拼多多", "PDD Holdings"],
  ["JD", "US", "USD", "equity", "XNAS", "京东", "JD.com ADR|京东(美股)"],
  ["NIO", "US", "USD", "equity", "XNYS", "蔚来", "NIO Inc"],
  ["TSM", "US", "USD", "equity", "XNYS", "台积电", "TSMC ADR"],
  ["NFLX", "US", "USD", "equity", "XNAS", "奈飞", "Netflix"],
  ["AMD", "US", "USD", "equity", "XNAS", "超威半导体", "AMD|美国超微公司"],
  ["INTC", "US", "USD", "equity", "XNAS", "英特尔", "Intel"],
  ["COST", "US", "USD", "equity", "XNAS", "好市多", "Costco|开市客"],
  // US ETFs
  ["SPY", "US", "USD", "etf", "ARCX", "标普500ETF-SPDR", "SPDR S&P 500 ETF|标普500ETF"],
  ["VOO", "US", "USD", "etf", "ARCX", "先锋标普500ETF", "Vanguard S&P 500 ETF"],
  ["IVV", "US", "USD", "etf", "ARCX", "安硕标普500ETF", "iShares Core S&P 500 ETF"],
  ["VTI", "US", "USD", "etf", "ARCX", "先锋全美股票ETF", "Vanguard Total Stock Market ETF"],
  ["QQQ", "US", "USD", "etf", "XNAS", "纳指100ETF-Invesco", "Invesco QQQ|纳指100ETF|纳斯达克100ETF"],
  ["TLT", "US", "USD", "etf", "XNAS", "20年以上美国国债ETF-iShares", "iShares 20+ Year Treasury Bond ETF|美债20年ETF"],
  ["GLD", "US", "USD", "etf", "ARCX", "SPDR黄金ETF", "SPDR Gold Shares|黄金ETF-SPDR"],
  ["KWEB", "US", "USD", "etf", "ARCX", "中概互联网ETF-KraneShares", "KraneShares CSI China Internet ETF"],
  // HK equities
  ["0700.HK", "HK", "HKD", "equity", "XHKG", "腾讯控股", "腾讯|TENCENT|00700"],
  ["9988.HK", "HK", "HKD", "equity", "XHKG", "阿里巴巴-W", "阿里巴巴-SW|09988|阿里巴巴(港股)"],
  ["3690.HK", "HK", "HKD", "equity", "XHKG", "美团-W", "美团|03690"],
  ["1810.HK", "HK", "HKD", "equity", "XHKG", "小米集团-W", "小米集团|小米|01810"],
  ["9618.HK", "HK", "HKD", "equity", "XHKG", "京东集团-SW", "京东集团|09618"],
  ["1299.HK", "HK", "HKD", "equity", "XHKG", "友邦保险", "AIA|01299"],
  ["0005.HK", "HK", "HKD", "equity", "XHKG", "汇丰控股", "HSBC|00005"],
  ["0941.HK", "HK", "HKD", "equity", "XHKG", "中国移动", "00941"],
  ["0388.HK", "HK", "HKD", "equity", "XHKG", "香港交易所", "港交所|00388"],
  ["2318.HK", "HK", "HKD", "equity", "XHKG", "中国平安", "中国平安(H股)|02318"],
  ["0883.HK", "HK", "HKD", "equity", "XHKG", "中国海洋石油", "中海油|00883"],
  ["1211.HK", "HK", "HKD", "equity", "XHKG", "比亚迪股份", "比亚迪(H股)|01211"],
  ["9999.HK", "HK", "HKD", "equity", "XHKG", "网易-S", "网易|09999"],
  ["2020.HK", "HK", "HKD", "equity", "XHKG", "安踏体育", "安踏|02020"],
  ["0939.HK", "HK", "HKD", "equity", "XHKG", "建设银行", "建设银行(H股)|00939"],
  // HK ETFs
  ["2800.HK", "HK", "HKD", "etf", "XHKG", "盈富基金", "TRACKER FUND|02800"],
  ["2828.HK", "HK", "HKD", "etf", "XHKG", "恒生中国企业", "恒生国企ETF|02828"],
  ["3033.HK", "HK", "HKD", "etf", "XHKG", "南方恒生科技", "恒生科技ETF-南方|03033"],
  // CN A-shares
  ["600519.SS", "CN", "CNY", "equity", "XSHG", "贵州茅台", "茅台|600519"],
  ["000858.SZ", "CN", "CNY", "equity", "XSHE", "五粮液", "000858"],
  ["601318.SS", "CN", "CNY", "equity", "XSHG", "中国平安", "中国平安(A股)|601318"],
  ["600036.SS", "CN", "CNY", "equity", "XSHG", "招商银行", "招行|600036"],
  ["000333.SZ", "CN", "CNY", "equity", "XSHE", "美的集团", "美的|000333"],
  ["300750.SZ", "CN", "CNY", "equity", "XSHE", "宁德时代", "300750"],
  ["002594.SZ", "CN", "CNY", "equity", "XSHE", "比亚迪", "比亚迪(A股)|002594"],
  ["601012.SS", "CN", "CNY", "equity", "XSHG", "隆基绿能", "601012"],
  ["600900.SS", "CN", "CNY", "equity", "XSHG", "长江电力", "600900"],
  ["000001.SZ", "CN", "CNY", "equity", "XSHE", "平安银行", "000001"],
  ["601398.SS", "CN", "CNY", "equity", "XSHG", "工商银行", "601398"],
  ["600276.SS", "CN", "CNY", "equity", "XSHG", "恒瑞医药", "600276"],
  // CN ETFs
  ["510300.SS", "CN", "CNY", "etf", "XSHG", "沪深300ETF", "300ETF|510300"],
  ["510500.SS", "CN", "CNY", "etf", "XSHG", "中证500ETF", "500ETF|510500"],
  ["159915.SZ", "CN", "CNY", "etf", "XSHE", "创业板ETF", "159915"],
  ["512880.SS", "CN", "CNY", "etf", "XSHG", "证券ETF", "512880"],
  ["588000.SS", "CN", "CNY", "etf", "XSHG", "科创50ETF", "588000"],
  ["513100.SS", "CN", "CNY", "etf", "XSHG", "纳指ETF", "513100"],
  ["518880.SS", "CN", "CNY", "etf", "XSHG", "黄金ETF", "518880"],
  // Crypto: the ledger prices crypto instruments in USD
  ["BTC", "CRYPTO", "USD", "crypto", "", "比特币", "Bitcoin|BTC"],
  ["ETH", "CRYPTO", "USD", "crypto", "", "以太坊", "Ethereum|ETH"],
  ["USDT", "CRYPTO", "USD", "crypto", "", "泰达币", "Tether|USDT"],
  ["USDC", "CRYPTO", "USD", "crypto", "", "USD Coin", "USDC"],
  ["SOL", "CRYPTO", "USD", "crypto", "", "Solana", "SOL|索拉纳"],
  ["BNB", "CRYPTO", "USD", "crypto", "", "币安币", "BNB"],
  ["XRP", "CRYPTO", "USD", "crypto", "", "瑞波币", "XRP|Ripple"],
  ["DOGE", "CRYPTO", "USD", "crypto", "", "狗狗币", "Dogecoin|DOGE"],
];

export const OFFLINE_SYMBOL_TABLE: readonly SymbolTableEntry[] = ROWS.map(([symbol, market, ccy, cls, venue, name, aliases]) => ({
  symbol,
  market,
  currency: ccy as Currency,
  class: cls,
  venue,
  name,
  aliases: aliases.split("|").filter((a) => a.length > 0),
}));

function norm(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/[\s\-_·•()（）]/g, "")
    .toUpperCase();
}

function stripCode(s: string): string {
  return norm(s).replace(/\.(HK|SS|SZ|SH|US)$/, "");
}

export type SymbolQuery = {
  readonly name?: string | null;
  readonly code?: string | null;
  readonly market?: ScreenMarket | null;
};

/**
 * Returns ranked candidate codes. Purely offline. A candidate's confidence is advice for the user,
 * never a confirmation — `instrument.status` only becomes `confirmed` through an explicit user action.
 */
export function lookupSymbolCandidates(
  query: SymbolQuery,
  table: readonly SymbolTableEntry[] = OFFLINE_SYMBOL_TABLE,
  limit = 5,
): SymbolCandidate[] {
  const name = query.name ? norm(query.name) : "";
  const code = query.code ? stripCode(query.code) : "";
  const out: SymbolCandidate[] = [];
  for (const entry of table) {
    let confidence = 0;
    let matchedBy: SymbolCandidate["matchedBy"] = "partial-name";
    const entryCode = stripCode(entry.symbol);
    const aliasNorms = entry.aliases.map(norm);
    if (code && (entryCode === code || entryCode.replace(/^0+/, "") === code.replace(/^0+/, ""))) {
      confidence = 0.95;
      matchedBy = "code";
    } else if (name && norm(entry.name) === name) {
      confidence = 0.9;
      matchedBy = "name";
    } else if (name && aliasNorms.includes(name)) {
      confidence = 0.85;
      matchedBy = "alias";
    } else if (name && name.length >= 2 && (norm(entry.name).includes(name) || name.includes(norm(entry.name)))) {
      const shorter = Math.min(name.length, norm(entry.name).length);
      const longer = Math.max(name.length, norm(entry.name).length);
      confidence = 0.4 + 0.3 * (shorter / longer);
      matchedBy = "partial-name";
    }
    if (confidence === 0) continue;
    if (query.market && query.market !== entry.market) confidence *= 0.5;
    const { aliases: _aliases, ...key } = entry;
    out.push({ ...key, confidence: Math.round(confidence * 100) / 100, matchedBy });
  }
  out.sort((a, b) => b.confidence - a.confidence || a.symbol.localeCompare(b.symbol));
  return out.slice(0, limit);
}

export function findSymbolEntry(
  symbol: string,
  market: ScreenMarket,
  table: readonly SymbolTableEntry[] = OFFLINE_SYMBOL_TABLE,
): SymbolTableEntry | undefined {
  return table.find((e) => e.symbol === symbol && e.market === market);
}
