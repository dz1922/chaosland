import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { addDecimal, type Decimal, type Instant } from "@chaosland/kernel";
import { openLedgerWriter } from "@chaosland/ledger";
import { afterEach, describe, expect, it } from "vitest";
import {
  type B2PageTranscription,
  BlobStoreError,
  type Cell,
  CommitBlockedError,
  commitScreenshotDraft,
  DraftActionError,
  halfUlp,
  lookupSymbolCandidates,
  normalizeCell,
  OFFLINE_SYMBOL_TABLE,
  type PositionField,
  parseScreenNumber,
  readScreenshotBlob,
  recognizeCurrency,
  rowFindings,
  ScreenshotDraftWorkspace,
  type SummaryField,
  sha256Hex,
  storeScreenshotBlob,
  type TranscribedPosition,
} from "../src/index.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function tmp(): string {
  const d = mkdtempSync(path.join(tmpdir(), "chaosland-shot-"));
  tempDirs.push(d);
  return d;
}

const c = (raw: string | null, legible = true): Cell => ({ raw, parsed: null, decimals: null, source: "screen", legible });

let shaSeq = 0;
function page(
  positions: Array<Partial<TranscribedPosition> & { name: string; fields: Partial<Record<PositionField, string>> }>,
  summary: Partial<Record<SummaryField, string>> = {},
  currencyShown: string | null = "港币",
): B2PageTranscription {
  shaSeq += 1;
  return {
    source: {
      kind: "screenshot",
      fileSha256: shaSeq.toString(16).padStart(64, "a"),
      extractedAt: "2026-12-17T08:30:00.000Z" as Instant,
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
      fields: {
        ...Object.fromEntries(Object.entries(p.fields).map(([k, v]) => [k, c(v ?? null)])),
      },
    })),
  };
}

function draftOf(...pages: B2PageTranscription[]) {
  let ms = Date.parse("2026-12-17T09:00:00.000Z");
  const ws = new ScreenshotDraftWorkspace({
    now: () => {
      ms += 1000;
      return new Date(ms);
    },
  });
  const d = ws.createDraft({ accountId: 1 });
  for (const p of pages) ws.addPage(d.draftId, p);
  return { ws, draftId: d.draftId, view: () => ws.view(d.draftId) };
}

describe("screenshot import units: parsing, tolerances, rules, symbols, blobs, workspace", () => {
  it("parses broker figures deterministically with BigInt decimals and rejects anything ambiguous", () => {
    const ok = (
      raw: string,
      value: string,
      decimals: number,
      percent = false,
      currency: string | null = null,
      currencyMarker: string | null = null,
    ) => expect(parseScreenNumber(raw), raw).toEqual({ kind: "value", value, decimals, percent, currency, currencyMarker });
    ok("1,234.50", "1234.5", 2);
    ok("(1,234.50)", "-1234.5", 2);
    ok("+12.30%", "12.3", 2, true);
    ok("-0.85%", "-0.85", 2, true);
    ok("HK$-1,000", "-1000", 0, false, "HKD", "HK$");
    ok("-HK$1,000.00", "-1000", 2, false, "HKD", "HK$");
    ok("US$ 3,210.9", "3210.9", 1, false, "USD", "US$");
    ok("１２３．４５", "123.45", 2);
    ok("−7.10", "-7.1", 2);
    ok("1.2万", "12000", -3);
    ok("3亿", "300000000", -8);
    ok("1,234.56元", "1234.56", 2, false, null, "元");
    ok("123,456,789,012,345,678.123456789", "123456789012345678.123456789", 9);
    for (const empty of ["--", "-", "—", "", "N/A", "暂无"]) expect(parseScreenNumber(empty).kind, empty).toBe("empty");
    for (const bad of ["1,23,456", "1.234,56", "12,5", "1,234.5O", "12?.5", "1.2.3", "+-5", "12%万", "abc", "1e5", ".5"]) {
      expect(parseScreenNumber(bad).kind, bad).toBe("invalid");
    }
    // No float drift anywhere: 0.1 + 0.2 is exactly 0.3.
    const a = parseScreenNumber("0.1");
    const b = parseScreenNumber("0.2");
    if (a.kind !== "value" || b.kind !== "value") throw new Error("parse");
    expect(addDecimal(a.value, b.value)).toBe("0.3");

    expect(halfUlp(2)).toBe("0.005");
    expect(halfUlp(0)).toBe("0.5");
    expect(halfUlp(-3)).toBe("500");

    // AI-supplied parsed values are discarded; illegible cells never carry a value.
    expect(normalizeCell({ raw: "100", legible: true, parsed: "999" as Decimal } as Cell, "amount").cell.parsed).toBe("100");
    expect(normalizeCell({ raw: "100", legible: false }, "amount")).toMatchObject({ kind: "illegible", cell: { parsed: null } });
    expect(normalizeCell({ raw: "12%", legible: true }, "amount").kind).toBe("invalid");

    expect(recognizeCurrency("港币")).toBe("HKD");
    expect(recognizeCurrency("HK$")).toBe("HKD");
    expect(recognizeCurrency("人民币账户")).toBe("CNY");
    expect(recognizeCurrency("USDT")).toBe("USDT");
    expect(recognizeCurrency("$", "US")).toBe("USD");
    expect(recognizeCurrency("$", "HK")).toBeNull();
    expect(recognizeCurrency("¥", "CN")).toBe("CNY");
    expect(recognizeCurrency("¥", "HK")).toBeNull();
    expect(recognizeCurrency("abc")).toBeNull();
  });

  it("applies each validation rule with tolerances derived from displayed decimals", () => {
    // qty × price ≈ mv within displayed rounding; 万 units widen the tolerance.
    const tol = draftOf(
      page([
        { name: "甲", fields: { qty: "3", price: "10.33", marketValue: "31.00" } },
        { name: "乙", fields: { qty: "3", price: "10.33", marketValue: "31.05" } },
        { name: "丙", fields: { qty: "300", price: "385.200", marketValue: "11.56万" } },
      ]),
    ).view();
    expect(rowFindings(tol.findings, 1).map((f) => f.checkId)).toEqual([]);
    expect(rowFindings(tol.findings, 2).map((f) => f.checkId)).toEqual(["qty_price_value"]);
    expect(rowFindings(tol.findings, 3).map((f) => f.checkId)).toEqual([]);

    const rules = draftOf(
      page([
        { name: "只有数量", fields: { qty: "100" } },
        { name: "可用超标", fields: { qty: "100", available: "120", price: "1.00", marketValue: "100.00" } },
        { name: "无现价", fields: { qty: "200", marketValue: "1,000.00" } },
        { name: "重名", fields: { qty: "10", price: "1.00", marketValue: "10.00" } },
        { name: "重名", fields: { qty: "20", price: "1.00", marketValue: "20.00" } },
        { name: "看不清", fields: { qty: "10", price: "1.00", marketValue: "10.00" }, nameLegible: false },
      ]),
    ).view();
    const ids = (lineNo: number) => rowFindings(rules.findings, lineNo).map((f) => `${f.severity}:${f.checkId}`);
    expect(ids(1)).toContain("error:row_missing_core");
    expect(ids(2)).toContain("error:available_exceeds_qty");
    expect(ids(3)).toContain("info:price_inferred");
    expect(rules.rows[2]?.effective.price).toMatchObject({ parsed: "5", source: "inferred", raw: null });
    expect(ids(4)).toContain("warning:duplicate_name");
    expect(ids(5)).toContain("warning:duplicate_name");
    expect(ids(6)).toContain("error:name_illegible");
    expect(rules.rows[5]?.instrument.candidates).toEqual([]);

    // Currency: unknown → error; never guessed from market.
    const noCcy = draftOf(page([{ name: "某股", fields: { qty: "1", price: "1", marketValue: "1" } }], {}, null)).view();
    expect(rowFindings(noCcy.findings, 1).map((f) => f.checkId)).toContain("currency_unrecognized");

    // Other columns → info; P&L, P&L %, weight, Σ weight + cash, Σ P&L.
    const otherPage = page(
      [
        {
          name: "甲",
          fields: {
            qty: "100",
            price: "10.000",
            marketValue: "1,000.00",
            cost: "8.000",
            pnl: "+200.00",
            pnlPct: "+25.00%",
            weight: "40.00%",
          },
        },
        {
          name: "乙",
          fields: {
            qty: "100",
            price: "10.000",
            marketValue: "1,000.00",
            cost: "8.000",
            pnl: "+250.00",
            pnlPct: "+20.00%",
            weight: "45.00%",
          },
        },
      ],
      { totalAssets: "2,500.00", totalMarketValue: "2,000.00", cash: "500.00", unrealizedPnl: "+400.00" },
    );
    (otherPage.positions[0]?.fields as Record<string, unknown>).otherCols = [{ label: "融资", cell: c("0.00") }];
    const other = draftOf(otherPage).view();
    expect(rowFindings(other.findings, 1).map((f) => `${f.severity}:${f.checkId}`)).toEqual(["info:column_mapped_other"]);
    expect(
      rowFindings(other.findings, 2)
        .map((f) => `${f.severity}:${f.checkId}`)
        .sort(),
    ).toEqual(["warning:row_pnl", "warning:row_pnl_pct", "warning:row_weight"].sort());
    expect(other.findings.find((f) => f.checkId === "weight_sum")?.severity).toBe("warning");
    expect(other.findings.find((f) => f.checkId === "summary_pnl_sum")?.severity).toBe("warning");

    // Σ mv vs total: within tolerance ok; ≤ 0.5% warning; > 0.5% error; mixed currency unverifiable.
    const total = (shown: string) =>
      draftOf(
        page([{ name: "甲", fields: { qty: "100", price: "10.00", marketValue: "1,000.00" } }], { totalMarketValue: shown }),
      )
        .view()
        .findings.find((f) => f.checkId === "total_value_sum")?.severity;
    // Accepting a draft-level warning is tied to the figures at that moment: any later change clears it.
    const accepted = draftOf(
      page([{ name: "甲", fields: { qty: "100", price: "10.00", marketValue: "1,000.00" } }], { totalMarketValue: "1,004.00" }),
    );
    accepted.ws.acceptDraftChecks(accepted.draftId, ["total_value_sum"]);
    expect(accepted.view().state.draftAcceptedChecks).toEqual(["total_value_sum"]);
    accepted.ws.addPage(accepted.draftId, page([{ name: "乙", fields: { qty: "1", price: "1.00", marketValue: "1.00" } }]));
    expect(accepted.view().state.draftAcceptedChecks).toEqual([]);
    expect(accepted.view().commitBlockers.some((b) => b.startsWith("需要你确认"))).toBe(true);
    expect(total("1,000.00")).toBeUndefined();
    expect(total("1,004.00")).toBe("warning");
    expect(total("1,006.00")).toBe("error");
    const mixed = draftOf(
      page(
        [
          { name: "甲", fields: { qty: "100", price: "10.00", marketValue: "1,000.00" } },
          { name: "苹果", market: "US", currency: "USD", fields: { qty: "1", price: "200.00", marketValue: "200.00" } },
        ],
        { totalMarketValue: "2,560.00" },
      ),
    ).view();
    expect(mixed.findings.find((f) => f.checkId === "total_value_unverifiable")?.severity).toBe("warning");
    expect(mixed.rows.map((r) => r.currency)).toEqual(["HKD", "USD"]);
  });

  it("offers offline symbol candidates without network access and never confirms them", () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("network access is forbidden");
    }) as typeof fetch;
    try {
      const tencent = lookupSymbolCandidates({ name: "腾讯控股", market: "HK" });
      expect(tencent[0]).toMatchObject({ symbol: "0700.HK", market: "HK", currency: "HKD", confidence: 0.9, matchedBy: "name" });
      const pingAn = lookupSymbolCandidates({ name: "中国平安", market: "CN" });
      expect(pingAn[0]?.symbol).toBe("601318.SS");
      expect(pingAn.find((p) => p.symbol === "2318.HK")?.confidence).toBeLessThan(pingAn[0]?.confidence ?? 0);
      expect(lookupSymbolCandidates({ code: "00700" })[0]?.symbol).toBe("0700.HK");
      expect(lookupSymbolCandidates({ name: "比特币", market: "CRYPTO" })[0]?.symbol).toBe("BTC");
      expect(lookupSymbolCandidates({ name: "盈富基金" })[0]).toMatchObject({ symbol: "2800.HK", class: "etf" });
      expect(lookupSymbolCandidates({ name: "完全不存在的名字" })).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
    }
    const keys = OFFLINE_SYMBOL_TABLE.map((e) => `${e.market}:${e.symbol}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const market of ["US", "HK", "CN", "CRYPTO"]) {
      expect(OFFLINE_SYMBOL_TABLE.some((e) => e.market === market && e.class === "etf") || market === "CRYPTO").toBe(true);
    }

    const d = draftOf(page([{ name: "腾讯控股", fields: { qty: "100", price: "1.00", marketValue: "100.00" } }]));
    expect(d.view().state.rows[0]?.instrument.status).toBe("candidates");
    d.ws.suggestCandidates(d.draftId, 1, [{ ...(lookupSymbolCandidates({ code: "0005" })[0] as never), confidence: 0.99 }]);
    const ident = d.view().state.rows[0]?.instrument;
    expect(ident?.status).toBe("candidates");
    expect(ident?.candidates.some((x) => x.symbol === "0005.HK" && x.matchedBy === "ai")).toBe(true);
    expect(() => d.ws.confirmInstrument(d.draftId, 1, ident?.candidates[0] as never, "chat" as never)).toThrow(DraftActionError);
  });

  it("stores screenshot bytes content-addressed under blobs/ and refuses path traversal", () => {
    const root = tmp();
    const blobDir = path.join(root, "blobs");
    const bytes = new TextEncoder().encode("fake-png-bytes");
    const sha = sha256Hex(bytes);
    const stored = storeScreenshotBlob(blobDir, bytes);
    expect(stored).toMatchObject({ sha256: sha, relativePath: `blobs/${sha}`, created: true });
    expect(readFileSync(stored.absolutePath, "utf8")).toBe("fake-png-bytes");
    expect(statSync(stored.absolutePath).mode & 0o777).toBe(0o600);
    expect(storeScreenshotBlob(blobDir, bytes).created).toBe(false);
    expect(readScreenshotBlob(blobDir, sha)).toEqual(new Uint8Array(bytes));

    expect(() => storeScreenshotBlob(blobDir, bytes, "0".repeat(64))).toThrow(BlobStoreError);
    for (const evil of ["../../etc/passwd", `../${sha}`, `${sha}/..`, "/etc/passwd", sha.toUpperCase(), ""]) {
      expect(() => readScreenshotBlob(blobDir, evil), evil).toThrow(BlobStoreError);
    }
    expect(() => storeScreenshotBlob("relative/blobs", bytes)).toThrow(/绝对路径/);
    const real = path.join(root, "real");
    mkdirSync(real);
    const linkRoot = path.join(root, "other-root");
    mkdirSync(linkRoot);
    const link = path.join(linkRoot, "blobs");
    symlinkSync(real, link);
    expect(() => storeScreenshotBlob(link, bytes)).toThrow(/符号链接/);

    // Drafts bind the transcription to the exact image bytes.
    const ws = new ScreenshotDraftWorkspace({ blobDir });
    const draft = ws.createDraft({ accountId: 1 });
    const p = page([{ name: "腾讯控股", fields: { qty: "1", price: "1", marketValue: "1" } }]);
    expect(() => ws.addPage(draft.draftId, p, bytes)).toThrow(BlobStoreError);
    const bound = { ...p, source: { ...p.source, fileSha256: sha } };
    const added = ws.addPage(draft.draftId, bound, bytes);
    expect(added.state.pages[0]?.blobPath).toBe(`blobs/${sha}`);
  });

  it("points an open draft at another account, and nothing else about the draft changes", () => {
    const d = draftOf(page([{ name: "腾讯控股", fields: { qty: "100", price: "1.00", marketValue: "100.00" } }]));
    const before = d.ws.getState(d.draftId);
    const moved = d.ws.setAccount(d.draftId, 7);
    expect(moved.accountId).toBe(7);
    expect(moved.rows).toEqual(before?.rows);
    expect(moved.pages).toEqual(before?.pages);
    // The earlier version still names the earlier account.
    expect(d.ws.getState(d.draftId, before?.updatedAt)?.accountId).toBe(1);
    for (const bad of [0, -1, 1.5, Number.NaN, "7" as unknown as number]) {
      expect(() => d.ws.setAccount(d.draftId, bad)).toThrow(/目标账户无效/);
    }
    expect(d.ws.getState(d.draftId)?.accountId).toBe(7);
    d.ws.discard(d.draftId);
    expect(() => d.ws.setAccount(d.draftId, 8)).toThrow(DraftActionError);
    expect(() => d.ws.setAccount("draft_missing", 8)).toThrow(/找不到这份草稿/);
  });

  it("keeps a bitemporal version history and commits atomically (all-or-nothing) through the ledger repository", async () => {
    const d = draftOf(page([{ name: "腾讯控股", fields: { qty: "100", price: "1.00", marketValue: "100.00" } }]));
    const v1 = d.ws.getState(d.draftId);
    const t1 = v1?.updatedAt as Instant;
    d.ws.applyJsonPatch(
      d.draftId,
      [
        { op: "test", path: "/rows/0/lineNo", value: 1 },
        { op: "test", path: "/rows/0/nameShown", value: "腾讯控股" },
        { op: "test", path: "/rows/0/fields/qty", value: "100" },
        { op: "replace", path: "/rows/0/fields/qty", value: "200" },
      ],
      "user",
    );
    expect(d.ws.getState(d.draftId, t1)?.rows[0]?.fields.qty?.parsed).toBe("100");
    expect(d.ws.getState(d.draftId)?.rows[0]?.fields.qty?.parsed).toBe("200");
    const record = d.ws.toRecord(d.draftId);
    const stamps = (record?.versions ?? []).map((v) => v.recordedAt);
    expect([...stamps].sort()).toEqual(stamps);
    expect(new Set(stamps).size).toBe(stamps.length);

    // Atomicity: two same-name rows confirmed as different codes → the whole commit rolls back.
    const dir = tmp();
    const writer = await openLedgerWriter(path.join(dir, "ledger.sqlite"));
    try {
      const account = writer.repo.insertAccount({
        source: { kind: "manual" },
        label: "手动账户",
        createdAt: "2026-12-01T00:00:00.000Z" as Instant,
      });
      let ms = Date.parse("2026-12-17T09:00:00.000Z");
      const ws = new ScreenshotDraftWorkspace({
        now: () => {
          ms += 1000;
          return new Date(ms);
        },
      });
      const draft = ws.createDraft({ accountId: account.id });
      ws.addPage(
        draft.draftId,
        page([
          { name: "示例重名", fields: { qty: "10", price: "1.00", marketValue: "10.00" } },
          { name: "示例重名", fields: { qty: "20", price: "1.00", marketValue: "20.00" } },
        ]),
      );
      const [k1, k2] = [lookupSymbolCandidates({ code: "0700" })[0], lookupSymbolCandidates({ code: "0005" })[0]];
      if (!k1 || !k2) throw new Error("table");
      const strip = ({ confidence: _c, matchedBy: _m, ...key }: typeof k1) => key;
      ws.confirmInstrument(draft.draftId, 1, strip(k1), "user");
      ws.confirmInstrument(draft.draftId, 2, strip(k2), "user");
      ws.confirmRow(draft.draftId, 1, { acceptChecks: ["duplicate_name"] });
      ws.confirmRow(draft.draftId, 2, { acceptChecks: ["duplicate_name"] });
      const count = (table: string) => (writer.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      const before = ["instrument", "alias", "alias_binding", "capture", "position_line"].map(count);
      expect(() =>
        commitScreenshotDraft(ws, draft.draftId, { db: writer.db, asOf: "2026-12-17T08:30:00.000Z" as Instant }),
      ).toThrow(CommitBlockedError);
      expect(["instrument", "alias", "alias_binding", "capture", "position_line"].map(count)).toEqual(before);
      expect(ws.getState(draft.draftId)?.status).toBe("editing");
      expect(writer.db.isTransaction).toBe(false);
    } finally {
      writer.close();
    }
  });
});
