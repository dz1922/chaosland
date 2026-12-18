import {
  absDecimal,
  addDecimal,
  type Currency,
  compareDecimal,
  type Decimal,
  divDecimal,
  isZeroDecimal,
  mulDecimal,
  subDecimal,
  sumDecimals,
} from "@chaosland/kernel";
import {
  type CellParseOutcome,
  classifyCurrencyText,
  halfUlp,
  isSupportedScreenCurrency,
  markerConflicts,
  normalizeCell,
  recognizeCurrency,
} from "./parse.js";
import {
  AMOUNT_FIELDS,
  type Cell,
  type CheckId,
  type DraftPage,
  type DraftRow,
  type Finding,
  type FindingScope,
  type MergeNotice,
  NON_WAIVABLE_CHECKS,
  PERCENT_FIELDS,
  POSITION_FIELDS,
  type PositionField,
  type Severity,
  SUMMARY_FIELDS,
  type SummaryField,
  type SymbolCandidate,
} from "./types.js";

const D = (s: string) => s as Decimal;
const ZERO = D("0");
const HUNDRED = D("100");
/** Relative slack for broker P&L that folds in fees (0.1% of market value). */
const PNL_FEE_SLACK = D("0.001");
const PCT_SLACK = D("0.01");
const WEIGHT_SUM_SLACK = D("0.05");
const SUM_WARNING_RATIO_PER_MILLE = D("5"); // 0.5%
const INFERRED_PRICE_SCALE = 6;

export type ComputedRow = DraftRow & {
  /** Fields as used by checks and commit: screen/user cells plus any `inferred` price. */
  readonly effective: Partial<Record<PositionField, Cell>>;
  readonly currency: Currency | null;
};

export type DraftValidation = {
  readonly rows: readonly ComputedRow[];
  readonly findings: readonly Finding[];
};

export type ValidationInput = {
  readonly rows: readonly DraftRow[];
  readonly pages: readonly DraftPage[];
  readonly mergeNotices?: readonly MergeNotice[];
};

function finding(checkId: CheckId, severity: Severity, scope: FindingScope, message: string): Finding {
  return { checkId, severity, scope, message, waivable: severity !== "info" && !NON_WAIVABLE_CHECKS.has(checkId) };
}

function within(diff: Decimal, tol: Decimal): boolean {
  return compareDecimal(absDecimal(diff), tol) <= 0;
}

function hu(cell: Cell | undefined): Decimal {
  return cell?.decimals === null || cell?.decimals === undefined ? ZERO : halfUlp(cell.decimals);
}

/**
 * Share counts are shown in full, so a quantity is exact; only crypto balances are commonly
 * rounded on screen and get a half-unit tolerance.
 */
function qtyHu(row: Pick<DraftRow, "market" | "fields">): Decimal {
  return row.market === "CRYPTO" ? hu(row.fields.qty) : ZERO;
}

function value(cell: Cell | undefined): Decimal | null {
  return cell?.parsed ?? null;
}

function div(a: Decimal, b: Decimal, scale = 12): Decimal | null {
  if (isZeroDecimal(b)) return null;
  const r = divDecimal(a, b, { scale, rounding: "half-even" });
  return r.ok ? r.value : null;
}

function fmt(d: Decimal | null): string {
  return d ?? "—";
}

const FIELD_LABEL: Record<PositionField | SummaryField, string> = {
  qty: "数量",
  available: "可用数量",
  cost: "成本价",
  price: "现价",
  marketValue: "市值",
  pnl: "盈亏",
  pnlPct: "盈亏比例",
  weight: "持仓占比",
  totalAssets: "总资产",
  totalMarketValue: "总市值",
  cash: "现金",
  cashWeight: "现金占比",
  unrealizedPnl: "浮动盈亏",
  todayPnl: "今日盈亏",
  todayPnlPct: "今日盈亏比例",
  buyingPower: "购买力",
  withdrawableCash: "可取资金",
};

export function fieldLabel(field: PositionField | SummaryField): string {
  return FIELD_LABEL[field];
}

function rowLabel(row: DraftRow): string {
  return row.nameShown && row.nameLegible ? `「${row.nameShown}」` : `第 ${row.lineNo} 行`;
}

/** The page header's currency, only when it is unambiguous and supported. */
export function pageCurrency(page: DraftPage): Currency | null {
  const c = recognizeCurrency(page.account.currencyShown ?? null) ?? recognizeCurrency(page.account.accountTypeShown);
  return isSupportedScreenCurrency(c) ? c : null;
}

export function isNameLegible(row: Pick<DraftRow, "nameShown" | "nameLegible">): boolean {
  return row.nameLegible && typeof row.nameShown === "string" && row.nameShown.trim().length > 0 && !row.nameShown.includes("?");
}

export function normalizeName(name: string): string {
  return name.normalize("NFKC").replace(/\s+/g, "").toUpperCase();
}

function reparse(cell: Cell, field: PositionField | SummaryField): CellParseOutcome {
  return normalizeCell(cell, PERCENT_FIELDS.has(field) ? "percent" : "amount");
}

/** Currencies of the page headers a row came from (distinct, supported only). */
function headerCurrencies(row: Pick<DraftRow, "sources">, pagesByNo: ReadonlyMap<number, DraftPage>): Currency[] {
  const set = new Set<Currency>();
  for (const src of row.sources) {
    const page = pagesByNo.get(src.pageNo);
    const c = page ? pageCurrency(page) : null;
    if (c) set.add(c);
  }
  return [...set];
}

/**
 * Resolves a row's currency. A currency the row itself states wins; when the row states one that is
 * unknown or unsupported (e.g. `CAD`) the result is `null` — it never silently falls back to the page
 * header. Only rows that state nothing take the header currency, and only when every page they came
 * from agrees.
 */
export function resolveRowCurrency(
  row: Pick<DraftRow, "currencyShown" | "market" | "sources">,
  pagesByNo: ReadonlyMap<number, DraftPage>,
): Currency | null {
  const own = classifyCurrencyText(row.currencyShown, row.market);
  if (own.kind === "supported") return own.currency;
  if (own.kind !== "none") return null;
  const headers = headerCurrencies(row, pagesByNo);
  return headers.length === 1 ? (headers[0] as Currency) : null;
}

/**
 * Cells as used by checks, chat patches and commit: the stored screen/user cells, plus a price
 * inferred as market value ÷ qty (source `inferred`) when the screen shows no price.
 */
export function effectiveCells(row: Pick<DraftRow, "fields">): {
  readonly cells: Partial<Record<PositionField, Cell>>;
  readonly inferred: boolean;
} {
  const cells: Partial<Record<PositionField, Cell>> = { ...row.fields };
  const qty = value(row.fields.qty);
  const mv = value(row.fields.marketValue);
  const priceCell = row.fields.price;
  const priceMissing = priceCell === undefined || (priceCell.legible && priceCell.raw === null) || isPlaceholderCell(priceCell);
  if (priceMissing && qty !== null && mv !== null && !isZeroDecimal(qty)) {
    const p = div(mv, qty, INFERRED_PRICE_SCALE);
    if (p !== null) {
      cells.price = { raw: null, parsed: p, decimals: INFERRED_PRICE_SCALE, source: "inferred", legible: true };
      return { cells, inferred: true };
    }
  }
  return { cells, inferred: false };
}

function computeRow(row: DraftRow, pagesByNo: ReadonlyMap<number, DraftPage>): { row: ComputedRow; inferred: boolean } {
  const { cells, inferred } = effectiveCells(row);
  return { row: { ...row, effective: cells, currency: resolveRowCurrency(row, pagesByNo) }, inferred };
}

function isPlaceholderCell(cell: Cell): boolean {
  return cell.legible && cell.raw !== null && reparse(cell, "price").kind === "empty";
}

type RowMv = { readonly value: Decimal; readonly tol: Decimal } | null;

function rowMarketValue(row: ComputedRow): RowMv {
  const mvCell = row.effective.marketValue;
  if (mvCell?.parsed != null) return { value: mvCell.parsed, tol: hu(mvCell) };
  const q = row.effective.qty;
  const p = row.effective.price;
  if (q?.parsed != null && p?.parsed != null && p.source !== "inferred") {
    const tol = addDecimal(mulDecimal(absDecimal(q.parsed), hu(p)), mulDecimal(absDecimal(p.parsed), qtyHu(row)));
    return { value: mulDecimal(q.parsed, p.parsed), tol };
  }
  return null;
}

/**
 * Pure, deterministic validator for a (possibly multi-page) screenshot draft — all 11 rules of
 * spike 2b plus the §8-P cross-page total check. Tolerances come from the decimals shown on screen.
 */
export function validateDraft(input: ValidationInput): DraftValidation {
  const pagesByNo = new Map(input.pages.map((p) => [p.pageNo, p] as const));
  const findings: Finding[] = [];
  const rows: ComputedRow[] = [];

  // Page-level: unreadable pages, illegible summary cells, "other" summary columns.
  for (const page of input.pages) {
    if (page.unreadable) {
      findings.push(
        finding(
          "page_unreadable",
          "error",
          { kind: "page", pageNo: page.pageNo },
          `第 ${page.pageNo} 张截图整张看不清，请重新上传一张更清晰的截图`,
        ),
      );
    }
    for (const field of SUMMARY_FIELDS) {
      const cell = page.summary[field];
      if (!cell) continue;
      const outcome = reparse(cell, field);
      const scope: FindingScope = { kind: "summary", pageNo: page.pageNo, field };
      if (outcome.kind === "illegible") {
        findings.push(finding("cell_illegible", "error", scope, `第 ${page.pageNo} 张截图的${FIELD_LABEL[field]}看不清，待确认`));
      } else if (outcome.kind === "ok" && AMOUNT_FIELDS.has(field)) {
        const ccy = pageCurrency(page);
        if (ccy !== null && markerConflicts(outcome, ccy)) {
          findings.push(
            finding(
              "currency_conflict",
              "error",
              scope,
              `第 ${page.pageNo} 张截图的${FIELD_LABEL[field]}「${cell.raw ?? ""}」写的币种和页头的 ${ccy} 不一致，待确认`,
            ),
          );
        }
      } else if (outcome.kind === "invalid") {
        findings.push(
          finding(
            "cell_unparseable",
            "error",
            scope,
            `第 ${page.pageNo} 张截图的${FIELD_LABEL[field]}「${cell.raw ?? ""}」无法识别为数字（${outcome.reason}），待确认`,
          ),
        );
      }
    }
    const blurredOther = page.summaryOther.filter((o) => o.cell.legible !== true);
    if (blurredOther.length > 0) {
      findings.push(
        finding(
          "column_mapped_other",
          "warning",
          { kind: "page", pageNo: page.pageNo },
          `第 ${page.pageNo} 张截图里未识别的汇总项看不清：${blurredOther.map((o) => o.label || "（无标题）").join("、")}，不参与计算，请确认`,
        ),
      );
    } else if (page.summaryOther.length > 0) {
      findings.push(
        finding(
          "column_mapped_other",
          "info",
          { kind: "page", pageNo: page.pageNo },
          `第 ${page.pageNo} 张截图里有未识别的汇总项：${page.summaryOther.map((o) => o.label).join("、")}，已原样保留，不参与计算`,
        ),
      );
    }
  }

  // Name occurrence counts for duplicate detection.
  const nameCounts = new Map<string, number>();
  for (const row of input.rows) {
    if (!isNameLegible(row)) continue;
    const key = `${row.market}:${normalizeName(row.nameShown ?? "")}`;
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  for (const draftRow of input.rows) {
    const { row, inferred } = computeRow(draftRow, pagesByNo);
    rows.push(row);
    const label = rowLabel(row);
    const scope = (field?: PositionField | "name" | "currency" | "otherCols"): FindingScope =>
      field === undefined ? { kind: "row", lineNo: row.lineNo } : { kind: "row", lineNo: row.lineNo, field };

    // Rule 1: illegible / unparseable → error.
    if (!isNameLegible(row)) {
      findings.push(finding("name_illegible", "error", scope("name"), `第 ${row.lineNo} 行的名称看不清，待确认`));
    }
    const broken = new Set<PositionField>();
    for (const field of POSITION_FIELDS) {
      const cell = row.fields[field];
      const checkCell = (targetCell: Cell, fromPageNo?: number) => {
        const outcome = reparse(targetCell, field);
        const pagePrefix = fromPageNo !== undefined ? `第 ${fromPageNo} 张截图里` : "";
        if (outcome.kind === "ok" && outcome.currencyMarker !== null) {
          if (!AMOUNT_FIELDS.has(field)) {
            broken.add(field);
            findings.push(
              finding(
                "currency_conflict",
                "error",
                scope(field),
                `${pagePrefix}${label}的${FIELD_LABEL[field]}「${targetCell.raw ?? ""}」带了币种，这一列不应有币种，待确认`,
              ),
            );
          } else if (row.currency !== null && markerConflicts(outcome, row.currency)) {
            broken.add(field);
            findings.push(
              finding(
                "currency_conflict",
                "error",
                scope(field),
                `${pagePrefix}${label}的${FIELD_LABEL[field]}「${targetCell.raw ?? ""}」写的币种和这一行的币种 ${row.currency} 不一致，待确认`,
              ),
            );
          }
        }
        if (outcome.kind === "illegible") {
          broken.add(field);
          findings.push(
            finding("cell_illegible", "error", scope(field), `${pagePrefix}${label}的${FIELD_LABEL[field]}看不清，待确认`),
          );
        } else if (outcome.kind === "invalid") {
          broken.add(field);
          findings.push(
            finding(
              "cell_unparseable",
              "error",
              scope(field),
              `${pagePrefix}${label}的${FIELD_LABEL[field]}「${targetCell.raw ?? ""}」无法识别为数字（${outcome.reason}），待确认`,
            ),
          );
        }
      };

      if (cell) checkCell(cell);
      // Merged rows still inherit non-waivable cell errors from every merged source page until the user edits the cell.
      if (cell?.source !== "user" && row.sources.length > 1) {
        for (const src of row.sources.slice(1)) {
          const otherCell = pagesByNo.get(src.pageNo)?.positions[src.rowIndex]?.fields[field];
          if (otherCell) checkCell(otherCell, src.pageNo);
        }
      }
    }

    const e = row.effective;
    const qty = value(e.qty);
    const price = value(e.price);
    const mv = value(e.marketValue);

    // Rule 2: a row needs qty plus market value or price.
    if (!broken.has("qty") && !broken.has("marketValue") && !broken.has("price")) {
      if (qty === null || (mv === null && price === null)) {
        findings.push(
          finding("row_missing_core", "error", scope(), `${label}至少要有数量，以及市值或现价之一，目前缺少，待确认`),
        );
      }
    }

    // Rule 3: qty × price ≈ market value (only when price was shown, not inferred).
    if (qty !== null && price !== null && mv !== null && e.price?.source !== "inferred") {
      const product = mulDecimal(qty, price);
      const tol = sumDecimals([
        mulDecimal(absDecimal(qty), hu(e.price)),
        mulDecimal(absDecimal(price), qtyHu(row)),
        mulDecimal(qtyHu(row), hu(e.price)),
        hu(e.marketValue),
      ]);
      if (!within(subDecimal(product, mv), tol)) {
        findings.push(
          finding(
            "qty_price_value",
            "error",
            scope("marketValue"),
            `${label}：数量 × 现价 = ${product}，和屏幕上的市值 ${mv} 对不上（允许误差 ${tol}）`,
          ),
        );
      }
    }

    // Rule 2b: zero quantity with a non-zero market value is always a non-waivable contradiction
    // (checked on the merged row AND on every merged source page unless the user explicitly edited qty/marketValue).
    if (qty !== null && isZeroDecimal(qty) && mv !== null && !isZeroDecimal(mv)) {
      findings.push(
        finding("qty_zero_with_value", "error", scope("qty"), `${label}：数量是 0，市值却是 ${mv}，两者矛盾，待确认`),
      );
    } else if (row.sources.length > 1 && row.fields.qty?.source !== "user" && row.fields.marketValue?.source !== "user") {
      for (const src of row.sources.slice(1)) {
        const otherPos = pagesByNo.get(src.pageNo)?.positions[src.rowIndex];
        const oq = otherPos?.fields.qty?.parsed ?? null;
        const omv = otherPos?.fields.marketValue?.parsed ?? null;
        if (oq !== null && isZeroDecimal(oq) && omv !== null && !isZeroDecimal(omv)) {
          findings.push(
            finding(
              "qty_zero_with_value",
              "error",
              scope("qty"),
              `第 ${src.pageNo} 张截图里${label}：数量是 0，市值却是 ${omv}，两者矛盾，待确认`,
            ),
          );
        }
      }
    }

    // Rule 4: available ≤ qty.
    const available = value(e.available);
    if (available !== null && qty !== null && compareDecimal(available, qty) > 0) {
      findings.push(
        finding("available_exceeds_qty", "error", scope("available"), `${label}：可用数量 ${available} 大于持仓数量 ${qty}`),
      );
    }

    // Rule 5: currency must be recognizable and supported; a stated currency is never replaced by the header.
    const ownCcy = classifyCurrencyText(row.currencyShown, row.market);
    if (ownCcy.kind === "unsupported") {
      findings.push(
        finding(
          "currency_unrecognized",
          "error",
          scope("currency"),
          `${label}写的币种是「${ownCcy.shown}」（${ownCcy.currency}），目前不支持这个币种，没有改用页头币种，请确认`,
        ),
      );
    } else if (ownCcy.kind === "unrecognized") {
      findings.push(
        finding(
          "currency_unrecognized",
          "error",
          scope("currency"),
          `${label}写的币种「${ownCcy.shown}」无法识别，没有改用页头币种，请指定币种`,
        ),
      );
    } else if (row.currency === null) {
      findings.push(finding("currency_unrecognized", "error", scope("currency"), `${label}的币种无法从屏幕文字确定，请指定币种`));
    } else if (ownCcy.kind === "supported") {
      const headers = headerCurrencies(row, pagesByNo);
      if (headers.some((h) => h !== ownCcy.currency)) {
        findings.push(
          finding(
            "currency_differs_from_page",
            "warning",
            scope("currency"),
            `${label}写的币种是 ${ownCcy.currency}，和截图页头的 ${headers.join("、")} 不同，请确认这一行按 ${ownCcy.currency} 计`,
          ),
        );
      }
    }

    // Rule 7a: row P&L ≈ mv − cost × qty.
    const cost = value(e.cost);
    const pnl = value(e.pnl);
    if (pnl !== null && cost !== null && mv !== null && qty !== null) {
      const expected = subDecimal(mv, mulDecimal(cost, qty));
      const tol = sumDecimals([
        hu(e.pnl),
        hu(e.marketValue),
        mulDecimal(absDecimal(qty), hu(e.cost)),
        mulDecimal(absDecimal(cost), qtyHu(row)),
        mulDecimal(absDecimal(mv), PNL_FEE_SLACK),
      ]);
      if (!within(subDecimal(pnl, expected), tol)) {
        findings.push(
          finding("row_pnl", "warning", scope("pnl"), `${label}：盈亏 ${pnl} 和「市值 − 成本 × 数量」= ${expected} 对不上`),
        );
      }
    }

    // Rule 7b: row P&L % ≈ pnl ÷ (cost × qty) × 100.
    const pnlPct = value(e.pnlPct);
    if (pnlPct !== null && pnl !== null && cost !== null && qty !== null) {
      const basis = absDecimal(mulDecimal(cost, qty));
      const expected = div(mulDecimal(pnl, HUNDRED), basis);
      if (expected !== null) {
        const relTerm =
          div(
            mulDecimal(
              HUNDRED,
              sumDecimals([hu(e.pnl), mulDecimal(absDecimal(qty), hu(e.cost)), mulDecimal(absDecimal(cost), qtyHu(row))]),
            ),
            basis,
          ) ?? ZERO;
        const relCost =
          cost && !isZeroDecimal(cost) ? (div(mulDecimal(absDecimal(expected), hu(e.cost)), absDecimal(cost)) ?? ZERO) : ZERO;
        const tol = sumDecimals([hu(e.pnlPct), relTerm, relCost, PCT_SLACK]);
        if (!within(subDecimal(pnlPct, expected), tol)) {
          findings.push(
            finding(
              "row_pnl_pct",
              "warning",
              scope("pnlPct"),
              `${label}：盈亏比例 ${pnlPct}% 和「盈亏 ÷ 成本总额」≈ ${roundForMessage(expected)}% 对不上`,
            ),
          );
        }
      }
    }

    // Rule 9: inferred price → info.
    if (inferred) {
      findings.push(
        finding(
          "price_inferred",
          "info",
          scope("price"),
          `${label}屏幕上没有现价，已用「市值 ÷ 数量」推算为 ${fmt(value(e.price))}，标为推算值`,
        ),
      );
    }

    // Rule 10: duplicate name → warning.
    if (isNameLegible(row)) {
      const key = `${row.market}:${normalizeName(row.nameShown ?? "")}`;
      if ((nameCounts.get(key) ?? 0) > 1) {
        findings.push(finding("duplicate_name", "warning", scope("name"), `${label}在草稿里出现了不止一次，请确认是否重复`));
      }
    }

    // Rule 11: column mapped to "other" → info; an unreadable one is an error (the row stays pending).
    const blurredCols = row.otherCols.filter((o) => o.cell.legible !== true);
    if (blurredCols.length > 0) {
      findings.push(
        finding(
          "cell_illegible",
          "error",
          scope("otherCols"),
          `${label}有未识别的列看不清：${blurredCols.map((o) => o.label || "（无标题）").join("、")}，待确认`,
        ),
      );
    }
    if (row.otherCols.length > 0) {
      findings.push(
        finding(
          "column_mapped_other",
          "info",
          scope(),
          `${label}有未识别的列：${row.otherCols.map((o) => o.label).join("、")}，已原样保留，不参与计算`,
        ),
      );
    }

    // Ledger price cross-check on the chosen/top symbol candidate (never a confirmation).
    const ident = row.instrument;
    let chosen: SymbolCandidate | undefined;
    if (ident.status === "confirmed") {
      const key = ident.confirmed;
      chosen = ident.candidates.find(
        (c) => c.symbol === key.symbol && c.market === key.market && c.class === key.class && c.venue === key.venue,
      );
    } else {
      chosen = ident.candidates[0];
    }
    const check = chosen?.priceCheck;
    if (check?.status === "inconsistent") {
      findings.push(
        finding(
          "instrument_price_mismatch",
          "warning",
          scope(),
          `${label}：按代码 ${chosen?.symbol} 查到当天价格 ${check.ledgerPrice}，和「市值 ÷ 数量」= ${check.impliedPrice} 相差 ${check.deviationPct}%，代码可能不对`,
        ),
      );
    } else if (check?.status === "ambiguous-ledger-instrument" || check?.status === "row-currency-unknown") {
      findings.push(
        finding(
          "instrument_price_unverifiable",
          "info",
          scope(),
          check.status === "ambiguous-ledger-instrument"
            ? `${label}：代码 ${chosen?.symbol} 在本机记录里对应不止一个交易所或品种，没有拿价格核对，请先选定具体是哪一个`
            : `${label}：这一行的币种还不确定，没有拿当天价格核对`,
        ),
      );
    } else if (check?.status === "consistent") {
      findings.push(
        finding(
          "instrument_price_consistent",
          "info",
          scope(),
          `${label}：按代码 ${chosen?.symbol} 查到当天价格 ${check.ledgerPrice}，和「市值 ÷ 数量」基本一致（仍需你确认代码）`,
        ),
      );
    }
  }

  // Per-row weight checks need page denominators; done after rows are computed.
  checkWeights(rows, input.pages, findings);
  checkTotals(rows, input.pages, findings);

  for (const notice of input.mergeNotices ?? []) {
    if (notice.kind === "not-merged") {
      findings.push(finding("cross_page_duplicate_unmerged", "warning", { kind: "row", lineNo: notice.lineNo }, notice.message));
      continue;
    }
    findings.push(
      finding(
        "cross_page_duplicate_merged",
        notice.conflicts.length > 0 ? "warning" : "info",
        { kind: "row", lineNo: notice.lineNo },
        notice.message,
      ),
    );
  }

  return { rows, findings };
}

function roundForMessage(d: Decimal): string {
  const r = divDecimal(d, D("1"), { scale: 2, rounding: "half-even" });
  return r.ok ? r.value : d;
}

type Denominator = {
  readonly value: Decimal;
  readonly tol: Decimal;
  readonly currency: Currency | null;
  readonly basis: "assets" | "holdings";
};

function summaryValue(page: DraftPage, field: SummaryField): { value: Decimal; tol: Decimal } | null {
  const cell = page.summary[field];
  if (!cell || cell.parsed === null) return null;
  return { value: cell.parsed, tol: hu(cell) };
}

function singleRowCurrency(rows: readonly ComputedRow[]): Currency | null {
  const set = new Set(rows.map((r) => r.currency));
  if (set.size !== 1) return null;
  const [only] = [...set];
  return only ?? null;
}

type Basis = "assets" | "holdings";

function weightFits(row: ComputedRow, d: Denominator): boolean {
  const w = value(row.effective.weight);
  const mv = rowMarketValue(row);
  if (w === null || mv === null) return false;
  const expected = div(mulDecimal(mv.value, HUNDRED), d.value);
  if (expected === null) return false;
  const rel =
    div(
      mulDecimal(HUNDRED, addDecimal(mv.tol, mulDecimal(absDecimal(mv.value), div(d.tol, absDecimal(d.value)) ?? ZERO))),
      absDecimal(d.value),
    ) ?? ZERO;
  const tol = sumDecimals([hu(row.effective.weight), rel, PCT_SLACK]);
  return within(subDecimal(w, expected), tol);
}

function checkWeights(rows: readonly ComputedRow[], pages: readonly DraftPage[], findings: Finding[]): void {
  const fallbackCcy = singleRowCurrency(rows);
  const denominators: Denominator[] = [];
  for (const page of pages) {
    const ccy = pageCurrency(page) ?? fallbackCcy;
    for (const field of ["totalAssets", "totalMarketValue"] as const) {
      const v = summaryValue(page, field);
      if (v && !isZeroDecimal(v.value)) {
        denominators.push({ ...v, currency: ccy, basis: field === "totalAssets" ? "assets" : "holdings" });
      }
    }
  }

  // Rule 7d: per-row weight ≈ mv ÷ (total assets or total market value). Also tells which basis the app uses.
  let fitsAssets = 0;
  let fitsHoldings = 0;
  for (const row of rows) {
    const w = value(row.effective.weight);
    if (w === null || rowMarketValue(row) === null) continue;
    const usable = denominators.filter((d) => d.currency === row.currency);
    if (usable.length === 0) continue;
    const fits = usable.filter((d) => weightFits(row, d));
    if (fits.some((d) => d.basis === "assets")) fitsAssets += 1;
    if (fits.some((d) => d.basis === "holdings")) fitsHoldings += 1;
    if (fits.length === 0) {
      findings.push(
        finding(
          "row_weight",
          "warning",
          { kind: "row", lineNo: row.lineNo, field: "weight" },
          `${rowLabel(row)}：持仓占比 ${w}% 和「市值 ÷ 总资产（或总市值）」对不上`,
        ),
      );
    }
  }
  const basis: Basis | null = fitsAssets > fitsHoldings ? "assets" : fitsHoldings > fitsAssets ? "holdings" : null;

  // Rule 8: Σ weight (+ cash share on the total-assets basis) ≈ 100%. Info when it holds, warning otherwise.
  if (rows.length === 0 || rows.some((r) => value(r.effective.weight) === null)) return;
  const total = sumDecimals(rows.map((r) => value(r.effective.weight) as Decimal));
  const tol = addDecimal(sumDecimals(rows.map((r) => hu(r.effective.weight))), WEIGHT_SUM_SLACK);
  const draft: FindingScope = { kind: "draft" };
  const off = (sum: Decimal) => roundForMessage(absDecimal(subDecimal(sum, HUNDRED)));

  // (a) The screen states the cash share itself: holdings + cash must make 100% (total-assets basis).
  let shownCash: { value: Decimal; tol: Decimal } | null = null;
  for (const page of pages) {
    shownCash = summaryValue(page, "cashWeight");
    if (shownCash) break;
  }
  if (shownCash && !isZeroDecimal(shownCash.value)) {
    const sum = addDecimal(total, shownCash.value);
    const holds = within(subDecimal(sum, HUNDRED), addDecimal(tol, shownCash.tol));
    findings.push(
      holds
        ? finding(
            "weight_sum",
            "info",
            draft,
            `各行占比合计 ${total}%，加上屏幕上的现金占比 ${shownCash.value}%，合计 ${sum}%，约等于 100%`,
          )
        : finding(
            "weight_sum",
            "warning",
            draft,
            `各行占比合计 ${total}%，加上屏幕上的现金占比 ${shownCash.value}%，合计 ${sum}%，偏离 100%（差 ${off(sum)} 个百分点），可能漏了行或占比看错了`,
          ),
    );
    return;
  }

  // (b) Cash share derived from cash ÷ total assets.
  let cashPct: Decimal | null = null;
  for (const page of pages) {
    const cash = summaryValue(page, "cash");
    const assets = summaryValue(page, "totalAssets");
    if (cash && assets && !isZeroDecimal(assets.value)) {
      cashPct = div(mulDecimal(cash.value, HUNDRED), assets.value);
      break;
    }
  }
  const alone = within(subDecimal(total, HUNDRED), tol);
  if (cashPct === null || isZeroDecimal(cashPct)) {
    findings.push(
      alone
        ? finding("weight_sum", "info", draft, `各行占比合计 ${total}%，约等于 100%`)
        : finding("weight_sum", "warning", draft, `各行占比合计 ${total}%，偏离 100%（差 ${off(total)} 个百分点），可能漏了行`),
    );
    return;
  }
  const cashShown = roundForMessage(cashPct);
  const withCashSum = addDecimal(total, cashPct);
  const withCash = within(subDecimal(withCashSum, HUNDRED), tol);
  // Each row's own weight tells which basis the app uses; only when that is unknown is either basis accepted.
  const used: Basis | null = basis ?? (withCash ? "assets" : alone ? "holdings" : null);
  if (used === "assets") {
    findings.push(
      withCash
        ? finding(
            "weight_sum",
            "info",
            draft,
            `各行占比合计 ${total}%，加上现金占比约 ${cashShown}%（现金 ÷ 总资产），约等于 100%（占比按含现金的总资产计算）`,
          )
        : finding(
            "weight_sum",
            "warning",
            draft,
            `占比按含现金的总资产计算：各行占比合计 ${total}%，加上现金占比约 ${cashShown}%，合计约 ${roundForMessage(withCashSum)}%，偏离 100%（差 ${off(withCashSum)} 个百分点），可能漏了行或占比看错了`,
          ),
    );
    return;
  }
  if (used === "holdings") {
    findings.push(
      alone
        ? finding("weight_sum", "info", draft, `各行占比合计 ${total}%，约等于 100%（占比按持仓总市值计算，不含现金）`)
        : finding(
            "weight_sum",
            "warning",
            draft,
            `占比按持仓总市值计算（不含现金）：各行占比合计 ${total}%，偏离 100%（差 ${off(total)} 个百分点），可能漏了行`,
          ),
    );
    return;
  }
  findings.push(
    finding(
      "weight_sum",
      "warning",
      draft,
      `各行占比合计 ${total}%；加上现金占比约 ${cashShown}% 是 ${roundForMessage(withCashSum)}%，两种算法都不等于 100%，可能漏了行`,
    ),
  );
}

function checkTotals(rows: readonly ComputedRow[], pages: readonly DraftPage[], findings: Finding[]): void {
  const fallbackCcy = singleRowCurrency(rows);
  const mvs = rows.map(rowMarketValue);
  const allKnown = mvs.every((m) => m !== null);
  const known = mvs.filter((m): m is NonNullable<RowMv> => m !== null);
  const sum = sumDecimals(known.map((m) => m.value));
  const sumTol = sumDecimals(known.map((m) => m.tol));

  for (const page of pages) {
    const ccy = pageCurrency(page) ?? fallbackCcy;
    const tmv = summaryValue(page, "totalMarketValue");
    const assets = summaryValue(page, "totalAssets");
    const cash = summaryValue(page, "cash");

    // §8-P: compare Σ rows (all pages) with the total shown on ANY page.
    let target: { value: Decimal; tol: Decimal; label: string; offset: Decimal; offsetTol: Decimal } | null = null;
    if (tmv) target = { ...tmv, label: "总市值", offset: ZERO, offsetTol: ZERO };
    else if (assets && cash) target = { ...assets, label: "总资产（扣除现金后）", offset: cash.value, offsetTol: cash.tol };

    if (tmv && assets && cash) {
      // Summary identity: total market value + cash ≈ total assets.
      const diff = subDecimal(addDecimal(tmv.value, cash.value), assets.value);
      if (!within(diff, sumDecimals([tmv.tol, cash.tol, assets.tol]))) {
        findings.push(
          finding(
            "total_assets_identity",
            "warning",
            { kind: "summary", pageNo: page.pageNo, field: "totalAssets" },
            `第 ${page.pageNo} 张截图：总市值 ${tmv.value} + 现金 ${cash.value} 和总资产 ${assets.value} 对不上`,
          ),
        );
      }
    }

    const checkTarget = (target: { value: Decimal; tol: Decimal; label: string; offset: Decimal; offsetTol: Decimal }) => {
      const field: SummaryField = tmv ? "totalMarketValue" : "totalAssets";
      const scope: FindingScope = { kind: "summary", pageNo: page.pageNo, field };
      if (!allKnown) {
        findings.push(
          finding(
            "total_value_unverifiable",
            "warning",
            scope,
            `有的行市值暂时看不清，还不能和第 ${page.pageNo} 张截图的${target.label}核对`,
          ),
        );
        return;
      }
      if (ccy === null || rows.some((r) => r.currency !== ccy)) {
        findings.push(
          finding(
            "total_value_unverifiable",
            "warning",
            scope,
            `持仓里有不同币种，程序不做换算，无法直接和第 ${page.pageNo} 张截图的${target.label}核对`,
          ),
        );
        return;
      }
      const expected = subDecimal(target.value, target.offset);
      const diff = subDecimal(sum, expected);
      const tol = sumDecimals([sumTol, target.tol, target.offsetTol]);
      if (within(diff, tol)) return;
      const perMille = mulDecimal(absDecimal(diff), D("1000"));
      const limit = mulDecimal(absDecimal(expected), SUM_WARNING_RATIO_PER_MILLE);
      const pct = isZeroDecimal(expected) ? null : div(mulDecimal(absDecimal(diff), HUNDRED), absDecimal(expected), 4);
      const severity: Severity = !isZeroDecimal(expected) && compareDecimal(perMille, limit) <= 0 ? "warning" : "error";
      findings.push(
        finding(
          "total_value_sum",
          severity,
          scope,
          `各行市值合计 ${sum}，和第 ${page.pageNo} 张截图的${target.label} ${expected} 相差 ${absDecimal(diff)}${
            pct !== null ? `（${roundForMessage(pct)}%）` : ""
          }${severity === "error" ? "，可能漏截了行，请补充下一屏截图" : ""}`,
        ),
      );
    };
    if (target) checkTarget(target);

    // Rule 7c: Σ row P&L ≈ summary unrealized P&L.
    const upl = summaryValue(page, "unrealizedPnl");
    if (upl && rows.length > 0 && rows.every((r) => value(r.effective.pnl) !== null) && ccy !== null) {
      if (rows.every((r) => r.currency === ccy)) {
        const total = sumDecimals(rows.map((r) => value(r.effective.pnl) as Decimal));
        const tol = addDecimal(sumDecimals(rows.map((r) => hu(r.effective.pnl))), upl.tol);
        if (!within(subDecimal(total, upl.value), tol)) {
          findings.push(
            finding(
              "summary_pnl_sum",
              "warning",
              { kind: "summary", pageNo: page.pageNo, field: "unrealizedPnl" },
              `各行盈亏合计 ${total}，和第 ${page.pageNo} 张截图的浮动盈亏 ${upl.value} 对不上`,
            ),
          );
        }
      }
    }
  }
}

/** Findings attached to a given row (row scope) — what the user must look at before confirming it. */
export function rowFindings(findings: readonly Finding[], lineNo: number): Finding[] {
  return findings.filter((f) => f.scope.kind === "row" && f.scope.lineNo === lineNo);
}

/** Findings not attached to any single row (page, summary, draft scope). */
export function draftLevelFindings(findings: readonly Finding[]): Finding[] {
  return findings.filter((f) => f.scope.kind !== "row");
}
