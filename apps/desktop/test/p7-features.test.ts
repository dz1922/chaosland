import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { InMemorySecretStore, MacKeychainSecretStore } from "@chaosland/connectors";
import { HostCommandError } from "@chaosland/host/protocol";
import { instantFromDate } from "@chaosland/kernel";
import { type OpenedLedgerWriter, openLedgerReader, openLedgerWriter } from "@chaosland/ledger";
import { LYNCH_REPORT_SECTIONS } from "@chaosland/lynch";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateLynchView, QaEngine, roundDecimal, segmentize } from "../src/advisor-engine.js";
import { AdvisorHostService, getReport, listReports } from "../src/advisor-service.js";
import { CognitionHostService, getNote, listNotes, noteDiff, noteHistory } from "../src/cognition-service.js";
import {
  ConnectorHostService,
  createSecretStoreForMode,
  demoProbeFactory,
  listSources,
  type ProbeFactory,
} from "../src/connector-service.js";
import { type LedgerLayout, ledgerLayout } from "../src/data-layout.js";
import { seedDemoContent, seedDemoLedgerFeatures } from "../src/demo-features.js";
import { toFriendlyErrorMessage } from "../src/desktop-protocol.js";
import { createHostFeatureHandlers, createReaderFeatureHandlers, type HostModeServices } from "../src/feature-handlers.js";
import { FEATURE_CHANNELS, FEATURE_READER_COMMANDS, FEATURE_WRITER_COMMANDS } from "../src/feature-protocol.js";
import { paramsObject } from "../src/feature-validation.js";
import { ensureDemoLedgerSeeded, findForbiddenTechnicalTerms } from "../src/portfolio-view.js";
import { readScreenshotFile, ScreenshotHostService } from "../src/screenshot-service.js";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";

const TZ = "Asia/Shanghai";
const APP_DIR = join(import.meta.dirname, "..");
const tempDirs: string[] = [];
const openHandles: { close(): void }[] = [];

afterEach(() => {
  while (openHandles.length > 0) {
    try {
      openHandles.pop()?.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-p7-"));
  tempDirs.push(dir);
  return dir;
}

type Env = {
  readonly dataDir: string;
  readonly layout: LedgerLayout;
  readonly writer: OpenedLedgerWriter;
  readonly reader: DatabaseSync;
  readonly services: HostModeServices;
  readonly secretStore: InMemorySecretStore;
};

function makeServices(
  mode: "live" | "demo",
  layout: LedgerLayout,
  writer: OpenedLedgerWriter,
  secretStore: InMemorySecretStore,
  probeFactory: ProbeFactory,
): HostModeServices {
  const ledger = { db: writer.db, repo: writer.repo };
  const cognition = new CognitionHostService({ mode, ledger, notesDir: layout.notesDir, timeZone: TZ });
  cognition.startupCheck();
  return {
    mode,
    cognition,
    screenshot: new ScreenshotHostService({ mode, db: writer.db, repo: writer.repo, screenshotsDir: layout.screenshotsDir }),
    advisor: new AdvisorHostService({
      mode,
      db: writer.db,
      openReadOnly: () => {
        const db = openLedgerReader(layout.dbPath);
        openHandles.push(db);
        return db;
      },
      reportsDir: layout.reportsDir,
      tasksFile: layout.tasksFile,
      timeZone: TZ,
      displayCurrency: () => "USD" as never,
    }),
    connectors: new ConnectorHostService({
      mode,
      connectorsFile: layout.connectorsFile,
      secretStore,
      probeFactory,
      timeZone: TZ,
    }),
  };
}

async function demoEnv(): Promise<Env> {
  const dataDir = tempDir();
  const layout = ledgerLayout(dataDir, "demo");
  const writer = await openLedgerWriter(layout.dbPath);
  openHandles.push({ close: () => writer.close() });
  ensureDemoLedgerSeeded(writer.db);
  seedDemoLedgerFeatures(writer.db, writer.repo);
  const secretStore = new InMemorySecretStore();
  const services = makeServices("demo", layout, writer, secretStore, demoProbeFactory);
  seedDemoContent({
    db: writer.db,
    cognition: services.cognition,
    advisor: services.advisor,
    connectorsFile: layout.connectorsFile,
    now: () => new Date(),
  });
  const reader = openLedgerReader(layout.dbPath);
  openHandles.push(reader);
  return { dataDir, layout, writer, reader, services, secretStore };
}

async function liveEnv(probeFactory: ProbeFactory): Promise<Env> {
  const dataDir = tempDir();
  const layout = ledgerLayout(dataDir, "live");
  const writer = await openLedgerWriter(layout.dbPath);
  openHandles.push({ close: () => writer.close() });
  const secretStore = new InMemorySecretStore();
  const services = makeServices("live", layout, writer, secretStore, probeFactory);
  const reader = openLedgerReader(layout.dbPath);
  openHandles.push(reader);
  return { dataDir, layout, writer, reader, services, secretStore };
}

function instrumentIdOf(db: DatabaseSync, symbol: string): number {
  const row = db.prepare("SELECT id FROM instrument WHERE symbol = ?").get(symbol) as { id: number } | undefined;
  if (!row) throw new Error(symbol);
  return row.id;
}

function captureCount(db: DatabaseSync): number {
  return Number((db.prepare("SELECT COUNT(*) AS c FROM capture").get() as { c: number }).c);
}

function readerHandlers(env: Env) {
  return createReaderFeatureHandlers({
    getContext: (mode) => {
      if (mode !== env.services.mode) throw new HostCommandError("demo-not-ready", "演示账本尚未激活");
      return { mode, db: env.reader, layout: env.layout, timeZone: TZ, displayCurrency: () => "USD" as never };
    },
    stubProviders: true,
  });
}

/** Collects every user-visible string from a view object (ids, codes and enum keys are skipped). */
function visibleStrings(value: unknown, out: string[] = [], key = ""): string[] {
  const SKIP = new Set([
    "factId",
    "scoreFactId",
    "inputFactIds",
    "factIds",
    "id",
    "draftId",
    "key",
    "previewId",
    "proposalId",
    "checkId",
    "status",
    "mark",
    "kind",
    "type",
    "mode",
    "ledgerMode",
    "category",
    "provider",
    "knownAt",
    "savedAt",
    "addedAt",
    "auditStatus",
    "statusTone",
    "op",
    "severity",
    "field",
    "market",
    "value",
    "notePath",
  ]);
  if (SKIP.has(key)) return out;
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) visibleStrings(v, out, key);
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) visibleStrings(v, out, k);
  return out;
}

function expectPlainLanguage(value: unknown): void {
  const text = visibleStrings(value).join("\n");
  expect(findP7ForbiddenTerms(text)).toEqual([]);
  expect(findForbiddenTechnicalTerms(text)).toEqual([]);
}

describe("[P7] desktop feature wiring", () => {
  it("keeps the reader read-only and the command tables disjoint", async () => {
    const env = await demoEnv();
    const reader = readerHandlers(env);
    const host = createHostFeatureHandlers({ getServices: async () => env.services, onSourcesChanged: () => {} });
    expect(Object.keys(reader).sort()).toEqual([...FEATURE_READER_COMMANDS].sort());
    expect(Object.keys(host).sort()).toEqual([...FEATURE_WRITER_COMMANDS].sort());
    for (const cmd of Object.keys(reader)) expect(FEATURE_WRITER_COMMANDS as readonly string[]).not.toContain(cmd);
    for (const route of Object.values(FEATURE_CHANNELS)) {
      const list: readonly string[] = route.target === "reader" ? FEATURE_READER_COMMANDS : FEATURE_WRITER_COMMANDS;
      expect(list).toContain(route.cmd);
    }

    // The reader handle refuses writes.
    expect(() => env.reader.exec("CREATE TABLE should_fail (x INTEGER)")).toThrow();
    const before = readdirSync(env.dataDir).sort();
    await reader["notes.list"]?.({ mode: "demo" });
    await reader["advisor.lynch"]?.({ mode: "demo", instrumentId: instrumentIdOf(env.reader, "AAPL") });
    await reader["advisor.ask"]?.({ mode: "demo", question: "我现在一共有多少钱？" });
    await reader["advisor.reports"]?.({ mode: "demo" });
    await reader["sources.list"]?.({ mode: "demo" });
    expect(readdirSync(env.dataDir).sort()).toEqual(before);

    // Static guard: the reader entry never pulls in writer-only modules.
    const readerSource = readFileSync(join(APP_DIR, "src", "reader-entry.ts"), "utf8");
    for (const forbidden of [
      "openLedgerWriter",
      "NoteStore",
      "CognitionHostService",
      "ScreenshotHostService",
      "writeStructuredFileAtomic",
      "MacKeychainSecretStore",
    ]) {
      expect(readerSource).not.toContain(forbidden);
    }
    const handlersSource = readFileSync(join(APP_DIR, "src", "feature-handlers.ts"), "utf8");
    const readerPart = handlersSource.slice(
      handlersSource.indexOf("export function createReaderFeatureHandlers"),
      handlersSource.indexOf("export type HostModeServices"),
    );
    for (const forbidden of ["save(", "commit(", "writeStructuredFileAtomic", ".add(", ".remove("])
      expect(readerPart).not.toContain(forbidden);
  });

  it("main forces the ledger mode, checks the sender and never takes file paths from the window", () => {
    const main = readFileSync(join(APP_DIR, "src", "main.ts"), "utf8");
    const block = main.slice(
      main.indexOf("for (const [channel, route] of Object.entries(FEATURE_CHANNELS))"),
      main.indexOf('ipcMain.handle("files:pick-screenshots"'),
    );
    expect(block).toContain("assertTrustedSender(event)");
    expect(block).toContain("delete params.mode");
    expect(block).toContain("delete params.path");
    expect(block).toContain("mode: activeMode");
    expect(main).toMatch(/ipcMain\.handle\("files:pick-screenshots", async \(event\) => \{\s*assertTrustedSender\(event\)/);
    expect(main).toMatch(
      /ipcMain\.handle\("files:register-dropped", async \(event, filePath: unknown\) => \{\s*assertTrustedSender\(event\)/,
    );
    expect(main).toContain("sandbox: true");
    expect(main).toContain("contextIsolation: true");
    expect(main).toContain("nodeIntegration: false");
    const html = readFileSync(join(APP_DIR, "static", "index.html"), "utf8");
    expect(html).toContain(`content="default-src 'none'; script-src 'self'; style-src 'self'"`);
  });

  it("validates every command against a strict allow-list", async () => {
    const env = await demoEnv();
    const host = createHostFeatureHandlers({ getServices: async () => env.services, onSourcesChanged: () => {} });
    const reader = readerHandlers(env);
    expect(() => paramsObject({ mode: "demo", extra: 1 }, [])).toThrow(HostCommandError);
    expect(() => paramsObject([], [])).toThrow(HostCommandError);
    await expect(host["notes.save"]?.({ mode: "demo", instrument: "AAPL", status: "holding", evil: true })).rejects.toThrow(
      /不支持的参数字段/,
    );
    await expect(host["notes.save"]?.({ mode: "demo", instrument: "../etc/passwd", status: "holding" })).rejects.toThrow(
      /证券代码/,
    );
    await expect(host["notes.save"]?.({ mode: "demo", instrument: "AAPL", status: "rich" })).rejects.toThrow();
    await expect(host["advisor.tasks.add"]?.({ mode: "demo", kind: "lynch", instrumentId: 1, time: "25:00" })).rejects.toThrow(
      /24 小时制/,
    );
    await expect(host["screenshot.view"]?.({ mode: "demo", draftId: "../../x" })).rejects.toThrow(/草稿编号/);
    await expect(
      host["sources.add"]?.({ mode: "demo", kind: "okx", credentials: { apiKey: "a", unknownField: "b" } }),
    ).rejects.toThrow(/不支持的参数字段/);
    await expect(host["sources.add"]?.({ mode: "demo", kind: "robinhood-trade" })).rejects.toThrow();
    const call = async (fn: (() => unknown) | undefined) => fn?.();
    await expect(call(() => reader["advisor.ask"]?.({ mode: "demo", question: "" }))).rejects.toThrow();
    await expect(call(() => reader["notes.list"]?.({ mode: "weird" }))).rejects.toThrow();
    expect(() => readScreenshotFile("relative/path.png")).toThrow();
    expect(() => readScreenshotFile(join(env.dataDir, "missing.png"))).toThrow();
    expect(() => readScreenshotFile(join(env.dataDir, "notes.txt"))).toThrow();
  });

  it("keeps demo data out of the live layout", async () => {
    const env = await demoEnv();
    const live = ledgerLayout(env.dataDir, "live");
    const demo = env.layout;
    const livePaths = Object.entries(live)
      .filter(([k]) => k !== "mode")
      .map(([, v]) => v as string);
    const demoPaths = Object.entries(demo)
      .filter(([k]) => k !== "mode")
      .map(([, v]) => v as string);
    for (const p of livePaths) expect(demoPaths).not.toContain(p);
    // Seeding the demo content created nothing in the live layout.
    for (const p of livePaths) expect(existsSync(p)).toBe(false);
    expect(existsSync(demo.notesDir)).toBe(true);
    expect(listReports("demo", demo.reportsDir, TZ).reports.length).toBeGreaterThan(0);
    // Live services refuse the demo-only sample screenshot.
    const liveWriter = await openLedgerWriter(live.dbPath);
    openHandles.push({ close: () => liveWriter.close() });
    const liveShot = new ScreenshotHostService({
      mode: "live",
      db: liveWriter.db,
      repo: liveWriter.repo,
      screenshotsDir: live.screenshotsDir,
    });
    const draft = liveShot.createDraft({ newAccountLabel: "我的手动账户" });
    expect(() => liveShot.addSamplePage(draft.draftId, 1)).toThrow();
  });

  it("stores secrets only in the secret store and never returns or persists them", async () => {
    const SECRET = "very-secret-readonly-key-123";
    const okProbe: ProbeFactory = async (input) => demoProbeFactory(input);
    const env = await liveEnv(okProbe);
    const added = await env.services.connectors.add({
      kind: "binance",
      name: "我的币安",
      host: null,
      port: null,
      credentials: { apiKey: SECRET, secretKey: `${SECRET}-2` },
    });
    expect(added.saved).toBe(true);
    expect(JSON.stringify(added)).not.toContain(SECRET);
    const fileText = readFileSync(env.layout.connectorsFile, "utf8");
    expect(fileText).not.toContain(SECRET);
    const refs = await env.secretStore.listRefs();
    expect(refs.length).toBe(2);
    expect(await env.secretStore.get(refs[0] as string)).toContain(SECRET);
    // Nothing secret in the ledger either.
    const dump = JSON.stringify(env.reader.prepare("SELECT * FROM setting").all());
    expect(dump).not.toContain(SECRET);
    const list = listSources("live", env.layout.connectorsFile, TZ);
    expect(list.sources[0]?.secretLabel).toBe("已保存在系统钥匙串");
    expect(JSON.stringify(list)).not.toContain(SECRET);
    expectPlainLanguage(list);

    // A key with trading / withdrawal rights is refused with a prominent warning and nothing is stored.
    const dangerous = await env.services.connectors.add({
      kind: "okx",
      name: "危险密钥",
      host: null,
      port: null,
      credentials: { apiKey: "trade-and-withdraw", secretKey: "x", passphrase: "y" },
    });
    expect(dangerous.saved).toBe(false);
    expect(dangerous.probe.dangerous).toBe(true);
    expect(dangerous.probe.warnings[0]).toMatch(/危险/);
    expect((await env.secretStore.listRefs()).length).toBe(2);

    // Removing a source also deletes its keychain items.
    const removed = await env.services.connectors.remove(list.sources[0]?.id as number);
    expect(removed.sources).toHaveLength(0);
    expect(await env.secretStore.listRefs()).toHaveLength(0);

    // Live mode uses the macOS keychain unless the explicit smoke-test switch is set.
    expect(createSecretStoreForMode("live", {})).toBeInstanceOf(MacKeychainSecretStore);
    expect(createSecretStoreForMode("live", { CHAOSLAND_TEST_SECRET_STORE: "memory" })).toBeInstanceOf(MacKeychainSecretStore);
    expect(createSecretStoreForMode("live", { CHAOSLAND_SMOKE_TEST: "1", CHAOSLAND_TEST_SECRET_STORE: "memory" })).toBeInstanceOf(
      InMemorySecretStore,
    );
    expect(createSecretStoreForMode("demo", {})).toBeInstanceOf(InMemorySecretStore);
  });

  it("blocks a screenshot draft until every row is confirmed, then writes one new snapshot", async () => {
    const env = await demoEnv();
    const shot = env.services.screenshot;
    const before = captureCount(env.writer.db);
    let view = shot.createDraft({ newAccountLabel: "测试港股账户" });
    view = shot.addSamplePage(view.draftId, 1);
    view = shot.addSamplePage(view.draftId, 2);
    expect(view.rows.length).toBe(4); // the duplicated 盈富基金 row was merged across pages
    expect(view.canCommit).toBe(false);
    expect(view.rows.some((r) => r.cells.some((c) => c.needsReview && c.display.includes("待确认")))).toBe(true);
    expect(() => shot.commit(view.draftId)).toThrow(HostCommandError);
    expect(captureCount(env.writer.db)).toBe(before);
    expectPlainLanguage(view);

    // Chinese correction sentence → guarded preview → apply.
    const preview = shot.previewCorrection(view.draftId, "把小米集团-W数量改为 2000 股");
    expect(preview.kind).toBe("patch");
    if (preview.kind === "patch") {
      expect(preview.after).toBe("2000");
      view = shot.applyCorrection(view.draftId, preview.previewId);
    }
    const codes: Record<string, string> = {
      "美团-W": "3690.HK",
      "小米集团-W": "1810.HK",
      盈富基金: "2800.HK",
      友邦保险: "1299.HK",
    };
    for (const row of view.rows) {
      if (!row.confirmedSymbol) {
        view = row.candidates[0]
          ? shot.confirmInstrument(view.draftId, row.lineNo, row.candidates[0].key)
          : shot.confirmInstrumentByCode(view.draftId, row.lineNo, codes[row.name] ?? "0001.HK");
      }
    }
    for (const row of view.rows) {
      const current = view.rows.find((r) => r.lineNo === row.lineNo);
      if (current && current.status !== "confirmed") {
        view = shot.confirmRow(
          view.draftId,
          row.lineNo,
          current.findings.filter((f) => f.waivable).map((f) => f.checkId),
        );
      }
    }
    const waivable = view.draftFindings.filter((f) => f.waivable && !f.accepted).map((f) => f.checkId);
    if (waivable.length > 0) view = shot.acceptDraftChecks(view.draftId, waivable);
    expect(view.commitBlockers).toEqual([]);
    expect(view.canCommit).toBe(true);
    const result = shot.commit(view.draftId);
    expect(result.lineCount).toBe(4);
    expect(result.message).toContain("旧快照全部保留");
    expect(captureCount(env.writer.db)).toBe(before + 1);
    expectPlainLanguage(result);
  });

  it("keeps note versions, restores as a new version, and only changes a note when a suggestion is accepted", async () => {
    const env = await demoEnv();
    const cog = env.services.cognition;
    const form = {
      instrument: "MSFT",
      status: "holding" as const,
      since: null,
      reviewBy: "2020-01-01",
      falsifiers: [],
      buyThesis: "云业务增长快",
      assumptions: "",
      sellCriteria: "",
    };
    const v1 = cog.save(form, 0);
    const v2 = cog.save({ ...form, buyThesis: "云业务增长快，客户黏性强" }, v1.revision);
    expect(v2.revision).toBe(v1.revision + 1);
    const restored = cog.restore("MSFT", v1.revision, v2.revision);
    expect(restored.revision).toBe(v2.revision + 1);
    const ctx = { mode: "demo" as const, db: env.reader, notesDir: env.layout.notesDir, timeZone: TZ, now: () => new Date() };
    const history = noteHistory(ctx, { instrument: "MSFT", archived: false });
    expect(history.revisions.map((r) => r.sourceLabel)).toContain("手动保存");
    expect(history.revisions).toHaveLength(3);
    const current = getNote(ctx, { instrument: "MSFT", archived: false, revision: null });
    expect(current.form?.buyThesis).toBe("云业务增长快");
    // The stored header layout never reaches the screen: fences hidden, keys translated, line numbers kept.
    const rawHeader = /^(---\s*$|[a-z_]+:|#)/;
    expect(current.lines.some((l) => rawHeader.test(l.text))).toBe(false);
    expect(current.lines.map((l) => l.text)).toEqual(expect.arrayContaining(["标的代码：MSFT", "状态：持有中"]));
    expect(current.lines[0]?.line).toBe(2);
    const diff = noteDiff(ctx, { instrument: "MSFT", archived: false, fromRevision: v1.revision, toRevision: v2.revision });
    expect(diff.lines.some((l) => rawHeader.test(l.text))).toBe(false);
    expectPlainLanguage(current);
    expectPlainLanguage(diff);

    const suggested = cog.suggest("MSFT");
    expect(suggested.proposals.length).toBeGreaterThan(0);
    const first = suggested.proposals[0];
    if (!first) throw new Error("no proposal");
    cog.rejectProposal(first.proposalId);
    expect(noteHistory(ctx, { instrument: "MSFT", archived: false }).revisions).toHaveLength(3);
    const again = cog.suggest("MSFT");
    const pick = again.proposals[0];
    if (!pick) throw new Error("no proposal");
    const accepted = cog.acceptProposal(pick.proposalId);
    expect(accepted.revision).toBe(restored.revision + 1);
    const after = noteHistory(ctx, { instrument: "MSFT", archived: false });
    expect(after.revisions[0]?.sourceLabel).toBe("采纳建议");

    const listing = listNotes(ctx, { query: "云业务", status: null, includeArchived: false });
    expect(listing.notes.map((n) => n.instrument)).toContain("MSFT");
    expectPlainLanguage(listing);
    expectPlainLanguage(after);
    expectPlainLanguage(suggested);
  });

  it("builds a verified six-section Lynch report with clickable sources and saves it", async () => {
    const env = await demoEnv();
    const view = evaluateLynchView(env.reader, {
      mode: "demo",
      instrumentId: instrumentIdOf(env.reader, "AAPL"),
      knownAt: instantFromDate(new Date()),
      category: null,
      timeZone: TZ,
    });
    expect(view.verified).toBe(true);
    expect(view.verifyIssues).toEqual([]);
    expect(view.sections.map((s) => s.title)).toEqual(LYNCH_REPORT_SECTIONS.map((s) => s.title));
    expect(Number(view.score100)).toBeGreaterThanOrEqual(0);
    expect(Number(view.score100)).toBeLessThanOrEqual(100);
    expect(view.factDetails[view.scoreFactId]).toBeDefined();
    expect(view.hasThesis).toBe(true);
    expect(view.falsifiers.map((f) => f.statusLabel)).toContain("已触发");
    const facts = view.sections.flatMap((s) => s.segments.filter((g) => g.type === "fact"));
    expect(facts.length).toBeGreaterThan(5);
    for (const f of facts) if (f.type === "fact") expect(view.factDetails[f.factId]).toBeDefined();
    const noteRefs = view.sections.flatMap((s) => s.segments.filter((g) => g.type === "note"));
    expect(noteRefs.length).toBeGreaterThan(0);
    const ctx = { mode: "demo" as const, db: env.reader, notesDir: env.layout.notesDir, timeZone: TZ, now: () => new Date() };
    for (const ref of noteRefs) {
      if (ref.type !== "note") continue;
      const note = getNote(ctx, { instrument: ref.instrument, archived: false, revision: ref.revision });
      expect(note.lines.some((l) => l.line === ref.line && l.text.trim().length > 0)).toBe(true);
    }
    // Raw markers never reach a text segment.
    for (const s of view.sections)
      for (const g of s.segments) if (g.type === "text") expect(g.text).not.toMatch(/\[fact:|\[method:|note:\/\//);
    expectPlainLanguage({ ...view, factDetails: Object.values(view.factDetails) });

    const saved = env.services.advisor.saveLynchReport({
      instrumentId: view.instrumentId,
      category: null,
      knownAt: view.knownAt,
    });
    const report = getReport(env.layout.reportsDir, saved.id);
    expect(report.kind).toBe("lynch");
    expect(report.knownAt).toBe(view.knownAt);
    expect(() =>
      env.services.advisor.saveLynchReport({
        instrumentId: view.instrumentId,
        category: null,
        knownAt: "2999-01-01T00:00:00.000Z",
      }),
    ).toThrow();

    // Scheduled task: add → run now → report saved.
    const tasks = env.services.advisor.addTask({
      kind: "lynch",
      instrumentId: view.instrumentId,
      category: null,
      question: null,
      time: "08:30",
    });
    const task = tasks.tasks[0];
    if (!task) throw new Error("no task");
    const run = await env.services.advisor.runTask(task.id);
    expect(run.report?.title).toContain("彼得·林奇评估");
    expect(run.tasks.tasks[0]?.lastResult).toContain("已完成");
  });

  it("answers holdings questions read-only with every number verified and sourced", async () => {
    const env = await demoEnv();
    const qa = new QaEngine({ db: env.reader, mode: "demo", timeZone: TZ, displayCurrency: "USD" as never });
    const knownAt = instantFromDate(new Date());
    for (const q of ["我现在一共有多少钱？", "我持有哪些股票？", "腾讯控股占我多少比例？", "苹果的市盈率是多少？"]) {
      const answer = await qa.answer(q, knownAt, true);
      expect(answer.verified).toBe(true);
      expect(answer.answered).toBe(true);
      expect(answer.footer).toContain("数据截止至");
      expect(answer.modeLabel).toBe("本地确定性核验模式（只读）");
      for (const para of answer.paragraphs) {
        for (const seg of para) if (seg.type === "fact") expect(answer.factDetails[seg.factId]).toBeDefined();
      }
      expectPlainLanguage({ ...answer, factDetails: Object.values(answer.factDetails) });
    }
    const unknown = await qa.answer("明天会下雨吗", knownAt, false);
    expect(unknown.answered).toBe(false);
    expect(unknown.modeLabel).toBe("确定性问答（只读）");
  });

  it("shows user-written notices verbatim and hides technical errors", () => {
    expect(toFriendlyErrorMessage(new HostCommandError("notice", "请先保存这份持仓逻辑"))).toBe("请先保存这份持仓逻辑");
    expect(toFriendlyErrorMessage(new HostCommandError("notice", "socket closed"))).not.toContain("socket");
    expect(toFriendlyErrorMessage(new HostCommandError("notice", "读取 JSON 失败"))).not.toContain("JSON");
    expect(segmentize("总分 5.3[fact:f_1]（满分 10[method:lynch/score_max]）「买」（note://theses/AAPL.md@3#L12）")).toEqual([
      { type: "text", text: "总分 5.3" },
      { type: "fact", factId: "f_1" },
      { type: "text", text: "（满分 10" },
      { type: "method", label: "方法标准" },
      { type: "text", text: "）「买」" },
      { type: "note", instrument: "AAPL", revision: 3, line: 12 },
    ]);
    expect(roundDecimal("1.005", 2)).toBe("1.01");
    expect(roundDecimal("-0.004", 2)).toBe("0.00");
  });

  it("uses no technical terms anywhere in the interface", () => {
    const staticDir = join(APP_DIR, "static");
    const html = readFileSync(join(staticDir, "index.html"), "utf8");
    const htmlText = [
      ...html
        .replace(/<script[\s\S]*?<\/script>/g, "")
        .replace(/<style[\s\S]*?<\/style>/g, "")
        .replace(/<[^>]+>/g, "\n")
        .split("\n"),
      ...Array.from(html.matchAll(/(?:placeholder|title|aria-label)="([^"]*)"/g), (m) => m[1] ?? ""),
    ].join("\n");
    expect(findP7ForbiddenTerms(htmlText)).toEqual([]);
    expect(findForbiddenTechnicalTerms(htmlText)).toEqual([]);
    for (const file of readdirSync(staticDir).filter((f) => f.endsWith(".js"))) {
      const source = readFileSync(join(staticDir, file), "utf8");
      // Every string / template literal that contains Chinese text is user-facing.
      const literals = Array.from(source.matchAll(/"([^"\n]*)"|`([^`]*)`/g), (m) => m[1] ?? m[2] ?? "").filter((s) =>
        /[一-鿿]/.test(s),
      );
      const text = literals.join("\n");
      expect({ file, hits: findP7ForbiddenTerms(text) }).toEqual({ file, hits: [] });
      expect({ file, hits: findForbiddenTechnicalTerms(text) }).toEqual({ file, hits: [] });
    }
    // Server-side Chinese messages of the new modules.
    for (const file of [
      "advisor-engine.ts",
      "advisor-service.ts",
      "cognition-service.ts",
      "connector-service.ts",
      "screenshot-service.ts",
      "feature-handlers.ts",
      "feature-validation.ts",
      "demo-features.ts",
    ]) {
      const source = readFileSync(join(APP_DIR, "src", file), "utf8");
      const literals = Array.from(source.matchAll(/"([^"\n]*)"|`([^`]*)`/g), (m) => m[1] ?? m[2] ?? "").filter((s) =>
        /[一-鿿]/.test(s),
      );
      // `[fact:${id}]` markers are turned into source chips before anything is shown.
      const text = literals.join("\n").replace(/\[fact:\$\{[^}]+\}\]/g, "");
      expect({ file, hits: findP7ForbiddenTerms(text) }).toEqual({ file, hits: [] });
    }
  });
});
