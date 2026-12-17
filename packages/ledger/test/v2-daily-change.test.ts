import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  absDecimal,
  addDecimal,
  asUsd,
  type Currency,
  compareDecimal,
  type Decimal,
  divDecimal,
  type Instant,
  isZeroDecimal,
  type Money,
  mulDecimal,
  negateDecimal,
  roundDecimal,
  subDecimal,
  sumDecimals,
  type Usd,
} from "@chaosland/kernel";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AccountHoldingsStatus,
  type AccountHoldingsSummary,
  type DecomposedHoldingChange,
  diffHoldings,
  type Gap,
  type HoldingsView,
  holdingsAt,
  LedgerValidationError,
  openLedgerReader,
  openLedgerWriter,
  type PositionValuation,
  type PositionValuationDetail,
  type PricePointRecord,
  roundChangesForDisplay,
  serializeHoldingsDiff,
  type ViewPolicy,
} from "../src/index.js";

const inst = (s: string) => s as Instant;
const dec = (s: string) => s as Decimal;
const ccy = (s: string) => s as Currency;
const ONE = dec("1");
const ZERO = dec("0");

const tempDirs: string[] = [];

async function createTestLedger() {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-v2-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "ledger.db");
  const writer = await openLedgerWriter(dbPath);
  return { dbPath, writer };
}

function defaultPolicy(overrides?: Partial<ViewPolicy>): ViewPolicy {
  return {
    staleRule: "market-calendar",
    manualMaxAgeDays: 30,
    captureMaxAgeHours: 36,
    hidden: [],
    display: ccy("USD"),
    dayTz: "Asia/Shanghai",
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

// Deterministic Mulberry32 PRNG for reproducible 1000-round property testing
function createPrng(seed: number) {
  let state = seed >>> 0;
  return {
    next(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(min: number, max: number): number {
      return min + Math.floor(this.next() * (max - min + 1));
    },
    pick<T>(items: readonly T[]): T {
      const idx = this.int(0, items.length - 1);
      return items[idx] as T;
    },
    chance(probability: number): boolean {
      return this.next() < probability;
    },
  };
}

type BigRat = { readonly num: bigint; readonly den: bigint };

function absBig(x: bigint): bigint {
  return x < 0n ? -x : x;
}

function gcdBig(a: bigint, b: bigint): bigint {
  let x = absBig(a);
  let y = absBig(b);
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function normRat(num: bigint, den: bigint): BigRat {
  if (num === 0n) return { num: 0n, den: 1n };
  let n = num;
  let d = den;
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const g = gcdBig(n, d);
  return { num: n / g, den: d / g };
}

function decToRat(d: Decimal): BigRat {
  const neg = d.startsWith("-");
  const u = neg ? d.slice(1) : d;
  const dot = u.indexOf(".");
  if (dot === -1) {
    const v = BigInt(u);
    return { num: neg ? -v : v, den: 1n };
  }
  const digits = BigInt(u.slice(0, dot) + u.slice(dot + 1));
  const den = 10n ** BigInt(u.length - dot - 1);
  return normRat(neg ? -digits : digits, den);
}

function addRat(a: BigRat, b: BigRat): BigRat {
  return normRat(a.num * b.den + b.num * a.den, a.den * b.den);
}

function subRat(a: BigRat, b: BigRat): BigRat {
  return normRat(a.num * b.den - b.num * a.den, a.den * b.den);
}

function mulRat(a: BigRat, b: BigRat): BigRat {
  return normRat(a.num * b.num, a.den * b.den);
}

function divRat(a: BigRat, b: BigRat): BigRat {
  return normRat(a.num * b.den, a.den * b.num);
}

function ratToDec28(r: BigRat): Decimal {
  const nr = normRat(r.num, r.den);
  if (nr.num === 0n) return ZERO;
  let remDen = nr.den;
  let pow2 = 0;
  let pow5 = 0;
  while (remDen % 2n === 0n) {
    remDen /= 2n;
    pow2 += 1;
  }
  while (remDen % 5n === 0n) {
    remDen /= 5n;
    pow5 += 1;
  }
  const formatBig = (scaled: bigint, scale: number): Decimal => {
    if (scaled === 0n) return ZERO;
    const neg = scaled < 0n;
    const s = (neg ? -scaled : scaled).toString();
    if (scale === 0) return dec(`${neg ? "-" : ""}${s}`);
    const padded = s.padStart(scale + 1, "0");
    const ip = padded.slice(0, padded.length - scale);
    let fp = padded.slice(padded.length - scale);
    while (fp.endsWith("0")) fp = fp.slice(0, -1);
    return dec(`${neg ? "-" : ""}${fp.length > 0 ? `${ip}.${fp}` : ip}`);
  };
  if (remDen === 1n) {
    const scale = Math.max(pow2, pow5);
    let n = nr.num;
    if (pow2 < scale) n *= 2n ** BigInt(scale - pow2);
    if (pow5 < scale) n *= 5n ** BigInt(scale - pow5);
    return formatBig(n, scale);
  }
  const neg = nr.num < 0n;
  const absNum = neg ? -nr.num : nr.num;
  const factor = 10n ** 28n;
  const dividend = absNum * factor;
  let q = dividend / nr.den;
  const rem = dividend % nr.den;
  if (rem * 2n > nr.den || (rem * 2n === nr.den && (q & 1n) === 1n)) q += 1n;
  return formatBig(neg ? -q : q, 28);
}

function makePricePoint(instrumentId: number, amount: Decimal, currency: Currency, asOf: Instant): PricePointRecord {
  return {
    instrumentId,
    asOf,
    connectorId: 1,
    recordedAt: asOf,
    price: { amount, currency },
  };
}

function ulpAtScale(scale: number): Decimal {
  if (scale === 0) return ONE;
  return dec(`0.${"0".repeat(scale - 1)}1`);
}

function requiredReciprocalScale(fx: Decimal): number | null {
  const rat = decToRat(fx);
  let rem = rat.num;
  let p2 = 0;
  let p5 = 0;
  while (rem % 2n === 0n) {
    rem /= 2n;
    p2 += 1;
  }
  while (rem % 5n === 0n) {
    rem /= 5n;
    p5 += 1;
  }
  if (rem !== 1n) return null;
  return Math.max(p2, p5);
}

const CURRENCIES: readonly Currency[] = [ccy("USD"), ccy("HKD"), ccy("CNY"), ccy("JPY"), ccy("EUR"), ccy("GBP")];
const EXACT_RECIPROCAL_FX: readonly Decimal[] = [
  dec("0.125"),
  dec("0.2"),
  dec("0.128"),
  dec("0.25"),
  dec("0.5"),
  dec("0.0625"),
  dec("0.008"),
  dec("1.25"),
  dec("1.28"),
  dec("0.8"),
  dec("0.16"),
  dec("0.04"),
];
const REPEATING_RECIPROCAL_FX: readonly Decimal[] = [
  dec("0.14"),
  dec("0.13"),
  dec("0.0067"),
  dec("1.07"),
  dec("0.129"),
  dec("1.27"),
  dec("0.07"),
];

function randomDecimal(rng: ReturnType<typeof createPrng>, maxInt: number, maxScale: number): Decimal {
  const scale = rng.int(0, maxScale);
  const whole = rng.int(0, maxInt);
  if (scale === 0) {
    return dec(String(Math.max(1, whole)));
  }
  const fracMax = 10 ** scale - 1;
  const frac = rng.int(1, fracMax).toString().padStart(scale, "0").replace(/0+$/, "");
  if (frac.length === 0) return dec(String(Math.max(1, whole)));
  return dec(`${whole}.${frac}`);
}

function buildRandomViews(seed: number): {
  readonly a: HoldingsView;
  readonly b: HoldingsView;
  readonly displayFxExact: boolean;
} {
  const rng = createPrng(seed);
  const cutoffA = inst("2026-03-10T23:00:00.000Z");
  const cutoffB = inst("2026-03-11T23:00:00.000Z");
  const knownAt = inst("2026-03-12T00:00:00.000Z");

  // Display currency mode: 30% USD, 40% non-USD exact reciprocal FX, 25% non-USD repeating reciprocal FX, 5% missing displayFx
  const displayModeRoll = rng.next();
  let displayCurrency = ccy("USD");
  let displayFxA: Decimal | null = ONE;
  let displayFxB: Decimal | null = ONE;
  let displayFxExact = true;

  if (displayModeRoll >= 0.3) {
    displayCurrency = rng.pick(CURRENCIES.filter((c) => c !== "USD"));
    if (displayModeRoll < 0.7) {
      displayFxA = rng.pick(EXACT_RECIPROCAL_FX);
      displayFxB = rng.pick(EXACT_RECIPROCAL_FX);
      displayFxExact = true;
    } else if (displayModeRoll < 0.95) {
      displayFxA = rng.pick(REPEATING_RECIPROCAL_FX);
      displayFxB = rng.pick(REPEATING_RECIPROCAL_FX);
      displayFxExact = false;
    } else {
      displayFxA = rng.chance(0.5) ? null : rng.pick(EXACT_RECIPROCAL_FX);
      displayFxB = displayFxA === null ? rng.pick(EXACT_RECIPROCAL_FX) : null;
      displayFxExact = false;
    }
  }

  // Per-currency FX to USD on day A & day B
  const fxAMap = new Map<Currency, Decimal>();
  const fxBMap = new Map<Currency, Decimal>();
  for (const c of CURRENCIES) {
    if (c === "USD") {
      fxAMap.set(c, ONE);
      fxBMap.set(c, ONE);
    } else if (c === displayCurrency && displayFxA !== null && displayFxB !== null) {
      fxAMap.set(c, displayFxA);
      fxBMap.set(c, displayFxB);
    } else {
      fxAMap.set(c, rng.chance(0.5) ? rng.pick(EXACT_RECIPROCAL_FX) : rng.pick(REPEATING_RECIPROCAL_FX));
      fxBMap.set(c, rng.chance(0.5) ? rng.pick(EXACT_RECIPROCAL_FX) : rng.pick(REPEATING_RECIPROCAL_FX));
    }
  }

  const acctCount = rng.int(1, 5);
  const accountsA: AccountHoldingsSummary[] = [];
  const accountsB: AccountHoldingsSummary[] = [];
  const positionsA: PositionValuation[] = [];
  const positionsB: PositionValuation[] = [];
  const gapsA: Gap[] = [];
  const gapsB: Gap[] = [];

  let nextCaptureId = 100;

  const makePosition = (params: {
    accountId: number;
    captureId: number;
    lineNo: number;
    aliasId: number;
    bucket: string;
    instrumentId: number;
    isCash: boolean;
    currency: Currency;
    qty: Decimal;
    kind: "quoted" | "reported" | "unpriced";
    unitPrice: Decimal;
    reportedLocalVal: Decimal;
    fxRate: Decimal;
    asOf: Instant;
    displayFx: Decimal | null;
  }): PositionValuation => {
    const {
      accountId,
      captureId,
      lineNo,
      aliasId,
      bucket,
      instrumentId,
      isCash,
      currency,
      qty,
      kind,
      unitPrice,
      reportedLocalVal,
      fxRate,
      asOf,
      displayFx,
    } = params;

    if (kind === "unpriced") {
      return {
        accountId,
        captureId,
        lineNo,
        aliasId,
        bucket,
        instrumentId,
        instrumentClass: isCash ? "cash" : "equity",
        symbol: isCash ? currency : `SYM${instrumentId}`,
        market: "US",
        currency,
        rawQty: qty,
        qty,
        corporateActionAdjustments: [],
        priceRebasedForCorporateAction: false,
        catchUp: false,
        captureAsOf: asOf,
        captureRecordedAt: asOf,
        sourceAsOf: asOf,
        carriedForwardFromCaptureId: null,
        valuationSource: "market",
        valuation: { kind: "unpriced", valuationSource: "market", why: "no-price" },
        usd: null,
        display: null,
      };
    }

    const fxRec: PricePointRecord | "base" =
      currency === "USD" ? "base" : makePricePoint(900 + CURRENCIES.indexOf(currency), fxRate, ccy("USD"), asOf);

    let localVal: Decimal;
    let usdVal: Usd;
    let detail: PositionValuationDetail;
    let valuationSource: "market" | "reported";

    if (kind === "reported") {
      valuationSource = "reported";
      localVal = reportedLocalVal;
      usdVal = asUsd(mulDecimal(localVal, fxRate));
      const dispMoney: Money | null =
        displayCurrency === "USD"
          ? { amount: usdVal, currency: ccy("USD") }
          : displayFx === null
            ? null
            : { amount: ratToDec28(divRat(decToRat(usdVal), decToRat(displayFx))), currency: displayCurrency };
      detail = {
        kind: "reported",
        valuationSource: "reported",
        localValue: { amount: localVal, currency },
        asOf,
        sourceAsOf: asOf,
        fx: fxRec,
        usd: usdVal,
        display: dispMoney,
        stale: false,
      };
    } else {
      valuationSource = "market";
      const effPrice = isCash ? ONE : unitPrice;
      localVal = mulDecimal(qty, effPrice);
      usdVal = asUsd(mulDecimal(localVal, fxRate));
      const dispMoney: Money | null =
        displayCurrency === "USD"
          ? { amount: usdVal, currency: ccy("USD") }
          : displayFx === null
            ? null
            : { amount: ratToDec28(divRat(decToRat(usdVal), decToRat(displayFx))), currency: displayCurrency };
      detail = {
        kind: "quoted",
        valuationSource: "market",
        price: isCash
          ? currency === "USD"
            ? "cash-par"
            : (fxRec as PricePointRecord)
          : makePricePoint(instrumentId, unitPrice, currency, asOf),
        localValue: { amount: localVal, currency },
        fx: fxRec,
        usd: usdVal,
        display: dispMoney,
        stale: false,
        priceRebasedForCorporateAction: false,
      };
    }

    return {
      accountId,
      captureId,
      lineNo,
      aliasId,
      bucket,
      instrumentId,
      instrumentClass: isCash ? "cash" : "equity",
      symbol: isCash ? currency : `SYM${instrumentId}`,
      market: "US",
      currency,
      rawQty: qty,
      qty,
      corporateActionAdjustments: [],
      priceRebasedForCorporateAction: false,
      catchUp: false,
      captureAsOf: asOf,
      captureRecordedAt: asOf,
      sourceAsOf: asOf,
      carriedForwardFromCaptureId: null,
      valuationSource,
      valuation: detail,
      usd: usdVal,
      display: detail.display,
    };
  };

  for (let acctIdx = 1; acctIdx <= acctCount; acctIdx += 1) {
    const accountId = acctIdx;
    const scenarioRoll = rng.next();
    // 12% newly tracked (tracking-started), 10% source-missing, 78% normal active on both sides
    const isNewlyTracked = scenarioRoll < 0.12;
    const isSourceMissing = scenarioRoll >= 0.12 && scenarioRoll < 0.22;

    const capIdA = nextCaptureId++;
    const capIdB = nextCaptureId++;
    const acctPosA: PositionValuation[] = [];
    const acctPosB: PositionValuation[] = [];

    const posCount = rng.int(1, 5);
    let lineNoA = 1;
    let lineNoB = 1;

    for (let p = 0; p < posCount; p += 1) {
      // Occasionally reuse aliasId to test deterministic multi-row handling on same (accountId, bucket, aliasId)
      const aliasId = p > 0 && rng.chance(0.08) ? accountId * 100 + p - 1 : accountId * 100 + p;
      const instrumentId = aliasId;
      const bucket = rng.pick(["spot", "margin", "main"]);
      const isCash = rng.chance(0.15);
      const currencyA = rng.pick(CURRENCIES);
      const currencyB = rng.chance(0.05) && !isCash ? rng.pick(CURRENCIES) : currencyA;
      const fxA = fxAMap.get(currencyA) ?? ONE;
      const fxB = fxBMap.get(currencyB) ?? ONE;

      const qtyA = randomDecimal(rng, 200, 4);
      const qtyB = rng.chance(0.35) ? qtyA : rng.chance(0.08) ? mulDecimal(qtyA, dec("2")) : randomDecimal(rng, 200, 4);
      const priceA = randomDecimal(rng, 500, 4);
      const priceB = rng.chance(0.25) ? priceA : randomDecimal(rng, 500, 4);
      const repValA = randomDecimal(rng, 5000, 3);
      const repValB = randomDecimal(rng, 5000, 3);

      const pickKind = (): "quoted" | "reported" | "unpriced" => {
        const r = rng.next();
        if (r < 0.65) return "quoted";
        if (r < 0.9) return "reported";
        return "unpriced";
      };

      const presenceRoll = rng.next();
      const inA = !isNewlyTracked && presenceRoll < 0.85;
      const inB = !isSourceMissing && (presenceRoll >= 0.15 || isNewlyTracked);

      if (inA) {
        const kindA = pickKind();
        acctPosA.push(
          makePosition({
            accountId,
            captureId: capIdA,
            lineNo: lineNoA++,
            aliasId,
            bucket,
            instrumentId,
            isCash,
            currency: currencyA,
            qty: qtyA,
            kind: kindA,
            unitPrice: priceA,
            reportedLocalVal: repValA,
            fxRate: fxA,
            asOf: cutoffA,
            displayFx: displayFxA,
          }),
        );
      }

      if (inB) {
        const kindB = pickKind();
        acctPosB.push(
          makePosition({
            accountId,
            captureId: capIdB,
            lineNo: lineNoB++,
            aliasId,
            bucket,
            instrumentId,
            isCash,
            currency: currencyB,
            qty: qtyB,
            kind: kindB,
            unitPrice: priceB,
            reportedLocalVal: repValB,
            fxRate: fxB,
            asOf: cutoffB,
            displayFx: displayFxB,
          }),
        );
      }
    }

    const sumUsd = (list: readonly PositionValuation[]) =>
      asUsd(sumDecimals(list.filter((x) => x.usd !== null).map((x) => x.usd as Decimal)));
    const computeDisplay = (usd: Usd, dfx: Decimal | null): Money | null => {
      if (displayCurrency === "USD") return { amount: usd, currency: ccy("USD") };
      if (dfx === null) return null;
      return { amount: ratToDec28(divRat(decToRat(usd), decToRat(dfx))), currency: displayCurrency };
    };

    const acctUsdA = sumUsd(acctPosA);
    const acctUsdB = sumUsd(acctPosB);

    if (isNewlyTracked) {
      if (rng.chance(0.5)) {
        // Account present in A as never-captured or failed-no-history
        const statusA: AccountHoldingsStatus = rng.chance(0.5) ? "never-captured" : "failed-no-history";
        accountsA.push({
          accountId,
          label: `Acct ${accountId}`,
          source: { kind: "connector", connectorId: 1, externalKey: `ext-${accountId}` },
          status: statusA,
          captureId: null,
          latestAttemptCaptureId: statusA === "failed-no-history" ? capIdA : null,
          captureAsOf: null,
          captureRecordedAt: null,
          sourceAsOf: null,
          slot: null,
          catchUp: false,
          positionCount: 0,
          usd: asUsd(ZERO),
          display: computeDisplay(asUsd(ZERO), displayFxA),
          incomplete: true,
        });
      }
      // Present on B with valid capture
      accountsB.push({
        accountId,
        label: `Acct ${accountId}`,
        source: { kind: "connector", connectorId: 1, externalKey: `ext-${accountId}` },
        status: "ok",
        captureId: capIdB,
        latestAttemptCaptureId: capIdB,
        captureAsOf: cutoffB,
        captureRecordedAt: cutoffB,
        sourceAsOf: cutoffB,
        slot: "2026-03-11",
        catchUp: false,
        positionCount: acctPosB.length,
        usd: acctUsdB,
        display: computeDisplay(acctUsdB, displayFxB),
        incomplete: false,
      });
      positionsB.push(...acctPosB);
    } else if (isSourceMissing) {
      accountsA.push({
        accountId,
        label: `Acct ${accountId}`,
        source: { kind: "connector", connectorId: 1, externalKey: `ext-${accountId}` },
        status: "ok",
        captureId: capIdA,
        latestAttemptCaptureId: capIdA,
        captureAsOf: cutoffA,
        captureRecordedAt: cutoffA,
        sourceAsOf: cutoffA,
        slot: "2026-03-10",
        catchUp: false,
        positionCount: acctPosA.length,
        usd: acctUsdA,
        display: computeDisplay(acctUsdA, displayFxA),
        incomplete: false,
      });
      positionsA.push(...acctPosA);
      if (rng.chance(0.7)) {
        accountsB.push({
          accountId,
          label: `Acct ${accountId}`,
          source: { kind: "connector", connectorId: 1, externalKey: `ext-${accountId}` },
          status: "failed-no-history",
          captureId: null,
          latestAttemptCaptureId: capIdB,
          captureAsOf: null,
          captureRecordedAt: null,
          sourceAsOf: null,
          slot: null,
          catchUp: false,
          positionCount: 0,
          usd: asUsd(ZERO),
          display: computeDisplay(asUsd(ZERO), displayFxB),
          incomplete: true,
        });
        gapsB.push({
          kind: "source-failed",
          accountId,
          captureId: capIdB,
          error: { code: "upstream-timeout", message: "timeout" },
          carriedForwardCaptureId: null,
        });
      }
    } else {
      accountsA.push({
        accountId,
        label: `Acct ${accountId}`,
        source: { kind: "connector", connectorId: 1, externalKey: `ext-${accountId}` },
        status: rng.pick(["ok", "partial", "carried-forward"] as const),
        captureId: capIdA,
        latestAttemptCaptureId: capIdA,
        captureAsOf: cutoffA,
        captureRecordedAt: cutoffA,
        sourceAsOf: cutoffA,
        slot: "2026-03-10",
        catchUp: false,
        positionCount: acctPosA.length,
        usd: acctUsdA,
        display: computeDisplay(acctUsdA, displayFxA),
        incomplete: false,
      });
      accountsB.push({
        accountId,
        label: `Acct ${accountId}`,
        source: { kind: "connector", connectorId: 1, externalKey: `ext-${accountId}` },
        status: rng.pick(["ok", "partial", "carried-forward"] as const),
        captureId: capIdB,
        latestAttemptCaptureId: capIdB,
        captureAsOf: cutoffB,
        captureRecordedAt: cutoffB,
        sourceAsOf: cutoffB,
        slot: "2026-03-11",
        catchUp: false,
        positionCount: acctPosB.length,
        usd: acctUsdB,
        display: computeDisplay(acctUsdB, displayFxB),
        incomplete: false,
      });
      positionsA.push(...acctPosA);
      positionsB.push(...acctPosB);
    }
  }

  const totalUsdA = asUsd(sumDecimals(positionsA.filter((p) => p.usd !== null).map((p) => p.usd as Decimal)));
  const totalUsdB = asUsd(sumDecimals(positionsB.filter((p) => p.usd !== null).map((p) => p.usd as Decimal)));

  const buildTotalDisplay = (totalUsd: Usd, dfx: Decimal | null): Money | null => {
    if (displayCurrency === "USD") return { amount: totalUsd, currency: ccy("USD") };
    if (dfx === null) return null;
    const reqScale = requiredReciprocalScale(dfx);
    if (reqScale !== null) {
      const rateRes = divDecimal(ONE, dfx, { scale: reqScale, trapInexact: true });
      if (rateRes.ok) {
        return { amount: mulDecimal(totalUsd, rateRes.value), currency: displayCurrency };
      }
    }
    return { amount: ratToDec28(divRat(decToRat(totalUsd), decToRat(dfx))), currency: displayCurrency };
  };

  const policy = {
    staleRule: "market-calendar" as const,
    manualMaxAgeDays: 30,
    captureMaxAgeHours: 36,
    hidden: [999],
    display: displayCurrency,
    dayTz: "Asia/Shanghai",
    connectorCapabilityRank: {},
  };

  const viewA: HoldingsView = {
    key: { cutoff: cutoffA, knownAt, mode: "day", slot: "2026-03-10", viewLocalDate: "2026-03-10", policy },
    accounts: accountsA,
    positions: positionsA,
    holdings: [],
    gaps: gapsA,
    incomplete: gapsA.length > 0 || (displayCurrency !== "USD" && displayFxA === null),
    total: {
      usd: totalUsdA,
      display: buildTotalDisplay(totalUsdA, displayFxA),
      displayFx:
        displayCurrency === "USD" ? "base" : displayFxA === null ? null : makePricePoint(950, displayFxA, ccy("USD"), cutoffA),
      incomplete: gapsA.length > 0 || (displayCurrency !== "USD" && displayFxA === null),
      hasGaps: gapsA.length > 0,
    },
  };

  const viewB: HoldingsView = {
    key: { cutoff: cutoffB, knownAt, mode: "day", slot: "2026-03-11", viewLocalDate: "2026-03-11", policy },
    accounts: accountsB,
    positions: positionsB,
    holdings: [],
    gaps: gapsB,
    incomplete: gapsB.length > 0 || (displayCurrency !== "USD" && displayFxB === null),
    total: {
      usd: totalUsdB,
      display: buildTotalDisplay(totalUsdB, displayFxB),
      displayFx:
        displayCurrency === "USD" ? "base" : displayFxB === null ? null : makePricePoint(950, displayFxB, ccy("USD"), cutoffB),
      incomplete: gapsB.length > 0 || (displayCurrency !== "USD" && displayFxB === null),
      hasGaps: gapsB.length > 0,
    },
  };

  return { a: viewA, b: viewB, displayFxExact };
}

describe("[V2] daily change decomposition, §8-D/E/F & 1,000-round Decimal Inexact property tests", () => {
  it("conserves USD, display-fx (§8-E), and largest-remainder display rounding (§8-F) with zero error across 1,000 randomized rounds", () => {
    const BASE_SEED = 20260417;
    const ROUNDS = 1000;
    const SCALES = [0, 2, 4] as const;

    let usdDisplayCount = 0;
    let exactNonUsdCount = 0;
    let repeatingNonUsdCount = 0;
    let missingDisplayFxCount = 0;
    let valuationSourceCount = 0;
    let trackingStartedCount = 0;
    let sourceMissingCount = 0;
    let suspectedSplitCount = 0;
    let reportedOnlyCount = 0;

    for (let round = 0; round < ROUNDS; round += 1) {
      const seed = BASE_SEED + round;
      const { a, b, displayFxExact } = buildRandomViews(seed);
      const diff = diffHoldings(a, b, { displayScale: 2 });

      // 1. USD conservation (exact, zero drift)
      const expectedUsdDelta = subDecimal(b.total.usd, a.total.usd);
      const actualUsdSum = sumDecimals(diff.changes.map((c) => c.usdEffect));
      expect(actualUsdSum, `seed=${seed} USD sum mismatch`).toBe(expectedUsdDelta);
      expect(diff.total.usdDelta, `seed=${seed} total.usdDelta mismatch`).toBe(expectedUsdDelta);

      // Every decomposed row satisfies quantityEffect + priceEffect + fxEffect === usdEffect
      for (const change of diff.changes) {
        if (change.reason === "price" || change.reason === "quantity" || change.reason === "mixed") {
          const decomposedSum = addDecimal(addDecimal(change.quantityEffect, change.priceEffect), change.fxEffect);
          expect(decomposedSum, `seed=${seed} decomposed sum mismatch`).toBe(change.usdEffect);
          if (change.valuationSource === "reported") {
            expect(change.priceEffect, `seed=${seed} reported row must have priceEffect=0`).toBe(ZERO);
            expect(change.note, `seed=${seed} reported row must carry note`).toBe("无单价，无法拆分");
            reportedOnlyCount += 1;
          }
        } else if (change.reason === "valuation-source") {
          valuationSourceCount += 1;
        } else if (change.reason === "tracking-started") {
          trackingStartedCount += 1;
        } else if (change.reason === "source-missing") {
          sourceMissingCount += 1;
        } else if (change.reason === "suspected-corporate-action") {
          suspectedSplitCount += 1;
        }
      }

      // 2. §8-E Display currency & display-fx conservation
      if (a.key.policy.display === "USD") {
        usdDisplayCount += 1;
        expect(diff.displayFx, `seed=${seed} USD must not emit display-fx`).toBeNull();
        expect(diff.total.displayExact).toBe(true);
        expect(diff.total.displayIncomplete).toBe(false);
        for (const change of diff.changes) {
          expect(change.displayEffect?.amount).toBe(change.usdEffect);
        }
      } else if (a.total.display === null || b.total.display === null) {
        missingDisplayFxCount += 1;
        expect(diff.total.displayIncomplete, `seed=${seed} missing displayFx must mark displayIncomplete`).toBe(true);
        expect(diff.total.displayDelta).toBeNull();
        expect(diff.displayFx).toBeNull();
        expect(diff.rounded.display).toBeNull();
      } else {
        const expectedDisplayDelta = subDecimal(b.total.display.amount, a.total.display.amount);
        expect(diff.displayFx, `seed=${seed} non-USD must emit display-fx`).not.toBeNull();
        expect(diff.displayFx?.usdEffect).toBe(ZERO);
        const fxA = (a.total.displayFx as PricePointRecord).price.amount;
        const fxB = (b.total.displayFx as PricePointRecord).price.amount;

        if (displayFxExact) {
          exactNonUsdCount += 1;
          // Explicitly verify Decimal Inexact trap passes on 1/fxA and 1/fxB
          const scaleA = requiredReciprocalScale(fxA);
          const scaleB = requiredReciprocalScale(fxB);
          expect(scaleA).not.toBeNull();
          expect(scaleB).not.toBeNull();
          const invA = divDecimal(ONE, fxA, { scale: scaleA as number, trapInexact: true });
          const invB = divDecimal(ONE, fxB, { scale: scaleB as number, trapInexact: true });
          expect(invA.ok, `seed=${seed} invA trapInexact`).toBe(true);
          expect(invB.ok, `seed=${seed} invB trapInexact`).toBe(true);

          expect(diff.total.displayExact, `seed=${seed} should be displayExact`).toBe(true);
          const nonDisplayFxSum = sumDecimals(
            diff.changes.filter((c) => c.reason !== "display-fx").map((c) => (c.displayEffect as Money).amount),
          );
          const combined = addDecimal(
            (diff.displayFx as NonNullable<typeof diff.displayFx>).displayEffect.amount,
            nonDisplayFxSum,
          );
          expect(combined, `seed=${seed} exact display-fx + items != displayDelta`).toBe(expectedDisplayDelta);
        } else {
          repeatingNonUsdCount += 1;
          // Verify Decimal Inexact trap DOES trap repeating reciprocal
          const invATrap = divDecimal(ONE, fxA, { scale: 28, trapInexact: true });
          const invBTrap = divDecimal(ONE, fxB, { scale: 28, trapInexact: true });
          expect(invATrap.ok && invBTrap.ok, `seed=${seed} repeating fx should trigger inexact trap`).toBe(false);

          // Verify exact BigRational conservation identity
          const rateARat = divRat({ num: 1n, den: 1n }, decToRat(fxA));
          const rateBRat = divRat({ num: 1n, den: 1n }, decToRat(fxB));
          const totalUsdARat = decToRat(a.total.usd);
          const totalUsdBRat = decToRat(b.total.usd);
          const expectedDeltaRat = subRat(mulRat(totalUsdBRat, rateBRat), mulRat(totalUsdARat, rateARat));

          let ratAcc = mulRat(totalUsdARat, subRat(rateBRat, rateARat));
          for (const c of diff.changes) {
            if (c.reason === "display-fx") continue;
            ratAcc = addRat(ratAcc, mulRat(decToRat(c.usdEffect), rateBRat));
          }
          expect(ratAcc.num, `seed=${seed} rational numerator mismatch`).toBe(expectedDeltaRat.num);
          expect(ratAcc.den, `seed=${seed} rational denominator mismatch`).toBe(expectedDeltaRat.den);
        }
      }

      // 3. §8-F Display-layer largest-remainder rounding across scale = 0, 2, 4
      for (const scale of SCALES) {
        const scaledDiff = scale === 2 ? diff : diffHoldings(a, b, { displayScale: scale });
        const ulp = ulpAtScale(scale);

        // USD rounding assertions
        const expectedRoundedUsdTotal = roundDecimal(expectedUsdDelta, scale, "half-even");
        expect(expectedRoundedUsdTotal.ok).toBe(true);
        const roundedUsdSum = sumDecimals(scaledDiff.rounded.usd.rows);
        expect(roundedUsdSum, `seed=${seed} scale=${scale} USD rounded sum`).toBe(scaledDiff.rounded.usd.totalDelta);
        expect(scaledDiff.rounded.usd.totalDelta, `seed=${seed} scale=${scale} USD rounded total`).toBe(
          expectedRoundedUsdTotal.ok ? expectedRoundedUsdTotal.value : ZERO,
        );
        expect(scaledDiff.rounded.usd.rows.length).toBe(scaledDiff.changes.length);
        for (let i = 0; i < scaledDiff.changes.length; i += 1) {
          const exactVal = scaledDiff.changes[i]?.usdEffect as Decimal;
          const roundedVal = scaledDiff.rounded.usd.rows[i] as Decimal;
          const errAmt = absDecimal(subDecimal(roundedVal, exactVal));
          expect(compareDecimal(errAmt, ulp), `seed=${seed} scale=${scale} USD row[${i}] err >= 1 ULP`).toBeLessThan(0);
        }

        // Display currency rounding assertions
        if (!scaledDiff.total.displayIncomplete && scaledDiff.rounded.display !== null && b.total.display && a.total.display) {
          const expectedDisplayDelta = subDecimal(b.total.display.amount, a.total.display.amount);
          const expectedRoundedDisplayTotal = roundDecimal(expectedDisplayDelta, scale, "half-even");
          expect(expectedRoundedDisplayTotal.ok).toBe(true);

          const dispRows = scaledDiff.rounded.display.rows.map((r) => r.amount);
          const roundedDispSum = sumDecimals(dispRows);
          expect(roundedDispSum, `seed=${seed} scale=${scale} display rounded sum`).toBe(
            scaledDiff.rounded.display.totalDelta.amount,
          );
          expect(scaledDiff.rounded.display.totalDelta.amount, `seed=${seed} scale=${scale} display rounded total`).toBe(
            expectedRoundedDisplayTotal.ok ? expectedRoundedDisplayTotal.value : ZERO,
          );
          expect(dispRows.length).toBe(scaledDiff.changes.length);
          for (let i = 0; i < scaledDiff.changes.length; i += 1) {
            const displayEffect = scaledDiff.changes[i]?.displayEffect;
            if (!displayEffect) {
              throw new Error(`seed=${seed} scale=${scale} missing displayEffect at index ${i}`);
            }
            const exactVal = displayEffect.amount;
            const roundedVal = dispRows[i] as Decimal;
            const errAmt = absDecimal(subDecimal(roundedVal, exactVal));
            expect(compareDecimal(errAmt, ulp), `seed=${seed} scale=${scale} display row[${i}] err >= 1 ULP`).toBeLessThan(0);
          }
        }
      }
    }

    // Confirm all branches were meaningfully exercised across the 1,000 rounds
    expect(usdDisplayCount).toBeGreaterThan(200);
    expect(exactNonUsdCount).toBeGreaterThan(300);
    expect(repeatingNonUsdCount).toBeGreaterThan(150);
    expect(missingDisplayFxCount).toBeGreaterThan(20);
    expect(valuationSourceCount).toBeGreaterThan(50);
    expect(trackingStartedCount).toBeGreaterThan(50);
    expect(sourceMissingCount).toBeGreaterThan(50);
    expect(suspectedSplitCount).toBeGreaterThan(10);
    expect(reportedOnlyCount).toBeGreaterThan(50);
  });

  it("decomposes normal daily quantity, price, and FX changes identically on real SQLite holdingsAt views (including non-USD cash)", async () => {
    const { dbPath, writer } = await createTestLedger();
    try {
      const { repo } = writer;
      const hkdCash = repo.insertInstrument({
        class: "cash",
        symbol: "HKD",
        venue: "",
        market: "OTHER",
        currency: ccy("HKD"),
        name: "Hong Kong Dollar",
      });
      const usdCash = repo.insertInstrument({
        class: "cash",
        symbol: "USD",
        venue: "",
        market: "OTHER",
        currency: ccy("USD"),
        name: "US Dollar",
      });
      const tencent = repo.insertInstrument({
        class: "equity",
        symbol: "00700",
        venue: "XHKG",
        market: "HK",
        currency: ccy("HKD"),
        name: "Tencent",
      });
      const acct = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "hk-main" },
        label: "HK Broker",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const aliasTencent = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "00700" });
      const aliasHkd = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "HKD" });
      const aliasUsd = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "USD" });
      repo.insertAliasBinding({
        aliasId: aliasTencent.id,
        recordedAt: inst("2026-03-01T01:00:00.000Z"),
        instrumentId: tencent.id,
        by: { kind: "user" },
      });
      repo.insertAliasBinding({
        aliasId: aliasHkd.id,
        recordedAt: inst("2026-03-01T01:00:00.000Z"),
        instrumentId: hkdCash.id,
        by: { kind: "user" },
      });
      repo.insertAliasBinding({
        aliasId: aliasUsd.id,
        recordedAt: inst("2026-03-01T01:00:00.000Z"),
        instrumentId: usdCash.id,
        by: { kind: "user" },
      });

      // Day 1 capture (slot 2026-03-09) — NO reported price/value so holdingsAt uses market quotes on both days
      const run1 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-09",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-03-09T23:00:00.000Z"),
        endedAt: inst("2026-03-09T23:00:05.000Z"),
      });
      repo.insertCapture({
        accountId: acct.id,
        asOf: inst("2026-03-09T23:00:02.000Z"),
        recordedAt: inst("2026-03-09T23:00:03.000Z"),
        slot: "2026-03-09",
        sourceAsOf: inst("2026-03-09T22:55:00.000Z"),
        origin: { kind: "run", runId: run1.id },
        outcome: {
          status: "ok",
          reportedTotal: null,
          lines: [
            { lineNo: 1, aliasId: aliasTencent.id, bucket: "main", qty: dec("100") },
            { lineNo: 2, aliasId: aliasHkd.id, bucket: "cash", qty: dec("1000") },
            { lineNo: 3, aliasId: aliasUsd.id, bucket: "cash", qty: dec("500") },
          ],
        },
      });
      // Day 2 capture (slot 2026-03-10): bought 20 Tencent, spent 8000 HKD cash, added 100 USD cash
      const run2 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-10",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-03-10T23:00:00.000Z"),
        endedAt: inst("2026-03-10T23:00:05.000Z"),
      });
      repo.insertCapture({
        accountId: acct.id,
        asOf: inst("2026-03-10T23:00:02.000Z"),
        recordedAt: inst("2026-03-10T23:00:03.000Z"),
        slot: "2026-03-10",
        sourceAsOf: inst("2026-03-10T22:55:00.000Z"),
        origin: { kind: "run", runId: run2.id },
        outcome: {
          status: "ok",
          reportedTotal: null,
          lines: [
            { lineNo: 1, aliasId: aliasTencent.id, bucket: "main", qty: dec("120") },
            { lineNo: 2, aliasId: aliasHkd.id, bucket: "cash", qty: dec("2000") },
            { lineNo: 3, aliasId: aliasUsd.id, bucket: "cash", qty: dec("600") },
          ],
        },
      });

      // Prices & FX on Day 1 and Day 2
      repo.insertPricePoint({
        instrumentId: tencent.id,
        asOf: inst("2026-03-09T08:00:00.000Z"),
        recordedAt: inst("2026-03-09T08:05:00.000Z"),
        connectorId: 2,
        price: { amount: dec("400"), currency: ccy("HKD") },
      });
      repo.insertPricePoint({
        instrumentId: tencent.id,
        asOf: inst("2026-03-10T08:00:00.000Z"),
        recordedAt: inst("2026-03-10T08:05:00.000Z"),
        connectorId: 2,
        price: { amount: dec("410"), currency: ccy("HKD") },
      });
      repo.insertPricePoint({
        instrumentId: hkdCash.id,
        asOf: inst("2026-03-09T08:00:00.000Z"),
        recordedAt: inst("2026-03-09T08:05:00.000Z"),
        connectorId: 2,
        price: { amount: dec("0.125"), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: hkdCash.id,
        asOf: inst("2026-03-10T08:00:00.000Z"),
        recordedAt: inst("2026-03-10T08:05:00.000Z"),
        connectorId: 2,
        price: { amount: dec("0.128"), currency: ccy("USD") },
      });

      const reader = openLedgerReader(dbPath);
      try {
        const knownAt = inst("2026-03-11T00:00:00.000Z");
        const policy = defaultPolicy({ display: ccy("USD") });
        const viewA = holdingsAt(reader, { cutoff: inst("2026-03-09T23:59:00.000Z"), knownAt, slot: "2026-03-09", policy });
        const viewB = holdingsAt(reader, { cutoff: inst("2026-03-10T23:59:00.000Z"), knownAt, slot: "2026-03-10", policy });

        const diff = diffHoldings(viewA, viewB);

        // Tencent:
        // qtyEffect   = (120 - 100) * 400 * 0.125 = 1000
        // priceEffect = 120 * (410 - 400) * 0.125 = 150
        // fxEffect    = 120 * 410 * (0.128 - 0.125) = 147.6
        // usdEffect   = 1297.6
        const tencentChange = diff.changes.find(
          (c): c is DecomposedHoldingChange =>
            (c.reason === "mixed" || c.reason === "price" || c.reason === "quantity") && c.holding.symbol === "00700",
        );
        expect(tencentChange).toBeDefined();
        expect(tencentChange?.reason).toBe("mixed");
        expect(tencentChange?.quantityEffect).toBe("1000");
        expect(tencentChange?.priceEffect).toBe("150");
        expect(tencentChange?.fxEffect).toBe("147.6");
        expect(tencentChange?.usdEffect).toBe("1297.6");

        // HKD cash (non-USD cash: unitPrice = 1, NOT fx^2):
        // qtyEffect = (2000 - 1000) * 1 * 0.125 = 125
        // priceEffect = 0
        // fxEffect = 2000 * 1 * (0.128 - 0.125) = 6
        // usdEffect = 131
        const hkdChange = diff.changes.find(
          (c): c is DecomposedHoldingChange =>
            (c.reason === "mixed" || c.reason === "price" || c.reason === "quantity") && c.holding.symbol === "HKD",
        );
        expect(hkdChange).toBeDefined();
        expect(hkdChange?.quantityEffect).toBe("125");
        expect(hkdChange?.priceEffect).toBe("0");
        expect(hkdChange?.fxEffect).toBe("6");
        expect(hkdChange?.usdEffect).toBe("131");

        // USD cash: +100
        const usdChange = diff.changes.find(
          (c): c is DecomposedHoldingChange => c.reason === "quantity" && c.holding.symbol === "USD",
        );
        expect(usdChange?.quantityEffect).toBe("100");
        expect(usdChange?.priceEffect).toBe("0");
        expect(usdChange?.fxEffect).toBe("0");
        expect(usdChange?.usdEffect).toBe("100");

        expect(sumDecimals(diff.changes.map((c) => c.usdEffect))).toBe(subDecimal(viewB.total.usd, viewA.total.usd));
        expect(serializeHoldingsDiff(diff)).toBe(serializeHoldingsDiff(diffHoldings(viewA, viewB)));

        // §8-E: Same SQLite ledger viewed in display currency HKD (exact reciprocal 1/0.125 = 8, 1/0.128 = 7.8125)
        const hkdPolicy = defaultPolicy({ display: ccy("HKD") });
        const viewAHkd = holdingsAt(reader, {
          cutoff: inst("2026-03-09T23:59:00.000Z"),
          knownAt,
          slot: "2026-03-09",
          policy: hkdPolicy,
        });
        const viewBHkd = holdingsAt(reader, {
          cutoff: inst("2026-03-10T23:59:00.000Z"),
          knownAt,
          slot: "2026-03-10",
          policy: hkdPolicy,
        });
        const diffHkd = diffHoldings(viewAHkd, viewBHkd);
        expect(diffHkd.displayFx).not.toBeNull();
        expect(diffHkd.total.displayExact).toBe(true);
        // viewAHkd.total.usd = 40000*0.125 + 1000*0.125 + 500 = 5625
        // displayFxEffect = 5625 * (7.8125 - 8) = 5625 * (-0.1875) = -1054.6875
        expect(diffHkd.displayFx?.displayEffect.amount).toBe("-1054.6875");
        expect(sumDecimals(diffHkd.changes.map((c) => (c.displayEffect as Money).amount))).toBe(
          subDecimal((viewBHkd.total.display as Money).amount, (viewAHkd.total.display as Money).amount),
        );
      } finally {
        reader.close();
      }
    } finally {
      writer.close();
    }
  });

  it("rejects mismatched knownAt by default and emits instrument-changed (never price) when allowDifferentKnownAt is true", async () => {
    const { dbPath, writer } = await createTestLedger();
    try {
      const { repo } = writer;
      const cnyCash = repo.insertInstrument({
        class: "cash",
        symbol: "CNY",
        venue: "",
        market: "OTHER",
        currency: ccy("CNY"),
        name: "CNY",
      });
      const hkdCash = repo.insertInstrument({
        class: "cash",
        symbol: "HKD",
        venue: "",
        market: "OTHER",
        currency: ccy("HKD"),
        name: "HKD",
      });
      const pingAnA = repo.insertInstrument({
        class: "equity",
        symbol: "601318",
        venue: "XSHG",
        market: "CN",
        currency: ccy("CNY"),
        name: "中国平安(A)",
      });
      const pingAnH = repo.insertInstrument({
        class: "equity",
        symbol: "02318",
        venue: "XHKG",
        market: "HK",
        currency: ccy("HKD"),
        name: "中国平安(H)",
      });
      const acct = repo.insertAccount({
        source: { kind: "manual" },
        label: "平安证券截图",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const alias = repo.insertAlias({ scope: { kind: "account", ref: String(acct.id) }, rawKey: "中国平安" });

      // Initially bound to A-share at T1, then re-bound by user to H-share at T2
      repo.insertAliasBinding({
        aliasId: alias.id,
        recordedAt: inst("2026-03-05T01:00:00.000Z"),
        instrumentId: pingAnA.id,
        by: { kind: "connector", connectorId: 1 },
      });
      repo.insertAliasBinding({
        aliasId: alias.id,
        recordedAt: inst("2026-03-11T01:00:00.000Z"),
        instrumentId: pingAnH.id,
        by: { kind: "user" },
      });

      repo.insertCapture({
        accountId: acct.id,
        asOf: inst("2026-03-05T08:00:00.000Z"),
        recordedAt: inst("2026-03-05T08:01:00.000Z"),
        sourceAsOf: inst("2026-03-05T07:55:00.000Z"),
        origin: { kind: "import", draftId: "draft-1" },
        outcome: {
          status: "ok",
          reportedTotal: null,
          lines: [{ lineNo: 1, aliasId: alias.id, bucket: "main", qty: dec("1000") }],
        },
      });
      repo.insertPricePoint({
        instrumentId: pingAnA.id,
        asOf: inst("2026-03-10T07:00:00.000Z"),
        recordedAt: inst("2026-03-10T07:05:00.000Z"),
        connectorId: 2,
        price: { amount: dec("50"), currency: ccy("CNY") },
      });
      repo.insertPricePoint({
        instrumentId: pingAnH.id,
        asOf: inst("2026-03-10T08:00:00.000Z"),
        recordedAt: inst("2026-03-10T08:05:00.000Z"),
        connectorId: 2,
        price: { amount: dec("45"), currency: ccy("HKD") },
      });
      repo.insertPricePoint({
        instrumentId: cnyCash.id,
        asOf: inst("2026-03-10T08:00:00.000Z"),
        recordedAt: inst("2026-03-10T08:05:00.000Z"),
        connectorId: 2,
        price: { amount: dec("0.14"), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: hkdCash.id,
        asOf: inst("2026-03-10T08:00:00.000Z"),
        recordedAt: inst("2026-03-10T08:05:00.000Z"),
        connectorId: 2,
        price: { amount: dec("0.128"), currency: ccy("USD") },
      });

      const reader = openLedgerReader(dbPath);
      try {
        const policy = defaultPolicy();
        const viewT1 = holdingsAt(reader, {
          cutoff: inst("2026-03-10T23:00:00.000Z"),
          knownAt: inst("2026-03-10T23:00:00.000Z"),
          slot: "2026-03-10",
          policy,
        });
        const viewT2 = holdingsAt(reader, {
          cutoff: inst("2026-03-10T23:00:00.000Z"),
          knownAt: inst("2026-03-11T12:00:00.000Z"),
          slot: "2026-03-10",
          policy,
        });

        // Default rejects mismatched knownAt
        expect(() => diffHoldings(viewT1, viewT2)).toThrow(LedgerValidationError);
        try {
          diffHoldings(viewT1, viewT2);
        } catch (err) {
          expect(err).toBeInstanceOf(LedgerValidationError);
          expect((err as LedgerValidationError).code).toBe("MISMATCHED_KNOWN_AT");
        }

        // Explicit opt-in produces instrument-changed, NOT price
        const crossDiff = diffHoldings(viewT1, viewT2, { allowDifferentKnownAt: true });
        expect(crossDiff.changes).toHaveLength(1);
        const item = crossDiff.changes[0];
        expect(item?.reason).toBe("instrument-changed");
        if (item?.reason === "instrument-changed") {
          expect(item.beforeInstrumentId).toBe(pingAnA.id);
          expect(item.afterInstrumentId).toBe(pingAnH.id);
          // 1000 * 45 * 0.128 - 1000 * 50 * 0.14 = 5760 - 7000 = -1240
          expect(item.usdEffect).toBe("-1240");
        }
        expect(crossDiff.total.priceEffect).toBe("0");
        expect(sumDecimals(crossDiff.changes.map((c) => c.usdEffect))).toBe(subDecimal(viewT2.total.usd, viewT1.total.usd));
      } finally {
        reader.close();
      }
    } finally {
      writer.close();
    }
  });

  it("emits §8-D valuation-source when a holding switches from same-day reported to next-day market price", async () => {
    const { dbPath, writer } = await createTestLedger();
    try {
      const { repo } = writer;
      const aapl = repo.insertInstrument({
        class: "equity",
        symbol: "AAPL",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Apple",
      });
      const acct = repo.insertAccount({
        source: { kind: "manual" },
        label: "Manual US",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const alias = repo.insertAlias({ scope: { kind: "account", ref: String(acct.id) }, rawKey: "AAPL" });
      repo.insertAliasBinding({
        aliasId: alias.id,
        recordedAt: inst("2026-03-01T01:00:00.000Z"),
        instrumentId: aapl.id,
        by: { kind: "user" },
      });

      // Capture on 2026-03-10 (Asia/Shanghai) with broker reported value = $10,120
      repo.insertCapture({
        accountId: acct.id,
        asOf: inst("2026-03-10T06:00:00.000Z"),
        recordedAt: inst("2026-03-10T06:01:00.000Z"),
        sourceAsOf: inst("2026-03-10T05:50:00.000Z"),
        origin: { kind: "import", draftId: "draft-d" },
        outcome: {
          status: "ok",
          reportedTotal: null,
          lines: [
            {
              lineNo: 1,
              aliasId: alias.id,
              bucket: "main",
              qty: dec("50"),
              reportedValue: { amount: dec("10120"), currency: ccy("USD") },
            },
          ],
        },
      });
      // Market close price on 2026-03-11: $205 -> $10,250
      repo.insertPricePoint({
        instrumentId: aapl.id,
        asOf: inst("2026-03-11T20:00:00.000Z"),
        recordedAt: inst("2026-03-11T20:05:00.000Z"),
        connectorId: 2,
        price: { amount: dec("205"), currency: ccy("USD") },
      });

      const reader = openLedgerReader(dbPath);
      try {
        const knownAt = inst("2026-03-12T00:00:00.000Z");
        const policy = defaultPolicy();
        // Same day as capture -> valuationSource = "reported"
        const viewDay1 = holdingsAt(reader, { cutoff: inst("2026-03-10T15:00:00.000Z"), knownAt, slot: "2026-03-10", policy });
        // Next day -> valuationSource = "market"
        const viewDay2 = holdingsAt(reader, { cutoff: inst("2026-03-11T22:00:00.000Z"), knownAt, slot: "2026-03-11", policy });

        expect(viewDay1.positions[0]?.valuationSource).toBe("reported");
        expect(viewDay2.positions[0]?.valuationSource).toBe("market");

        const diff = diffHoldings(viewDay1, viewDay2);
        expect(diff.changes).toHaveLength(1);
        const item = diff.changes[0];
        expect(item?.reason).toBe("valuation-source");
        if (item?.reason === "valuation-source") {
          expect(item.fromSource).toBe("reported");
          expect(item.toSource).toBe("market");
          expect(item.usdEffect).toBe("130");
        }
        expect(diff.total.priceEffect).toBe("0");
        expect(sumDecimals(diff.changes.map((c) => c.usdEffect))).toBe(subDecimal(viewDay2.total.usd, viewDay1.total.usd));
      } finally {
        reader.close();
      }
    } finally {
      writer.close();
    }
  });

  it("handles tracking-started, priced/unpriced transitions, source-missing, and reported-only (无单价，无法拆分) via SQLite", async () => {
    const { dbPath, writer } = await createTestLedger();
    try {
      const { repo } = writer;
      const msft = repo.insertInstrument({
        class: "equity",
        symbol: "MSFT",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Microsoft",
      });
      const nvda = repo.insertInstrument({
        class: "equity",
        symbol: "NVDA",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Nvidia",
      });
      const fund = repo.insertInstrument({
        class: "fund",
        symbol: "FUND1",
        venue: "",
        market: "OTHER",
        currency: ccy("USD"),
        name: "Private Fund",
      });

      const acctNew = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "acct-new" },
        label: "New Account",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const acctMain = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "acct-main" },
        label: "Main Account",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const aliasMsft = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "MSFT" });
      const aliasNvda = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "NVDA" });
      const aliasFund = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "FUND1" });
      for (const [aliasId, instrumentId] of [
        [aliasMsft.id, msft.id],
        [aliasNvda.id, nvda.id],
        [aliasFund.id, fund.id],
      ] as const) {
        repo.insertAliasBinding({
          aliasId,
          recordedAt: inst("2026-03-01T01:00:00.000Z"),
          instrumentId,
          by: { kind: "user" },
        });
      }

      // Day 1: acctNew has NO capture yet (never-captured); acctMain has NVDA (unpriced — no price yet!) and FUND1 (reported value only)
      const run1 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-10",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-03-10T06:00:00.000Z"),
        endedAt: inst("2026-03-10T06:00:05.000Z"),
      });
      repo.insertCapture({
        accountId: acctMain.id,
        asOf: inst("2026-03-10T06:00:02.000Z"),
        recordedAt: inst("2026-03-10T06:00:03.000Z"),
        slot: "2026-03-10",
        sourceAsOf: inst("2026-03-10T05:55:00.000Z"),
        origin: { kind: "run", runId: run1.id },
        outcome: {
          status: "ok",
          reportedTotal: null,
          lines: [
            { lineNo: 1, aliasId: aliasNvda.id, bucket: "main", qty: dec("10") },
            {
              lineNo: 2,
              aliasId: aliasFund.id,
              bucket: "main",
              qty: dec("100"),
              reportedValue: { amount: dec("2500"), currency: ccy("USD") },
            },
          ],
        },
      });

      // Day 2: acctNew gets its first capture (MSFT -> tracking-started, NOT opened!);
      // NVDA receives its first market price (-> priced, NOT opened!);
      // FUND1 has new same-day reported value = $2,750 (-> quantity + "无单价，无法拆分")
      const run2 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-11",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-03-11T06:00:00.000Z"),
        endedAt: inst("2026-03-11T06:00:05.000Z"),
      });
      repo.insertCapture({
        accountId: acctNew.id,
        asOf: inst("2026-03-11T06:00:02.000Z"),
        recordedAt: inst("2026-03-11T06:00:03.000Z"),
        slot: "2026-03-11",
        sourceAsOf: inst("2026-03-11T05:55:00.000Z"),
        origin: { kind: "run", runId: run2.id },
        outcome: {
          status: "ok",
          reportedTotal: null,
          lines: [{ lineNo: 1, aliasId: aliasMsft.id, bucket: "main", qty: dec("5") }],
        },
      });
      repo.insertCapture({
        accountId: acctMain.id,
        asOf: inst("2026-03-11T06:00:02.000Z"),
        recordedAt: inst("2026-03-11T06:00:03.000Z"),
        slot: "2026-03-11",
        sourceAsOf: inst("2026-03-11T05:55:00.000Z"),
        origin: { kind: "run", runId: run2.id },
        outcome: {
          status: "ok",
          reportedTotal: null,
          lines: [
            { lineNo: 1, aliasId: aliasNvda.id, bucket: "main", qty: dec("10") },
            {
              lineNo: 2,
              aliasId: aliasFund.id,
              bucket: "main",
              qty: dec("100"),
              reportedValue: { amount: dec("2750"), currency: ccy("USD") },
            },
          ],
        },
      });
      repo.insertPricePoint({
        instrumentId: msft.id,
        asOf: inst("2026-03-11T05:00:00.000Z"),
        recordedAt: inst("2026-03-11T05:05:00.000Z"),
        connectorId: 2,
        price: { amount: dec("400"), currency: ccy("USD") },
      });
      repo.insertPricePoint({
        instrumentId: nvda.id,
        asOf: inst("2026-03-11T05:00:00.000Z"),
        recordedAt: inst("2026-03-11T05:05:00.000Z"),
        connectorId: 2,
        price: { amount: dec("120"), currency: ccy("USD") },
      });

      const reader = openLedgerReader(dbPath);
      try {
        const knownAt = inst("2026-03-12T00:00:00.000Z");
        const policy = defaultPolicy();
        const view1 = holdingsAt(reader, { cutoff: inst("2026-03-10T15:00:00.000Z"), knownAt, slot: "2026-03-10", policy });
        const view2 = holdingsAt(reader, { cutoff: inst("2026-03-11T15:00:00.000Z"), knownAt, slot: "2026-03-11", policy });

        const diff = diffHoldings(view1, view2);

        const trackingItem = diff.changes.find((c) => c.reason === "tracking-started");
        expect(trackingItem).toBeDefined();
        if (trackingItem?.reason === "tracking-started") {
          expect(trackingItem.holding.accountId).toBe(acctNew.id);
          expect(trackingItem.usdEffect).toBe("2000");
        }
        expect(diff.changes.some((c) => c.reason === "opened")).toBe(false);

        const pricedItem = diff.changes.find((c) => c.reason === "priced");
        expect(pricedItem).toBeDefined();
        if (pricedItem?.reason === "priced") {
          expect(pricedItem.holding.symbol).toBe("NVDA");
          expect(pricedItem.usdEffect).toBe("1200");
        }

        const fundItem = diff.changes.find((c) => c.reason === "quantity" && c.holding.symbol === "FUND1");
        expect(fundItem).toBeDefined();
        if (fundItem?.reason === "quantity") {
          expect(fundItem.quantityEffect).toBe("250");
          expect(fundItem.priceEffect).toBe("0");
          expect(fundItem.fxEffect).toBe("0");
          expect(fundItem.usdEffect).toBe("250");
          expect(fundItem.note).toBe("无单价，无法拆分");
        }

        // Reverse diff checks unpriced transition (priced -> unpriced) & source-missing (ok -> never-captured)
        const reverseDiff = diffHoldings(view2, view1);
        const unpricedItem = reverseDiff.changes.find((c) => c.reason === "unpriced");
        expect(unpricedItem).toBeDefined();
        if (unpricedItem?.reason === "unpriced") {
          expect(unpricedItem.usdEffect).toBe("-1200");
        }
        const sourceMissingItem = reverseDiff.changes.find((c) => c.reason === "source-missing");
        expect(sourceMissingItem).toBeDefined();
        if (sourceMissingItem?.reason === "source-missing") {
          expect(sourceMissingItem.accountId).toBe(acctNew.id);
          expect(sourceMissingItem.usdEffect).toBe("-2000");
        }
        expect(sumDecimals(reverseDiff.changes.map((c) => c.usdEffect))).toBe(subDecimal(view1.total.usd, view2.total.usd));
      } finally {
        reader.close();
      }
    } finally {
      writer.close();
    }
  });

  it("detects suspected-corporate-action (2:1 split & 1:10 reverse split within ±10% value) without false positives (>10% or covered by corporate_action)", async () => {
    const { dbPath, writer } = await createTestLedger();
    try {
      const { repo } = writer;
      const splitStock = repo.insertInstrument({
        class: "equity",
        symbol: "SPLT",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Split Corp",
      });
      const revStock = repo.insertInstrument({
        class: "equity",
        symbol: "REVS",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Reverse Corp",
      });
      const buyMoreStock = repo.insertInstrument({
        class: "equity",
        symbol: "BUYM",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Buy More Corp",
      });
      const knownSplitStock = repo.insertInstrument({
        class: "equity",
        symbol: "KNWN",
        venue: "XNAS",
        market: "US",
        currency: ccy("USD"),
        name: "Known Split Corp",
      });

      const acctConn = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "conn-ca" },
        label: "Connector CA",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });
      const acctManual = repo.insertAccount({
        source: { kind: "manual" },
        label: "Manual CA",
        createdAt: inst("2026-03-01T00:00:00.000Z"),
      });

      const aliasSplt = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "SPLT" });
      const aliasRevs = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "REVS" });
      const aliasBuym = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "BUYM" });
      const aliasKnwn = repo.insertAlias({ scope: { kind: "account", ref: String(acctManual.id) }, rawKey: "KNWN" });
      for (const [aliasId, instrumentId] of [
        [aliasSplt.id, splitStock.id],
        [aliasRevs.id, revStock.id],
        [aliasBuym.id, buyMoreStock.id],
        [aliasKnwn.id, knownSplitStock.id],
      ] as const) {
        repo.insertAliasBinding({
          aliasId,
          recordedAt: inst("2026-03-01T01:00:00.000Z"),
          instrumentId,
          by: { kind: "user" },
        });
      }

      // Day 1 captures
      const run1 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-10",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-03-10T22:00:00.000Z"),
        endedAt: inst("2026-03-10T22:00:05.000Z"),
      });
      repo.insertCapture({
        accountId: acctConn.id,
        asOf: inst("2026-03-10T22:00:02.000Z"),
        recordedAt: inst("2026-03-10T22:00:03.000Z"),
        slot: "2026-03-10",
        sourceAsOf: inst("2026-03-10T21:55:00.000Z"),
        origin: { kind: "run", runId: run1.id },
        outcome: {
          status: "ok",
          reportedTotal: null,
          lines: [
            { lineNo: 1, aliasId: aliasSplt.id, bucket: "main", qty: dec("100") },
            { lineNo: 2, aliasId: aliasRevs.id, bucket: "main", qty: dec("1000") },
            { lineNo: 3, aliasId: aliasBuym.id, bucket: "main", qty: dec("100") },
          ],
        },
      });
      repo.insertCapture({
        accountId: acctManual.id,
        asOf: inst("2026-03-05T22:00:00.000Z"),
        recordedAt: inst("2026-03-05T22:01:00.000Z"),
        sourceAsOf: inst("2026-03-05T21:55:00.000Z"),
        origin: { kind: "import", draftId: "manual-ca-1" },
        outcome: {
          status: "ok",
          reportedTotal: null,
          lines: [{ lineNo: 1, aliasId: aliasKnwn.id, bucket: "main", qty: dec("100") }],
        },
      });

      // Day 2 connector capture:
      // SPLT: 100 -> 200, price 100 -> 51 (value 10000 -> 10200, +2% <= 10%) => suspected 2:1 split!
      // REVS: 1000 -> 100, price 5 -> 48 (value 5000 -> 4800, -4% <= 10%) => suspected 1:10 reverse split!
      // BUYM: 100 -> 200, price 100 -> 60 (value 10000 -> 12000, +20% > 10%) => NOT suspected split!
      const run2 = repo.insertRun({
        scheduleId: "daily",
        slot: "2026-03-11",
        triggerKind: "scheduled",
        state: "succeeded",
        startedAt: inst("2026-03-11T22:00:00.000Z"),
        endedAt: inst("2026-03-11T22:00:05.000Z"),
      });
      repo.insertCapture({
        accountId: acctConn.id,
        asOf: inst("2026-03-11T22:00:02.000Z"),
        recordedAt: inst("2026-03-11T22:00:03.000Z"),
        slot: "2026-03-11",
        sourceAsOf: inst("2026-03-11T21:55:00.000Z"),
        origin: { kind: "run", runId: run2.id },
        outcome: {
          status: "ok",
          reportedTotal: null,
          lines: [
            { lineNo: 1, aliasId: aliasSplt.id, bucket: "main", qty: dec("200") },
            { lineNo: 2, aliasId: aliasRevs.id, bucket: "main", qty: dec("100") },
            { lineNo: 3, aliasId: aliasBuym.id, bucket: "main", qty: dec("200") },
          ],
        },
      });

      // Recorded corporate_action for KNWN on 2026-03-11 (2:1 split) so manual account is already adjusted
      repo.insertCorporateAction({
        instrumentId: knownSplitStock.id,
        effectiveDate: "2026-03-11",
        recordedAt: inst("2026-03-11T08:00:00.000Z"),
        kind: "split",
        ratioNum: dec("2"),
        ratioDen: dec("1"),
        connectorId: 2,
      });

      // Prices on Day 1 and Day 2
      const priceEntries = [
        [splitStock.id, "2026-03-10T20:00:00.000Z", "100"],
        [splitStock.id, "2026-03-11T20:00:00.000Z", "51"],
        [revStock.id, "2026-03-10T20:00:00.000Z", "5"],
        [revStock.id, "2026-03-11T20:00:00.000Z", "48"],
        [buyMoreStock.id, "2026-03-10T20:00:00.000Z", "100"],
        [buyMoreStock.id, "2026-03-11T20:00:00.000Z", "60"],
        [knownSplitStock.id, "2026-03-10T20:00:00.000Z", "80"],
        [knownSplitStock.id, "2026-03-11T20:00:00.000Z", "40"],
      ] as const;
      for (const [instrumentId, asOfStr, amt] of priceEntries) {
        repo.insertPricePoint({
          instrumentId,
          asOf: inst(asOfStr),
          recordedAt: inst(asOfStr),
          connectorId: 2,
          price: { amount: dec(amt), currency: ccy("USD") },
        });
      }

      const reader = openLedgerReader(dbPath);
      try {
        const knownAt = inst("2026-03-12T00:00:00.000Z");
        const policy = defaultPolicy({ dayTz: "America/New_York" });
        const view1 = holdingsAt(reader, { cutoff: inst("2026-03-10T23:00:00.000Z"), knownAt, slot: "2026-03-10", policy });
        const view2 = holdingsAt(reader, { cutoff: inst("2026-03-11T23:00:00.000Z"), knownAt, slot: "2026-03-11", policy });

        const diff = diffHoldings(view1, view2);

        const spltItem = diff.changes.find((c) => c.reason === "suspected-corporate-action" && c.holding.symbol === "SPLT");
        expect(spltItem).toBeDefined();
        if (spltItem?.reason === "suspected-corporate-action") {
          expect(spltItem.ratio).toEqual([2, 1]);
          expect(spltItem.direction).toBe("split");
          expect(spltItem.usdEffect).toBe("200");
        }

        const revsItem = diff.changes.find((c) => c.reason === "suspected-corporate-action" && c.holding.symbol === "REVS");
        expect(revsItem).toBeDefined();
        if (revsItem?.reason === "suspected-corporate-action") {
          expect(revsItem.ratio).toEqual([1, 10]);
          expect(revsItem.direction).toBe("reverse-split");
          expect(revsItem.usdEffect).toBe("-200");
        }

        // BUYM (>10% value change) must NOT be flagged as suspected-corporate-action
        const buymItem = diff.changes.find(
          (c) => c.reason !== "display-fx" && c.reason !== "source-missing" && c.holding.symbol === "BUYM",
        );
        expect(buymItem?.reason).toBe("mixed");

        // KNWN (already explained by recorded corporate_action) must NOT be flagged as suspected-corporate-action
        expect(diff.changes.some((c) => c.reason === "suspected-corporate-action" && c.holding.symbol === "KNWN")).toBe(false);

        // Total USD still strictly conserved
        expect(sumDecimals(diff.changes.map((c) => c.usdEffect))).toBe(subDecimal(view2.total.usd, view1.total.usd));
      } finally {
        reader.close();
      }
    } finally {
      writer.close();
    }
  });

  it("eliminates penny rounding drift via §8-F largest-remainder allocation in roundChangesForDisplay", () => {
    // Classic 1-cent drift: 0.004 + 0.004 + 0.004 = 0.012 -> naive rounding gives 0 + 0 + 0 = 0 instead of 0.01
    const res = roundChangesForDisplay([dec("0.004"), dec("0.004"), dec("0.004")], 2);
    expect(res.scale).toBe(2);
    expect(res.totalDelta).toBe("0.01");
    expect(sumDecimals(res.rows)).toBe("0.01");
    expect(res.rows).toEqual(["0.01", "0", "0"]);

    // Mixed positive & negative items with exact items never perturbed
    const mixed = roundChangesForDisplay([dec("1"), dec("-0.004"), dec("-0.004"), dec("-0.004")], 2);
    expect(mixed.rows[0]).toBe("1");
    expect(mixed.totalDelta).toBe("0.99");
    expect(sumDecimals(mixed.rows)).toBe("0.99");
    expect(isZeroDecimal(subDecimal(sumDecimals(mixed.rows), mixed.totalDelta))).toBe(true);
  });

  it("strictly validates malformed inputs with LedgerValidationError and never throws native TypeError", () => {
    const { a, b } = buildRandomViews(42);

    const expectLedgerErr = (fn: () => unknown, expectedCode?: string) => {
      try {
        fn();
        throw new Error("Expected LedgerValidationError to be thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(LedgerValidationError);
        if (expectedCode) {
          expect((err as LedgerValidationError).code).toBe(expectedCode);
        }
      }
    };

    expectLedgerErr(() => diffHoldings(null as unknown as HoldingsView, b), "INVALID_HOLDINGS_VIEW");
    expectLedgerErr(() => diffHoldings(a, undefined as unknown as HoldingsView), "INVALID_HOLDINGS_VIEW");
    expectLedgerErr(() => diffHoldings({} as unknown as HoldingsView, b), "INVALID_HOLDINGS_VIEW");

    // Mismatched knownAt
    const bDiffKnown: HoldingsView = { ...b, key: { ...b.key, knownAt: inst("2026-03-13T00:00:00.000Z") } };
    expectLedgerErr(() => diffHoldings(a, bDiffKnown), "MISMATCHED_KNOWN_AT");

    // Mismatched display currency
    const bDiffDisplay: HoldingsView = {
      ...b,
      key: { ...b.key, policy: { ...b.key.policy, display: ccy("EUR") } },
      total: { ...b.total, display: null, displayFx: null },
    };
    expectLedgerErr(() => diffHoldings(a, bDiffDisplay), "MISMATCHED_DISPLAY_CURRENCY");

    // Invalid displayScale
    expectLedgerErr(() => diffHoldings(a, b, { displayScale: -1 }), "INVALID_DISPLAY_SCALE");
    expectLedgerErr(() => diffHoldings(a, b, { displayScale: 1.5 }), "INVALID_DISPLAY_SCALE");
    expectLedgerErr(() => diffHoldings(a, b, { displayScale: 1001 }), "INVALID_DISPLAY_SCALE");
    expectLedgerErr(() => diffHoldings(a, b, { displayScale: Number.NaN }), "INVALID_DISPLAY_SCALE");
    expectLedgerErr(() => diffHoldings(a, b, "bad" as unknown as never), "INVALID_OPTIONS");

    // Inconsistent total.usd
    const badTotalUsd: HoldingsView = {
      ...a,
      total: { ...a.total, usd: asUsd(addDecimal(a.total.usd, dec("999"))) },
    };
    expectLedgerErr(() => diffHoldings(badTotalUsd, b), "INCONSISTENT_TOTAL_USD");

    // Invalid roundChangesForDisplay inputs
    expectLedgerErr(() => roundChangesForDisplay(null as unknown as Decimal[], 2), "INVALID_ITEMS");
    expectLedgerErr(() => roundChangesForDisplay([dec("1.23")], -2), "INVALID_DISPLAY_SCALE");
    expectLedgerErr(() => roundChangesForDisplay(["not-a-decimal" as Decimal], 2), "INVALID_DECIMAL");

    // Verify negateDecimal / sanity helper usage
    expect(negateDecimal(dec("5.5"))).toBe("-5.5");
  });
});
