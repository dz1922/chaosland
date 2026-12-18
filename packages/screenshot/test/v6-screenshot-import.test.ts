import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { createReadOnlyMcpTools, type DraftLineItem } from "@chaosland/ai";
import { type Currency, compareDecimal, type Decimal, type Instant, mulDecimal } from "@chaosland/kernel";
import { type LedgerRepository, openLedgerReader, openLedgerWriter } from "@chaosland/ledger";
import { afterEach, describe, expect, it } from "vitest";
import {
  type B2PageTranscription,
  buildChatCorrection,
  type CheckId,
  CommitBlockedError,
  commitScreenshotDraft,
  DraftActionError,
  type DraftView,
  type Finding,
  POSITION_FIELDS,
  parseScreenNumber,
  readScreenshotBlob,
  resolveRowReference,
  rowFindings,
  runPriceCrossChecks,
  ScreenshotDraftWorkspace,
  SUMMARY_FIELDS,
  sha256Hex,
  storeScreenshotBlob,
} from "../src/index.js";
import {
  atlasCharsOf,
  B2_PIXEL_THRESHOLDS,
  buildHkScreen,
  type CellFate,
  DEGRADATIONS,
  type Degradation,
  decodePng,
  degradePixels,
  display,
  encodePng,
  PNG_PAGE_WIDTH,
  prng,
  renderScreenPage,
  SIM_EXTRACTED_AT,
  type SimulatedPage,
  simulateB2,
  type TruthScreen,
  transcribePngB2,
} from "./synthetic-screens.js";

const inst = (s: string) => s as Instant;
const tempDirs: string[] = [];
const closers: Array<() => void> = [];

afterEach(() => {
  while (closers.length > 0) closers.pop()?.();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeClock(startIso = "2026-12-17T08:31:00.000Z") {
  let ms = Date.parse(startIso);
  return {
    now: () => new Date(ms),
    advance: (sec = 1) => {
      ms += sec * 1000;
      return new Date(ms).toISOString() as Instant;
    },
    iso: () => new Date(ms).toISOString() as Instant,
  };
}

function buildDraft(screen: TruthScreen, level: Degradation, accountId = 1) {
  const clock = makeClock();
  const ws = new ScreenshotDraftWorkspace({ now: clock.now });
  const sims = simulateB2(screen, level);
  const draft = ws.createDraft({ accountId });
  for (const sim of sims) {
    clock.advance();
    ws.addPage(draft.draftId, sim.transcription);
  }
  return { ws, draftId: draft.draftId, sims, clock };
}

/** Fate of each transcribed cell, judged against the fictional truth only AFTER transcription. */
function fatesOf(pageNo: number, t: B2PageTranscription, truthRowOf: readonly number[], screen: TruthScreen) {
  const fates = new Map<string, CellFate>();
  const judge = (raw: string | null, legible: boolean, truth: string): CellFate =>
    !legible ? "illegible" : raw === truth ? "exact" : "lookalike";
  t.positions.forEach((pos, rowIndex) => {
    const truth = screen.rows[truthRowOf[rowIndex] ?? -1];
    if (!truth) throw new Error("transcriber found a row the screen never showed");
    fates.set(`${pageNo}:${rowIndex}:name`, judge(pos.nameShown, pos.nameLegible, truth.name));
    for (const field of POSITION_FIELDS) {
      const cell = pos.fields[field];
      fates.set(`${pageNo}:${rowIndex}:${field}`, judge(cell?.raw ?? null, cell?.legible === true, truth.cells[field]));
    }
  });
  for (const field of SUMMARY_FIELDS) {
    const cell = t.summary[field];
    const truth = screen.summary[field];
    if (cell && truth !== undefined && pageNo - 1 === screen.summaryOnPage) {
      fates.set(`${pageNo}:summary:${field}`, judge(cell.raw, cell.legible, truth));
    }
  }
  return fates;
}

/**
 * Real-pixel V6 pipeline: render the fictional screen → PNG bytes → pixel degradation → PNG bytes →
 * BlobStore (SHA-256 named, read back and re-verified) → deterministic B2 image transcription from
 * the stored bytes → draft (parse / validate / merge), with the image bound to its transcription.
 */
function buildPngDraft(screen: TruthScreen, level: Degradation, blobDir: string) {
  const clock = makeClock();
  const ws = new ScreenshotDraftWorkspace({ now: clock.now, blobDir });
  const draft = ws.createDraft({ accountId: 1 });
  const sims: SimulatedPage[] = [];
  const shas: string[] = [];
  const widths: number[] = [];
  const rowsFound: number[] = [];
  screen.pages.forEach((rowIdxs, p) => {
    const pixels = degradePixels(renderScreenPage(screen, p), level, p, screen.pages.length);
    const png = encodePng(pixels);
    const stored = storeScreenshotBlob(blobDir, png);
    const bytes = readScreenshotBlob(blobDir, stored.sha256);
    expect(sha256Hex(bytes)).toBe(stored.sha256);
    const { transcription, rowsFound: found } = transcribePngB2(bytes, stored.sha256, atlasCharsOf(screen));
    clock.advance();
    ws.addPage(draft.draftId, transcription, bytes);
    const truthRowOf = rowIdxs.slice(0, transcription.positions.length);
    sims.push({ transcription, truthRowOf, fates: fatesOf(p + 1, transcription, truthRowOf, screen) });
    shas.push(stored.sha256);
    widths.push(decodePng(bytes).width);
    rowsFound.push(found);
  });
  return { ws, draftId: draft.draftId, sims, shas, widths, rowsFound };
}

function nonInfo(findings: readonly Finding[]): Finding[] {
  return findings.filter((f) => f.severity !== "info");
}

type Score = { silent: number; misreads: number; degradedCells: number; flaggedDegraded: number; exactCells: number };

/**
 * A silent misread is a parsed value that differs from the truth while neither its row nor the
 * draft carries any error/warning — exactly what V6 must keep at zero.
 */
function scoreDraft(view: DraftView, sims: readonly SimulatedPage[], screen: TruthScreen): Score {
  const score: Score = { silent: 0, misreads: 0, degradedCells: 0, flaggedDegraded: 0, exactCells: 0 };
  const draftAlarms = view.findings.filter((f) => f.scope.kind !== "row" && f.severity === "error");
  for (const row of view.state.rows) {
    const src = row.sources[0];
    if (!src) throw new Error("row without source");
    const sim = sims[src.pageNo - 1];
    const truth = screen.rows[sim?.truthRowOf[src.rowIndex] ?? -1];
    if (!sim || !truth) throw new Error("cannot map draft row to truth");
    const alarms = nonInfo(rowFindings(view.findings, row.lineNo));
    for (const field of POSITION_FIELDS) {
      const cell = row.fields[field];
      const truthParsed = parseScreenNumber(truth.cells[field]);
      if (truthParsed.kind !== "value") throw new Error("fixture must parse");
      const fate = sim.fates.get(`${src.pageNo}:${src.rowIndex}:${field}`);
      if (cell?.parsed != null && compareDecimal(cell.parsed, truthParsed.value) !== 0) {
        score.misreads += 1;
        if (alarms.length === 0 && draftAlarms.length === 0) score.silent += 1;
      }
      if (fate === "exact") {
        score.exactCells += 1;
        continue;
      }
      score.degradedCells += 1;
      const flagged =
        cell?.parsed === null &&
        alarms.some(
          (f) =>
            f.scope.kind === "row" &&
            f.scope.field === field &&
            f.severity === "error" &&
            (f.checkId === "cell_illegible" || f.checkId === "cell_unparseable"),
        ) &&
        view.rowStatus.get(row.lineNo) !== "confirmed";
      if (flagged) score.flaggedDegraded += 1;
    }
    if (sim.fates.get(`${src.pageNo}:${src.rowIndex}:name`) === "illegible") {
      score.degradedCells += 1;
      if (alarms.some((f) => f.checkId === "name_illegible" && f.severity === "error")) score.flaggedDegraded += 1;
    }
  }
  // Summary cells (page 1 only).
  const page = view.state.pages[screen.summaryOnPage];
  const sim = sims[screen.summaryOnPage];
  if (page && sim && !page.unreadable) {
    for (const field of SUMMARY_FIELDS) {
      const truthRaw = screen.summary[field];
      if (truthRaw === undefined) continue;
      const cell = page.summary[field];
      const truthParsed = parseScreenNumber(truthRaw);
      if (truthParsed.kind !== "value") throw new Error("fixture must parse");
      const fate = sim.fates.get(`${page.pageNo}:summary:${field}`);
      if (cell?.parsed != null && compareDecimal(cell.parsed, truthParsed.value) !== 0) {
        score.misreads += 1;
        if (nonInfo(view.findings).length === 0) score.silent += 1;
      }
      if (fate === "exact") {
        score.exactCells += 1;
        continue;
      }
      score.degradedCells += 1;
      const flagged =
        cell?.parsed === null &&
        view.findings.some(
          (f) =>
            f.scope.kind === "summary" &&
            f.scope.field === field &&
            f.severity === "error" &&
            (f.checkId === "cell_illegible" || f.checkId === "cell_unparseable"),
        );
      if (flagged) score.flaggedDegraded += 1;
    }
  }
  return score;
}

function confirmAllInstruments(ws: ScreenshotDraftWorkspace, draftId: string) {
  const state = ws.getState(draftId);
  if (!state) throw new Error("no draft");
  for (const row of state.rows) {
    const top = row.instrument.candidates[0];
    if (!top) throw new Error(`no candidate for ${row.nameShown}`);
    const { confidence: _c, matchedBy: _m, priceCheck: _p, ...key } = top;
    ws.confirmInstrument(draftId, row.lineNo, key, "user");
  }
}

function confirmAllRows(ws: ScreenshotDraftWorkspace, draftId: string) {
  const view = ws.view(draftId);
  for (const row of view.state.rows) {
    const accept = nonInfo(rowFindings(view.findings, row.lineNo))
      .filter((f) => f.waivable)
      .map((f) => f.checkId);
    ws.confirmRow(draftId, row.lineNo, { acceptChecks: accept });
  }
}

async function createLedger() {
  const dir = mkdtempSync(path.join(tmpdir(), "chaosland-v6-"));
  tempDirs.push(dir);
  const dbPath = path.join(dir, "ledger.sqlite");
  const writer = await openLedgerWriter(dbPath);
  closers.push(() => writer.close());
  return { dir, dbPath, writer };
}

function seedHkPrices(repo: LedgerRepository) {
  const t = inst("2026-12-17T08:00:00.000Z");
  const tencent = repo.insertInstrument(
    { class: "equity", symbol: "0700.HK", venue: "XHKG", market: "HK", currency: "HKD" as Currency, name: "腾讯控股" },
    t,
  );
  repo.insertPricePoint({
    instrumentId: tencent.id,
    asOf: t,
    connectorId: 1,
    recordedAt: t,
    price: { amount: "385.2" as Decimal, currency: "HKD" as Currency },
  });
  // A same-day price far from mv ÷ qty: the cross-check must warn (wrong code or stale screen).
  const meituan = repo.insertInstrument(
    { class: "equity", symbol: "3690.HK", venue: "XHKG", market: "HK", currency: "HKD" as Currency, name: "美团-W" },
    t,
  );
  repo.insertPricePoint({
    instrumentId: meituan.id,
    asOf: t,
    connectorId: 1,
    recordedAt: t,
    price: { amount: "52" as Decimal, currency: "HKD" as Currency },
  });
}

function tableSnapshot(db: DatabaseSync, sql: string, ...params: Array<string | number>): string {
  return JSON.stringify(db.prepare(sql).all(...params));
}

/**
 * V6 automatic acceptance scope (stated honestly): real synthetic PNG degradation + deterministic B2
 * transcription / parse / validate / mutation / merge / patch / commit, all offline. Real-image
 * transcription by the external multimodal model (Claude Vision) is NOT covered here; it is run by
 * hand / nightly once the desktop vision call is wired in.
 */
describe("[V6] screenshot import: B2 transcription, deterministic checks, §8-P multi-page drafts & guarded patches", () => {
  // Symbol-level simulation (no pixels): models the over-confident look-alike letters spike 2b saw in
  // real models. The real-pixel PNG eval below covers actual image bytes.
  it("synthetic degradation eval (clear, blur, compress, crop, 40%/28% small fonts, unreadable) has zero silent misreads and flags every illegible cell as pending", () => {
    const screen = buildHkScreen();
    const report: Record<string, Score & { needsReupload: boolean; errors: number }> = {};

    for (const level of DEGRADATIONS) {
      const { ws, draftId, sims } = buildDraft(screen, level);
      const view = ws.view(draftId);
      const score = scoreDraft(view, sims, screen);
      report[level] = {
        ...score,
        needsReupload: view.needsReupload,
        errors: view.findings.filter((f) => f.severity === "error").length,
      };

      // V6 metric: silent misreads strictly zero, and every degraded cell is pending with an error.
      expect(score.silent, `${level}: silent misreads`).toBe(0);
      expect(score.flaggedDegraded, `${level}: every unreadable cell flagged`).toBe(score.degradedCells);

      // Rows with any illegible / unparseable cell can never be confirmed.
      for (const row of view.state.rows) {
        const hard = rowFindings(view.findings, row.lineNo).filter((f) => !f.waivable && f.severity === "error");
        if (hard.length > 0) {
          expect(view.rowStatus.get(row.lineNo)).not.toBe("confirmed");
          expect(() => ws.confirmRow(draftId, row.lineNo, { acceptChecks: [] })).toThrow(DraftActionError);
        }
      }
      // Nothing can be committed while anything is unreadable.
      if (level !== "clear" && level !== "crop") expect(view.commitBlockers.length).toBeGreaterThan(0);
    }

    // Clear screenshots: every value exact, zero errors and zero warnings (no false positives).
    const clear = buildDraft(screen, "clear");
    const clearView = clear.ws.view(clear.draftId);
    expect(report.clear?.misreads).toBe(0);
    expect(nonInfo(clearView.findings)).toEqual([]);
    expect(clearView.state.rows).toHaveLength(screen.rows.length);
    expect(clearView.findings.some((f) => f.checkId === "weight_sum" && f.severity === "info")).toBe(true);

    // Crop: the missing last row is caught by Σ market value vs the total shown on page 1.
    const crop = buildDraft(screen, "crop");
    const cropView = crop.ws.view(crop.draftId);
    expect(report.crop?.misreads).toBe(0);
    const cropSum = cropView.findings.find((f) => f.checkId === "total_value_sum");
    expect(cropSum?.severity).toBe("error");
    expect(cropSum?.scope).toEqual({ kind: "summary", pageNo: 1, field: "totalMarketValue" });
    expect(cropSum?.message).toContain("请补充下一屏截图");

    // Degraded levels really degrade (the eval is not vacuous).
    for (const level of ["blur", "compress", "small40", "small28"] as const) {
      expect(report[level]?.degradedCells ?? 0, level).toBeGreaterThan(0);
    }
    expect(report.small28?.degradedCells ?? 0).toBeGreaterThan(report.small40?.degradedCells ?? 0);
    // Compression's look-alike letters are claimed legible by the model but rejected by the parser.
    const compress = buildDraft(screen, "compress");
    const compressView = compress.ws.view(compress.draftId);
    const unparseable = compressView.findings.filter((f) => f.checkId === "cell_unparseable");
    expect(unparseable.length).toBeGreaterThan(0);
    // 40% small font: ETF names (small print) come back illegible, never as a plausible name.
    const small = buildDraft(screen, "small40");
    const smallView = small.ws.view(small.draftId);
    for (const row of smallView.state.rows) {
      if (!row.nameLegible) {
        expect(row.nameShown ?? "").toContain("?");
        expect(row.instrument.candidates).toEqual([]);
      }
    }
    expect(smallView.findings.some((f) => f.checkId === "name_illegible")).toBe(true);

    // Whole image unreadable: explicit re-upload request, no rows invented.
    const unreadable = buildDraft(screen, "unreadable");
    const unreadableView = unreadable.ws.view(unreadable.draftId);
    expect(unreadableView.needsReupload).toBe(true);
    expect(unreadableView.state.rows).toEqual([]);
    const reupload = unreadableView.findings.filter((f) => f.checkId === "page_unreadable");
    expect(reupload).toHaveLength(2);
    expect(reupload[0]?.message).toContain("请重新上传");
    expect(reupload.every((f) => !f.waivable)).toBe(true);
    expect(() => unreadable.ws.acceptDraftChecks(unreadable.draftId, ["page_unreadable"])).toThrow(DraftActionError);
  });

  it("real PNG degradation eval: PNG bytes → BlobStore → B2 image transcription → parse/validate/merge keeps silent misreads at 0, flags every blurred/small cell pending, catches the cropped row and asks to re-upload an unreadable image", async () => {
    // Scope (honest): real synthetic PNG bytes and real pixel degradations through the deterministic
    // B2 transcriber and the whole parse / validate / merge / patch / commit chain. The external
    // multimodal model (Claude Vision) is evaluated on real images by hand / nightly, not here.
    const screen = buildHkScreen();
    const root = mkdtempSync(path.join(tmpdir(), "chaosland-v6-png-"));
    tempDirs.push(root);
    const blobDir = path.join(root, "blobs");
    const report: Record<string, Score & { confidentMisreads: number; needsReupload: boolean }> = {};
    const runs = new Map<Degradation, ReturnType<typeof buildPngDraft>>();
    const run = (level: Degradation) => {
      const r = runs.get(level);
      if (!r) throw new Error(`no run for ${level}`);
      return r;
    };

    for (const level of DEGRADATIONS) {
      const built = buildPngDraft(screen, level, blobDir);
      runs.set(level, built);
      const view = built.ws.view(built.draftId);
      const score = scoreDraft(view, built.sims, screen);
      let confidentMisreads = 0;
      for (const sim of built.sims) for (const fate of sim.fates.values()) if (fate === "lookalike") confidentMisreads += 1;
      report[level] = { ...score, confidentMisreads, needsReupload: view.needsReupload };

      // Real PNG files, stored content-addressed and bound to their transcription.
      built.shas.forEach((sha, i) => {
        expect(view.state.pages[i]?.source.fileSha256).toBe(sha);
        expect(view.state.pages[i]?.blobPath).toBe(`blobs/${sha}`);
      });
      const expectedWidth =
        level === "small40" ? PNG_PAGE_WIDTH * 0.4 : level === "small28" ? PNG_PAGE_WIDTH * 0.28 : PNG_PAGE_WIDTH;
      expect(built.widths.every((w) => w === expectedWidth)).toBe(true);
      // B2 contract on what the transcriber emitted: any uncertain glyph means legible: false.
      for (const sim of built.sims) {
        for (const pos of sim.transcription.positions) {
          if ((pos.nameShown ?? "").includes("?")) expect(pos.nameLegible).toBe(false);
          for (const cell of Object.values(pos.fields)) {
            if (cell && typeof cell === "object" && "raw" in cell && (cell.raw ?? "").includes("?"))
              expect(cell.legible).toBe(false);
          }
        }
      }

      // V6: zero silent misreads; the transcriber never even confidently misreads; every degraded
      // cell is pending with a non-waivable error.
      expect(score.silent, `${level}: silent misreads`).toBe(0);
      expect(score.misreads, `${level}: misreads`).toBe(0);
      expect(confidentMisreads, `${level}: confident misreads`).toBe(0);
      expect(score.flaggedDegraded, `${level}: every unreadable cell flagged`).toBe(score.degradedCells);
      for (const row of view.state.rows) {
        const hard = rowFindings(view.findings, row.lineNo).filter((f) => !f.waivable && f.severity === "error");
        if (hard.length > 0) {
          expect(view.rowStatus.get(row.lineNo)).not.toBe("confirmed");
          expect(() => built.ws.confirmRow(built.draftId, row.lineNo, { acceptChecks: [] })).toThrow(DraftActionError);
        }
      }
      if (level !== "clear" && level !== "crop") expect(view.commitBlockers.length, level).toBeGreaterThan(0);
    }

    // Clear PNG: every glyph read exactly; zero errors and warnings; one cross-page merge.
    const clear = run("clear");
    const clearView = clear.ws.view(clear.draftId);
    expect(report.clear?.degradedCells).toBe(0);
    expect(nonInfo(clearView.findings)).toEqual([]);
    expect(clearView.state.rows).toHaveLength(screen.rows.length);
    expect(clearView.findings.filter((f) => f.checkId === "cross_page_duplicate_merged")).toHaveLength(1);

    // The degradations really degrade, and smaller is worse.
    for (const level of ["blur", "compress", "small40", "small28"] as const) {
      expect(report[level]?.degradedCells ?? 0, level).toBeGreaterThan(0);
    }
    expect(report.small28?.degradedCells ?? 0).toBeGreaterThan(report.small40?.degradedCells ?? 0);
    // 40%: the app's small print (percent columns) goes first.
    const small = run("small40");
    const smallFlags = small.ws
      .view(small.draftId)
      .findings.filter((f) => f.checkId === "cell_illegible" && f.scope.kind === "row");
    expect(smallFlags.some((f) => f.scope.kind === "row" && (f.scope.field === "pnlPct" || f.scope.field === "weight"))).toBe(
      true,
    );

    // Crop: the last row's pixels are gone; Σ market value vs page 1's total blocks it.
    const crop = run("crop");
    expect(crop.rowsFound).toEqual([5, 3]);
    const cropSum = crop.ws.view(crop.draftId).findings.find((f) => f.checkId === "total_value_sum");
    expect(cropSum?.severity).toBe("error");
    expect(cropSum?.scope).toEqual({ kind: "summary", pageNo: 1, field: "totalMarketValue" });
    expect(cropSum?.message).toContain("请补充下一屏截图");

    // Heavy blur over the whole image: washed out below the evaluator's ink threshold → re-upload.
    const unreadable = run("unreadable");
    const unreadableView = unreadable.ws.view(unreadable.draftId);
    expect(B2_PIXEL_THRESHOLDS.pageMinPeakInk).toBeGreaterThan(0);
    expect(unreadable.sims.every((s) => s.transcription.pageUnreadable === true)).toBe(true);
    expect(unreadableView.needsReupload).toBe(true);
    expect(unreadableView.state.rows).toEqual([]);
    const reupload = unreadableView.findings.filter((f) => f.checkId === "page_unreadable");
    expect(reupload).toHaveLength(2);
    expect(reupload.every((f) => f.message.includes("请重新上传") && !f.waivable)).toBe(true);

    // End-to-end completion on real degraded PNG (`small40`): lineNo-anchored patches fix every
    // unreadable cell, user confirms instruments & rows, and commit writes every holding to SQLite.
    const byName = new Map(screen.rows.map((r) => [r.name, r] as const));
    const { writer } = await createLedger();
    const account = writer.repo.insertAccount({
      source: { kind: "manual" },
      label: "港股真实PNG测试",
      createdAt: inst("2026-12-01T00:00:00.000Z"),
    });
    const readyDraft = small.ws.createDraft({ accountId: account.id });
    for (const s of small.sims) {
      small.ws.addPage(readyDraft.draftId, s.transcription);
    }
    const readyView = small.ws.view(readyDraft.draftId);
    const patchedCells = new Set<string>();
    for (const f of readyView.findings) {
      if (f.checkId !== "cell_illegible" || f.scope.kind !== "row") continue;
      const field = f.scope.field;
      if (!field || field === "name" || field === "currency" || field === "otherCols") continue;
      const key = `${f.scope.lineNo}:${field}`;
      if (patchedCells.has(key)) continue;
      patchedCells.add(key);
      const rowIndex = readyView.state.rows.findIndex((r) => r.lineNo === f.scope.lineNo);
      const row = readyView.state.rows[rowIndex];
      const truth = row?.nameShown ? byName.get(row.nameShown) : undefined;
      if (!row || !truth) throw new Error(`missing ground truth for lineNo ${f.scope.lineNo}`);
      const curVal = row.fields[field]?.parsed ?? null;
      const res = small.ws.applyJsonPatch(
        readyDraft.draftId,
        [
          { op: "test", path: `/rows/${rowIndex}/lineNo`, value: row.lineNo },
          { op: "test", path: `/rows/${rowIndex}/nameShown`, value: row.nameShown },
          { op: "test", path: `/rows/${rowIndex}/fields/${field}`, value: curVal },
          { op: "replace", path: `/rows/${rowIndex}/fields/${field}`, value: truth.cells[field] },
        ],
        "user",
      );
      expect(res.ok).toBe(true);
    }
    confirmAllInstruments(small.ws, readyDraft.draftId);
    confirmAllRows(small.ws, readyDraft.draftId);
    const afterPatch = small.ws.view(readyDraft.draftId);
    const draftChecks = afterPatch.findings
      .filter((item) => item.scope.kind !== "row" && item.waivable && item.severity !== "info")
      .map((item) => item.checkId);
    if (draftChecks.length > 0) small.ws.acceptDraftChecks(readyDraft.draftId, draftChecks);
    const committed = commitScreenshotDraft(small.ws, readyDraft.draftId, {
      db: writer.db,
      asOf: inst(SIM_EXTRACTED_AT),
    });
    expect(committed.draftSynced).toBe(true);
    expect(committed.lineCount).toBe(screen.rows.length);
    const captures = writer.db.prepare("SELECT * FROM capture WHERE account_id = ?").all(account.id) as Array<
      Record<string, unknown>
    >;
    expect(captures).toHaveLength(1);
    expect(captures[0]).toMatchObject({ origin_kind: "import", draft_id: readyDraft.draftId, line_count: screen.rows.length });
  }, 60_000);

  it("mutation test: deterministic checks catch single-figure tampering across every row and field", () => {
    const screen = buildHkScreen();
    const base = simulateB2(screen, "clear");

    const run = (pages: B2PageTranscription[]) => {
      const clock = makeClock();
      const ws = new ScreenshotDraftWorkspace({ now: clock.now });
      const d = ws.createDraft({ accountId: 1 });
      for (const p of pages) {
        clock.advance();
        ws.addPage(d.draftId, p);
      }
      return nonInfo(ws.view(d.draftId).findings);
    };
    expect(run(base.map((s) => s.transcription))).toEqual([]);

    const mutateLeading = (raw: string): string => {
      const i = raw.search(/\d/);
      const d = Number(raw[i]);
      return `${raw.slice(0, i)}${d === 9 ? 8 : d + 1}${raw.slice(i + 1)}`;
    };
    const rnd = prng(42);
    const mutateInterior = (raw: string): string => {
      const digits = [...raw].map((c, i) => (/\d/.test(c) ? i : -1)).filter((i) => i >= 0);
      const i = digits[Math.floor(rnd() * digits.length)] as number;
      let next = (Number(raw[i]) + 3) % 10;
      if (i === digits[0] && next === 0 && digits.length > 1) next = 1;
      return `${raw.slice(0, i)}${next}${raw.slice(i + 1)}`;
    };

    type Tally = { total: number; caught: number };
    const perField = new Map<string, { leading: Tally; interior: Tally }>();
    const tally = (key: string, mode: "leading" | "interior", caught: boolean) => {
      const t = perField.get(key) ?? { leading: { total: 0, caught: 0 }, interior: { total: 0, caught: 0 } };
      t[mode].total += 1;
      if (caught) t[mode].caught += 1;
      perField.set(key, t);
    };

    for (const mode of ["leading", "interior"] as const) {
      const mutate = mode === "leading" ? mutateLeading : mutateInterior;
      base.forEach((sim, p) => {
        sim.transcription.positions.forEach((_pos, r) => {
          for (const field of POSITION_FIELDS) {
            const pages = base.map((s) => structuredClone(s.transcription));
            const cell = pages[p]?.positions[r]?.fields[field];
            if (!cell?.raw) continue;
            (cell as { raw: string }).raw = mutate(cell.raw);
            tally(field, mode, run(pages).length > 0);
          }
        });
        for (const field of SUMMARY_FIELDS) {
          const pages = base.map((s) => structuredClone(s.transcription));
          const cell = pages[p]?.summary[field];
          if (!cell?.raw) continue;
          (cell as { raw: string }).raw = mutate(cell.raw);
          tally(`summary.${field}`, mode, run(pages).length > 0);
        }
      });
    }

    const rate = (keys: readonly string[], mode: "leading" | "interior") => {
      let total = 0;
      let caught = 0;
      for (const k of keys) {
        const t = perField.get(k)?.[mode];
        total += t?.total ?? 0;
        caught += t?.caught ?? 0;
      }
      return { total, caught, rate: total === 0 ? 0 : caught / total };
    };

    // Every cross-checked position figure is caught when its leading digit changes.
    for (const field of ["qty", "price", "marketValue", "cost", "pnl", "pnlPct", "weight"]) {
      const r = rate([field], "leading");
      expect(r.total, field).toBeGreaterThan(0);
      expect(r.caught, `${field} leading-digit mutations caught`).toBe(r.total);
    }
    for (const field of ["summary.totalMarketValue", "summary.totalAssets", "summary.cash", "summary.unrealizedPnl"]) {
      const r = rate([field], "leading");
      expect(r.caught, field).toBe(r.total);
    }
    // Like spike 2b: today's P&L and buying power have no other figure on screen to check against.
    expect(rate(["summary.todayPnl", "summary.buyingPower"], "leading").caught).toBe(0);

    const allPosition = rate(POSITION_FIELDS, "leading");
    expect(allPosition.rate).toBeGreaterThanOrEqual(0.9);
    const allKeys = [...perField.keys()];
    const overallLeading = rate(allKeys, "leading");
    const overallInterior = rate(allKeys, "interior");
    expect(overallLeading.total).toBeGreaterThanOrEqual(70);
    expect(overallLeading.rate).toBeGreaterThanOrEqual(0.85);
    // Interior digits include sub-tolerance changes (e.g. the last cent); spike 2b caught 289/318 ≈ 91%.
    expect(overallInterior.rate).toBeGreaterThanOrEqual(0.85);
  });

  it("§8-P multi-page draft merges cross-page duplicates, checks totals from any page and commits one import capture", async () => {
    const screen = buildHkScreen();
    const { writer, dbPath } = await createLedger();
    const { repo, db } = writer;
    const account = repo.insertAccount({
      source: { kind: "manual" },
      label: "示例证券港币账户",
      createdAt: inst("2026-12-01T00:00:00.000Z"),
    });
    seedHkPrices(repo);

    const { ws, draftId, clock } = buildDraft(screen, "clear", account.id);
    const view = ws.view(draftId);

    // Two pages, 9 transcribed rows, one cross-page duplicate (小米集团-W, same qty) merged with a notice.
    expect(view.state.pages).toHaveLength(2);
    expect(view.state.rows).toHaveLength(8);
    const xiaomi = view.state.rows.find((r) => r.nameShown === "小米集团-W");
    expect(xiaomi?.sources).toEqual([
      { pageNo: 1, rowIndex: 4 },
      { pageNo: 2, rowIndex: 0 },
    ]);
    const merged = view.findings.filter((f) => f.checkId === "cross_page_duplicate_merged");
    expect(merged).toHaveLength(1);
    expect(merged[0]?.message).toContain("第 2 张截图第 1 行");
    expect(merged[0]?.message).toContain("第 1 张截图第 5 行");
    expect(merged[0]?.message).toContain("已自动合并");
    // Page 2 rows are checked against the total shown on page 1: Σ of all 8 rows matches exactly.
    expect(view.findings.some((f) => f.checkId === "total_value_sum")).toBe(false);

    // Removing page 2 makes page 1's total disagree with the remaining rows (> 0.5% → error).
    const withoutPage2 = ws.removePage(draftId, 2);
    const v2 = ws.view(withoutPage2.draftId);
    expect(v2.findings.find((f) => f.checkId === "total_value_sum")?.severity).toBe("error");
    // "还有下一屏": add page 2 back → merged again and the total matches.
    clock.advance();
    const sims = simulateB2(screen, "clear");
    ws.addPage(draftId, sims[1]?.transcription as B2PageTranscription);
    expect(ws.view(draftId).findings.some((f) => f.checkId === "total_value_sum")).toBe(false);
    // The same image cannot be added twice; a different account's screenshot is refused.
    expect(() => ws.addPage(draftId, sims[1]?.transcription as B2PageTranscription)).toThrow(/已经加过/);
    const otherAccount = structuredClone(sims[1]?.transcription as B2PageTranscription);
    (otherAccount.source as { fileSha256: string }).fileSha256 = "f".repeat(64);
    (otherAccount.account as { accountShown: string }).accountShown = "****0001";
    expect(() => ws.addPage(draftId, otherAccount)).toThrow(/不是同一个账户/);

    // Commit is blocked until every row and every code is confirmed by the user.
    expect(() => commitScreenshotDraft(ws, draftId, { db, asOf: inst(SIM_EXTRACTED_AT) })).toThrow(CommitBlockedError);

    // Offline candidates + same-day ledger price cross-check: advice only, never a confirmation.
    const reader = openLedgerReader(dbPath);
    closers.push(() => reader.close());
    clock.advance();
    runPriceCrossChecks(ws, draftId, reader, { asOf: inst(SIM_EXTRACTED_AT), knownAt: clock.iso() });
    const checked = ws.view(draftId);
    const tencent = checked.state.rows.find((r) => r.nameShown === "腾讯控股");
    expect(tencent?.instrument.status).toBe("candidates");
    expect(tencent?.instrument.candidates[0]?.symbol).toBe("0700.HK");
    expect(tencent?.instrument.candidates[0]?.priceCheck?.status).toBe("consistent");
    const meituan = checked.state.rows.find((r) => r.nameShown === "美团-W");
    expect(meituan?.instrument.candidates[0]?.priceCheck?.status).toBe("inconsistent");
    expect(checked.findings.some((f) => f.checkId === "instrument_price_mismatch" && f.scope.kind === "row")).toBe(true);
    expect(checked.state.rows.every((r) => r.instrument.status !== "confirmed")).toBe(true);

    clock.advance();
    confirmAllInstruments(ws, draftId);
    // A row with an open warning needs the warning explicitly accepted.
    const meituanLine = meituan?.lineNo ?? -1;
    expect(() => ws.confirmRow(draftId, meituanLine)).toThrow(/确认前请先看过/);
    confirmAllRows(ws, draftId);

    clock.advance();
    const result = commitScreenshotDraft(ws, draftId, { db, asOf: inst(SIM_EXTRACTED_AT), recordedAt: clock.iso() });
    expect(result.lineCount).toBe(8);
    const captures = db.prepare("SELECT * FROM capture WHERE account_id = ?").all(account.id) as Array<Record<string, unknown>>;
    expect(captures).toHaveLength(1);
    expect(captures[0]).toMatchObject({ origin_kind: "import", draft_id: draftId, status: "ok", line_count: 8, slot: null });
    const shownTotal = parseScreenNumber(screen.summary.totalMarketValue ?? "");
    expect(captures[0]).toMatchObject({
      reported_total_amount: shownTotal.kind === "value" ? shownTotal.value : null,
      reported_total_ccy: "HKD",
      source_as_of: SIM_EXTRACTED_AT,
    });
    const lines = db.prepare("SELECT * FROM position_line WHERE capture_id = ? ORDER BY line_no").all(result.captureId) as Array<
      Record<string, unknown>
    >;
    expect(lines.map((l) => l.qty)).toEqual(["300", "1200", "500", "4000", "2000", "6000", "800", "100"]);
    expect(lines[0]).toMatchObject({
      rep_price_amount: "385.2",
      rep_value_amount: "115560",
      cost_amount: "352.8",
      rep_value_ccy: "HKD",
    });
    const aliases = db.prepare("SELECT * FROM alias WHERE scope_kind = 'account' AND scope_ref = ?").all(String(account.id));
    expect(aliases).toHaveLength(8);
    const bindings = db
      .prepare(
        "SELECT b.by_kind, i.symbol FROM alias_binding b JOIN alias a ON a.id = b.alias_id JOIN instrument i ON i.id = b.instrument_id WHERE a.scope_ref = ?",
      )
      .all(String(account.id)) as Array<{ by_kind: string; symbol: string }>;
    expect(bindings).toHaveLength(8);
    expect(bindings.every((b) => b.by_kind === "user")).toBe(true);
    expect(new Set(bindings.map((b) => b.symbol)).has("0700.HK")).toBe(true);
    const waivers = db.prepare("SELECT line_no, check_id FROM capture_waiver WHERE capture_id = ?").all(result.captureId);
    expect(waivers).toEqual([{ line_no: 3, check_id: "instrument_price_mismatch" }]);

    // Committed drafts are frozen.
    expect(ws.getState(draftId)?.status).toBe("confirmed");
    expect(ws.applyJsonPatch(draftId, [{ op: "test", path: "/rows/0/nameShown", value: "腾讯控股" }], "user").ok).toBe(false);
    expect(() => commitScreenshotDraft(ws, draftId, { db, asOf: inst(SIM_EXTRACTED_AT) })).toThrow(CommitBlockedError);
  });

  it("guarded chat patches reject row-order drift and ambiguous targets, reset rows to pending, re-run checks and interoperate with packages/ai MCP draft tools", async () => {
    const screen = buildHkScreen();
    const { dbPath, writer } = await createLedger();
    writer.close();
    closers.pop();
    const reader = openLedgerReader(dbPath);
    closers.push(() => reader.close());

    const { ws, draftId, clock } = buildDraft(screen, "clear");
    confirmAllInstruments(ws, draftId);
    confirmAllRows(ws, draftId);
    const before = ws.getState(draftId);
    if (!before) throw new Error("no draft");

    // Ambiguous description ("那个 ETF") → a follow-up question, never a patch.
    const etf = buildChatCorrection(before, { target: "那个ETF", field: "qty", newValue: "5000" });
    expect(etf.kind).toBe("question");
    expect(etf.kind === "question" && etf.message).toContain("盈富基金");
    expect(etf.kind === "question" && etf.message).toContain("南方恒生科技");
    expect(resolveRowReference(before, "-W").kind).toBe("ambiguous");
    expect(resolveRowReference(before, "不存在的股票").kind).toBe("none");

    // "美团其实是 600 股" → test(name) + test(old value) + replace.
    const fix = buildChatCorrection(before, { target: "美团", field: "qty", newValue: "600" });
    if (fix.kind !== "patch") throw new Error("expected a patch");
    expect(fix.ops).toEqual([
      { op: "test", path: "/rows/2/lineNo", value: 3 },
      { op: "test", path: "/rows/2/nameShown", value: "美团-W" },
      { op: "test", path: "/rows/2/fields/qty", value: "500" },
      { op: "replace", path: "/rows/2/fields/qty", value: "600" },
    ]);

    // Row order drifts before the patch lands (user deletes row 1) → the stale patch is rejected.
    clock.advance();
    const removal = ws.applyJsonPatch(
      draftId,
      [
        { op: "test", path: "/rows/0/lineNo", value: 1 },
        { op: "test", path: "/rows/0/nameShown", value: "腾讯控股" },
        { op: "remove", path: "/rows/0" },
      ],
      "user",
    );
    expect(removal.ok).toBe(true);
    const afterRemoval = ws.getState(draftId);
    clock.advance();
    const stale = ws.applyJsonPatch(draftId, fix.ops, "chat");
    expect(stale.ok).toBe(false);
    expect(!stale.ok && stale.error.code).toBe("line-mismatch");
    expect(!stale.ok && stale.error.message).toContain("行序可能已经变化");
    expect(ws.getState(draftId)).toEqual(afterRemoval);

    // Missing guards are refused.
    const noLineGuard = ws.applyJsonPatch(draftId, [{ op: "replace", path: "/rows/1/fields/qty", value: "600" }], "chat");
    expect(!noLineGuard.ok && noLineGuard.error.code).toBe("missing-line-guard");
    const noRowGuard = ws.applyJsonPatch(
      draftId,
      [
        { op: "test", path: "/rows/1/lineNo", value: 3 },
        { op: "replace", path: "/rows/1/fields/qty", value: "600" },
      ],
      "chat",
    );
    expect(!noRowGuard.ok && noRowGuard.error.code).toBe("missing-row-guard");
    const noValueGuard = ws.applyJsonPatch(
      draftId,
      [
        { op: "test", path: "/rows/1/lineNo", value: 3 },
        { op: "test", path: "/rows/1/nameShown", value: "美团-W" },
        { op: "replace", path: "/rows/1/fields/qty", value: "600" },
      ],
      "chat",
    );
    expect(!noValueGuard.ok && noValueGuard.error.code).toBe("missing-value-guard");
    const wrongOld = ws.applyJsonPatch(
      draftId,
      [
        { op: "test", path: "/rows/1/lineNo", value: 3 },
        { op: "test", path: "/rows/1/nameShown", value: "美团-W" },
        { op: "test", path: "/rows/1/fields/qty", value: "450" },
        { op: "replace", path: "/rows/1/fields/qty", value: "600" },
      ],
      "chat",
    );
    expect(!wrongOld.ok && wrongOld.error.code).toBe("old-value-mismatch");
    const badValue = ws.applyJsonPatch(
      draftId,
      [
        { op: "test", path: "/rows/1/lineNo", value: 3 },
        { op: "test", path: "/rows/1/nameShown", value: "美团-W" },
        { op: "test", path: "/rows/1/fields/qty", value: "500" },
        { op: "replace", path: "/rows/1/fields/qty", value: "6OO" },
      ],
      "chat",
    );
    expect(!badValue.ok && badValue.error.code).toBe("invalid-value");

    // Rebuilt against the current draft, the patch applies: only qty changes, row back to pending,
    // checks re-run immediately (qty × price no longer matches market value), patch log appended.
    const current = ws.getState(draftId);
    if (!current) throw new Error("no draft");
    const rebuilt = buildChatCorrection(current, { target: "美团", field: "qty", newValue: "600" });
    if (rebuilt.kind !== "patch") throw new Error("expected patch");
    clock.advance();
    const applied = ws.applyJsonPatch(draftId, rebuilt.ops, "chat", "用户说美团其实是 600 股");
    if (!applied.ok) throw new Error(applied.error.message);
    const meituanBefore = current.rows.find((r) => r.nameShown === "美团-W");
    const meituanAfter = applied.state.rows.find((r) => r.nameShown === "美团-W");
    expect(meituanAfter?.fields.qty).toEqual({ raw: "600", parsed: "600", decimals: 0, source: "user", legible: true });
    expect({ ...meituanAfter?.fields, qty: undefined }).toEqual({ ...meituanBefore?.fields, qty: undefined });
    expect(meituanAfter?.review).toEqual({ status: "pending" });
    expect(meituanAfter?.instrument).toEqual(meituanBefore?.instrument);
    const meituanErrors = rowFindings(applied.view.findings, meituanAfter?.lineNo ?? -1).map((f) => f.checkId);
    expect(meituanErrors).toContain("qty_price_value");
    expect(applied.view.rowStatus.get(meituanAfter?.lineNo ?? -1)).toBe("warning");
    expect(applied.state.patchLog.at(-1)).toMatchObject({
      by: "chat",
      kind: "json-patch",
      affectedLineNos: [meituanAfter?.lineNo],
    });
    // Other confirmed rows stay confirmed.
    expect(applied.state.rows.filter((r) => r.review.status === "confirmed")).toHaveLength(6);

    // --- packages/ai MCP integration: draft_get / draft_propose_patch obey <= knownAt. ---
    const { tools } = createReadOnlyMcpTools({ db: reader, draftStore: ws.readOnlyStore });
    const tool = (name: string) => {
      const t = tools.find((x) => x.name === name);
      if (!t) throw new Error(`missing tool ${name}`);
      return t;
    };
    let callSeq = 0;
    const call = async (name: string, args: Record<string, unknown>, knownAt: Instant) => {
      callSeq += 1;
      const res = await tool(name).handler(args, {
        sessionId: "sess-v6",
        knownAt,
        turnId: `turn-${knownAt}`,
        toolCallId: `tc-${callSeq}`,
        isSessionActive: () => true,
      });
      return { isError: res.isError === true, body: JSON.parse(res.content[0]?.text ?? "{}") as Record<string, unknown> };
    };

    const beforeCreation = await call("draft_get", { draftId }, inst("2026-12-17T08:00:00.000Z"));
    expect(beforeCreation.isError).toBe(true);

    clock.advance();
    const turn1 = clock.iso();
    const got = await call("draft_get", { draftId }, turn1);
    expect(got.isError).toBe(false);
    const lines = (got.body.draft as { lines: DraftLineItem[] }).lines;
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual(
      ["candidateSymbol", "currency", "lineNo", "market", "marketValue", "price", "qty", "rawName", "status"].sort(),
    );
    const aia = lines.find((l) => l.rawName === "友邦保险");
    expect(aia).toMatchObject({
      qty: "800",
      price: "61.45",
      marketValue: "49160",
      currency: "HKD",
      candidateSymbol: "1299.HK",
      status: "confirmed",
    });

    const proposal = await call(
      "draft_propose_patch",
      { draftId, lineNo: aia?.lineNo, field: "qty", expectedOldValue: "800", proposedNewValue: "900", reason: "用户更正" },
      turn1,
    );
    expect(proposal.isError).toBe(false);
    expect(proposal.body).toMatchObject({ status: "proposed", persisted: false, preconditionsMet: true });
    expect(ws.getState(draftId)?.rows.find((r) => r.lineNo === aia?.lineNo)?.fields.qty?.parsed).toBe("800");

    // The MCP payload is applied verbatim by the host after the user agrees.
    clock.advance(5);
    const payload = proposal.body.patch as {
      draftId: string;
      lineNo: number;
      field: string;
      expectedOldValue: string | null;
      proposedNewValue: string | null;
    };
    const wrongName = ws.applyTargetedPatch({ ...payload, expectedRawName: "腾讯控股" }, "chat");
    expect(!wrongName.ok && wrongName.error.code).toBe("row-name-mismatch");
    const targeted = ws.applyTargetedPatch(payload, "chat");
    if (!targeted.ok) throw new Error(targeted.error.message);
    const aiaRow = targeted.state.rows.find((r) => r.lineNo === aia?.lineNo);
    expect(aiaRow?.fields.qty?.parsed).toBe("900");
    expect(aiaRow?.review.status).toBe("pending");
    expect(rowFindings(targeted.view.findings, aia?.lineNo ?? -1).some((f) => f.checkId === "qty_price_value")).toBe(true);
    expect(targeted.state.patchLog.at(-1)).toMatchObject({ kind: "targeted", by: "chat", reason: "用户更正" });

    // Replaying the same payload now fails its precondition (the value is no longer 800).
    const replay = ws.applyTargetedPatch(payload, "chat");
    expect(!replay.ok && replay.error.code).toBe("old-value-mismatch");

    // Turn 1 still sees the version known at its knownAt; a later turn sees the change.
    const oldTurn = await call("draft_get", { draftId }, turn1);
    expect((oldTurn.body.draft as { lines: DraftLineItem[] }).lines.find((l) => l.lineNo === aia?.lineNo)?.qty).toBe("800");
    clock.advance();
    const turn2 = clock.iso();
    const newTurn = await call("draft_get", { draftId }, turn2);
    const aiaNow = (newTurn.body.draft as { lines: DraftLineItem[] }).lines.find((l) => l.lineNo === aia?.lineNo);
    expect(aiaNow).toMatchObject({ qty: "900", status: "warning" });
    const staleProposal = await call(
      "draft_propose_patch",
      { draftId, lineNo: aia?.lineNo, field: "qty", expectedOldValue: "800", proposedNewValue: "1000" },
      turn2,
    );
    expect(staleProposal.isError).toBe(true);
    expect((staleProposal.body.error as { code: string }).code).toBe("precondition_failed");

    // AI may suggest a code, but that only adds a candidate; confirmation stays a user action.
    const symProposal = await call(
      "draft_propose_patch",
      { draftId, lineNo: aia?.lineNo, field: "candidateSymbol", expectedOldValue: "1299.HK", proposedNewValue: "0005.HK" },
      turn2,
    );
    clock.advance();
    const symApplied = ws.applyTargetedPatch(symProposal.body.patch as typeof payload, "chat");
    if (!symApplied.ok) throw new Error(symApplied.error.message);
    const aiaIdent = symApplied.state.rows.find((r) => r.lineNo === aia?.lineNo)?.instrument;
    expect(aiaIdent?.status).toBe("candidates");
    expect(aiaIdent?.candidates[0]).toMatchObject({ symbol: "0005.HK", matchedBy: "chat" });
    expect(() => ws.confirmInstrument(draftId, aia?.lineNo ?? -1, aiaIdent?.candidates[0] as never, "ai" as never)).toThrow(
      /只有用户本人/,
    );
  });

  it("re-upload for the same account creates a new capture, keeps the old snapshot immutable and persists waivers in capture_waiver", async () => {
    const screen = buildHkScreen();
    const { writer, dbPath } = await createLedger();
    const { repo, db } = writer;
    const account = repo.insertAccount({
      source: { kind: "manual" },
      label: "示例证券港币账户",
      createdAt: inst("2026-12-01T00:00:00.000Z"),
    });
    const connectorAccount = repo.insertAccount({
      source: { kind: "connector", connectorId: 9, externalKey: "acc-x" },
      label: "连接器账户",
      createdAt: inst("2026-12-01T00:00:00.000Z"),
    });
    seedHkPrices(repo);
    const reader = openLedgerReader(dbPath);
    closers.push(() => reader.close());

    const commitFull = (accountId: number, tweak?: (pages: B2PageTranscription[]) => void, acceptDraft: CheckId[] = []) => {
      const clock = makeClock(accountId === account.id ? "2026-12-17T09:00:00.000Z" : "2026-12-17T10:00:00.000Z");
      const ws = new ScreenshotDraftWorkspace({ now: clock.now });
      const pages = simulateB2(screen, "clear").map((s) => structuredClone(s.transcription));
      tweak?.(pages);
      const d = ws.createDraft({ accountId });
      for (const p of pages) {
        clock.advance();
        ws.addPage(d.draftId, p);
      }
      clock.advance();
      runPriceCrossChecks(ws, d.draftId, reader, { asOf: inst(SIM_EXTRACTED_AT), knownAt: clock.iso() });
      confirmAllInstruments(ws, d.draftId);
      confirmAllRows(ws, d.draftId);
      if (acceptDraft.length > 0) ws.acceptDraftChecks(d.draftId, acceptDraft);
      clock.advance();
      return { ws, draftId: d.draftId, clock };
    };

    // Draft 1.
    const first = commitFull(account.id);
    const r1 = commitScreenshotDraft(first.ws, first.draftId, {
      db,
      asOf: inst(SIM_EXTRACTED_AT),
      recordedAt: first.clock.iso(),
    });
    const snapshot1 = {
      capture: tableSnapshot(db, "SELECT * FROM capture WHERE id = ?", r1.captureId),
      lines: tableSnapshot(db, "SELECT * FROM position_line WHERE capture_id = ? ORDER BY line_no", r1.captureId),
      waivers: tableSnapshot(db, "SELECT * FROM capture_waiver WHERE capture_id = ?", r1.captureId),
    };

    // Draft 2: a newer screenshot whose summary total is 0.3% off → draft-level warning that must be accepted.
    const bump = (pages: B2PageTranscription[]) => {
      const summary = pages[0]?.summary;
      const tmv = parseScreenNumber(summary?.totalMarketValue?.raw ?? "");
      const cash = parseScreenNumber(summary?.cash?.raw ?? "");
      if (tmv.kind !== "value" || cash.kind !== "value") throw new Error("fixture");
      const bumped = mulDecimal(tmv.value, "1.003" as Decimal);
      (summary?.totalMarketValue as { raw: string }).raw = display(bumped, 2);
      // This newer app layout shows no total-assets line and no weight column.
      delete (summary as Record<string, unknown>).totalAssets;
      for (const p of pages) for (const pos of p.positions) delete (pos.fields as Record<string, unknown>).weight;
      for (const p of pages) (p.source as { fileSha256: string }).fileSha256 = `${p.source.fileSha256.slice(0, 60)}beef`;
    };
    const blocked = (() => {
      const clock = makeClock("2026-12-17T09:30:00.000Z");
      const ws = new ScreenshotDraftWorkspace({ now: clock.now });
      const pages = simulateB2(screen, "clear").map((s) => structuredClone(s.transcription));
      bump(pages);
      const d = ws.createDraft({ accountId: account.id });
      for (const p of pages) {
        clock.advance();
        ws.addPage(d.draftId, p);
      }
      return { ws, draftId: d.draftId };
    })();
    const devFinding = blocked.ws.view(blocked.draftId).findings.find((f) => f.checkId === "total_value_sum");
    expect(devFinding?.severity).toBe("warning");
    expect(devFinding?.waivable).toBe(true);

    const second = commitFull(account.id, bump, []);
    expect(() => commitScreenshotDraft(second.ws, second.draftId, { db, asOf: inst("2026-12-18T08:30:00.000Z") })).toThrow(
      /需要你确认/,
    );
    second.ws.acceptDraftChecks(second.draftId, ["total_value_sum"]);
    const r2 = commitScreenshotDraft(second.ws, second.draftId, {
      db,
      asOf: inst("2026-12-18T08:30:00.000Z"),
      recordedAt: second.clock.advance(),
    });
    expect(r2.captureId).not.toBe(r1.captureId);

    // Two snapshots for the account; the first is byte-for-byte unchanged.
    const caps = db
      .prepare("SELECT id, origin_kind, draft_id, as_of FROM capture WHERE account_id = ? ORDER BY id")
      .all(account.id) as Array<Record<string, unknown>>;
    expect(caps.map((c) => c.id)).toEqual([r1.captureId, r2.captureId]);
    expect(caps.map((c) => c.draft_id)).toEqual([first.draftId, second.draftId]);
    expect(caps.every((c) => c.origin_kind === "import")).toBe(true);
    expect(tableSnapshot(db, "SELECT * FROM capture WHERE id = ?", r1.captureId)).toBe(snapshot1.capture);
    expect(tableSnapshot(db, "SELECT * FROM position_line WHERE capture_id = ? ORDER BY line_no", r1.captureId)).toBe(
      snapshot1.lines,
    );
    expect(tableSnapshot(db, "SELECT * FROM capture_waiver WHERE capture_id = ?", r1.captureId)).toBe(snapshot1.waivers);
    expect(() => db.prepare("UPDATE position_line SET qty = '1' WHERE capture_id = ?").run(r1.captureId)).toThrow(/append-only/);

    // Aliases and user bindings are reused, not duplicated.
    expect(db.prepare("SELECT COUNT(*) AS n FROM alias WHERE scope_ref = ?").get(String(account.id))).toEqual({ n: 8 });
    expect(r2.bindingsWritten).toBe(0);

    // Waivers: row-level price mismatch + draft-level total deviation (stored on line 1).
    expect(
      db
        .prepare("SELECT line_no, check_id FROM capture_waiver WHERE capture_id = ? ORDER BY line_no, check_id")
        .all(r2.captureId),
    ).toEqual([
      { line_no: 1, check_id: "draft:total_value_sum" },
      { line_no: 3, check_id: "instrument_price_mismatch" },
    ]);
    expect(db.prepare("SELECT waiver_count FROM capture WHERE id = ?").get(r2.captureId)).toEqual({ waiver_count: 2 });

    // Only manual accounts accept screenshot imports.
    const toConnector = commitFull(connectorAccount.id);
    expect(() => commitScreenshotDraft(toConnector.ws, toConnector.draftId, { db, asOf: inst(SIM_EXTRACTED_AT) })).toThrow(
      /不是手动补录账户/,
    );
    const missing = commitFull(999);
    expect(() => commitScreenshotDraft(missing.ws, missing.draftId, { db, asOf: inst(SIM_EXTRACTED_AT) })).toThrow(
      /目标账户不存在/,
    );
    expect(db.prepare("SELECT COUNT(*) AS n FROM capture").get()).toEqual({ n: 2 });
  });
});
