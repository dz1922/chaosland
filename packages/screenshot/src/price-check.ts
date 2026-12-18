import type { DatabaseSync } from "node:sqlite";
import {
  absDecimal,
  type Currency,
  compareDecimal,
  type Decimal,
  divDecimal,
  type Instant,
  isDecimal,
  isZeroDecimal,
  mulDecimal,
  subDecimal,
} from "@chaosland/kernel";
import { getMarketTimeZone, instantToLocalDate } from "@chaosland/ledger";
import type { ScreenshotDraftWorkspace } from "./draft.js";
import type { InstrumentKey, PriceCrossCheck } from "./types.js";
import { effectiveCells, resolveRowCurrency } from "./validate.js";

export const DEFAULT_PRICE_CHECK_TOLERANCE_PCT = "3" as Decimal;
const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;

export type PriceCrossCheckInput = {
  readonly candidate: Pick<InstrumentKey, "symbol" | "market">;
  readonly qty: Decimal | null;
  readonly marketValue: Decimal | null;
  readonly rowCurrency: Currency | null;
  /** When the screenshot was taken; "the same day" is that date in the market's time zone. */
  readonly asOf: Instant;
  /** Bitemporal cut: only price rows recorded at or before this instant are used. */
  readonly knownAt: Instant;
  readonly tolerancePct?: Decimal;
};

/**
 * Cross-checks `market value ÷ qty` against the ledger's own same-day `price_point` (read-only SQL,
 * no network). The result is advice shown next to the candidate; it never confirms a code.
 */
export function crossCheckPrice(db: DatabaseSync, input: PriceCrossCheckInput): PriceCrossCheck {
  const { qty, marketValue } = input;
  if (qty === null || marketValue === null || isZeroDecimal(qty)) return { status: "insufficient-row-data" };
  const inst = db
    .prepare("SELECT id, currency FROM instrument WHERE symbol = ? AND market = ? AND class != 'cash' ORDER BY id LIMIT 1")
    .get(input.candidate.symbol, input.candidate.market) as { id: number; currency: string } | undefined;
  if (!inst) return { status: "no-ledger-instrument" };
  if (input.rowCurrency !== null && input.rowCurrency !== inst.currency) return { status: "currency-mismatch" };

  const tz = getMarketTimeZone(input.candidate.market);
  const day = instantToLocalDate(input.asOf, tz);
  const from = new Date(Date.parse(input.asOf) - TWO_DAYS_MS).toISOString();
  const to = new Date(Date.parse(input.asOf) + TWO_DAYS_MS).toISOString();
  const rows = db
    .prepare(
      `SELECT as_of, recorded_at, price_amount, price_ccy FROM price_point
       WHERE instrument_id = ? AND recorded_at <= ? AND as_of >= ? AND as_of <= ?
       ORDER BY as_of DESC, recorded_at DESC`,
    )
    .all(inst.id, input.knownAt, from, to) as Array<{
    as_of: Instant;
    recorded_at: Instant;
    price_amount: string;
    price_ccy: string;
  }>;
  const sameDay = rows.find((r) => instantToLocalDate(r.as_of, tz) === day && isDecimal(r.price_amount));
  if (!sameDay) return { status: "no-ledger-price" };
  const ledgerPrice = sameDay.price_amount as Decimal;
  if (isZeroDecimal(ledgerPrice)) return { status: "no-ledger-price" };

  const implied = divDecimal(marketValue, qty, { scale: 8, rounding: "half-even" });
  if (!implied.ok) return { status: "insufficient-row-data" };
  const dev = divDecimal(
    mulDecimal(absDecimal(subDecimal(implied.value, ledgerPrice)), "100" as Decimal),
    absDecimal(ledgerPrice),
    {
      scale: 4,
      rounding: "half-even",
    },
  );
  if (!dev.ok) return { status: "no-ledger-price" };
  const tolerance = input.tolerancePct ?? DEFAULT_PRICE_CHECK_TOLERANCE_PCT;
  return {
    status: compareDecimal(dev.value, tolerance) <= 0 ? "consistent" : "inconsistent",
    impliedPrice: implied.value,
    ledgerPrice,
    ledgerPriceAsOf: sameDay.as_of,
    deviationPct: dev.value,
    currency: sameDay.price_ccy as Currency,
  };
}

/** Runs {@link crossCheckPrice} for every candidate of every row and stores the results on the draft. */
export function runPriceCrossChecks(
  workspace: ScreenshotDraftWorkspace,
  draftId: string,
  db: DatabaseSync,
  options: { readonly asOf: Instant; readonly knownAt: Instant; readonly tolerancePct?: Decimal },
): Map<number, Map<string, PriceCrossCheck>> {
  const state = workspace.getState(draftId);
  if (!state) throw new Error("draft not found");
  const pagesByNo = new Map(state.pages.map((p) => [p.pageNo, p] as const));
  const results = new Map<number, Map<string, PriceCrossCheck>>();
  for (const row of state.rows) {
    const { cells } = effectiveCells(row);
    const perSymbol = new Map<string, PriceCrossCheck>();
    for (const c of row.instrument.candidates) {
      perSymbol.set(
        `${c.market}:${c.symbol}`,
        crossCheckPrice(db, {
          candidate: c,
          qty: cells.qty?.parsed ?? null,
          marketValue: cells.marketValue?.parsed ?? null,
          rowCurrency: resolveRowCurrency(row, pagesByNo),
          asOf: options.asOf,
          knownAt: options.knownAt,
          ...(options.tolerancePct !== undefined ? { tolerancePct: options.tolerancePct } : {}),
        }),
      );
    }
    results.set(row.lineNo, perSymbol);
  }
  workspace.setPriceChecks(draftId, results);
  return results;
}
