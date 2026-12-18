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
import { candidateKey, DraftActionError, type ScreenshotDraftWorkspace } from "./draft.js";
import { isSupportedScreenCurrency } from "./parse.js";
import type { InstrumentKey, PriceCrossCheck } from "./types.js";
import { effectiveCells, resolveRowCurrency } from "./validate.js";

export const DEFAULT_PRICE_CHECK_TOLERANCE_PCT = "3" as Decimal;
const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;

export type PriceCrossCheckInput = {
  /**
   * Full identity of the instrument to check. `class` / `venue` narrow the ledger lookup when given
   * (an empty venue means "not known"); `instrumentId` pins one ledger instrument exactly.
   */
  readonly candidate: Pick<InstrumentKey, "symbol" | "market"> &
    Partial<Pick<InstrumentKey, "class" | "venue">> & { readonly instrumentId?: number };
  readonly qty: Decimal | null;
  readonly marketValue: Decimal | null;
  readonly rowCurrency: Currency | null;
  /** When the screenshot was taken; "the same day" is that date in the market's time zone. */
  readonly asOf: Instant;
  /** Bitemporal cut: only instruments and price rows recorded at or before this instant are used. */
  readonly knownAt: Instant;
  readonly tolerancePct?: Decimal;
};

/** Instruments visible at `knownAt`: their first name-history row was recorded at or before it. */
const VISIBLE_AT = `EXISTS (SELECT 1 FROM instrument_name_history h WHERE h.instrument_id = i.id AND h.recorded_at <= ?)`;

/**
 * Cross-checks `market value ÷ qty` against the ledger's own same-day `price_point` (read-only SQL,
 * no network). The instrument is matched on its full identity (code, market, and class / venue when
 * known) as known at `knownAt`; several matches are reported as ambiguous instead of picking one.
 * A row whose currency is unknown is never compared. The result is advice shown next to the
 * candidate; it never confirms a code.
 */
export function crossCheckPrice(db: DatabaseSync, input: PriceCrossCheckInput): PriceCrossCheck {
  const { qty, marketValue } = input;
  if (input.rowCurrency === null || !isSupportedScreenCurrency(input.rowCurrency)) return { status: "row-currency-unknown" };
  if (qty === null || marketValue === null || isZeroDecimal(qty)) return { status: "insufficient-row-data" };
  const c = input.candidate;
  const where = ["i.symbol = ?", "i.market = ?", "i.class != 'cash'", VISIBLE_AT];
  const params: Array<string | number> = [c.symbol, c.market, input.knownAt];
  if (c.instrumentId !== undefined) {
    where.push("i.id = ?");
    params.push(c.instrumentId);
  }
  if (c.class !== undefined) {
    where.push("i.class = ?");
    params.push(c.class);
  }
  if (c.venue !== undefined && c.venue !== "") {
    where.push("i.venue = ?");
    params.push(c.venue);
  }
  const matches = db
    .prepare(`SELECT i.id, i.currency FROM instrument i WHERE ${where.join(" AND ")} ORDER BY i.id LIMIT 2`)
    .all(...params) as Array<{ id: number; currency: string }>;
  if (matches.length === 0) return { status: "no-ledger-instrument" };
  if (matches.length > 1) return { status: "ambiguous-ledger-instrument" };
  const inst = matches[0] as { id: number; currency: string };
  if (input.rowCurrency !== inst.currency) return { status: "currency-mismatch" };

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
  if (!state) throw new DraftActionError("not-found", "找不到这份草稿");
  const pagesByNo = new Map(state.pages.map((p) => [p.pageNo, p] as const));
  const results = new Map<number, Map<string, PriceCrossCheck>>();
  for (const row of state.rows) {
    const { cells } = effectiveCells(row);
    const perSymbol = new Map<string, PriceCrossCheck>();
    for (const c of row.instrument.candidates) {
      perSymbol.set(
        candidateKey(c),
        crossCheckPrice(db, {
          candidate: { symbol: c.symbol, market: c.market, class: c.class, venue: c.venue },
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
