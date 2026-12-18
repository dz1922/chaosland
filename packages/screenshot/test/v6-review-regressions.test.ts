/**
 * Regression tests for the 9 blocking findings of the cross-model adversarial review of P5-a (V6).
 * Every number here is fictional.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Currency, Decimal, Instant } from "@chaosland/kernel";
import { openLedgerWriter } from "@chaosland/ledger";
import { afterEach, describe, expect, it } from "vitest";
import {
  type B2PageTranscription,
  type Cell,
  CommitBlockedError,
  CommitRollbackError,
  commitScreenshotDraft,
  crossCheckPrice,
  DraftActionError,
  DraftAlreadyCommittedError,
  lookupCommittedDraft,
  lookupSymbolCandidates,
  normalizeCell,
  type PositionField,
  parseScreenNumber,
  rowFindings,
  ScreenshotDraftWorkspace,
  type SummaryField,
  syncCommittedDraft,
  type TranscribedPosition,
} from "../src/index.js";

const inst = (s: string) => s as Instant;
const tempDirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length > 0) closers.pop()?.();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

const c = (raw: string | null, legible = true): Cell => ({ raw, parsed: null, decimals: null, source: "screen", legible });

let shaSeq = 0;
type PosSpec = Partial<TranscribedPosition> & { name: string; fields: Partial<Record<PositionField, string>> };
function page(
  positions: PosSpec[],
  summary: Partial<Record<SummaryField, string>> = {},
  currencyShown: string | null = "港币",
): B2PageTranscription {
  shaSeq += 1;
  return {
    source: {
      kind: "screenshot",
      fileSha256: shaSeq.toString(16).padStart(64, "b"),
      extractedAt: inst("2026-12-17T08:30:00.000Z"),
      model: "unit",
      promptVersion: "b2-v1",
    },
    account: { brokerShown: "示例证券", accountShown: "****0001", accountTypeShown: null, currencyShown },
    summary: Object.fromEntries(Object.entries(summary).map(([k, v]) => [k, c(v ?? null)])),
    positions: positions.map((p) => ({
      market: p.market ?? "HK",
      nameShown: p.name,
      nameLegible: p.nameLegible ?? true,
      currency: p.currency ?? null,
      fields: Object.fromEntries(Object.entries(p.fields).map(([k, v]) => [k, c(v ?? null)])),
    })),
  };
}

function workspace(blobDir?: string) {
  let ms = Date.parse("2026-12-17T09:00:00.000Z");
  const clock = () => {
    ms += 1000;
    return new Date(ms);
  };
  return new ScreenshotDraftWorkspace({ now: clock, ...(blobDir ? { blobDir } : {}) });
}

function draftOf(...pages: B2PageTranscription[]) {
  const ws = workspace();
  const d = ws.createDraft({ accountId: 1 });
  for (const p of pages) ws.addPage(d.draftId, p);
  return { ws, draftId: d.draftId, view: () => ws.view(d.draftId) };
}

const ids = (findings: ReturnType<ReturnType<typeof draftOf>["view"]>["findings"], lineNo: number) =>
  rowFindings(findings, lineNo).map((f) => `${f.severity}:${f.checkId}`);

async function ledger() {
  const dir = mkdtempSync(path.join(tmpdir(), "chaosland-v6r-"));
  tempDirs.push(dir);
  const writer = await openLedgerWriter(path.join(dir, "ledger.sqlite"));
  closers.push(() => writer.close());
  return writer;
}

describe("[V6] adversarial review regressions (P5-a)", () => {
  it("#1 digits split by spaces never merge, currency markers are extracted, a stated row currency never falls back to the header, and conflicts block the row", () => {
    // Whitespace: only at the ends or between a leading sign / currency marker and the digits.
    for (const bad of ["1 2", "1 234.00", "12 .5", "1,234 567", "+1 2%", "US$ 1 2", "1 2", "１ ２"]) {
      expect(parseScreenNumber(bad), bad).toMatchObject({ kind: "invalid" });
    }
    expect(parseScreenNumber("1 2")).toMatchObject({ reason: expect.stringContaining("空格") });
    expect(parseScreenNumber("  12.30  ")).toMatchObject({ kind: "value", value: "12.3" });
    expect(parseScreenNumber("- 5")).toMatchObject({ kind: "value", value: "-5" });
    expect(parseScreenNumber("US$ 20.00")).toMatchObject({ kind: "value", value: "20", currency: "USD", currencyMarker: "US$" });
    expect(parseScreenNumber("100 USD")).toMatchObject({ kind: "value", value: "100", currency: "USD" });
    expect(parseScreenNumber("HK$1,000")).toMatchObject({ currency: "HKD" });
    expect(parseScreenNumber("CN¥88.8")).toMatchObject({ currency: "CNY" });
    expect(parseScreenNumber("RMB 88.8")).toMatchObject({ currency: "CNY" });
    expect(parseScreenNumber("C$5")).toMatchObject({ currency: "CAD" });
    expect(parseScreenNumber("EUR 5")).toMatchObject({ currency: "EUR" });
    expect(parseScreenNumber("$5")).toMatchObject({ currency: null, currencyMarker: "$" });
    // Stablecoin prefixes are never read as USD + garbage.
    expect(parseScreenNumber("USDT 1,000.00")).toMatchObject({ kind: "value", value: "1000", currency: "USDT" });
    expect(parseScreenNumber("USDC100")).toMatchObject({ kind: "value", value: "100", currency: "USDC" });
    expect(parseScreenNumber("1,000 USDT")).toMatchObject({ kind: "value", value: "1000", currency: "USDT" });
    expect(parseScreenNumber("US$100 HKD")).toMatchObject({ kind: "invalid" });
    // Length limits.
    expect(parseScreenNumber("1".repeat(32))).toMatchObject({ kind: "value" });
    expect(parseScreenNumber("1".repeat(33))).toMatchObject({ kind: "invalid", reason: expect.stringContaining("位数") });
    expect(parseScreenNumber(`${"1".repeat(20)}.${"1".repeat(20)}`)).toMatchObject({ kind: "invalid" });
    expect(parseScreenNumber(" ".repeat(10) + "9".repeat(41))).toMatchObject({
      kind: "invalid",
      reason: expect.stringContaining("太长"),
    });
    expect(normalizeCell({ raw: "12.5%", legible: true }, "percent").kind).toBe("ok");
    expect(normalizeCell({ raw: "US$12.5%", legible: true }, "percent").kind).toBe("invalid");

    // "1 2" in a qty cell is a non-waivable error, never 12.
    const spaced = draftOf(page([{ name: "甲", fields: { qty: "1 2", price: "1.00", marketValue: "12.00" } }]));
    expect(spaced.view().state.rows[0]?.fields.qty?.parsed).toBeNull();
    const spacedErr = rowFindings(spaced.view().findings, 1).find((f) => f.checkId === "cell_unparseable");
    expect(spacedErr).toMatchObject({ severity: "error", waivable: false });

    // A row stating CAD (known but unsupported) on an HKD page: kept as CAD, never folded into HKD.
    const cad = draftOf(
      page([
        { name: "加股", currency: "CAD", fields: { qty: "10", price: "2.00", marketValue: "20.00" } },
        { name: "瑞股", currency: "CHF", fields: { qty: "10", price: "2.00", marketValue: "20.00" } },
        { name: "美股", market: "US", currency: "USD", fields: { qty: "10", price: "2.00", marketValue: "20.00" } },
      ]),
    ).view();
    expect(cad.rows.map((r) => r.currency)).toEqual([null, null, "USD"]);
    expect(cad.state.rows[0]?.currencyShown).toBe("CAD");
    const cadErr = rowFindings(cad.findings, 1).find((f) => f.checkId === "currency_unrecognized");
    expect(cadErr).toMatchObject({ severity: "error", waivable: false });
    expect(cadErr?.message).toContain("CAD");
    expect(cadErr?.message).toContain("没有改用页头币种");
    expect(rowFindings(cad.findings, 2).find((f) => f.checkId === "currency_unrecognized")?.message).toContain("CHF");
    // A supported row currency different from the header is kept, with a warning to confirm.
    expect(ids(cad.findings, 3)).toContain("warning:currency_differs_from_page");

    // An explicit cell currency that contradicts the row currency: non-waivable error, row pending.
    const conflict = draftOf(
      page(
        [
          { name: "甲", fields: { qty: "10", price: "2.00", marketValue: "US$20.00" } },
          { name: "乙", fields: { qty: "10", price: "HK$2.00", marketValue: "HK$20.00" } },
          { name: "丙", market: "CN", currency: "人民币", fields: { qty: "10", price: "$2.00", marketValue: "20.00" } },
          { name: "丁", fields: { qty: "10 HKD", price: "2.00", marketValue: "20.00" } },
        ],
        { totalMarketValue: "US$80.00" },
      ),
    );
    const cv = conflict.view();
    const hit = rowFindings(cv.findings, 1).find((f) => f.checkId === "currency_conflict");
    expect(hit).toMatchObject({ severity: "error", waivable: false, scope: { kind: "row", lineNo: 1, field: "marketValue" } });
    expect(cv.rowStatus.get(1)).not.toBe("confirmed");
    expect(() => conflict.ws.confirmRow(conflict.draftId, 1, { acceptChecks: ["currency_conflict"] })).toThrow(DraftActionError);
    expect(ids(cv.findings, 2)).not.toContain("error:currency_conflict");
    expect(ids(cv.findings, 3)).toContain("error:currency_conflict");
    expect(ids(cv.findings, 4)).toContain("error:currency_conflict");
    expect(cv.findings.some((f) => f.checkId === "currency_conflict" && f.scope.kind === "summary")).toBe(true);

    // Zero quantity with a non-zero market value is ALWAYS a non-waivable contradiction (including crypto dust).
    const zero = draftOf(
      page([
        { name: "清仓", fields: { qty: "0", marketValue: "100.00" } },
        { name: "空仓", fields: { qty: "0", price: "5.00", marketValue: "0.00" } },
        {
          name: "微尘币",
          market: "CRYPTO",
          currency: "USDT",
          fields: { qty: "0.000", price: "1000.00", marketValue: "0.10" },
        },
      ]),
    );
    const zeroView = zero.view();
    expect(rowFindings(zeroView.findings, 1).find((f) => f.checkId === "qty_zero_with_value")).toMatchObject({
      severity: "error",
      waivable: false,
    });
    expect(ids(zeroView.findings, 2)).not.toContain("error:qty_zero_with_value");
    expect(rowFindings(zeroView.findings, 3).find((f) => f.checkId === "qty_zero_with_value")).toMatchObject({
      severity: "error",
      waivable: false,
    });
    expect(() => zero.ws.confirmRow(zero.draftId, 3, { acceptChecks: ["qty_zero_with_value"] })).toThrow(DraftActionError);

    // Stablecoin rows: a USDT cell on a USDT row is fine; a USDC cell on it is a conflict.
    const coins = draftOf(
      page(
        [
          { name: "某币", market: "CRYPTO", currency: "USDT", fields: { qty: "2", marketValue: "USDT 1,000.00" } },
          { name: "另一币", market: "CRYPTO", currency: "USDT", fields: { qty: "2", marketValue: "USDC 1,000.00" } },
        ],
        {},
        null,
      ),
    ).view();
    expect(ids(coins.findings, 1).filter((x) => x.startsWith("error"))).toEqual([]);
    expect(ids(coins.findings, 2)).toContain("error:currency_conflict");
  });

  it("#2 cross-page duplicates need the same currency, and removing a page rebuilds every row from the remaining pages' own rows", () => {
    // Same name and qty, different market values: merged with a conflict warning (page 1 kept).
    const d = draftOf(
      page([{ name: "甲", fields: { qty: "100", marketValue: "20.00" } }]),
      page([{ name: "甲", fields: { qty: "100", marketValue: "30.00" } }]),
    );
    let v = d.view();
    expect(v.state.rows).toHaveLength(1);
    expect(v.state.rows[0]?.fields.marketValue?.parsed).toBe("20");
    expect(v.findings.find((f) => f.checkId === "cross_page_duplicate_merged")?.severity).toBe("warning");
    expect(v.state.pages.map((p) => p.positions.length)).toEqual([1, 1]);

    // Remove page 1: the row is rebuilt from page 2 only — value 30, sole source page 2, no stale notice.
    d.ws.removePage(d.draftId, 1);
    v = d.view();
    expect(v.state.rows).toHaveLength(1);
    expect(v.state.rows[0]).toMatchObject({ lineNo: 1, sources: [{ pageNo: 2, rowIndex: 0 }] });
    expect(v.state.rows[0]?.fields.marketValue?.parsed).toBe("30");
    expect(v.state.mergeNotices).toEqual([]);
    expect(v.findings.some((f) => f.checkId.startsWith("cross_page"))).toBe(false);
    // Page 1 again (new page number): merged again, now kept from page 2, conflict reported.
    d.ws.addPage(d.draftId, page([{ name: "甲", fields: { qty: "100", marketValue: "20.00" } }]));
    v = d.view();
    expect(v.state.rows[0]?.sources).toEqual([
      { pageNo: 2, rowIndex: 0 },
      { pageNo: 3, rowIndex: 0 },
    ]);
    expect(v.state.rows[0]?.fields.marketValue?.parsed).toBe("30");
    expect(v.findings.find((f) => f.checkId === "cross_page_duplicate_merged")?.message).toContain("20.00");

    // Same market, name and qty but different stated currencies: different holdings, never merged.
    const ccy = draftOf(
      page([{ name: "乙", currency: "HKD", fields: { qty: "50", price: "1.00", marketValue: "50.00" } }]),
      page([{ name: "乙", currency: "USD", fields: { qty: "50", price: "1.00", marketValue: "50.00" } }]),
    ).view();
    expect(ccy.state.rows).toHaveLength(2);
    expect(ccy.rows.map((r) => r.currency)).toEqual(["HKD", "USD"]);
    expect(ccy.findings.some((f) => f.checkId === "cross_page_duplicate_merged")).toBe(false);

    // One page does not state the row currency and its header disagrees: not merged, explicit warning.
    const undeclared = draftOf(
      page([{ name: "丙", currency: "USD", fields: { qty: "5", price: "1.00", marketValue: "5.00" } }]),
      page([{ name: "丙", fields: { qty: "5", price: "1.00", marketValue: "5.00" } }]),
    ).view();
    expect(undeclared.state.rows).toHaveLength(2);
    const unmerged = undeclared.findings.find((f) => f.checkId === "cross_page_duplicate_unmerged");
    expect(unmerged).toMatchObject({ severity: "warning", waivable: true, scope: { kind: "row", lineNo: 2 } });
    expect(unmerged?.message).toContain("没有自动合并");
    // Header currency equal to the stated one: the same holding, merged.
    const same = draftOf(
      page([{ name: "丁", currency: "HKD", fields: { qty: "5", price: "1.00", marketValue: "5.00" } }]),
      page([{ name: "丁", fields: { qty: "5", price: "1.00", marketValue: "5.00" } }]),
    ).view();
    expect(same.state.rows).toHaveLength(1);

    // Cross-page merge never swallows a non-waivable error from a merged page (e.g. HK$20.00 on a USD row).
    const mergedConflict = draftOf(
      page([{ name: "跨页冲突", market: "US", currency: "USD", fields: { qty: "10", price: "20.00", marketValue: "200.00" } }]),
      page([
        { name: "跨页冲突", market: "US", currency: "USD", fields: { qty: "10", price: "HK$20.00", marketValue: "200.00" } },
      ]),
    );
    const mcv = mergedConflict.view();
    expect(mcv.state.rows).toHaveLength(1);
    expect(rowFindings(mcv.findings, 1).find((f) => f.checkId === "currency_conflict")).toMatchObject({
      severity: "error",
      waivable: false,
    });
    expect(() =>
      mergedConflict.ws.confirmRow(mergedConflict.draftId, 1, {
        acceptChecks: ["currency_conflict", "currency_differs_from_page", "cross_page_duplicate_merged"],
      }),
    ).toThrow(DraftActionError);
    // Explicitly editing the conflicting cell via a lineNo-anchored patch clears the merged-page error.
    const fixed = mergedConflict.ws.applyJsonPatch(
      mergedConflict.draftId,
      [
        { op: "test", path: "/rows/0/lineNo", value: 1 },
        { op: "test", path: "/rows/0/nameShown", value: "跨页冲突" },
        { op: "test", path: "/rows/0/fields/price", value: "20" },
        { op: "replace", path: "/rows/0/fields/price", value: "20.00" },
      ],
      "user",
    );
    expect(fixed.ok).toBe(true);
    expect(ids(mergedConflict.view().findings, 1)).not.toContain("error:currency_conflict");

    // Cross-page merge also never swallows a zero-quantity/non-zero-value error on a merged page.
    const mergedZero = draftOf(
      page([
        {
          name: "微尘跨页",
          market: "CRYPTO",
          currency: "USDT",
          fields: { qty: "0.000", price: "1000.00", marketValue: "0.00" },
        },
      ]),
      page([
        {
          name: "微尘跨页",
          market: "CRYPTO",
          currency: "USDT",
          fields: { qty: "0.000", price: "1000.00", marketValue: "0.10" },
        },
      ]),
    );
    expect(rowFindings(mergedZero.view().findings, 1).find((f) => f.checkId === "qty_zero_with_value")).toMatchObject({
      severity: "error",
      waivable: false,
    });
    expect(() =>
      mergedZero.ws.confirmRow(mergedZero.draftId, 1, {
        acceptChecks: ["qty_zero_with_value", "cross_page_duplicate_merged", "currency_differs_from_page"],
      }),
    ).toThrow(DraftActionError);

    // User edits survive a rebuild; user-deleted rows stay deleted.
    const e = draftOf(
      page([
        { name: "戊", fields: { qty: "10", price: "1.00", marketValue: "10.00" } },
        { name: "己", fields: { qty: "10", price: "1.00", marketValue: "10.00" } },
      ]),
    );
    const edited = e.ws.applyJsonPatch(
      e.draftId,
      [
        { op: "test", path: "/rows/0/lineNo", value: 1 },
        { op: "test", path: "/rows/0/nameShown", value: "戊" },
        { op: "test", path: "/rows/0/fields/qty", value: "10" },
        { op: "replace", path: "/rows/0/fields/qty", value: "11" },
        { op: "test", path: "/rows/1/lineNo", value: 2 },
        { op: "test", path: "/rows/1/nameShown", value: "己" },
        { op: "remove", path: "/rows/1" },
      ],
      "user",
    );
    expect(edited.ok).toBe(true);
    e.ws.addPage(e.draftId, page([{ name: "庚", fields: { qty: "1", price: "1.00", marketValue: "1.00" } }]));
    const after = e.view().state;
    expect(after.rows.map((r) => r.lineNo)).toEqual([1, 3]);
    expect(after.rows[0]?.fields.qty).toMatchObject({ parsed: "11", source: "user" });
    expect(after.removedLineNos).toEqual([2]);
  });

  it("#3 JSON patches are anchored to the stable lineNo: a stale patch on a same-name same-qty row never lands on its twin", () => {
    const d = draftOf(
      page([
        { name: "示例双胞胎", fields: { qty: "10", price: "1.00", marketValue: "10.00" } },
        { name: "示例双胞胎", fields: { qty: "10", price: "1.00", marketValue: "10.00" } },
      ]),
    );
    const staleForRow1 = [
      { op: "test", path: "/rows/0/lineNo", value: 1 },
      { op: "test", path: "/rows/0/nameShown", value: "示例双胞胎" },
      { op: "test", path: "/rows/0/fields/qty", value: "10" },
      { op: "replace", path: "/rows/0/fields/qty", value: "12" },
    ];
    // The user deletes row 1 first; row 2 (same name, same qty) moves to position 0.
    const del = d.ws.applyJsonPatch(
      d.draftId,
      [
        { op: "test", path: "/rows/0/lineNo", value: 1 },
        { op: "test", path: "/rows/0/nameShown", value: "示例双胞胎" },
        { op: "remove", path: "/rows/0" },
      ],
      "user",
    );
    expect(del.ok).toBe(true);
    const before = d.ws.getState(d.draftId);
    const stale = d.ws.applyJsonPatch(d.draftId, staleForRow1, "chat");
    expect(stale.ok).toBe(false);
    expect(!stale.ok && stale.error.code).toBe("line-mismatch");
    expect(d.ws.getState(d.draftId)).toEqual(before);
    expect(d.ws.getState(d.draftId)?.rows[0]).toMatchObject({ lineNo: 2, fields: { qty: { parsed: "10" } } });

    // Without the lineNo anchor nothing is applied, even when name and old value match.
    const noAnchor = d.ws.applyJsonPatch(d.draftId, staleForRow1.slice(1), "chat");
    expect(!noAnchor.ok && noAnchor.error.code).toBe("missing-line-guard");
    // The anchor as a string works the same; a numeric value anywhere else is refused.
    const asString = d.ws.applyJsonPatch(
      d.draftId,
      [
        { op: "test", path: "/rows/0/lineNo", value: "2" },
        { op: "test", path: "/rows/0/nameShown", value: "示例双胞胎" },
        { op: "test", path: "/rows/0/fields/qty", value: "10" },
        { op: "replace", path: "/rows/0/fields/qty", value: "12" },
      ],
      "user",
    );
    expect(asString.ok).toBe(true);
    const numericElsewhere = d.ws.applyJsonPatch(d.draftId, [{ op: "test", path: "/rows/0/fields/qty", value: 12 }], "user");
    expect(!numericElsewhere.ok && numericElsewhere.error.code).toBe("invalid-patch");
    const lineNoReplace = d.ws.applyJsonPatch(
      d.draftId,
      [
        { op: "test", path: "/rows/0/lineNo", value: 2 },
        { op: "test", path: "/rows/0/nameShown", value: "示例双胞胎" },
        { op: "replace", path: "/rows/0/lineNo", value: "9" },
      ],
      "user",
    );
    expect(!lineNoReplace.ok && lineNoReplace.error.code).toBe("invalid-path");

    // Every refusal speaks plain Chinese (no "test", field names or technical terms).
    for (const r of [stale, noAnchor, numericElsewhere, lineNoReplace]) {
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.message).not.toMatch(/test|nameShown|JSON|patch|replace|remove|lineNo/i);
    }
  });

  it("#4 every read hands out an independent, deeply frozen snapshot that cannot touch the workspace", () => {
    const d = draftOf(page([{ name: "腾讯控股", fields: { qty: "100", price: "1.00", marketValue: "100.00" } }]));
    const a = d.ws.getState(d.draftId);
    const b = d.ws.getDraft(d.draftId);
    if (!a || !b) throw new Error("no draft");
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    expect(a.rows).not.toBe(b.rows);
    expect(a.rows[0]?.fields).not.toBe(b.rows[0]?.fields);
    for (const o of [
      a,
      a.rows,
      a.rows[0],
      a.rows[0]?.fields,
      a.rows[0]?.fields.qty,
      a.pages[0]?.positions,
      a.rows[0]?.instrument,
    ]) {
      expect(Object.isFrozen(o)).toBe(true);
    }
    expect(() => {
      (a.rows as DraftRowLike[]).push({} as DraftRowLike);
    }).toThrow(TypeError);
    expect(() => {
      (a.rows[0]?.fields.qty as { parsed: string }).parsed = "999";
    }).toThrow(TypeError);
    expect(d.ws.getState(d.draftId)?.rows[0]?.fields.qty?.parsed).toBe("100");

    // view() freezes the entire DraftView including findings, nested scopes, rows and rowStatus Map.
    const v = d.ws.view(d.draftId);
    expect(Object.isFrozen(v)).toBe(true);
    expect(Object.isFrozen(v.findings)).toBe(true);
    expect(Object.isFrozen(v.rows)).toBe(true);
    expect(Object.isFrozen(v.commitBlockers)).toBe(true);
    expect(() => {
      (v.findings as unknown[]).push({});
    }).toThrow(TypeError);
    expect(() => {
      (v.rowStatus as Map<number, string>).set(1, "confirmed");
    }).toThrow(TypeError);
    expect(() => {
      (v.rowStatus as Map<number, string>).delete(1);
    }).toThrow(TypeError);
    expect(() => {
      (v.rowStatus as Map<number, string>).clear();
    }).toThrow(TypeError);
    expect(() => {
      Map.prototype.set.call(v.rowStatus, 1, "confirmed");
    }).toThrow(TypeError);
    expect(() => {
      (v.rowStatus.valueOf() as Map<number, string>).set(1, "confirmed");
    }).toThrow(TypeError);
    v.rowStatus.forEach((_val, _k, m) => {
      expect(() => (m as Map<number, string>).set(1, "confirmed")).toThrow(TypeError);
    });
    // Even custom methods added to Map.prototype cannot reach the private backing Map.
    const protoKey = "__testMutateFrozenMap__" as const;
    Object.defineProperty(Map.prototype, protoKey, {
      configurable: true,
      value(this: Map<number, string>) {
        this.set(1, "confirmed");
      },
    });
    try {
      expect((v.rowStatus as unknown as Record<string, unknown>)[protoKey]).toBeUndefined();
      expect(() => (Map.prototype as unknown as Record<string, () => void>)[protoKey]?.call(v.rowStatus)).toThrow(TypeError);
    } finally {
      delete (Map.prototype as unknown as Record<string, unknown>)[protoKey];
    }
    // Even monkey-patching Map.prototype.get cannot leak or mutate any backing Map.
    const origMapGet = Map.prototype.get;
    Map.prototype.get = function patchedGet(this: Map<unknown, unknown>) {
      return this;
    };
    try {
      expect(v.rowStatus.get(1)).toBe("pending");
    } finally {
      Map.prototype.get = origMapGet;
    }
    expect(v.rowStatus.get(1)).toBe("pending");

    const list = d.ws.listDrafts();
    expect(Object.isFrozen(list)).toBe(true);
    expect(list[0]).toEqual(a);
    expect(list[0]).not.toBe(a);
    const view = d.view();
    expect(Object.isFrozen(view.state)).toBe(true);
    expect(view.state).not.toBe(d.view().state);

    // Mutation methods return copies too.
    const confirmed = d.ws.confirmInstrument(
      d.draftId,
      1,
      { symbol: "0700.HK", market: "HK", currency: "HKD" as Currency, class: "equity", venue: "XHKG", name: "腾讯控股" },
      "user",
    );
    expect(Object.isFrozen(confirmed.rows[0]?.instrument)).toBe(true);

    // The packages/ai adapter: getDraft / getDraftAt / listDrafts are separate frozen copies too.
    const store = d.ws.readOnlyStore;
    const r1 = store.getDraft(d.draftId);
    const r2 = store.getDraft(d.draftId);
    if (!r1 || !r2) throw new Error("no record");
    expect(r1).toEqual(r2);
    expect(r1).not.toBe(r2);
    expect(r1.lines).not.toBe(r2.lines);
    expect(r1.versions).not.toBe(r2.versions);
    expect(Object.isFrozen(r1.lines[0])).toBe(true);
    expect(() => {
      (r1.lines[0] as { qty: string | null }).qty = "1";
    }).toThrow(TypeError);
    expect(store.getDraft(d.draftId)?.lines[0]?.qty).toBe("100");
    const createdAt = a.createdAt;
    expect(store.getDraftAt(d.draftId, createdAt)?.lines).toEqual([]);
    expect(store.getDraftAt(d.draftId, inst("2000-01-01T00:00:00.000Z"))).toBeUndefined();
    const all = store.listDrafts();
    expect(all.map((r) => r.draftId)).toEqual([d.draftId]);
    expect(Object.isFrozen(all) && Object.isFrozen(all[0])).toBe(true);
  });

  it("#5 an unreadable 'other' column blocks its row, and the weight sum states which basis it uses and never calls 120% ≈ 100%", () => {
    const p = page([
      { name: "甲", fields: { qty: "100", price: "1.00", marketValue: "100.00" } },
      { name: "乙", fields: { qty: "100", price: "1.00", marketValue: "100.00" } },
    ]);
    (p.positions[0]?.fields as Record<string, unknown>).otherCols = [{ label: "融资", cell: c("1?.0", false) }];
    (p.positions[1]?.fields as Record<string, unknown>).otherCols = [{ label: "备注", cell: c("正常") }];
    const d = draftOf(p);
    const v = d.view();
    const blocked = rowFindings(v.findings, 1).find((f) => f.checkId === "cell_illegible");
    expect(blocked).toMatchObject({ severity: "error", waivable: false, scope: { kind: "row", lineNo: 1, field: "otherCols" } });
    expect(blocked?.message).toContain("融资");
    expect(() => d.ws.confirmRow(d.draftId, 1, { acceptChecks: ["cell_illegible"] })).toThrow(DraftActionError);
    expect(ids(v.findings, 2)).toEqual(["info:column_mapped_other"]);
    // The user types what the column says (guarded like every other change) → the row can be confirmed.
    const fixed = d.ws.applyJsonPatch(
      d.draftId,
      [
        { op: "test", path: "/rows/0/lineNo", value: 1 },
        { op: "test", path: "/rows/0/nameShown", value: "甲" },
        { op: "test", path: "/rows/0/otherCols/0", value: "1?.0" },
        { op: "replace", path: "/rows/0/otherCols/0", value: "10.0" },
      ],
      "user",
    );
    expect(fixed.ok).toBe(true);
    expect(ids(d.view().findings, 1)).toEqual(["info:column_mapped_other"]);
    d.ws.confirmRow(d.draftId, 1);

    const weights = (rows: PosSpec[], summary: Partial<Record<SummaryField, string>>) =>
      draftOf(page(rows, summary))
        .view()
        .findings.find((f) => f.checkId === "weight_sum");
    const two = (w1: string, w2: string): PosSpec[] => [
      { name: "甲", fields: { qty: "100", price: "4.00", marketValue: "400.00", weight: w1 } },
      { name: "乙", fields: { qty: "100", price: "4.00", marketValue: "400.00", weight: w2 } },
    ];
    // Screen shows a 20% cash share while holdings already add to 100% → 120%, a warning.
    const shown = weights(two("50.00%", "50.00%"), { cashWeight: "20.00%" });
    expect(shown?.severity).toBe("warning");
    expect(shown?.message).toContain("120");
    expect(shown?.message).toContain("偏离 100%");
    expect(shown?.message).not.toContain("约等于 100%");
    expect(weights(two("40.00%", "40.00%"), { cashWeight: "20.00%" })?.severity).toBe("info");
    // Weights measured against total assets (cash included): 40 + 40 + 20 cash = 100 → info.
    const assets = { totalAssets: "1,000.00", totalMarketValue: "800.00", cash: "200.00" };
    expect(weights(two("40.00%", "40.00%"), assets)?.message).toContain("含现金的总资产");
    expect(weights(two("40.00%", "40.00%"), assets)?.severity).toBe("info");
    // Holdings-normalized app (weights vs total market value, cash shown separately): 50 + 50 → info.
    const holdings = weights(two("50.00%", "50.00%"), assets);
    expect(holdings?.severity).toBe("info");
    expect(holdings?.message).toContain("按持仓总市值计算");
    expect(holdings?.message).not.toContain("加上现金");
    // Rows' own weights show the total-assets basis, yet they add to 100% on their own (+20% cash =
    // 120%) → warning, never "≈ 100%".
    const bad = weights(
      [
        { name: "甲", fields: { qty: "100", price: "4.00", marketValue: "400.00", weight: "40.00%" } },
        { name: "乙", fields: { qty: "100", price: "4.00", marketValue: "400.00", weight: "40.00%" } },
        { name: "丙", fields: { qty: "1", price: "1.00", marketValue: "1.00", weight: "20.00%" } },
      ],
      assets,
    );
    expect(bad?.severity).toBe("warning");
    expect(bad?.message).toContain("偏离 100%");
  });

  it("#6 ledger price checks match the full instrument identity as known at knownAt and never compare an unknown row currency", async () => {
    const writer = await ledger();
    const { repo, db } = writer;
    const t = inst("2026-12-17T08:00:00.000Z");
    const later = inst("2026-12-17T12:00:00.000Z");
    const hk = repo.insertInstrument(
      { class: "equity", symbol: "DUAL.HK", venue: "XHKG", market: "HK", currency: "HKD" as Currency, name: "示例两地" },
      t,
    );
    const otc = repo.insertInstrument(
      { class: "equity", symbol: "DUAL.HK", venue: "XOTC", market: "HK", currency: "HKD" as Currency, name: "示例两地场外" },
      t,
    );
    const price = (id: number, amount: string, recordedAt: Instant) =>
      repo.insertPricePoint({
        instrumentId: id,
        asOf: t,
        connectorId: 1,
        recordedAt,
        price: { amount: amount as Decimal, currency: "HKD" as Currency },
      });
    price(hk.id, "2", t);
    price(otc.id, "5", t);
    const base = {
      qty: "100" as Decimal,
      marketValue: "200" as Decimal,
      rowCurrency: "HKD" as Currency,
      asOf: inst("2026-12-17T08:30:00.000Z"),
      knownAt: inst("2026-12-17T09:00:00.000Z"),
    };
    // Code + market alone match two venues: ambiguous, never "the first one".
    expect(crossCheckPrice(db, { ...base, candidate: { symbol: "DUAL.HK", market: "HK" } }).status).toBe(
      "ambiguous-ledger-instrument",
    );
    expect(crossCheckPrice(db, { ...base, candidate: { symbol: "DUAL.HK", market: "HK", venue: "" } }).status).toBe(
      "ambiguous-ledger-instrument",
    );
    expect(
      crossCheckPrice(db, { ...base, candidate: { symbol: "DUAL.HK", market: "HK", class: "equity", venue: "XHKG" } }),
    ).toMatchObject({
      status: "consistent",
      ledgerPrice: "2",
    });
    expect(crossCheckPrice(db, { ...base, candidate: { symbol: "DUAL.HK", market: "HK", venue: "XOTC" } })).toMatchObject({
      status: "inconsistent",
      ledgerPrice: "5",
    });
    expect(crossCheckPrice(db, { ...base, candidate: { symbol: "DUAL.HK", market: "HK", instrumentId: hk.id } }).status).toBe(
      "consistent",
    );
    expect(
      crossCheckPrice(db, { ...base, candidate: { symbol: "DUAL.HK", market: "HK", class: "etf", venue: "XHKG" } }).status,
    ).toBe("no-ledger-instrument");
    // Unknown / unsupported row currency: skipped, never compared blindly.
    expect(
      crossCheckPrice(db, { ...base, rowCurrency: null, candidate: { symbol: "DUAL.HK", market: "HK", venue: "XHKG" } }).status,
    ).toBe("row-currency-unknown");
    expect(
      crossCheckPrice(db, {
        ...base,
        rowCurrency: "CAD" as Currency,
        candidate: { symbol: "DUAL.HK", market: "HK", venue: "XHKG" },
      }).status,
    ).toBe("row-currency-unknown");
    // Same knownAt cut for the instrument and the price.
    const fresh = repo.insertInstrument(
      { class: "equity", symbol: "LATE.HK", venue: "XHKG", market: "HK", currency: "HKD" as Currency, name: "示例新股" },
      later,
    );
    price(fresh.id, "2", t);
    expect(crossCheckPrice(db, { ...base, candidate: { symbol: "LATE.HK", market: "HK", venue: "XHKG" } }).status).toBe(
      "no-ledger-instrument",
    );
    expect(
      crossCheckPrice(db, { ...base, knownAt: later, candidate: { symbol: "LATE.HK", market: "HK", venue: "XHKG" } }).status,
    ).toBe("consistent");
    const slow = repo.insertInstrument(
      { class: "equity", symbol: "SLOW.HK", venue: "XHKG", market: "HK", currency: "HKD" as Currency, name: "示例慢价" },
      t,
    );
    price(slow.id, "2", later);
    expect(crossCheckPrice(db, { ...base, candidate: { symbol: "SLOW.HK", market: "HK", venue: "XHKG" } }).status).toBe(
      "no-ledger-price",
    );

    // Surfaced to the user in plain Chinese when the check cannot be made.
    const ws = workspace();
    const d = ws.createDraft({ accountId: 1 });
    ws.addPage(d.draftId, page([{ name: "示例两地", fields: { qty: "100", price: "2.00", marketValue: "200.00" } }]));
    ws.suggestCandidates(d.draftId, 1, [
      {
        symbol: "DUAL.HK",
        market: "HK",
        currency: "HKD" as Currency,
        class: "equity",
        venue: "",
        name: "示例两地",
        confidence: 0.4,
        matchedBy: "ai",
      },
    ]);
    ws.setPriceChecks(
      d.draftId,
      new Map([[1, new Map([["HK:equity::DUAL.HK", { status: "ambiguous-ledger-instrument" as const }]])]]),
    );
    const info = ws.view(d.draftId).findings.find((f) => f.checkId === "instrument_price_unverifiable");
    expect(info?.severity).toBe("info");
    expect(info?.message).toContain("不止一个");
  });

  it("#7 commit checks the account and draft_id inside the write lock, fixes its metadata before COMMIT, reports rollback failures and recovers a committed draft by draft_id", async () => {
    const writer = await ledger();
    const { repo, db } = writer;
    const account = repo.insertAccount({
      source: { kind: "manual" },
      label: "示例手动账户",
      createdAt: inst("2026-12-01T00:00:00.000Z"),
    });
    const key = (() => {
      const top = lookupSymbolCandidates({ code: "0700" })[0];
      if (!top) throw new Error("table");
      const { confidence: _c, matchedBy: _m, ...k } = top;
      return k;
    })();
    const ready = (ws: ScreenshotDraftWorkspace, draftId?: string) => {
      const d = ws.createDraft({ accountId: account.id, ...(draftId ? { draftId } : {}) });
      ws.addPage(d.draftId, page([{ name: "腾讯控股", fields: { qty: "100", price: "1.00", marketValue: "100.00" } }]));
      ws.confirmInstrument(d.draftId, 1, key, "user");
      ws.confirmRow(d.draftId, 1);
      return d.draftId;
    };

    // Order of operations: BEGIN IMMEDIATE strictly before the account and draft_id lookups.
    const trace: string[] = [];
    const traced = new Proxy(db, {
      get(target, prop) {
        if (prop === "exec") {
          return (sql: string) => {
            trace.push(sql.trim().split(/\s+/).slice(0, 2).join(" "));
            return target.exec(sql);
          };
        }
        if (prop === "prepare") {
          return (sql: string) => {
            if (/FROM account|FROM purge_grant|draft_id = \?/.test(sql))
              trace.push(`SQL:${sql.includes("draft_id") ? "draft" : "account"}`);
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as DatabaseSync;
    const ws1 = workspace();
    const id1 = ready(ws1, "draft_review_7");
    const recordedAt = inst("2026-12-17T10:00:00.000Z");
    const r1 = commitScreenshotDraft(ws1, id1, { db: traced, asOf: inst("2026-12-17T08:30:00.000Z"), recordedAt });
    const begin = trace.indexOf("BEGIN IMMEDIATE;");
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(trace.indexOf("SQL:draft")).toBeGreaterThan(begin);
    expect(trace.indexOf("SQL:account")).toBeGreaterThan(begin);
    expect(trace.indexOf("SQL:account")).toBeLessThan(trace.indexOf("COMMIT;"));
    expect(r1).toMatchObject({ committedAt: recordedAt, draftSynced: true });
    expect(lookupCommittedDraft(db, id1)).toMatchObject({ captureId: r1.captureId, accountId: account.id, recordedAt });

    // The same draft_id again (e.g. a restored copy of the draft): refused, nothing written.
    const ws2 = workspace();
    const id2 = ready(ws2, "draft_review_7");
    const count = () => (db.prepare("SELECT COUNT(*) AS n FROM capture").get() as { n: number }).n;
    const before = count();
    expect(() => commitScreenshotDraft(ws2, id2, { db, asOf: inst("2026-12-17T08:30:00.000Z") })).toThrow(
      DraftAlreadyCommittedError,
    );
    expect(count()).toBe(before);
    expect(db.isTransaction).toBe(false);
    // ...and the copy is recovered from the ledger by draft_id instead.
    expect(syncCommittedDraft(ws2, db, id2)?.captureId).toBe(r1.captureId);
    expect(ws2.getState(id2)).toMatchObject({ status: "confirmed", committedCaptureId: r1.captureId });
    expect(syncCommittedDraft(ws2, db, id2)?.captureId).toBe(r1.captureId); // idempotent

    // The in-memory sync fails AFTER COMMIT: the caller is not told "commit failed"; recovery works.
    class FlakyWorkspace extends ScreenshotDraftWorkspace {
      fail = true;
      override markCommitted(draftId: string, captureId: number) {
        if (this.fail) {
          this.fail = false;
          throw new Error("内存状态同步失败（模拟）");
        }
        return super.markCommitted(draftId, captureId);
      }
    }
    let ms = Date.parse("2026-12-17T11:00:00.000Z");
    const flaky = new FlakyWorkspace({
      now: () => {
        ms += 1000;
        return new Date(ms);
      },
    });
    const id3 = ready(flaky);
    const r3 = commitScreenshotDraft(flaky, id3, {
      db,
      asOf: inst("2026-12-17T08:30:00.000Z"),
      recordedAt: inst("2026-12-17T11:30:00.000Z"),
    });
    expect(r3).toMatchObject({ draftSynced: false, committedAt: "2026-12-17T11:30:00.000Z" });
    expect(r3.syncError).toContain("模拟");
    expect(lookupCommittedDraft(db, id3)?.captureId).toBe(r3.captureId);
    expect(flaky.getState(id3)?.status).toBe("editing");
    expect(syncCommittedDraft(flaky, db, id3)?.captureId).toBe(r3.captureId);
    expect(flaky.getState(id3)).toMatchObject({ status: "confirmed", committedCaptureId: r3.captureId });

    // A failed write whose ROLLBACK also fails: a clear diagnostic with both causes.
    const ws4 = workspace();
    const d4 = ws4.createDraft({ accountId: account.id });
    ws4.addPage(
      d4.draftId,
      page([
        { name: "示例重名", fields: { qty: "10", price: "1.00", marketValue: "10.00" } },
        { name: "示例重名", fields: { qty: "20", price: "1.00", marketValue: "20.00" } },
      ]),
    );
    const other = lookupSymbolCandidates({ code: "0005" })[0];
    if (!other) throw new Error("table");
    const { confidence: _c, matchedBy: _m, ...key2 } = other;
    ws4.confirmInstrument(d4.draftId, 1, key, "user");
    ws4.confirmInstrument(d4.draftId, 2, key2, "user");
    ws4.confirmRow(d4.draftId, 1, { acceptChecks: ["duplicate_name"] });
    ws4.confirmRow(d4.draftId, 2, { acceptChecks: ["duplicate_name"] });
    const brokenRollback = new Proxy(db, {
      get(target, prop) {
        if (prop === "exec") {
          return (sql: string) => {
            if (sql.trim().toUpperCase().startsWith("ROLLBACK")) throw new Error("磁盘忙（模拟）");
            return target.exec(sql);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as DatabaseSync;
    let caught: unknown;
    try {
      commitScreenshotDraft(ws4, d4.draftId, { db: brokenRollback, asOf: inst("2026-12-17T08:30:00.000Z") });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CommitRollbackError);
    expect((caught as CommitRollbackError).originalError).toBeInstanceOf(CommitBlockedError);
    expect((caught as Error).message).toContain("同名的两行");
    expect((caught as Error).message).toContain("磁盘忙");
    db.exec("ROLLBACK;");
    expect(count()).toBe(before + 1);
  });
});

type DraftRowLike = Record<string, unknown>;
