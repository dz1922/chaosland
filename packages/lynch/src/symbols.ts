/**
 * US / HK / A-share symbol normalization (fixes lynch-source.md §6: the old pipeline only checked a `00`–`09`
 * prefix, so `1810.HK`, `HK.09896`, `300308.SZ`, `300866` were all treated as US and got `US.1810.HK`).
 */

export type LynchMarket = "US" | "HK" | "CN";
export type CnExchange = "SS" | "SZ" | "BJ";

export type NormalizedSymbol = {
  readonly raw: string;
  readonly market: LynchMarket;
  /** Exchange-local code: `AAPL`, `0700`, `600519`. */
  readonly code: string;
  readonly exchange: CnExchange | null;
  /** Display / ledger form: `AAPL`, `0700.HK`, `600519.SS`, `300308.SZ`. */
  readonly canonical: string;
  /** Futu OpenD form: `US.AAPL`, `HK.00700`, `SH.600519`, `SZ.300308`. */
  readonly futu: string;
};

export class SymbolNormalizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SymbolNormalizationError";
  }
}

function hk(raw: string, digits: string): NormalizedSymbol {
  const stripped = digits.replace(/^0+/, "");
  if (stripped.length === 0 || stripped.length > 5) {
    throw new SymbolNormalizationError(`港股代码「${raw}」无效`);
  }
  const code = stripped.padStart(4, "0");
  return { raw, market: "HK", code, exchange: null, canonical: `${code}.HK`, futu: `HK.${stripped.padStart(5, "0")}` };
}

function cnExchangeFromCode(code: string): CnExchange {
  const head = code[0];
  if (head === "6" || head === "9" || code.startsWith("5")) return "SS";
  if (head === "0" || head === "3" || head === "2" || code.startsWith("1")) return "SZ";
  if (head === "4" || head === "8") return "BJ";
  throw new SymbolNormalizationError(`无法从代码「${code}」判断 A 股交易所`);
}

function cn(raw: string, code: string, exchange: CnExchange): NormalizedSymbol {
  if (!/^\d{6}$/.test(code)) throw new SymbolNormalizationError(`A 股代码「${raw}」必须是六位数字`);
  const futuPrefix = exchange === "SS" ? "SH" : exchange;
  return { raw, market: "CN", code, exchange, canonical: `${code}.${exchange}`, futu: `${futuPrefix}.${code}` };
}

function us(raw: string, code: string): NormalizedSymbol {
  const upper = code.toUpperCase().replace(/-/g, ".");
  if (!/^[A-Z][A-Z0-9]{0,5}(?:\.[A-Z]{1,2})?$/.test(upper)) {
    throw new SymbolNormalizationError(`美股代码「${raw}」无效`);
  }
  return { raw, market: "US", code: upper, exchange: null, canonical: upper, futu: `US.${upper}` };
}

export function normalizeSymbol(rawInput: string, marketHint?: LynchMarket | string | null): NormalizedSymbol {
  const raw = rawInput.trim();
  if (raw.length === 0) throw new SymbolNormalizationError("代码为空");
  const upper = raw.toUpperCase();

  // Futu-style prefix forms: HK.09896, US.AAPL, SH.600519, SZ.300308, BJ.830799
  const prefixed = /^(HK|US|SH|SS|SZ|BJ)\.(.+)$/.exec(upper);
  if (prefixed) {
    const [, prefix = "", rest = ""] = prefixed;
    if (prefix === "HK") {
      if (!/^\d{1,5}$/.test(rest)) throw new SymbolNormalizationError(`港股代码「${raw}」无效`);
      return hk(raw, rest);
    }
    if (prefix === "US") return us(raw, rest);
    const exchange: CnExchange = prefix === "SH" || prefix === "SS" ? "SS" : prefix === "SZ" ? "SZ" : "BJ";
    return cn(raw, rest, exchange);
  }

  // Suffix forms: 0700.HK, 2318.hk, 600519.SS, 600519.SH, 300308.SZ, 830799.BJ
  const suffixed = /^(\d{1,6})\.(HK|SS|SH|SZ|BJ)$/.exec(upper);
  if (suffixed) {
    const [, digits = "", suffix = ""] = suffixed;
    if (suffix === "HK") return hk(raw, digits);
    const exchange: CnExchange = suffix === "SH" || suffix === "SS" ? "SS" : suffix === "SZ" ? "SZ" : "BJ";
    return cn(raw, digits, exchange);
  }

  // Bare digits: six digits are A-shares; one to five digits are HK.
  if (/^\d+$/.test(upper)) {
    if (upper.length === 6) return cn(raw, upper, cnExchangeFromCode(upper));
    if (upper.length <= 5) {
      if (marketHint === "CN") throw new SymbolNormalizationError(`A 股代码「${raw}」必须是六位数字`);
      return hk(raw, upper);
    }
    throw new SymbolNormalizationError(`无法识别的数字代码「${raw}」`);
  }

  if (marketHint === "HK" || marketHint === "CN") {
    throw new SymbolNormalizationError(`代码「${raw}」不像${marketHint === "HK" ? "港股" : "A 股"}代码`);
  }
  return us(raw, upper);
}

/** All spellings a report may legitimately print for this instrument (used as verifier ticker exemptions). */
export function symbolSpellings(symbol: NormalizedSymbol): readonly string[] {
  return Array.from(new Set([symbol.raw, symbol.canonical, symbol.futu, symbol.code]));
}
