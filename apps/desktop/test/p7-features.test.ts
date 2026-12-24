import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";
import { LOCKED_ADAPTER_VERSIONS } from "@chaosland/ai";
import { auditKeyPermissions, InMemorySecretStore, MacKeychainSecretStore, type ReadOnlyConnector } from "@chaosland/connectors";
import { HostCommandError, requestSocket } from "@chaosland/host/protocol";
import { instantFromDate } from "@chaosland/kernel";
import { type OpenedLedgerWriter, openLedgerReader, openLedgerWriter } from "@chaosland/ledger";
import { LYNCH_REPORT_SECTIONS, verifyLynchReport } from "@chaosland/lynch";
import { afterEach, describe, expect, it } from "vitest";
import {
  describeFormula,
  evaluateLynchView,
  evaluatePortfolioReview,
  OFFLINE_QA_LABEL,
  type QaAnswer,
  QaEngine,
  roundDecimal,
  segmentize,
  thesisInputFromLedger,
  toProviderViews,
} from "../src/advisor-engine.js";
import {
  type AdvisorHostOptions,
  AdvisorHostService,
  CATCH_UP_WINDOW_MS,
  getLatestScheduledReport,
  getReport,
  LEGACY_REPORT_NOTICE,
  LEGACY_REPORT_UNVERIFIABLE,
  listReports,
  listTasks,
  SimulatedCrash,
  slotReportId,
} from "../src/advisor-service.js";
import { AssistantBridge, AssistantUserError, locatePinnedAdapter, transcriptionFromReply } from "../src/ai-bridge.js";
import { createChatHostHandlers, createChatReaderHandlers } from "../src/chat-service.js";
import {
  CognitionHostService,
  formatLocalTime,
  getNote,
  getNoteRef,
  listNotes,
  noteDiff,
  noteHistory,
} from "../src/cognition-service.js";
import {
  buildConnector,
  CONNECTOR_KIND_INFO,
  ConnectorHostService,
  createSecretStoreForMode,
  demoProbeFactory,
  isSourcesFileShape,
  ledgerUsedSourceIdFloor,
  listSources,
  type ProbeFactory,
  readSources,
  readSourcesFile,
  realProbeFactory,
  SourcesFileDamagedError,
} from "../src/connector-service.js";
import {
  assertSafeDataLayout,
  DataLayoutError,
  type LedgerLayout,
  ledgerLayout,
  readStructuredFile,
  readStructuredFileInside,
  removeFileInside,
  writeStructuredFileInside,
} from "../src/data-layout.js";
import { seedDemoContent, seedDemoLedgerFeatures } from "../src/demo-features.js";
import { buildDemoSamplePage } from "../src/demo-screenshot.js";
import { toFriendlyErrorMessage } from "../src/desktop-protocol.js";
import {
  createHostFeatureHandlers,
  createReaderFeatureHandlers,
  type HostModeServices,
  withAssistantCancel,
} from "../src/feature-handlers.js";
import {
  ASSISTANT_TURN_BUDGET_MS,
  FEATURE_CHANNELS,
  FEATURE_READER_COMMANDS,
  FEATURE_WRITER_COMMANDS,
  hostTimeout,
} from "../src/feature-protocol.js";
import { paramsObject } from "../src/feature-validation.js";
import { ImageFileError, readImageFileNoFollow } from "../src/image-file.js";
import {
  checkWriteModeGuard,
  MODE_SWITCHED_MESSAGE,
  ModeSwitchedError,
  stripReadRoutingKeys,
  validateDroppedImage,
} from "../src/mode-guard.js";
import { ensureDemoLedgerSeeded, findForbiddenTechnicalTerms } from "../src/portfolio-view.js";
import { EVIDENCE_UNSAVED_MESSAGE, readScreenshotFile, ScreenshotHostService } from "../src/screenshot-service.js";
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
      taskRunsFile: layout.taskRunsFile,
      timeZone: TZ,
      displayCurrency: () => "USD" as never,
    }),
    connectors: new ConnectorHostService({
      mode,
      connectorsFile: layout.connectorsFile,
      ledgerDb: writer.db,
      secretStore,
      probeFactory,
      timeZone: TZ,
    }),
    assistant: null,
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
  });
}

function hostHandlers(env: Env, extra: Partial<Parameters<typeof createHostFeatureHandlers>[0]> = {}) {
  return createHostFeatureHandlers({
    getServices: async () => env.services,
    onSourcesChanged: () => {},
    stubProviders: true,
    timeZone: TZ,
    ...extra,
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
    const chatReader = createChatReaderHandlers(env.dataDir);
    const host = hostHandlers(env);
    const chatHost = createChatHostHandlers(env.dataDir, async () => {
      throw new Error("unexpected action");
    });
    const readerCommands = Object.keys({ ...reader, ...chatReader });
    expect(readerCommands.sort()).toEqual([...FEATURE_READER_COMMANDS].sort());
    expect(Object.keys({ ...host, ...chatHost }).sort()).toEqual([...FEATURE_WRITER_COMMANDS].sort());
    for (const cmd of readerCommands) expect(FEATURE_WRITER_COMMANDS as readonly string[]).not.toContain(cmd);
    for (const route of Object.values(FEATURE_CHANNELS)) {
      const list: readonly string[] = route.target === "reader" ? FEATURE_READER_COMMANDS : FEATURE_WRITER_COMMANDS;
      expect(list).toContain(route.cmd);
    }

    // The reader handle refuses writes.
    expect(() => env.reader.exec("CREATE TABLE should_fail (x INTEGER)")).toThrow();
    const before = readdirSync(env.dataDir).sort();
    await reader["notes.list"]?.({ mode: "demo" });
    await reader["advisor.lynch"]?.({ mode: "demo", instrumentId: instrumentIdOf(env.reader, "AAPL") });
    await reader["advisor.reports"]?.({ mode: "demo" });
    await reader["sources.list"]?.({ mode: "demo" });
    chatReader["chat.list"]({ mode: "demo" });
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
    // Writer commands go through the mode guard; reader commands drop every routing key (mode, path, …).
    expect(block).toContain('route.target === "host" ? guardWrite(rawParams) : stripReadRoutingKeys(rawParams)');
    // The ledger is fixed by main (never by the window); writes are additionally bound to the checked generation.
    expect(block).toContain('route.target === "host" || route.cmd.startsWith("chat.") ? await forActiveEpoch(send)');
    expect(main).toMatch(
      /ipcMain\.handle\("files:pick-screenshots", async \(event, rawParams\?: unknown\) => \{\s*assertTrustedSender\(event\);[\s\S]{0,200}guardWrite\(rawParams\);/,
    );
    expect(main).toMatch(
      /ipcMain\.handle\("files:drop-screenshot", async \(event, payload: unknown\) => \{\s*assertTrustedSender\(event\)/,
    );
    expect(main).not.toContain("files:register-dropped");
    expect(main).toContain("sandbox: true");
    expect(main).toContain("contextIsolation: true");
    expect(main).toContain("nodeIntegration: false");
    const html = readFileSync(join(APP_DIR, "static", "index.html"), "utf8");
    // Only the screenshot preview may show pictures, and only from in-memory data (never a file or a web address).
    expect(html).toContain(
      `content="default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; base-uri 'none'; form-action 'none'"`,
    );
  });

  it("validates every command against a strict allow-list", async () => {
    const env = await demoEnv();
    const host = hostHandlers(env);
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
    await expect(call(() => host["advisor.ask"]?.({ mode: "demo", question: "" }))).rejects.toThrow();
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
    expect(Number(view.scoreText)).toBeGreaterThanOrEqual(0);
    expect(Number(view.scoreText)).toBeLessThanOrEqual(10);
    expect(view.scoreUnit).toBe("/ 10 分");
    expect(view.blocked).toBe(false);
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
      const answer = await qa.answer(q, knownAt);
      expect(answer.verified).toBe(true);
      expect(answer.answered).toBe(true);
      expect(answer.footer).toContain("数据截止至");
      expect(answer.modeLabel).toBe(OFFLINE_QA_LABEL);
      expect(answer.engine).toBe("offline");
      for (const para of answer.paragraphs) {
        for (const seg of para) if (seg.type === "fact") expect(answer.factDetails[seg.factId]).toBeDefined();
      }
      expectPlainLanguage({ ...answer, factDetails: Object.values(answer.factDetails) });
    }
    const unknown = await qa.answer("明天会下雨吗", knownAt);
    expect(unknown.answered).toBe(false);
    expect(unknown.modeLabel).toBe(OFFLINE_QA_LABEL);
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
      "notes-conversation.ts",
      "connector-service.ts",
      "screenshot-service.ts",
      "feature-handlers.ts",
      "feature-validation.ts",
      "demo-features.ts",
      "mode-guard.ts",
      "image-file.ts",
      "data-layout.ts",
      "chat-service.ts",
      "chat-progress.ts",
      "external-link.ts",
    ]) {
      const source = readFileSync(join(APP_DIR, "src", file), "utf8");
      const literals = Array.from(source.matchAll(/"([^"\n]*)"|`([^`]*)`/g), (m) => m[1] ?? m[2] ?? "").filter((s) =>
        /[一-鿿]/.test(s),
      );
      // `[fact:${id}]` markers are turned into source chips before anything is shown.
      // Code inside `${…}` is not visible text (the values it produces are checked on the views themselves).
      const text = literals
        .join("\n")
        .replace(/\[fact:\$\{[^}]+\}\]/g, "")
        .replace(/\$\{[^}]*\}/g, "");
      expect({ file, hits: findP7ForbiddenTerms(text) }).toEqual({ file, hits: [] });
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// P7-a review round 1: one targeted regression group per finding (P1-1 … P1-5, P2-1 … P2-3).
// ---------------------------------------------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

/** Calendar day in Asia/Shanghai (UTC+8, no daylight saving). */
function shanghaiDate(ms: number): string {
  return new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function srcOf(...parts: string[]): string {
  return readFileSync(join(APP_DIR, ...parts), "utf8");
}

function samplePng(): Uint8Array {
  return buildDemoSamplePage(1, instantFromDate(new Date())).bytes;
}

describe("[P7-a review] regressions", () => {
  it("P1-1: a write from a page of the previous ledger never lands in the other ledger", () => {
    // Main's guard: only the exact mode + generation the page acted on passes; routing keys from the window are dropped.
    const active = { mode: "demo" as const, epoch: 3 };
    const passed = checkWriteModeGuard(
      { id: 101, expectedMode: "demo", modeEpoch: 3, mode: "live", path: "/x/chaosland.db" },
      active,
    );
    expect(passed).toEqual({ id: 101 });
    // A 删除来源 / 保存设置 click from the 正式 page that was still on screen while switching to 演示.
    expect(() => checkWriteModeGuard({ id: 101, expectedMode: "live", modeEpoch: 1 }, active)).toThrow(ModeSwitchedError);
    expect(() =>
      checkWriteModeGuard({ displayCurrency: "USD", expectedMode: "live", modeEpoch: 1 }, { mode: "live", epoch: 5 }),
    ).toThrow(MODE_SWITCHED_MESSAGE);
    // Same mode but an older generation (演示 → 正式 → 演示): still refused.
    expect(() => checkWriteModeGuard({ expectedMode: "demo", modeEpoch: 1 }, active)).toThrow(ModeSwitchedError);
    // No guard at all, or a malformed one, is refused too (no silent default to the active ledger).
    expect(() => checkWriteModeGuard({ id: 101 }, active)).toThrow(ModeSwitchedError);
    expect(() => checkWriteModeGuard(undefined, active)).toThrow(ModeSwitchedError);
    expect(() => checkWriteModeGuard({ expectedMode: "demo", modeEpoch: "3" }, active)).toThrow(ModeSwitchedError);
    expect(() => checkWriteModeGuard([1], active)).toThrow();
    // Reads never choose a ledger either.
    expect(stripReadRoutingKeys({ q: 1, mode: "live", path: "/etc", expectedMode: "live", modeEpoch: 9 })).toEqual({ q: 1 });

    // Main: every writer route (features, settings, sync) goes through the guard; a switch bumps the generation
    // before the switch starts and forgets picked pictures.
    const main = srcOf("src", "main.ts");
    expect(main).toContain("const params = guardWrite(rawParams) as SettingsUpdateParams;");
    expect(main).not.toContain("params?.mode ?? activeMode");
    expect(main).toMatch(
      /"host:sync-trigger", async \(event, rawParams\?: unknown\) => \{\s*assertTrustedSender\(event\);\s*guardWrite\(rawParams\);/,
    );
    const activate = main.slice(
      main.indexOf('ipcMain.handle("host:demo-activate"'),
      main.indexOf('ipcMain.handle("host:demo-exit"'),
    );
    expect(activate.indexOf("activeModeEpoch += 1")).toBeLessThan(activate.indexOf("await requestDesktopWriter"));
    expect(activate).toContain("pickedFiles.clear()");
    expect(main.slice(main.indexOf('ipcMain.handle("host:demo-exit"'))).toContain("activeModeEpoch += 1");

    // Preload: every writer method is guarded, and nothing is sent while switching.
    const preload = srcOf("src", "preload.cts");
    expect(preload).toMatch(/const host = \(cmd: string\) => \(params\?: Record<string, unknown>\) => guarded\(`feature:host:/);
    expect(preload).toContain('updateSettings: (params: Record<string, unknown>) => guarded("host:settings-update", params)');
    expect(preload).toContain('activateDemoMode: () => switchMode("host:demo-activate")');
    expect(preload).toMatch(/if \(switching\) throw new Error\(MODE_SWITCHED_MESSAGE\);/);

    // Page: actions carry the pair of the ledger they were rendered for; results that come back after a switch
    // are dropped.
    const renderer = srcOf("static", "renderer.js");
    expect(renderer).toContain("state.settingsGuard = renderedModeGuard();");
    expect(renderer).toContain("const guard = state.settingsGuard;");
    expect(renderer).toContain("api.updateSettings({ displayCurrency, dailySnapshotTime, ...guard })");
    expect(renderer).toContain("sources: guardNamespace(rawApi.sources)");
    const sourcesJs = srcOf("static", "sources.js");
    expect(sourcesJs).toContain("const rendered = renderedModeGuard();");
    expect(sourcesJs).toContain("api.sources.remove({ id: s.id, ...rendered })");
    expect(sourcesJs).toContain("api.sources.test({ id: s.id, ...rendered })");
    const common = srcOf("static", "feature-common.js");
    expect(common).toContain("if (features.epoch !== startedEpoch || features.switching) return undefined;");
  });

  it("P1-2: data-source numbers are never reused, updates are serialized, and a dangerous re-check disables the source", async () => {
    let dangerousNow = false;
    const toggling: ProbeFactory = async (input) => {
      const base = await demoProbeFactory(input);
      return dangerousNow && base.ok
        ? { ...base, permissionAudit: auditKeyPermissions(input.kind, ["read", "trade", "withdraw"]) }
        : base;
    };
    const env = await liveEnv(toggling);
    const svc = env.services.connectors;
    const add = (name: string) =>
      svc.add({ kind: "binance", name, host: null, port: null, credentials: { apiKey: `k-${name}`, secretKey: "s" } });

    // Remove the source with the largest number (here: the only one) and add again: a new number, never 100 again.
    const first = await add("一号");
    const firstId = first.sources.sources[0]?.id as number;
    await svc.remove(firstId);
    const second = await add("二号");
    const secondId = second.sources.sources.find((s) => s.name === "二号")?.id as number;
    expect(secondId).toBeGreaterThan(firstId);
    const onDisk = JSON.parse(readFileSync(env.layout.connectorsFile, "utf8"));
    expect(onDisk.version).toBe(2);
    expect(onDisk.nextSourceId).toBeGreaterThan(secondId);

    // Concurrent adds (double click / two windows) get distinct numbers and both are kept.
    const [a, b] = await Promise.all([add("三号"), add("四号")]);
    const ids = readSources(env.layout.connectorsFile).map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(a.saved && b.saved).toBe(true);
    expect(ids).toHaveLength(3);

    // An old (version 1) list is upgraded without ever handing out a number already used in it.
    const legacyDir = tempDir();
    const legacyFile = join(legacyDir, "connectors.json");
    writeFileSync(legacyFile, JSON.stringify([{ ...readSources(env.layout.connectorsFile)[0], id: 130 }]));
    expect(readSourcesFile(legacyFile).nextSourceId).toBe(131);
    // Numbers the ledger already recorded (e.g. accounts bound to a removed source) are skipped as well.
    const fakeLedger = new DatabaseSync(":memory:");
    openHandles.push(fakeLedger);
    fakeLedger.exec("CREATE TABLE account_binding (connector_id INTEGER); INSERT INTO account_binding VALUES (250);");
    expect(ledgerUsedSourceIdFloor(fakeLedger)).toBe(250);
    const withLedger = new ConnectorHostService({
      mode: "live",
      connectorsFile: legacyFile,
      ledgerDb: fakeLedger,
      secretStore: new InMemorySecretStore(),
      probeFactory: demoProbeFactory,
      timeZone: TZ,
    });
    const afterLedger = await withLedger.add({
      kind: "binance",
      name: "五号",
      host: null,
      port: null,
      credentials: { apiKey: "k", secretKey: "s" },
    });
    expect(afterLedger.sources.sources.find((s) => s.name === "五号")?.id).toBe(251);

    // Re-check finds trading / withdrawal rights → disabled at once, the old 只读 mark is gone, sync skips it.
    const target = readSources(env.layout.connectorsFile).find((s) => s.name === "二号");
    expect(target?.auditStatus).toBe("verified_readonly");
    dangerousNow = true;
    let rebuilt = 0;
    const host = hostHandlers(env, { onSourcesChanged: () => (rebuilt += 1) });
    const checked = (await host["sources.test"]?.({ mode: "live", id: target?.id })) as {
      message: string;
      sources: { sources: { id: number; enabled: boolean; dangerWarning: string | null; permissionLabel: string }[] };
    };
    expect(rebuilt).toBe(1);
    expect(checked.message).toMatch(/危险/);
    const view = checked.sources.sources.find((s) => s.id === target?.id);
    expect(view?.enabled).toBe(false);
    expect(view?.dangerWarning).toMatch(/已停用/);
    const stored = readSources(env.layout.connectorsFile).find((s) => s.id === target?.id);
    expect(stored?.auditStatus).toBe("dangerous");
    expect(stored?.enabled).toBe(false);
    expect(svc.syncableSources().map((s) => s.id)).not.toContain(target?.id);
    // A later clean check never brings back the old 只读 mark of a disabled source.
    dangerousNow = false;
    await svc.test(target?.id as number);
    const again = readSources(env.layout.connectorsFile).find((s) => s.id === target?.id);
    expect(again?.enabled).toBe(false);
    expect(svc.syncableSources().map((s) => s.id)).not.toContain(target?.id);
    expectPlainLanguage(checked);
  });

  it("P1-3: pictures are bound to the picked file's opened handle; links and hard-link aliases are refused everywhere", async () => {
    const dir = tempDir();
    const png = samplePng();
    const real = join(dir, "shot.png");
    writeFileSync(real, png);
    expect(readImageFileNoFollow(real)).toEqual(png);
    expect(readScreenshotFile(real)).toEqual(png);
    // The file itself is a link.
    const fileLink = join(dir, "link.png");
    symlinkSync(real, fileLink);
    expect(() => readImageFileNoFollow(fileLink)).toThrow(ImageFileError);
    // A folder on the way is a link.
    mkdirSync(join(dir, "inner"));
    writeFileSync(join(dir, "inner", "deep.png"), png);
    symlinkSync(join(dir, "inner"), join(dir, "alias"));
    expect(() => readImageFileNoFollow(join(dir, "alias", "deep.png"))).toThrow(/快捷方式/);
    expect(() => readScreenshotFile(join(dir, "alias", "deep.png"))).toThrow(HostCommandError);
    // A hard-link alias (the same file under a second name, e.g. a ledger file renamed to .png).
    const hard = join(dir, "hard.png");
    linkSync(real, hard);
    expect(() => readImageFileNoFollow(hard)).toThrow(/别名/);
    expect(() => readImageFileNoFollow(real)).toThrow(/别名/);
    // Not normalized / not a picture.
    expect(() => readImageFileNoFollow(`${dir}/inner/../inner/deep.png`)).toThrow(ImageFileError);
    writeFileSync(join(dir, "fake.png"), "not a picture");
    expect(() => readImageFileNoFollow(join(dir, "fake.png"))).toThrow(/PNG/);

    // Dropped pictures: only bytes, never a location string.
    expect(() => validateDroppedImage({ name: "x.png", path: "/etc/passwd" })).toThrow();
    expect(() => validateDroppedImage({ name: "x.png", bytes: "/Users/me/chaosland.db" })).toThrow();
    expect(() => validateDroppedImage({ name: "x.png", bytes: new TextEncoder().encode("SQLite format 3") })).toThrow();
    expect(validateDroppedImage({ name: "../../a/b.png", bytes: png }).name).toBe("....ab.png");

    // The writer command accepts picture bytes only; a location is an unknown field.
    const env = await liveEnv(demoProbeFactory);
    const host = hostHandlers(env);
    const draft = env.services.screenshot.createDraft({ newAccountLabel: "我的手动账户" });
    await expect(host["screenshot.file"]?.({ mode: "live", draftId: draft.draftId, path: real })).rejects.toThrow(
      /不支持的参数字段/,
    );

    // Main: picked files are read immediately through the hardened reader; no location is kept or forwarded.
    const main = srcOf("src", "main.ts");
    expect(main).toContain("bytes = readImageFileNoFollow(filePath);");
    expect(main).not.toMatch(/params\.path\s*=/);
    expect(main).not.toContain('kind: "path"');
    expect(srcOf("src", "preload.cts")).not.toContain("getPathForFile");

    // Data folder: a demo file that is a link to, or a hard link of, a live file is refused before opening.
    const data = tempDir();
    const live = ledgerLayout(data, "live");
    const demo = ledgerLayout(data, "demo");
    writeFileSync(live.dbPath, "live ledger");
    assertSafeDataLayout(data);
    symlinkSync(live.dbPath, demo.dbPath);
    expect(() => assertSafeDataLayout(data)).toThrow(DataLayoutError);
    rmSync(demo.dbPath);
    linkSync(live.dbPath, demo.dbPath);
    expect(() => assertSafeDataLayout(data)).toThrow(DataLayoutError);
    rmSync(demo.dbPath);
    // Notes / reports folders that lead outside the data folder.
    const outside = tempDir();
    symlinkSync(outside, demo.notesDir);
    expect(() => assertSafeDataLayout(data)).toThrow(DataLayoutError);
    rmSync(demo.notesDir);
    symlinkSync(live.reportsDir.replace(/reports$/, "notes-missing"), demo.reportsDir);
    expect(() => assertSafeDataLayout(data)).toThrow(DataLayoutError);
    rmSync(demo.reportsDir);
    assertSafeDataLayout(data);
    // Settings / source lists: a planted link or a hard-link alias is read as "nothing there", never followed.
    const secretOutside = join(outside, "other.json");
    writeFileSync(secretOutside, JSON.stringify([{ id: 1, kind: "binance", name: "外部", secretRefs: {} }]));
    symlinkSync(secretOutside, demo.connectorsFile);
    expect(readStructuredFile(demo.connectorsFile, "fallback", (v): v is string => typeof v === "string")).toBe("fallback");
    // The planted list is never followed; it counts as damaged (never as empty), so no number is handed out.
    expect(() => readSources(demo.connectorsFile)).toThrow(SourcesFileDamagedError);
    rmSync(demo.connectorsFile);
    linkSync(secretOutside, demo.connectorsFile);
    expect(() => readSources(demo.connectorsFile)).toThrow(SourcesFileDamagedError);
  });

  it("P1-4: a failed source check is blocked on the server; history uses the thesis as known then and opens the cited version", async () => {
    const env = await demoEnv();
    const aapl = instrumentIdOf(env.reader, "AAPL");
    const knownAt = instantFromDate(new Date());
    // Source check fails → no score, items, text, sources or thesis references leave the server.
    const blocked = evaluateLynchView(env.reader, {
      mode: "demo",
      instrumentId: aapl,
      knownAt,
      category: null,
      timeZone: TZ,
      verifier: (...args) => ({ ...verifyLynchReport(...args), valid: false }),
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.verified).toBe(false);
    expect(blocked.scoreText).toBe("—");
    expect(blocked.blocks).toEqual([]);
    expect(blocked.sections).toEqual([]);
    expect(blocked.falsifiers).toEqual([]);
    expect(blocked.factDetails).toEqual({});
    expect(blocked.thesisRevision).toBeNull();
    expect(JSON.stringify(blocked)).not.toMatch(/\[fact:|note:\/\//);
    expect(blocked.blockedReason).toContain("不能保存");
    expectPlainLanguage(blocked);
    expect(srcOf("src", "advisor-service.ts")).toContain("if (!view.verified || view.blocked)");

    // History: a thesis version saved after the evaluation time is never used.
    const ctx = { mode: "demo" as const, db: env.reader, notesDir: env.layout.notesDir, timeZone: TZ, now: () => new Date() };
    const current = getNote(ctx, { instrument: "AAPL", archived: false, revision: null });
    const then = instantFromDate(new Date());
    const future = new Date(Date.now() + 10 * DAY_MS);
    const laterCog = new CognitionHostService({
      mode: "demo",
      ledger: { db: env.writer.db, repo: env.writer.repo },
      notesDir: env.layout.notesDir,
      timeZone: TZ,
      now: () => future,
    });
    const form = current.form;
    if (!form) throw new Error("demo thesis missing");
    const later = laterCog.save({ ...form, buyThesis: `${form.buyThesis}（十天后改写）` }, current.revision);
    expect(later.revision).toBeGreaterThan(current.revision as number);
    expect(thesisInputFromLedger(env.reader, "AAPL", then)?.revision).toBe(current.revision);
    expect(thesisInputFromLedger(env.reader, "AAPL", instantFromDate(new Date(future.getTime() + 1000)))?.revision).toBe(
      later.revision,
    );
    expect(thesisInputFromLedger(env.reader, "AAPL", "2000-01-01T00:00:00.000Z" as never)).toBeNull();
    const historic = evaluateLynchView(env.reader, {
      mode: "demo",
      instrumentId: aapl,
      knownAt: then,
      category: null,
      timeZone: TZ,
    });
    expect(historic.thesisRevision).toBe(current.revision);
    for (const s of historic.sections)
      for (const g of s.segments) if (g.type === "note") expect(g.revision).toBe(current.revision);

    // A cited version opens as that exact version, even after the thesis was changed and archived.
    const cog = env.services.cognition;
    const msft = {
      instrument: "MSFT",
      status: "holding" as const,
      since: null,
      reviewBy: null,
      falsifiers: [],
      buyThesis: "第一版的买入理由",
      assumptions: "",
      sellCriteria: "",
    };
    const base = getNote(ctx, { instrument: "MSFT", archived: false, revision: null });
    const v1 = cog.save(msft, base.found ? (base.revision as number) : 0);
    cog.save({ ...msft, buyThesis: "第二版的买入理由" }, v1.revision);
    cog.archive("MSFT");
    const ref = getNoteRef(ctx, { instrument: "MSFT", revision: v1.revision });
    expect(ref.revision).toBe(v1.revision);
    expect(ref.form?.buyThesis).toBe("第一版的买入理由");
    expect(ref.archivedNow).toBe(true);
    expect(ref.referenceLabel).toContain("历史已归档版本");
    expectPlainLanguage(ref);
    const reader = readerHandlers(env);
    const viaCommand = (await reader["notes.ref"]?.({ mode: "demo", instrument: "MSFT", revision: v1.revision })) as {
      revision: number;
    };
    expect(viaCommand.revision).toBe(v1.revision);
    expect(srcOf("static", "notes.js")).toContain("api.notes.ref({ instrument, revision })");
  });

  it("P1-5: formal pictures, questions and suggestions use only the locked local assistant, with honest fallbacks", async () => {
    // The bridge only starts the unmodified assistant through the lock, never handles login data, never hides it.
    const bridge = srcOf("src", "ai-bridge.ts");
    expect(bridge).toContain("buildAdapterLaunchConfig(");
    expect(bridge).toContain("LockedAcpSession.spawn(");
    // Never passed as an argument (it is only mentioned in comments; the lock itself also rejects it).
    expect(bridge).not.toMatch(/["']--hide-claude-auth/);
    expect(bridge).not.toMatch(/Keychain|SecretStore|apiKey|ANTHROPIC_API_KEY|\.claude\//);
    expect(bridge).toContain("verifyNumericProvenance(");
    expect(srcOf("src", "host-entry.ts")).toMatch(/mode === "live" && !isSmoke\s*\?\s*new AssistantBridge/);

    // The assistant's picture reply is untrusted: the fingerprint comes from the picture, cells stay raw text, and
    // anything that is not plainly a number on screen is marked unreadable (a block that can never be waived).
    const env = await liveEnv(demoProbeFactory);
    const shot = env.services.screenshot;
    const png = samplePng();
    const sha = createHash("sha256").update(png).digest("hex");
    const reply = `识别结果如下：${JSON.stringify({
      broker: "某券商",
      account: "我的账户",
      positions: [
        { market: "HK", name: "腾讯控股", currency: "HKD", qty: "100", price: "300.00", marketValue: "30,000.00", legible: true },
        {
          market: "OTHER",
          name: "小米集团-W",
          currency: "HKD",
          qty: "1O0O; DROP",
          price: null,
          marketValue: "2,000.00",
          legible: true,
        },
      ],
    })}`;
    const parsed = transcriptionFromReply(reply, { sha256: sha, at: instantFromDate(new Date()) });
    expect(parsed?.source.fileSha256).toBe(sha);
    expect(parsed?.positions[1]?.market).toBe("OTHER");
    expect(parsed?.positions[1]?.fields.qty?.legible).toBe(false);
    expect(parsed?.positions[0]?.fields.marketValue?.parsed).toBeNull();
    expect(transcriptionFromReply("抱歉，我看不清", { sha256: sha, at: instantFromDate(new Date()) })).toBeNull();

    const before = captureCount(env.writer.db);
    let view = shot.createDraft({ newAccountLabel: "我的手动账户" });
    view = await shot.addImage(view.draftId, png, "持仓.png", {
      kind: "ready",
      label: "本机 AI 助手",
      transcribe: async (input) => {
        const t = transcriptionFromReply(reply, { sha256: input.sha256, at: input.at });
        if (!t) throw new Error("unusable");
        return t;
      },
    });
    expect(view.notice).toContain("已由本机 AI 助手识别");
    expect(view.rows).toHaveLength(2);
    expect(view.canCommit).toBe(false);
    // Every row must be confirmed by the user; the unreadable cell is a block that cannot be waived.
    expect(view.rows.every((r) => r.status !== "confirmed")).toBe(true);
    expect(view.rows.flatMap((r) => r.findings).some((f) => !f.waivable)).toBe(true);
    expect(() => shot.commit(view.draftId)).toThrow(HostCommandError);
    expect(captureCount(env.writer.db)).toBe(before);
    // The formal ledger never reads a known demo sample through the demo shortcut.
    expect(view.pages[0]?.label).not.toContain("示例");

    // Assistant fails / is not ready / answers for another picture → the picture is kept and typed in by hand,
    // with a plain notice saying so (never a fake result).
    const failing = shot.createDraft({ newAccountLabel: "我的手动账户" });
    const v2 = await shot.addImage(failing.draftId, png, "持仓.png", {
      kind: "ready",
      label: "本机 AI 助手",
      transcribe: async () => {
        throw new Error("assistant crashed");
      },
    });
    expect(v2.rows).toHaveLength(0);
    expect(v2.pendingImages).toHaveLength(1);
    expect(v2.notice).toContain("本机 AI 助手未能识别");
    const mismatch = shot.createDraft({ newAccountLabel: "我的手动账户" });
    const v3 = await shot.addImage(mismatch.draftId, png, "持仓.png", {
      kind: "ready",
      label: "本机 AI 助手",
      transcribe: async (input) => transcriptionFromReply(reply, { sha256: "0".repeat(64), at: input.at }) as never,
    });
    expect(v3.rows).toHaveLength(0);
    expect(v3.notice).toContain("对不上");
    // Through the command (assistant not ready in this run): honest reason, picture kept for manual entry.
    const host = hostHandlers(env);
    const viaCommand = (await host["screenshot.file"]?.({
      mode: "live",
      draftId: shot.createDraft({ newAccountLabel: "我的手动账户" }).draftId,
      imageBase64: Buffer.from(png).toString("base64"),
      name: "持仓.png",
    })) as { notice: string; pendingImages: unknown[]; rows: unknown[] };
    expect(viaCommand.notice).toContain("本机 AI 不可用");
    expect(viaCommand.pendingImages).toHaveLength(1);
    expect(viaCommand.rows).toHaveLength(0);
    expectPlainLanguage(viaCommand);

    // Questions and suggestions: a ready assistant that fails falls back to the local fixed rules, said plainly.
    const failingAssistant = {
      available: () => true,
      ask: async () => {
        throw new Error("assistant crashed");
      },
      suggest: async () => {
        throw new Error("assistant crashed");
      },
      transcribe: async () => {
        throw new Error("assistant crashed");
      },
    } as unknown as AssistantBridge;
    const services: HostModeServices = { ...env.services, assistant: failingAssistant };
    const ready = createHostFeatureHandlers({
      getServices: async () => services,
      onSourcesChanged: () => {},
      stubProviders: false,
      timeZone: TZ,
      detect: async () => [{ provider: "claude", statusCode: "logged_in", statusLabel: "已登录" as never, executable: "claude" }],
    });
    const answer = (await ready["advisor.ask"]?.({ mode: "live", question: "我现在一共有多少钱？" })) as QaAnswer;
    expect(answer.engine).toBe("offline");
    expect(answer.modeLabel).toBe(OFFLINE_QA_LABEL);
    expect(answer.usage).toContain("本机 AI 未响应");
    await expect(ready["advisor.ask"]?.({ mode: "live", question: "   " })).rejects.toThrow(/问题不能为空/);
    env.services.cognition.save(
      {
        instrument: "MSFT",
        status: "holding",
        since: null,
        reviewBy: null,
        falsifiers: [],
        buyThesis: "云业务增长快",
        assumptions: "",
        sellCriteria: "",
      },
      0,
    );
    const suggested = (await ready["notes.suggest"]?.({ mode: "live", instrument: "MSFT" })) as { message: string };
    expect(suggested.message).toContain("本机 AI 未响应");
    expect(suggested.message).toContain("本地规则");
    const pictureFallback = (await ready["screenshot.file"]?.({
      mode: "live",
      draftId: shot.createDraft({ newAccountLabel: "我的手动账户" }).draftId,
      imageBase64: Buffer.from(png).toString("base64"),
    })) as { notice: string; rows: unknown[] };
    expect(pictureFallback.notice).toContain("本机 AI 助手未能识别");
    expect(pictureFallback.rows).toHaveLength(0);
    // Assistant not ready at all in the formal ledger: the suggestions say so.
    const notReady = (await hostHandlers(env)["notes.suggest"]?.({ mode: "live", instrument: "MSFT" })) as { message: string };
    expect(notReady.message).toContain("本机 AI 不可用");
  });

  it("P2-1: the reader never writes, changes permissions or starts other programs", async () => {
    const reader = srcOf("src", "reader-entry.ts");
    for (const forbidden of [
      "ensurePrivateDir(",
      "mkdirSync",
      "writeFileSync",
      "chmodSync",
      "child_process",
      "spawn(",
      "detectProviders",
      "stubProviders",
      "AssistantBridge",
    ]) {
      expect({ forbidden, found: reader.includes(forbidden) }).toEqual({ forbidden, found: false });
    }
    expect(reader).toContain("assertSafeDataLayout(dataDir);");
    const handlers = srcOf("src", "feature-handlers.ts");
    const readerPart = handlers.slice(
      handlers.indexOf("export function createReaderFeatureHandlers"),
      handlers.indexOf("export type HostModeServices"),
    );
    expect(readerPart).not.toContain("detectProviders");
    expect(readerPart).not.toContain("loadProviders");
    // Checking the local assistants and asking questions are writer-side commands now.
    expect(FEATURE_READER_COMMANDS as readonly string[]).not.toContain("advisor.providers");
    expect(FEATURE_READER_COMMANDS as readonly string[]).not.toContain("advisor.ask");
    expect(FEATURE_WRITER_COMMANDS as readonly string[]).toContain("advisor.providers");
    expect(FEATURE_WRITER_COMMANDS as readonly string[]).toContain("advisor.ask");
    // Behaviour: a full pass over every reader command leaves the data folder byte-for-byte unchanged.
    const env = await demoEnv();
    const snapshot = () =>
      readdirSync(env.dataDir, { recursive: true })
        .map(String)
        .sort()
        .map((f) => {
          const st = lstatSync(join(env.dataDir, f));
          return `${f}:${st.mode}:${st.isFile() ? st.size : 0}:${st.mtimeMs}`;
        });
    const before = snapshot();
    const r = readerHandlers(env);
    await r["notes.list"]?.({ mode: "demo" });
    await r["advisor.candidates"]?.({ mode: "demo" });
    await r["advisor.lynch"]?.({ mode: "demo", instrumentId: instrumentIdOf(env.reader, "AAPL") });
    await r["advisor.reports"]?.({ mode: "demo" });
    await r["advisor.tasks"]?.({ mode: "demo" });
    await r["sources.list"]?.({ mode: "demo" });
    await r["screenshot.accounts"]?.({ mode: "demo" });
    expect(snapshot()).toEqual(before);
  });

  it("P2-2: planned runs missed during sleep are caught up once each, labelled 补跑, and never duplicated by a crash", async () => {
    const env = await demoEnv();
    const aapl = instrumentIdOf(env.reader, "AAPL");
    const d0 = shanghaiDate(Date.now() + 2 * DAY_MS);
    const base = Date.parse(`${d0}T04:00:00.000Z`); // 12:00 in Shanghai on day d0
    const plannedAt = (k: number) => Date.parse(`${shanghaiDate(base + k * DAY_MS)}T01:00:00.000Z`); // 09:00 on d0+k
    const advisorAt = (dir: string, clock: { now: number }, extra: Partial<AdvisorHostOptions> = {}) =>
      new AdvisorHostService({
        mode: "demo",
        db: env.writer.db,
        openReadOnly: () => {
          const db = openLedgerReader(env.layout.dbPath);
          openHandles.push(db);
          return db;
        },
        reportsDir: join(dir, "reports"),
        tasksFile: join(dir, "tasks.json"),
        taskRunsFile: join(dir, "task-runs.json"),
        timeZone: TZ,
        displayCurrency: () => "USD" as never,
        now: () => new Date(clock.now),
        ...extra,
      });

    // Slept for three days: every missed 09:00 run is caught up once, as of its planned time, labelled 补跑.
    const dirA = tempDir();
    const clockA = { now: base };
    const advisorA = advisorAt(dirA, clockA);
    const taskA = advisorA.addTask({ kind: "lynch", instrumentId: aapl, category: null, question: null, time: "09:00" }).tasks[0];
    if (!taskA) throw new Error("no task");
    clockA.now = base + 3 * DAY_MS;
    expect(await advisorA.runDueTasks()).toBe(3);
    for (const k of [1, 2, 3]) {
      const date = shanghaiDate(base + k * DAY_MS);
      const report = getReport(join(dirA, "reports"), slotReportId(taskA.id, date));
      expect(report.slot).toEqual({ date, catchUp: true });
      expect(report.title).toContain(`（补跑 ${date}）`);
      expect(report.knownAt).toBe(instantFromDate(new Date(plannedAt(k))));
    }
    expect(advisorA.taskRuns().map((r) => r.status)).toEqual(["ok", "ok", "ok"]);
    // Running again (or a second timer tick at the same time) adds nothing.
    const [x, y] = await Promise.all([advisorA.runDueTasks(), advisorA.runDueTasks()]);
    expect(x + y).toBe(0);
    expect(listReports("demo", join(dirA, "reports"), TZ).reports).toHaveLength(3);
    const listed = listTasks("demo", join(dirA, "tasks.json"), TZ, join(dirA, "task-runs.json"));
    expect(listed.tasks[0]?.recentRuns.map((r) => r.statusLabel)).toEqual(["已补跑", "已补跑", "已补跑"]);
    expectPlainLanguage(listed);

    // Away for twelve days: runs within the catch-up window run, older ones are recorded as missed.
    const dirB = tempDir();
    const clockB = { now: base };
    const advisorB = advisorAt(dirB, clockB);
    advisorB.addTask({ kind: "question", instrumentId: null, category: null, question: "我现在一共有多少钱？", time: "09:00" });
    clockB.now = base + 12 * DAY_MS;
    expect(await advisorB.runDueTasks()).toBe(7);
    const statuses = advisorB.taskRuns().map((r) => r.status);
    expect(statuses.filter((s) => s === "missed")).toHaveLength(5);
    expect(statuses.filter((s) => s === "ok")).toHaveLength(7);
    expect(base + 12 * DAY_MS - plannedAt(6)).toBeLessThanOrEqual(CATCH_UP_WINDOW_MS);

    // Crash right after a planned run's report was saved: after restart the run is marked done, never saved twice.
    const dirC = tempDir();
    const clockC = { now: base };
    let crashes = 0;
    const crashing = advisorAt(dirC, clockC, {
      afterSlotReportSaved: () => {
        crashes += 1;
        throw new SimulatedCrash("power cut");
      },
    });
    const taskC = crashing.addTask({
      kind: "question",
      instrumentId: null,
      category: null,
      question: "我持有哪些股票？",
      time: "09:00",
    }).tasks[0];
    if (!taskC) throw new Error("no task");
    clockC.now = base + DAY_MS;
    await expect(crashing.runDueTasks()).rejects.toBeInstanceOf(SimulatedCrash);
    expect(crashes).toBe(1);
    expect(crashing.taskRuns()[0]?.status).toBe("running");
    const restarted = advisorAt(dirC, clockC);
    expect(await restarted.runDueTasks()).toBe(0);
    expect(await restarted.runDueTasks()).toBe(0);
    expect(restarted.taskRuns().map((r) => r.status)).toEqual(["ok"]);
    const reportsC = listReports("demo", join(dirC, "reports"), TZ).reports;
    expect(reportsC).toHaveLength(1);
    expect(reportsC[0]?.id).toBe(slotReportId(taskC.id, shanghaiDate(base + DAY_MS)));
  });

  it("P2-3: scores and answers share one checked value and unit, keep the snapshot reference, and explain formulas in plain Chinese", async () => {
    const env = await demoEnv();
    const view = evaluateLynchView(env.reader, {
      mode: "demo",
      instrumentId: instrumentIdOf(env.reader, "AAPL"),
      knownAt: instantFromDate(new Date()),
      category: null,
      timeZone: TZ,
    });
    // The headline and every block score read exactly like their source drawer (same digits, same 「/ 10 分」).
    expect(view.factDetails[view.scoreFactId]?.summary).toBe(`${view.scoreText} / 10 分`);
    for (const b of view.blocks) {
      expect(b.scoreText).toMatch(/^\d+(\.\d)? \/ 10 分$/);
      expect(view.factDetails[b.scoreFactId]?.summary).toBe(b.scoreText);
    }
    // Item sums are points, never 「倍」.
    for (const d of Object.values(view.factDetails)) expect(d.summary).not.toMatch(/分.*倍|倍.*分/);
    // Every formula is plain Chinese.
    const formulas = Object.values(view.factDetails).flatMap((d) => d.breakdown.filter((b) => b.label === "计算方式"));
    expect(formulas.length).toBeGreaterThan(0);
    for (const f of formulas)
      expect({ formula: f.value, latin: /[A-Za-z_]/.test(f.value) }).toEqual({ formula: f.value, latin: false });
    expect(describeFormula("round(clamp(0.90*financial + 0.10*K_sub, 0, 10), 1)")).toContain("综合得分");
    expect(describeFormula("weird_thing(x_y) ** zeta")).toBe("由下方列出的数据按固定公式计算");
    expect(describeFormula("pe / earnings_growth_pct")).not.toMatch(/[A-Za-z]/);

    // Answers: a holdings number keeps the original snapshot lines it came from.
    const qa = new QaEngine({ db: env.reader, mode: "demo", timeZone: TZ, displayCurrency: "USD" as never });
    const answer = await qa.answer("我现在一共有多少钱？", instantFromDate(new Date()));
    const withAccounts = Object.values(answer.factDetails).filter((d) => d.accounts.length > 0);
    expect(withAccounts.length).toBeGreaterThan(0);
    for (const d of withAccounts) {
      for (const a of d.accounts) {
        expect(a.snapshotRef).toMatch(/^第 \d+ 号持仓快照$/);
        expect(a.accountName.length).toBeGreaterThan(0);
      }
    }
    expectPlainLanguage({ ...answer, factDetails: Object.values(answer.factDetails) });
    expectPlainLanguage({ ...view, factDetails: Object.values(view.factDetails) });
  });

  it("R2 regressions: Codex provider status alignment, empty-ledger QA guidance, and plain Futu connector copy", async () => {
    const now = new Date("2026-06-18T12:00:00Z");
    const codexOnly = toProviderViews(
      [
        { provider: "claude", executable: "claude", statusCode: "not_installed", statusLabel: "未安装" },
        { provider: "codex", executable: "codex", statusCode: "logged_in", statusLabel: "已登录" },
        { provider: "copilot", executable: "copilot", statusCode: "not_installed", statusLabel: "未安装" },
      ],
      now,
      TZ,
    );
    const codexView = codexOnly.providers.find((p) => p.provider === "codex");
    expect(codexView?.statusLabel).toBe("已安装 · 暂未开放");
    expect(codexView?.guidance).toBe("v1 仅检测安装，暂未开放对话");
    expect(codexOnly.anyReady).toBe(false);

    const env = await liveEnv(demoProbeFactory);
    const qa = new QaEngine({ db: env.reader, mode: "live", timeZone: TZ, displayCurrency: "USD" as never });
    for (const question of ["我持有哪些股票？", "我现在一共有多少钱？", "我最大的持仓是什么？"]) {
      const ans = await qa.answer(question, instantFromDate(now));
      expect(ans.answered).toBe(true);
      const joined = ans.paragraphs.flatMap((p) => p.map((s) => (s.type === "text" ? s.text : ""))).join("\n");
      expect(joined).toContain("当前账本还没有");
      expect(joined).not.toContain("$0.00");
    }

    expect(CONNECTOR_KIND_INFO["futu-opend"].description).not.toMatch(/OpenD/i);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Second review round: regressions for the seven findings (P1-1, P1-2, P1-3, P1-5, P2-1, P2-2, P2-3).
// ---------------------------------------------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** True once the process is gone (a stopped assistant must never keep running). */
async function processGone(pid: number, withinMs = 5_000): Promise<boolean> {
  const end = Date.now() + withinMs;
  while (Date.now() < end) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await sleep(50);
  }
  return false;
}

/** A very small stand-in for the page's document: enough for the page scripts' form and draft logic. */
class FakeNode {
  tag: string;
  hidden = false;
  disabled = false;
  value = "";
  textContent = "";
  type = "";
  name = "";
  className = "";
  dataset: Record<string, string> = {};
  children: FakeNode[] = [];
  #listeners = new Map<string, ((event: unknown) => unknown)[]>();
  classList = { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false };
  constructor(tag: string) {
    this.tag = tag;
  }
  get options(): FakeNode[] {
    return this.children.filter((c) => c.tag === "option");
  }
  appendChild(child: FakeNode): FakeNode {
    this.children.push(child);
    return child;
  }
  append(...nodes: FakeNode[]): void {
    for (const n of nodes) this.appendChild(n);
  }
  prepend(node: FakeNode): void {
    this.children.unshift(node);
  }
  replaceChildren(...nodes: FakeNode[]): void {
    this.children = [...nodes];
  }
  setAttribute(): void {}
  focus(): void {}
  reset(): void {
    for (const n of this.all()) if (n.tag === "input" || n.tag === "textarea") n.value = "";
  }
  all(): FakeNode[] {
    return this.children.flatMap((c) => [c, ...c.all()]);
  }
  addEventListener(type: string, fn: (event: unknown) => unknown): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), fn]);
  }
  removeEventListener(): void {}
  async fire(type: string, event: Record<string, unknown> = {}): Promise<void> {
    for (const fn of this.#listeners.get(type) ?? []) await fn({ preventDefault: () => {}, target: this, ...event });
  }
}

type PageApiCall = { readonly method: string; readonly params: Record<string, unknown> };

/** Loads the shared page helpers plus the data-source and screenshot pages into an isolated page context. */
function loadPages(
  api: Record<string, Record<string, (params?: Record<string, unknown>) => Promise<unknown>>>,
  files: readonly string[] = ["feature-common.js", "sources.js", "screenshot.js"],
) {
  const nodes = new Map<string, FakeNode>();
  const docListeners = new Map<string, ((event: { detail?: unknown }) => void)[]>();
  const banners: string[] = [];
  const el = (id: string) => {
    let n = nodes.get(id);
    if (!n) {
      n = new FakeNode(id.endsWith("-form") ? "form" : "div");
      nodes.set(id, n);
    }
    return n;
  };
  const document = {
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (text: string) => Object.assign(new FakeNode("#text"), { textContent: text }),
    addEventListener: (type: string, fn: (event: { detail?: unknown }) => void) =>
      docListeners.set(type, [...(docListeners.get(type) ?? []), fn]),
    dispatchEvent: (event: { type: string; detail?: unknown }) => {
      for (const fn of docListeners.get(event.type) ?? []) fn(event);
      return true;
    },
    querySelectorAll: (selector: string) => {
      const [scope, ...rest] = selector.split(" ");
      const root = el((scope ?? "").replace(/^#/, ""));
      const inputs = root.all().filter((n) => n.tag === "input");
      const filter = rest.join(" ");
      if (filter.includes("[data-credential]")) return inputs.filter((n) => n.dataset.credential !== undefined);
      const named = /\[name=(\w+)\]/.exec(filter);
      return named ? inputs.filter((n) => n.name === named[1]) : inputs;
    },
    querySelector: (selector: string) => document.querySelectorAll(selector)[0] ?? null,
  };
  class CustomEvent {
    type: string;
    detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) {
      this.type = type;
      this.detail = init?.detail;
    }
  }
  const context = vm.createContext({
    document,
    CustomEvent,
    api,
    state: { activeTab: "none" },
    el,
    create: (tag: string, cls = "", text = "") => Object.assign(new FakeNode(tag), { className: cls, textContent: text }),
    clear: (node: FakeNode | null) => {
      if (node) node.children = [];
    },
    showErrorBanner: (text: string) => banners.push(text),
    hideErrorBanner: () => {},
    showToast: () => {},
    extractFriendlyError: (err: unknown) => String((err as Error)?.message ?? err),
    openLineageDrawer: () => {},
    renderedModeGuard: () => ({}),
    refreshPortfolio: async () => {},
    Uint8Array,
    Map,
  });
  for (const file of files) {
    vm.runInContext(readFileSync(join(APP_DIR, "static", file), "utf8"), context, { filename: file });
  }
  const emit = (type: string, detail: unknown) => document.dispatchEvent(new CustomEvent(type, { detail }) as never);
  return {
    el,
    banners,
    context,
    run: <T>(code: string) => vm.runInContext(code, context) as T,
    switchTo: (mode: "live" | "demo", epoch: number) => {
      emit("chaosland:mode-switching", {});
      emit("chaosland:mode", { mode, epoch });
    },
    show: (mode: "live" | "demo", epoch: number) => emit("chaosland:mode", { mode, epoch }),
  };
}

describe("[P7-a review 2] regressions", () => {
  it("P1-1: ledger switch wipes every draft; forms send the ledger captured when opened; multi-picture imports stop", async () => {
    const calls: PageApiCall[] = [];
    const record =
      (method: string, result: (params: Record<string, unknown>) => unknown = () => undefined) =>
      async (params: Record<string, unknown> = {}) => {
        calls.push({ method, params });
        return result(params);
      };
    let onAddFile: (() => void) | null = null;
    const page = loadPages({
      sources: {
        list: record("sources.list", () => ({ kinds: [], sources: [], readOnlyNotice: "", isDemo: false })),
        add: record("sources.add", () => ({
          message: "已保存",
          saved: true,
          probe: { capabilitiesLabel: "", permissionLabel: "", warnings: [], dangerous: false, ok: true },
          sources: { kinds: [], sources: [], readOnlyNotice: "", isDemo: false },
        })),
      },
      screenshot: {
        accounts: record("screenshot.accounts", () => ({ accounts: [] })),
        addFile: record("screenshot.addFile", (params) => {
          onAddFile?.();
          return { draftId: params.draftId };
        }),
        pickFiles: record("screenshot.pickFiles", () => ({ files: [{ token: "t1" }, { token: "t2" }, { token: "t3" }] })),
      },
    });
    page.el("sources-form").hidden = true;
    page.show("live", 1);

    // The add-source form is opened for the formal ledger (generation 1) and filled in.
    const fillSourceForm = () => {
      const secret = Object.assign(new FakeNode("input"), { value: "typed-secret" });
      secret.dataset.credential = "apiKey";
      page.el("sources-fields").appendChild(secret);
      page.el("sources-name").value = "我的券商";
      page.el("sources-kind").value = "binance";
      return secret;
    };
    await page.el("sources-add-toggle").fire("click");
    expect(page.el("sources-form").hidden).toBe(false);
    const secret = fillSourceForm();

    // Ledger switch: the form is emptied and closed at once (typed credentials included).
    page.switchTo("demo", 2);
    expect(page.el("sources-form").hidden).toBe(true);
    expect(page.el("sources-name").value).toBe("");
    expect(secret.value).toBe("");
    expect(page.run("sources.formGuard")).toBeNull();
    // Submitting the old form anyway sends nothing.
    fillSourceForm();
    await page.el("sources-form").fire("submit");
    expect(calls.filter((c) => c.method === "sources.add")).toHaveLength(0);
    expect(page.banners.at(-1)).toContain("账本模式刚刚切换");

    // A form opened now belongs to the demo ledger (generation 2) and sends exactly that pair.
    await page.el("sources-add-toggle").fire("click");
    fillSourceForm();
    await page.el("sources-form").fire("submit");
    const added = calls.filter((c) => c.method === "sources.add");
    expect(added).toHaveLength(1);
    expect(added[0]?.params).toMatchObject({ expectedMode: "demo", modeEpoch: 2, kind: "binance", name: "我的券商" });
    // A form opened before a switch that skipped the "switching" notice is still refused (generation changed).
    await page.el("sources-add-toggle").fire("click");
    fillSourceForm();
    page.show("live", 3);
    await page.el("sources-form").fire("submit");
    expect(calls.filter((c) => c.method === "sources.add")).toHaveLength(1);

    // Screenshot draft of the formal ledger (generation 3) importing three pictures; the ledger is switched while
    // the first one is on its way → the other two are never sent, and the draft is gone.
    page.run<void>("renderShotView = (view) => { if (view) { shot.view = view; shot.draftId = view.draftId; } };");
    page.run<void>('shot.guard = { expectedMode: "live", modeEpoch: 3 }; shot.draftId = "draft-1";');
    onAddFile = () => page.switchTo("demo", 4);
    await page.el("shot-pick-btn").fire("click");
    const picks = calls.filter((c) => c.method === "screenshot.pickFiles");
    expect(picks).toHaveLength(1);
    expect(picks[0]?.params).toMatchObject({ expectedMode: "live", modeEpoch: 3 });
    const files = calls.filter((c) => c.method === "screenshot.addFile");
    expect(files).toHaveLength(1);
    expect(files[0]?.params).toMatchObject({ expectedMode: "live", modeEpoch: 3, draftId: "draft-1", fileToken: "t1" });
    expect(page.run("shot.draftId")).toBeNull();
    expect(page.run("shot.guard")).toBeNull();
    // Without a switch, every picture goes to the same draft with the same captured pair.
    onAddFile = null;
    page.run<void>('shot.guard = { expectedMode: "demo", modeEpoch: 4 }; shot.draftId = "draft-2";');
    await page.el("shot-pick-btn").fire("click");
    const later = calls.filter((c) => c.method === "screenshot.addFile").slice(1);
    expect(later.map((c) => c.params.fileToken)).toEqual(["t1", "t2", "t3"]);
    for (const c of later) expect(c.params).toMatchObject({ expectedMode: "demo", modeEpoch: 4, draftId: "draft-2" });

    // The main process checks the pair on every write, on picking and on dropping files, and drops a picked file
    // of the other ledger.
    const main = srcOf("src", "main.ts");
    expect(main).toContain('route.target === "host" || route.cmd.startsWith("chat.") ? await forActiveEpoch(send)');
    expect(main).toContain("const image = validateDroppedImage(guardWrite(payload));");
    expect(main).toMatch(/if \(picked\.epoch !== activeModeEpoch\) \{[\s\S]{0,120}throw new ModeSwitchedError\(\);/);
    expect(main).toMatch(
      /showOpenDialog[\s\S]{0,200}if \(modeSwitchInFlight \|\| activeModeEpoch !== epoch\) throw new ModeSwitchedError\(\);/,
    );
    // Every page method except plain reads carries the pair (picking and dropping pictures included).
    const renderer = srcOf("static", "renderer.js");
    expect(renderer).toMatch(/const READ_METHODS = new Set\(\[/);
    expect(renderer).not.toContain("UNGUARDED_METHODS");
    const preload = srcOf("src", "preload.cts");
    expect(preload).toContain('guarded("files:pick-screenshots", params)');
    expect(preload).toMatch(/guarded\("files:drop-screenshot"/);
  });

  it("a source that cannot be reached says why and what to do, next to the button and in view", async () => {
    // The real check against a port nobody listens on (free a moment ago).
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((r) => server.close(() => r()));
    const env = await liveEnv(realProbeFactory);
    const connector = buildConnector({
      kind: "futu-opend",
      id: 1,
      name: "富途",
      host: null,
      port: null,
      store: env.secretStore,
      refs: {},
    });
    expect(connector.transportMode).toBe("live");
    expect(connector.allowedOrigins).toEqual(["tcp://127.0.0.1:11111"]);
    const refused = await env.services.connectors.add({
      kind: "futu-opend",
      name: "富途",
      host: "127.0.0.1",
      port,
      credentials: {},
    });
    expect(refused).toMatchObject({ saved: false, message: `没有保存：连不上本机端口 ${port}` });
    expect(refused.probe.remediation).toContain("请确认已打开本机富途牛牛或 moomoo 行情程序并在软件里完成登录");
    expect(refused.probe.remediation).not.toContain("OpenD");
    expect(refused.message).not.toContain("127.0.0.1");
    expect(refused.sources.sources).toEqual([]);

    let answer: () => Promise<unknown> = async () => refused;
    let busyLabel = "";
    const page = loadPages({
      sources: {
        list: async () => refused.sources,
        add: async () => {
          busyLabel = `${page.el("sources-save-btn").disabled} ${page.el("sources-save-btn").textContent}`;
          expect(page.el("sources-probe").hidden).toBe(true);
          return answer();
        },
        test: () => answer(),
      },
    });
    const box = page.el("sources-probe");
    const shown: unknown[] = [];
    Object.assign(box, { scrollIntoView: (options: unknown) => shown.push(options) });
    const boxText = () =>
      box
        .all()
        .map((n) => n.textContent)
        .join("\n");
    page.el("sources-save-btn").textContent = "检查并保存";
    page.el("sources-form").hidden = true;
    page.show("live", 1);
    await page.el("sources-add-toggle").fire("click");
    await page.el("sources-form").fire("submit");

    expect(busyLabel).toBe("true 正在检查连接…");
    expect(page.el("sources-save-btn").disabled).toBe(false);
    expect(page.el("sources-save-btn").textContent).toBe("检查并保存");
    expect(page.el("sources-form").hidden).toBe(false);
    expect(page.el("sources-feedback").textContent).toBe("未保存，请看下方详情");
    expect(page.el("sources-feedback").className).toContain("danger-text");
    expect(box.hidden).toBe(false);
    expect(box.dataset.failed).toBe("true");
    expect(boxText()).toContain(`连不上本机端口 ${port}`);
    expect(boxText()).toContain("怎么解决：请确认已打开本机富途牛牛或 moomoo 行情程序");
    expect(boxText()).not.toContain("OpenD");
    expect(boxText()).not.toContain("127.0.0.1");
    expect(shown).toEqual([{ block: "nearest" }]);
    // The "permissions unknown" reminder would only hide the real reason.
    expect(page.el("sources-warning").hidden).toBe(true);
    expect(findP7ForbiddenTerms(boxText())).toEqual([]);

    // The request itself breaks: same places, and the banner as before.
    answer = async () => {
      throw new Error("连接检查出错，请核对后重试");
    };
    await page.el("sources-form").fire("submit");
    expect(page.el("sources-feedback").textContent).toBe("连接检查出错，请核对后重试");
    expect(boxText()).toContain("连接检查出错，请核对后重试");
    expect(boxText()).toContain("怎么解决：");
    expect(box.hidden).toBe(false);
    expect(shown).toHaveLength(2);
    expect(page.banners).toEqual(["连接检查出错，请核对后重试"]);

    // It breaks after the ledger was switched: nothing of the old ledger appears.
    answer = async () => {
      page.switchTo("demo", 2);
      throw new Error("旧账本的错误");
    };
    await page.el("sources-form").fire("submit");
    expect(box.hidden).toBe(true);
    expect(page.el("sources-feedback").textContent).toBe("");

    // Success closes the form and is no longer shown as a failure.
    page.show("live", 3);
    await page.el("sources-add-toggle").fire("click");
    answer = async () => ({
      ...refused,
      saved: true,
      message: "已添加",
      probe: { ...refused.probe, ok: true, reason: null, remediation: null },
    });
    await page.el("sources-form").fire("submit");
    expect(page.el("sources-form").hidden).toBe(true);
    expect(box.dataset.failed).toBe("false");
    expect(page.el("sources-feedback").className).not.toContain("danger-text");
  });

  it("P1-2: a dangerous source stays locked forever, a re-check stops its running sync, and a damaged list refuses adds", async () => {
    let dangerousNow = false;
    const toggling: ProbeFactory = async (input) => {
      const base = await demoProbeFactory(input);
      return dangerousNow && base.ok
        ? { ...base, permissionAudit: auditKeyPermissions(input.kind, ["read", "trade", "withdraw"]) }
        : base;
    };
    const env = await liveEnv(toggling);
    const svc = env.services.connectors;
    const added = await svc.add({
      kind: "binance",
      name: "交易所",
      host: null,
      port: null,
      credentials: { apiKey: "k", secretKey: "s" },
    });
    const id = added.sources.sources[0]?.id as number;

    // A sync step already on its way when the re-check runs is stopped at once; later steps are refused.
    const seenSignals: (AbortSignal | undefined)[] = [];
    let holdingsStarted: () => void = () => {};
    const started = new Promise<void>((r) => {
      holdingsStarted = r;
    });
    const fake = {
      id,
      kind: "binance",
      name: "交易所",
      readOnly: true,
      transportMode: "direct",
      allowedOrigins: [],
      capabilities: ["holdings", "prices"],
      probe: async () => ({ ok: true }),
      fetchHoldings: (signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          seenSignals.push(signal);
          holdingsStarted();
          signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
        }),
      fetchPrices: async (_requests: unknown, signal?: AbortSignal) => {
        seenSignals.push(signal);
        return { quotes: [] };
      },
    } as unknown as ReadOnlyConnector;
    const guarded = svc.guardConnector(fake);
    // A step called with an explicit empty signal still gets a real stop signal in the right place.
    await guarded.fetchPrices?.([], undefined);
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal);
    const inFlight = guarded.fetchHoldings?.() as Promise<unknown>;
    const inFlightResult = inFlight.then(
      () => "finished",
      (e: Error) => e.message,
    );
    await started;
    dangerousNow = true;
    const checked = await svc.test(id);
    expect(checked.probe.dangerous).toBe(true);
    expect(seenSignals[1]?.aborted).toBe(true);
    expect(await inFlightResult).toMatch(/停用|stopped/);
    await expect(guarded.fetchPrices?.([])).rejects.toThrow(/停用/);
    expect(svc.syncableSources().map((s) => s.id)).not.toContain(id);

    // Locked for good: a later clean check keeps it dangerous and off, and says so.
    dangerousNow = false;
    const again = await svc.test(id);
    expect(again.probe.dangerous).toBe(true);
    expect(again.message).toContain("永久停用");
    const stored = readSources(env.layout.connectorsFile).find((s) => s.id === id);
    expect(stored?.auditStatus).toBe("dangerous");
    expect(stored?.enabled).toBe(false);
    // A fresh service (app restart) still refuses to read it.
    const restarted = new ConnectorHostService({
      mode: "live",
      connectorsFile: env.layout.connectorsFile,
      ledgerDb: env.writer.db,
      secretStore: env.secretStore,
      probeFactory: demoProbeFactory,
      timeZone: TZ,
    });
    expect(restarted.syncableSources().map((s) => s.id)).not.toContain(id);
    await expect(restarted.guardConnector(fake).fetchPrices?.([])).rejects.toThrow(/停用/);

    // A damaged list is never treated as empty: adding is refused (no number 1 handed out again), nothing is
    // overwritten, the list says so and syncing reads nothing.
    writeFileSync(env.layout.connectorsFile, "{ damaged");
    const damagedBytes = readFileSync(env.layout.connectorsFile);
    await expect(
      svc.add({ kind: "binance", name: "新的", host: null, port: null, credentials: { apiKey: "k2", secretKey: "s2" } }),
    ).rejects.toBeInstanceOf(SourcesFileDamagedError);
    expect(readFileSync(env.layout.connectorsFile)).toEqual(damagedBytes);
    expect(() => svc.list()).toThrow(SourcesFileDamagedError);
    expect(svc.syncableSources()).toEqual([]);
    expect(() => readSourcesFile(env.layout.connectorsFile)).toThrow(SourcesFileDamagedError);
    expectPlainLanguage({ message: new SourcesFileDamagedError().message });
  });

  it("P1-3: picture files are re-checked after reading, and the evidence folder is isolated and never followed", async () => {
    // Picture reading checks the opened file again after reading and compares it with the live location.
    const image = srcOf("src", "image-file.ts");
    const afterRead = image.slice(image.indexOf("readSync("));
    expect(afterRead).toMatch(/fstatSync\(/);
    expect(afterRead).toMatch(/nlink !== 1/);
    expect(afterRead).toMatch(/realpathSync\(/);

    const env = await liveEnv(demoProbeFactory);
    const shot = env.services.screenshot;
    // The host prepares the ledger's screenshot folder; the evidence folder below it is created on first use.
    mkdirSync(env.layout.screenshotsDir, { recursive: true, mode: 0o700 });
    const evidenceDir = env.layout.screenshotEvidenceDir;
    expect(evidenceDir).toBe(join(env.layout.screenshotsDir, "evidence"));
    const record = { images: [{ sha256: "a".repeat(64) }] };

    // Normal case: written and read back inside the verified folder.
    writeStructuredFileInside(env.layout.screenshotsDir, join(evidenceDir, "capture-1.json"), record);
    expect(shot.evidenceFor(1)).toEqual(["a".repeat(64)]);
    expect(statSync(join(evidenceDir, "capture-1.json")).mode & 0o777).toBe(0o600);

    // A hard-linked evidence file (a second name somewhere else) is neither read nor overwritten.
    const outside = tempDir();
    const foreign = join(outside, "foreign.json");
    writeFileSync(foreign, JSON.stringify({ images: [{ sha256: "b".repeat(64) }] }));
    linkSync(foreign, join(evidenceDir, "capture-2.json"));
    expect(shot.evidenceFor(2)).toEqual([]);
    expect(() => writeStructuredFileInside(env.layout.screenshotsDir, join(evidenceDir, "capture-2.json"), record)).toThrow(
      DataLayoutError,
    );
    expect(JSON.parse(readFileSync(foreign, "utf8")).images[0].sha256).toBe("b".repeat(64));

    // The evidence folder replaced by a link to another place: the layout check fails, nothing is read through it
    // and nothing is written there.
    rmSync(evidenceDir, { recursive: true });
    symlinkSync(outside, evidenceDir);
    expect(() => assertSafeDataLayout(env.dataDir)).toThrow(DataLayoutError);
    expect(shot.evidenceFor(1)).toEqual([]);
    expect(() => writeStructuredFileInside(env.layout.screenshotsDir, join(evidenceDir, "capture-3.json"), record)).toThrow(
      DataLayoutError,
    );
    expect(readdirSync(outside)).toEqual(["foreign.json"]);
    expect(
      readStructuredFileInside(env.layout.screenshotsDir, join(evidenceDir, "foreign.json"), null, (v): v is null => true),
    ).toBeNull();

    // The demo ledger's evidence lives in its own folder, never inside the formal one.
    const demoLayout = ledgerLayout(env.dataDir, "demo");
    expect(demoLayout.screenshotEvidenceDir.startsWith(env.layout.screenshotsDir)).toBe(false);
    // A screenshot service pointed at the other ledger's folder refuses to touch evidence.
    const wrong = new ScreenshotHostService({
      mode: "demo",
      db: env.writer.db,
      repo: env.writer.repo,
      screenshotsDir: env.layout.screenshotsDir,
    });
    expect(wrong.evidenceFor(1)).toEqual([]);
  });

  it("P1-5: the pinned adapter is found and checked; picture turns need picture support, see no tools, and stop on time", async () => {
    // The real installed adapter: exact pinned version, its own start script, a plain system runtime (never the app).
    const pinned = LOCKED_ADAPTER_VERSIONS.claude;
    expect(pinned.packageOrBinary).toBe("@agentclientprotocol/claude-agent-acp");
    expect(pinned.exactVersion).toBe("0.118.1");
    const appPkg = JSON.parse(readFileSync(join(APP_DIR, "package.json"), "utf8"));
    expect(appPkg.dependencies["@agentclientprotocol/claude-agent-acp"]).toBe("0.118.1");
    const located = locatePinnedAdapter("claude");
    if (located) {
      expect(located.adapterVersion).toBe("0.118.1");
      expect(located.adapterEntryPath).toMatch(/claude-agent-acp[/\\]dist[/\\]index\.js$/);
      expect(located.bundledNodePath).toBeTruthy();
      expect(located.bundledNodePath).not.toMatch(/electron|\.app\/Contents\//i);
    }
    // Another version or another package is never used.
    const fakePkgDir = tempDir();
    mkdirSync(join(fakePkgDir, "dist"));
    writeFileSync(join(fakePkgDir, "dist", "index.js"), "");
    const fakePkg = (pkg: Record<string, unknown>) => {
      writeFileSync(join(fakePkgDir, "package.json"), JSON.stringify(pkg));
      return locatePinnedAdapter("claude", { resolve: () => join(fakePkgDir, "package.json"), findNode: () => "/usr/bin/true" });
    };
    const good = { name: pinned.packageOrBinary, version: "0.118.1", bin: { "claude-agent-acp": "dist/index.js" } };
    expect(fakePkg(good)?.adapterVersion).toBe("0.118.1");
    expect(fakePkg({ ...good, version: "0.118.2" })).toBeNull();
    expect(fakePkg({ ...good, version: "^0.118.1" })).toBeNull();
    expect(fakePkg({ ...good, name: "@zed-industries/claude-code-acp" })).toBeNull();
    expect(fakePkg({ ...good, bin: { "claude-agent-acp": "../elsewhere.js" } })).toBeNull();
    expect(locatePinnedAdapter("claude", { resolve: () => join(fakePkgDir, "package.json"), findNode: () => null })).toBeNull();

    // The window waits longer than the assistant's own budget (the assistant is stopped first, never the window).
    expect(hostTimeout("screenshot.file")).toBeGreaterThan(ASSISTANT_TURN_BUDGET_MS.transcribe);
    expect(hostTimeout("advisor.ask")).toBeGreaterThan(ASSISTANT_TURN_BUDGET_MS.ask);
    expect(hostTimeout("notes.suggest")).toBeGreaterThan(ASSISTANT_TURN_BUDGET_MS.suggest);
    expect(
      FEATURE_CHANNELS["chaosland:screenshot.file" as keyof typeof FEATURE_CHANNELS]?.timeoutMs ?? hostTimeout("screenshot.file"),
    ).toBe(hostTimeout("screenshot.file"));

    // Strict reading of the picture reply: nothing is guessed, nothing is silently dropped.
    const at = instantFromDate(new Date());
    const sha = "c".repeat(64);
    const page = (positions: unknown[]) => JSON.stringify({ broker: null, account: null, positions });
    const row = { market: "US", name: "苹果", currency: "USD", qty: "10", price: "190.00", marketValue: "1,900.00" };
    // Omitted `legible` is accepted only when every key cell is clean; incomplete/uncertain rows mark cells illegible.
    expect(transcriptionFromReply(page([row]), { sha256: sha, at })?.positions[0]?.fields.qty?.legible).toBe(true);
    expect(
      transcriptionFromReply(page([{ ...row, price: null, marketValue: null }]), { sha256: sha, at })?.positions[0]?.fields.qty
        ?.legible,
    ).toBe(false);
    expect(transcriptionFromReply(page([{ ...row, legible: "yes" }]), { sha256: sha, at })).toBeNull();
    expect(transcriptionFromReply(page([{ ...row, legible: true, qty: { value: 10 } }]), { sha256: sha, at })).toBeNull();
    expect(transcriptionFromReply(page([{ ...row, legible: true }, "oops"]), { sha256: sha, at })).toBeNull();
    expect(transcriptionFromReply(page([{ ...row, legible: true, market: 5 }]), { sha256: sha, at })).toBeNull();
    expect(
      transcriptionFromReply(page(Array.from({ length: 201 }, () => ({ ...row, legible: true }))), { sha256: sha, at }),
    ).toBeNull();
    const mixed = transcriptionFromReply(
      page([
        { ...row, legible: true, price: null },
        { ...row, name: null, legible: false, qty: null, marketValue: "9,9" },
      ]),
      { sha256: sha, at },
    );
    // Readable row: a null column means "not shown on screen".
    expect(mixed?.positions[0]?.fields.price).toBeUndefined();
    expect(mixed?.positions[0]?.nameLegible).toBe(true);
    // Unreadable row: every figure is unreadable (missing ones too), the name is unreadable.
    expect(mixed?.positions[1]?.fields.qty).toEqual({
      raw: null,
      parsed: null,
      decimals: null,
      source: "screen",
      legible: false,
    });
    expect(mixed?.positions[1]?.fields.marketValue?.legible).toBe(false);
    expect(mixed?.positions[1]?.nameLegible).toBe(false);
    // Through a draft: the unreadable row blocks committing and can never be waived.
    const env = await liveEnv(demoProbeFactory);
    const shot = env.services.screenshot;
    const png = samplePng();
    const pngSha = createHash("sha256").update(png).digest("hex");
    const draft = shot.createDraft({ newAccountLabel: "我的手动账户" });
    const view = await shot.addImage(draft.draftId, png, "持仓.png", {
      kind: "ready",
      label: "本机 AI 助手",
      transcribe: async (input) => {
        const t = transcriptionFromReply(
          page([
            { ...row, legible: true },
            { ...row, name: "微软", legible: false, qty: null },
          ]),
          { sha256: pngSha, at: input.at },
        );
        if (!t) throw new Error("unusable");
        return t;
      },
    });
    expect(view.canCommit).toBe(false);
    expect(view.rows.flatMap((r) => r.findings).some((f) => !f.waivable)).toBe(true);

    // Turns against a stand-in adapter (started through the lock, same rules as the real one).
    const work = tempDir();
    const logFile = join(work, "adapter.log");
    const stub = join(APP_DIR, "test", "stub-acp-adapter.mjs");
    const reply = page([{ ...row, legible: true }]);
    const toolSets: (readonly string[])[] = [];
    const bridges: AssistantBridge[] = [];
    const bridgeFor = (scenario: string, promptTimeoutMs?: number) => {
      const bridge = new AssistantBridge({
        mode: "live",
        ledgerPath: env.layout.dbPath,
        workDir: work,
        timeZone: TZ,
        displayCurrency: () => "USD" as never,
        sourceEnv: { PATH: "/usr/bin:/bin", HOME: work },
        locateAdapter: () => ({ adapterEntryPath: stub, bundledNodePath: process.execPath }),
        launchOverride: (config) => {
          toolSets.push(config.allowedMcpTools);
          expect(config.args).not.toContain("--hide-claude-auth");
          expect(Object.keys(config.env).some((k) => /ANTHROPIC|CLAUDE|TOKEN|KEY|SECRET/i.test(k))).toBe(false);
          return { ...config, args: [...config.args, "--scenario", scenario, "--log", logFile, "--reply", reply] };
        },
        ...(promptTimeoutMs ? { promptTimeoutMs } : {}),
      });
      bridges.push(bridge);
      return bridge;
    };
    const logged = () =>
      existsSync(logFile)
        ? readFileSync(logFile, "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l) as { event: string; pid?: number; method?: string })
        : [];
    const lastPid = () =>
      logged()
        .filter((e) => e.event === "start")
        .at(-1)?.pid as number;
    const picture = (signal?: AbortSignal) => ({
      bytes: png,
      sha256: pngSha,
      mediaType: "image/png" as const,
      at: instantFromDate(new Date()),
      ...(signal ? { signal } : {}),
    });
    try {
      // Normal picture turn: the reply is used, and the picture session had no ledger tools at all.
      const ok = await bridgeFor("ok").transcribe(picture());
      expect(ok.positions).toHaveLength(1);
      expect(ok.source.fileSha256).toBe(pngSha);
      expect(toolSets.at(-1)).toEqual([]);
      expect(await processGone(lastPid())).toBe(true);
      // A question turn does get the read-only ledger tools.
      await bridgeFor("ok").ask("我持有哪些股票？");
      expect(toolSets.at(-1)?.length).toBeGreaterThan(0);

      // No declared picture support → plain refusal, no prompt is ever sent.
      const before = logged().length;
      const noImage = await bridgeFor("no-image")
        .transcribe(picture())
        .catch((e: unknown) => e);
      expect(noImage).toBeInstanceOf(AssistantUserError);
      expect((noImage as AssistantUserError).userMessage).toContain("不能读图");
      expect(
        logged()
          .slice(before)
          .some((e) => e.method === "session/prompt"),
      ).toBe(false);

      // A turn that did not end normally, or updates of another session, are refused.
      await expect(bridgeFor("refusal").transcribe(picture())).rejects.toThrow(/did not end normally/);
      await expect(bridgeFor("foreign-session").transcribe(picture())).rejects.toThrow(/another session/);

      // A stuck assistant: the turn ends at its budget and the process is stopped.
      const t0 = Date.now();
      const hung = await bridgeFor("hang", 1_500)
        .transcribe(picture())
        .catch((e: unknown) => e);
      expect(hung).toBeInstanceOf(AssistantUserError);
      expect(Date.now() - t0).toBeLessThan(5_000);
      expect(await processGone(lastPid())).toBe(true);

      // Cancelled by the caller while waiting for an assistant that ignores the polite stop → forced stop.
      const controller = new AbortController();
      const pending = bridgeFor("stubborn").transcribe(picture(controller.signal));
      const pendingResult = pending.catch((e: unknown) => e);
      const waitStart = Date.now();
      while (!logged().some((e) => e.method === "session/prompt") && Date.now() - waitStart < 5_000) await sleep(25);
      const stubbornPid = lastPid();
      controller.abort();
      const cancelled = await pendingResult;
      expect(cancelled).toBeInstanceOf(AssistantUserError);
      expect((cancelled as AssistantUserError).userMessage).toContain("已取消");
      expect(await processGone(stubbornPid, 6_000)).toBe(true);
    } finally {
      for (const b of bridges) await b.close();
    }
  }, 60_000);

  it("P1-5: the real pinned adapter starts through the lock and declares picture support (handshake only, no login data)", async () => {
    const { buildAdapterLaunchConfig, LockedAcpSession } = await import("@chaosland/ai");
    // The adapter is a fixed dependency of the app and the tests need a current runtime: it must always be there.
    const located = locatePinnedAdapter("claude");
    if (!located) throw new Error("pinned adapter not installed");
    const config = buildAdapterLaunchConfig({
      provider: "claude",
      mcpUrl: "http://127.0.0.1:9/mcp",
      sessionToken: "x".repeat(32),
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: tempDir() },
      adapterEntryPath: located.adapterEntryPath,
      ...(located.bundledNodePath ? { bundledNodePath: located.bundledNodePath } : {}),
      allowedMcpTools: [],
    });
    expect(config.args).not.toContain("--hide-claude-auth");
    const acp = LockedAcpSession.spawn(config, { allowedMcpTools: [] });
    try {
      const init = await acp.initialize(20_000);
      const caps = init.agentCapabilities as { promptCapabilities?: { image?: unknown } } | undefined;
      expect(caps?.promptCapabilities?.image).toBe(true);
    } finally {
      await acp.close();
    }
  }, 30_000);

  it("P2-1: the reader process starts without creating folders, changing permissions or adding database side files", async () => {
    expect(srcOf("src", "reader-entry.ts")).toContain("verifyDirOnly: true");
    // The host prepares everything: data folder, ledger in WAL mode (kept open), and the private run folder.
    const dataDir = tempDir();
    const live = ledgerLayout(dataDir, "live");
    const writer = await openLedgerWriter(live.dbPath);
    openHandles.push({ close: () => writer.close() });
    const runDir = join(dataDir, "run");
    mkdirSync(runDir, { mode: 0o700 });
    chmodSync(runDir, 0o750);
    const snapshot = () =>
      readdirSync(dataDir, { recursive: true })
        .map(String)
        .sort()
        .map((f) => `${f}:${(lstatSync(join(dataDir, f)).mode & 0o7777).toString(8)}`);
    const before = snapshot();
    expect(before.some((f) => f.includes("-wal:"))).toBe(true);

    const entry = join(APP_DIR, "dist", "reader-entry.js");
    // Plain node stands in for the app's helper process: its "parent port" just prints the messages.
    const parentPortShim =
      'data:text/javascript,process.parentPort={postMessage(m){process.stdout.write(JSON.stringify(m)+"\\n")},on(){}};';
    const startReader = (dir: string) =>
      spawn(process.execPath, ["--no-warnings", "--import", parentPortShim, entry, dir], {
        env: { PATH: "/usr/bin:/bin", CHAOSLAND_IPC_TOKEN: "t".repeat(43) },
        stdio: ["ignore", "ignore", "pipe"],
      });
    const exited = (c: ReturnType<typeof spawn>) =>
      c.exitCode !== null || c.signalCode !== null
        ? Promise.resolve(c.exitCode)
        : new Promise<number | null>((r) => c.once("exit", (code) => r(code)));
    const child = startReader(dataDir);
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    const socketPath = join(runDir, "reader.sock");
    try {
      const startedAt = Date.now();
      while (!existsSync(socketPath) && Date.now() - startedAt < 15_000 && child.exitCode === null) await sleep(50);
      expect({ started: existsSync(socketPath), stderr }).toEqual({ started: true, stderr: "" });
      const health = await requestSocket<{ role: string; readOnly: boolean }>(socketPath, "health", {
        validate: (r) => r as never,
      });
      expect(health).toMatchObject({ role: "reader", readOnly: true });
      // Only the reader's own socket is new; the run folder keeps 0750; no new database side files appeared.
      const after = snapshot();
      expect(after.filter((f) => !before.includes(f))).toEqual([
        `run/reader.sock:${(lstatSync(socketPath).mode & 0o7777).toString(8)}`,
      ]);
      expect(statSync(runDir).mode & 0o777).toBe(0o750);
    } finally {
      child.kill("SIGKILL");
      await exited(child);
    }

    // A run folder that does not exist (host not ready) is never created by the reader.
    const empty = tempDir();
    const emptyLayout = ledgerLayout(empty, "live");
    const writer2 = await openLedgerWriter(emptyLayout.dbPath);
    openHandles.push({ close: () => writer2.close() });
    const failing = startReader(empty);
    const code = await exited(failing);
    expect(code).not.toBe(0);
    expect(existsSync(join(empty, "run"))).toBe(false);
  }, 40_000);

  it("P2-2: every planned run reads the ledger as of its planned time (on time or late); only a manual run uses now", async () => {
    const env = await demoEnv();
    const aapl = instrumentIdOf(env.reader, "AAPL");
    const d0 = shanghaiDate(Date.now() + 2 * DAY_MS);
    const base = Date.parse(`${d0}T04:00:00.000Z`); // 12:00 in Shanghai on day d0
    const planned = Date.parse(`${shanghaiDate(base + DAY_MS)}T01:00:00.000Z`); // 09:00 on d0+1
    const dir = tempDir();
    const clock = { now: base };
    const advisor = new AdvisorHostService({
      mode: "demo",
      db: env.writer.db,
      openReadOnly: () => {
        const db = openLedgerReader(env.layout.dbPath);
        openHandles.push(db);
        return db;
      },
      reportsDir: join(dir, "reports"),
      tasksFile: join(dir, "tasks.json"),
      taskRunsFile: join(dir, "task-runs.json"),
      timeZone: TZ,
      displayCurrency: () => "USD" as never,
      now: () => new Date(clock.now),
    });
    const lynch = advisor.addTask({ kind: "lynch", instrumentId: aapl, category: null, question: null, time: "09:00" }).tasks[0];
    const question = advisor
      .addTask({
        kind: "question",
        instrumentId: null,
        category: null,
        question: "我现在一共有多少钱？",
        time: "09:00",
      })
      .tasks.find((t) => t.kind === "question");
    if (!lynch || !question) throw new Error("no tasks");

    // The timer fires four minutes late (not a catch-up): both reports still use exactly 09:00.
    clock.now = planned + 4 * 60_000;
    expect(await advisor.runDueTasks()).toBe(2);
    const date = shanghaiDate(planned);
    const plannedInstant = instantFromDate(new Date(planned));
    const lynchReport = getReport(join(dir, "reports"), slotReportId(lynch.id, date));
    const questionReport = getReport(join(dir, "reports"), slotReportId(question.id, date));
    expect(lynchReport.slot).toEqual({ date, catchUp: false });
    expect(lynchReport.knownAt).toBe(plannedInstant);
    expect(questionReport.knownAt).toBe(plannedInstant);
    if (questionReport.kind !== "question" || lynchReport.kind !== "lynch") throw new Error("wrong kinds");
    expect(questionReport.answer.footer).toContain(formatLocalTime(plannedInstant, TZ));
    expect(lynchReport.view.knownAt).toBe(plannedInstant);

    // 「立即试跑」 is the only run that reads the ledger as of now.
    clock.now = planned + 3 * 60 * 60_000;
    const manual = await advisor.runTask(question.id);
    expect(manual.report).not.toBeNull();
    const manualReport = getReport(join(dir, "reports"), manual.report?.id as string);
    expect(manualReport.knownAt).toBe(instantFromDate(new Date(clock.now)));
  });

  it("P2-3: reports saved by older versions show one scale (/ 10 分) and plain-Chinese formulas, or ask to re-evaluate", async () => {
    const env = await demoEnv();
    const view = evaluateLynchView(env.reader, {
      mode: "demo",
      instrumentId: instrumentIdOf(env.reader, "AAPL"),
      knownAt: instantFromDate(new Date()),
      category: null,
      timeZone: TZ,
    });
    expect(view.blocked).toBe(false);
    // Turn the current view into the shape older versions saved: 0–100 score, no unit, 「倍」, English formulas.
    const legacy = JSON.parse(JSON.stringify(view)) as Record<string, unknown> & {
      factDetails: Record<string, { summary: string; breakdown: { label: string; value: string }[] }>;
      blocks: { scoreText: string; scoreFactId: string }[];
    };
    legacy.score100 = String(Math.round(Number(view.scoreText) * 10));
    delete legacy.scoreText;
    delete legacy.scoreUnit;
    const composite = legacy.factDetails[view.scoreFactId];
    if (!composite) throw new Error("no composite");
    composite.summary = `${view.scoreText} 倍`;
    composite.breakdown = [
      ...composite.breakdown.filter((b) => b.label !== "计算方式"),
      { label: "计算方式", value: "round(clamp(0.90*financial + 0.10*K_sub, 0, 10), 1)" },
    ];
    for (const b of legacy.blocks) b.scoreText = b.scoreText.replace(/\s*\/\s*10\s*分$/, "");
    const reportsDir = join(tempDir(), "reports");
    mkdirSync(reportsDir, { recursive: true });
    const saved = (id: string, v: unknown) =>
      writeFileSync(
        join(reportsDir, `${id}.json`),
        JSON.stringify({
          kind: "lynch",
          id,
          title: "彼得·林奇评估：苹果",
          savedAt: instantFromDate(new Date()),
          knownAt: view.knownAt,
          taskId: null,
          slot: null,
          view: v,
        }),
      );
    saved("legacy1", legacy);

    const listed = listReports("demo", reportsDir, TZ).reports.find((r) => r.id === "legacy1");
    expect(listed?.headline).toBe(`总分 ${view.scoreText} / 10 分 · ${view.verdictLabel}`);
    const detail = getReport(reportsDir, "legacy1");
    if (detail.kind !== "lynch") throw new Error("wrong kind");
    expect(detail.view.scoreText).toBe(view.scoreText);
    expect(detail.view.scoreUnit).toBe("/ 10 分");
    expect(detail.view.legacy).toBe("migrated");
    expect(detail.view.footer).toContain(LEGACY_REPORT_NOTICE);
    expect(detail.view.factDetails[view.scoreFactId]?.summary).toBe(`${view.scoreText} / 10 分`);
    for (const b of detail.view.blocks) {
      expect(b.scoreText).toMatch(/^\d+(\.\d)? \/ 10 分$/);
      expect(detail.view.factDetails[b.scoreFactId]?.summary).toBe(b.scoreText);
    }
    for (const d of Object.values(detail.view.factDetails))
      for (const b of d.breakdown.filter((x) => x.label === "计算方式")) expect(b.value).not.toMatch(/[A-Za-z_]/);
    expect(JSON.stringify(detail)).not.toContain("undefined");
    expect("score100" in detail.view).toBe(false);
    expectPlainLanguage({ ...detail.view, factDetails: Object.values(detail.view.factDetails) });

    // A legacy report whose headline disagrees with its own source cannot be checked: nothing unchecked is shown.
    const mismatched = JSON.parse(JSON.stringify(legacy)) as typeof legacy;
    const badComposite = mismatched.factDetails[view.scoreFactId];
    if (badComposite) badComposite.summary = "9.9 倍";
    mismatched.score100 = Number(view.scoreText) === 9.9 ? "10" : legacy.score100;
    saved("legacy2", mismatched);
    const blocked = getReport(reportsDir, "legacy2");
    if (blocked.kind !== "lynch") throw new Error("wrong kind");
    expect(blocked.view.blocked).toBe(true);
    expect(blocked.view.blockedReason).toBe(LEGACY_REPORT_UNVERIFIABLE);
    expect(blocked.view.blocks).toEqual([]);
    expect(blocked.view.factDetails).toEqual({});
    const blockedListed = listReports("demo", reportsDir, TZ).reports.find((r) => r.id === "legacy2");
    expect(blockedListed?.headline).not.toMatch(/—|undefined|倍/);
    expect(blockedListed?.headline).toContain("旧报告无法核对出处");
    // A report missing its score source entirely is treated the same way.
    const noSource = JSON.parse(JSON.stringify(legacy)) as typeof legacy;
    delete noSource.factDetails[view.scoreFactId];
    saved("legacy3", noSource);
    const noSourceView = getReport(reportsDir, "legacy3");
    expect(noSourceView.kind === "lynch" && noSourceView.view.blocked).toBe(true);
  });
});

describe("[P7-a review 3] regressions", () => {
  it("P1-1: ledger switch resets advisor task kind, time, Lynch category, and instrument selects so old inputs never submit", async () => {
    const calls: PageApiCall[] = [];
    const record =
      (method: string, result: (params: Record<string, unknown>) => unknown = () => undefined) =>
      async (params: Record<string, unknown> = {}) => {
        calls.push({ method, params });
        return result(params);
      };
    const page = loadPages(
      {
        advisor: {
          providers: record("advisor.providers", () => ({ providers: [] })),
          candidates: record("advisor.candidates", () => ({
            instruments: [{ instrumentId: 1, label: "AAPL · 苹果" }],
          })),
          tasks: record("advisor.tasks", () => ({ tasks: [] })),
          reports: record("advisor.reports", () => ({ reports: [] })),
          saveTask: record("advisor.saveTask", () => ({ tasks: [] })),
        },
      },
      ["feature-common.js", "advisor.js"],
    );
    page.show("live", 1);
    // Simulate user editing every advisor draft control under live ledger (epoch 1).
    page.run('advisor.formGuard = { expectedMode: "live", modeEpoch: 1 };');
    page.el("task-time").value = "21:15";
    page.el("task-focus").value = "重点留意单一重仓占比与现金比例";
    page.el("lynch-category").value = "fast_grower";
    page.el("lynch-result").hidden = false;
    page.el("report-view").hidden = false;

    // Switch to demo ledger (epoch 2): every advisor control is wiped back to defaults.
    page.switchTo("demo", 2);
    expect(page.el("task-time").value).toBe("08:30");
    expect(page.el("task-focus").value).toBe("");
    expect(page.el("lynch-category").value).toBe("");
    expect(page.el("lynch-result").hidden).toBe(true);
    // An emptied 标的 list says so instead of showing a blank control.
    expect(page.el("lynch-instrument").options.map((o) => o.textContent)).toEqual(["暂无可选标的"]);
    expect(page.el("lynch-run-btn").disabled).toBe(true);
    expect(page.el("report-view").hidden).toBe(true);
    expect(page.run("advisor.formGuard")).toBeNull();

    // Trying to submit the task form before reloading for the new ledger sends nothing.
    await page.el("task-form").fire("submit");
    expect(calls.filter((c) => c.method === "advisor.saveTask")).toHaveLength(0);
    expect(page.banners.at(-1)).toContain("账本模式刚刚切换");
  });

  it("P1-2: sources.json with nextSourceId <= 0, non-integer, or <= existing source id is rejected as damaged (never reset to 100)", async () => {
    const sampleSource = {
      id: 105,
      kind: "binance",
      name: "只读币安",
      host: null,
      port: null,
      secretRefs: { apiKey: "ref-1" },
      capabilities: ["holdings"],
      auditStatus: "verified_readonly",
      addedAt: "2026-01-01T00:00:00.000Z",
      lastCheckAt: "2026-01-01T00:00:00.000Z",
      lastCheckOk: true,
      lastMessage: "通过",
      enabled: true,
      disabledReason: null,
    };
    expect(isSourcesFileShape({ version: 2, nextSourceId: 106, sources: [sampleSource] })).toBe(true);
    for (const bad of [
      { version: 2, nextSourceId: 0, sources: [] },
      { version: 2, nextSourceId: -1, sources: [] },
      { version: 2, nextSourceId: 99, sources: [] },
      { version: 2, nextSourceId: 100.5, sources: [] },
      { version: 2, nextSourceId: 105, sources: [sampleSource] },
      { version: 2, nextSourceId: 104, sources: [sampleSource] },
      { version: 2, nextSourceId: 200, sources: [sampleSource, { ...sampleSource }] },
    ]) {
      expect(isSourcesFileShape(bad)).toBe(false);
    }

    const env = await liveEnv(demoProbeFactory);
    const badText = `${JSON.stringify({ version: 2, nextSourceId: 0, sources: [] }, null, 2)}\n`;
    writeFileSync(env.layout.connectorsFile, badText, { mode: 0o600 });
    expect(() => readSourcesFile(env.layout.connectorsFile)).toThrow(SourcesFileDamagedError);
    await expect(
      env.services.connectors.add({
        kind: "binance",
        name: "不应该分配100",
        host: null,
        port: null,
        credentials: { apiKey: "k", secretKey: "s" },
      }),
    ).rejects.toThrow(SourcesFileDamagedError);
    expect(readFileSync(env.layout.connectorsFile, "utf8")).toBe(badText);

    // At Number.MAX_SAFE_INTEGER, add refuses BEFORE probing or writing so sources.json is never corrupted.
    const maxText = `${JSON.stringify({ version: 2, nextSourceId: Number.MAX_SAFE_INTEGER, sources: [] }, null, 2)}\n`;
    writeFileSync(env.layout.connectorsFile, maxText, { mode: 0o600 });
    expect(readSourcesFile(env.layout.connectorsFile).nextSourceId).toBe(Number.MAX_SAFE_INTEGER);
    await expect(
      env.services.connectors.add({
        kind: "binance",
        name: "不应写坏上限文件",
        host: null,
        port: null,
        credentials: { apiKey: "k", secretKey: "s" },
      }),
    ).rejects.toThrow("数量已达上限");
    expect(readFileSync(env.layout.connectorsFile, "utf8")).toBe(maxText);
    expect(readSourcesFile(env.layout.connectorsFile).nextSourceId).toBe(Number.MAX_SAFE_INTEGER);

    // If sources.json is damaged after credentials were written (so re-reading before save fails), clean up Keychain.
    let damagedAfterSecrets = false;
    const trackingStore = new InMemorySecretStore();
    const writtenRefs: string[] = [];
    const spyingStore = {
      get: (ref: string) => trackingStore.get(ref),
      set: async (ref: string, value: string) => {
        await trackingStore.set(ref, value);
        writtenRefs.push(ref);
        if (!damagedAfterSecrets) {
          damagedAfterSecrets = true;
          writeFileSync(env.layout.connectorsFile, "{damaged", { mode: 0o600 });
        }
      },
      delete: (ref: string) => trackingStore.delete(ref),
      listRefs: () => trackingStore.listRefs(),
    };
    writeFileSync(env.layout.connectorsFile, `${JSON.stringify({ version: 2, nextSourceId: 120, sources: [] }, null, 2)}\n`, {
      mode: 0o600,
    });
    const trackedSvc = new ConnectorHostService({
      mode: "live",
      connectorsFile: env.layout.connectorsFile,
      secretStore: spyingStore,
      probeFactory: demoProbeFactory,
      timeZone: TZ,
    });
    await expect(
      trackedSvc.add({
        kind: "binance",
        name: "重读失败应清理凭据",
        host: null,
        port: null,
        credentials: { apiKey: "k-clean", secretKey: "s-clean" },
      }),
    ).rejects.toThrow(SourcesFileDamagedError);
    expect(writtenRefs.length).toBeGreaterThan(0);
    for (const ref of writtenRefs) {
      expect(await trackingStore.get(ref)).toBeNull();
    }

    // Conversely, once sources.json is durably written, a post-commit list() error must NOT delete saved credentials.
    const postCommitStore = new InMemorySecretStore();
    const savedRefs: string[] = [];
    const postCommitSpy = {
      get: (ref: string) => postCommitStore.get(ref),
      set: async (ref: string, value: string) => {
        await postCommitStore.set(ref, value);
        savedRefs.push(ref);
      },
      delete: (ref: string) => postCommitStore.delete(ref),
      listRefs: () => postCommitStore.listRefs(),
    };
    writeFileSync(env.layout.connectorsFile, `${JSON.stringify({ version: 2, nextSourceId: 130, sources: [] }, null, 2)}\n`, {
      mode: 0o600,
    });
    const postCommitSvc = new ConnectorHostService({
      mode: "live",
      connectorsFile: env.layout.connectorsFile,
      secretStore: postCommitSpy,
      probeFactory: demoProbeFactory,
      timeZone: "Not/A_Real_Zone",
    });
    await expect(
      postCommitSvc.add({
        kind: "binance",
        name: "落盘后list失败不应删凭据",
        host: null,
        port: null,
        credentials: { apiKey: "k-keep", secretKey: "s-keep" },
      }),
    ).rejects.toThrow();
    expect(readSourcesFile(env.layout.connectorsFile).sources).toHaveLength(1);
    expect(savedRefs.length).toBeGreaterThan(0);
    for (const ref of savedRefs) {
      expect(await postCommitStore.get(ref)).not.toBeNull();
    }
  });

  it("P1-3: screenshot commit refuses to write the ledger when the evidence link cannot be saved", async () => {
    const env = await liveEnv(demoProbeFactory);
    const shot = env.services.screenshot;
    const png = samplePng();
    const sha = createHash("sha256").update(png).digest("hex");
    let draft = shot.createDraft({ newAccountLabel: "证据保护账户" });
    draft = await shot.addImage(draft.draftId, png, "holdings.png", {
      kind: "ready",
      label: "本机 AI 助手",
      transcribe: async (input) => {
        const parsed = transcriptionFromReply(
          JSON.stringify({
            broker: "某券商",
            account: "证据保护账户",
            positions: [
              {
                market: "US",
                name: "苹果",
                currency: "USD",
                qty: "10",
                price: "200.00",
                marketValue: "2000.00",
                legible: true,
              },
            ],
          }),
          { sha256: input.sha256, at: input.at },
        );
        if (!parsed) throw new Error("unusable");
        return parsed;
      },
    });
    const lineNo = draft.rows[0]?.lineNo ?? 1;
    draft = shot.confirmInstrumentByCode(draft.draftId, lineNo, "AAPL");
    draft = shot.confirmRow(draft.draftId, lineNo, []);
    expect(draft.canCommit).toBe(true);

    // Replace the evidence folder with a regular file so anchored evidence write fails.
    const evidencePath = join(env.layout.screenshotsDir, "evidence");
    rmSync(evidencePath, { recursive: true, force: true });
    writeFileSync(evidencePath, "not-a-directory", { mode: 0o600 });

    const before = captureCount(env.writer.db);
    let thrown: unknown = null;
    try {
      shot.commit(draft.draftId);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HostCommandError);
    expect((thrown as HostCommandError).message).toBe(EVIDENCE_UNSAVED_MESSAGE);
    expect(captureCount(env.writer.db)).toBe(before);

    // Once the evidence folder is restored as a normal folder, commit writes both evidence and snapshot cleanly.
    rmSync(evidencePath, { force: true });
    const committed = shot.commit(draft.draftId);
    expect(captureCount(env.writer.db)).toBe(before + 1);
    expect(shot.evidenceFor(committed.captureId)).toEqual([sha]);
    // A FIFO planted in the verified folder must be rejected immediately (O_NONBLOCK) without hanging read or remove.
    const fifoRoot = tempDir();
    const fifoDir = join(fifoRoot, "sub");
    mkdirSync(fifoDir, { mode: 0o700 });
    const fifoPath = join(fifoDir, "trap.json");
    execFileSync("mkfifo", [fifoPath]);
    expect(readStructuredFileInside(fifoRoot, fifoPath, "fallback", (v): v is string => typeof v === "string")).toBe("fallback");
    expect(() => removeFileInside(fifoRoot, fifoPath)).toThrow(DataLayoutError);
  });

  it("P1-5: unknown market normalizes to OTHER for review; non-string market rejects; production screenshot.file wires cancel signal and stops hung adapter", async () => {
    const png = samplePng();
    const sha = createHash("sha256").update(png).digest("hex");
    const unknownMarketReply = JSON.stringify({
      broker: "某券商",
      account: "我的账户",
      positions: [
        { market: "MARS", name: "未知市场", currency: "USD", qty: "10", price: "10.00", marketValue: "100.00", legible: true },
      ],
    });
    const parsedUnknown = transcriptionFromReply(unknownMarketReply, { sha256: sha, at: instantFromDate(new Date()) });
    expect(parsedUnknown?.positions[0]?.market).toBe("OTHER");
    expect(parsedUnknown?.positions[0]?.nameLegible).toBe(false);
    const nonStringMarketReply = JSON.stringify({
      broker: "某券商",
      account: "我的账户",
      positions: [{ market: 123, name: "错误类型", currency: "USD", qty: "10", marketValue: "100.00", legible: true }],
    });
    expect(transcriptionFromReply(nonStringMarketReply, { sha256: sha, at: instantFromDate(new Date()) })).toBeNull();

    // Test withAssistantCancel directly on disconnect.
    const disconnect = new AbortController();
    let seenAborted = false;
    const cancelPromise = withAssistantCancel("screenshot.file", { signal: disconnect.signal }, {}, async (signal) => {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      seenAborted = signal.aborted;
      return "aborted";
    });
    disconnect.abort();
    expect(await cancelPromise).toBe("aborted");
    expect(seenAborted).toBe(true);

    // End-to-end through createHostFeatureHandlers("screenshot.file"): hung stub ACP adapter is started and killed on timeout.
    const env = await liveEnv(demoProbeFactory);
    const workDir = join(tempDir(), "work");
    mkdirSync(workDir, { recursive: true });
    const logFile = join(workDir, "hang.log");
    const stubPath = join(APP_DIR, "test", "stub-acp-adapter.mjs");
    const bridge = new AssistantBridge({
      mode: "live",
      ledgerPath: env.layout.dbPath,
      workDir,
      timeZone: TZ,
      displayCurrency: () => "USD" as never,
      locateAdapter: () => ({ adapterEntryPath: stubPath, bundledNodePath: process.execPath }),
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: workDir },
      launchOverride: (config) => ({
        ...config,
        args: [...config.args, "--scenario", "hang", "--log", logFile, "--reply", "{}"],
      }),
    });
    const handlers = createHostFeatureHandlers({
      getServices: async () => ({ ...env.services, assistant: bridge }),
      onSourcesChanged: () => {},
      stubProviders: false,
      timeZone: TZ,
      detect: async () => [
        {
          provider: "claude",
          statusCode: "logged_in",
          statusLabel: "已登录",
          binaryFound: true,
          loggedIn: true,
          detail: "测试已登录",
          checkedAt: instantFromDate(new Date()),
        } as never,
      ],
      requestTimeoutMs: () => 500,
    });
    const draft = env.services.screenshot.createDraft({ newAccountLabel: "超时取消测试账户" });
    const handler = handlers["screenshot.file"];
    if (!handler) throw new Error("missing screenshot.file handler");
    const started = Date.now();
    const res = (await handler(
      { mode: "live", draftId: draft.draftId, imageBase64: Buffer.from(png).toString("base64"), name: "hang.png" },
      { signal: new AbortController().signal },
    )) as { notice: string; rows: unknown[] };
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(8_000);
    expect(res.rows).toHaveLength(0);
    expect(res.notice).toContain("已取消识别");
    expect(existsSync(logFile)).toBe(true);
    const startEntry = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { event: string; pid?: number })
      .find((e) => e.event === "start");
    expect(startEntry?.pid).toBeGreaterThan(0);
    // Confirm the hung child process actually exited.
    let alive = true;
    for (let i = 0; i < 30 && alive; i += 1) {
      try {
        process.kill(startEntry?.pid as number, 0);
        await sleep(50);
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
  }, 20_000);

  it("P2-1: reader refuses to open a bare WAL ledger without -wal/-shm and leaves zero new database side files on disk", async () => {
    const dataDir = tempDir();
    const live = ledgerLayout(dataDir, "live");
    const writer = await openLedgerWriter(live.dbPath);
    writer.close();
    const runDir = join(dataDir, "run");
    mkdirSync(runDir, { mode: 0o700 });
    chmodSync(runDir, 0o750);

    // After clean close, only chaosland.db exists (no -wal and no -shm).
    expect(existsSync(`${live.dbPath}-wal`)).toBe(false);
    expect(existsSync(`${live.dbPath}-shm`)).toBe(false);

    const entry = join(APP_DIR, "dist", "reader-entry.js");
    const parentPortShim =
      'data:text/javascript,process.parentPort={postMessage(m){process.stdout.write(JSON.stringify(m)+"\\n")},on(){}};';
    const child = spawn(process.execPath, ["--no-warnings", "--import", parentPortShim, entry, dataDir], {
      env: { PATH: "/usr/bin:/bin", CHAOSLAND_IPC_TOKEN: "t".repeat(43) },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const code = await new Promise<number | null>((resolve) => child.once("exit", (c) => resolve(c)));
    expect(code).not.toBe(0);
    expect(existsSync(`${live.dbPath}-wal`)).toBe(false);
    expect(existsSync(`${live.dbPath}-shm`)).toBe(false);
    expect(statSync(runDir).mode & 0o777).toBe(0o750);
  }, 20_000);

  it("P2-3: current-format Lynch reports still cross-check score & unit against provenance (never leak 9.9 倍)", async () => {
    const env = await demoEnv();
    const view = evaluateLynchView(env.reader, {
      mode: "demo",
      instrumentId: instrumentIdOf(env.reader, "AAPL"),
      knownAt: instantFromDate(new Date()),
      category: null,
      timeZone: TZ,
    });
    expect(view.blocked).toBe(false);
    const reportsDir = join(tempDir(), "reports");
    mkdirSync(reportsDir, { recursive: true });
    const tampered = JSON.parse(JSON.stringify(view)) as typeof view;
    const composite = tampered.factDetails[view.scoreFactId];
    if (!composite) throw new Error("missing composite fact");
    // Current-format display fields (scoreText + scoreUnit) present, but provenance carries a mismatched unit/value.
    (composite as { summary: string }).summary = "9.9 倍";
    writeFileSync(
      join(reportsDir, "tampered1.json"),
      JSON.stringify({
        kind: "lynch",
        id: "tampered1",
        title: "彼得·林奇评估：苹果",
        savedAt: instantFromDate(new Date()),
        knownAt: view.knownAt,
        taskId: null,
        slot: null,
        view: tampered,
      }),
    );

    const detail = getReport(reportsDir, "tampered1");
    if (detail.kind !== "lynch") throw new Error("wrong kind");
    expect(detail.view.blocked).toBe(true);
    expect(detail.view.blockedReason).toBe(LEGACY_REPORT_UNVERIFIABLE);
    expect(detail.view.blocks).toEqual([]);
    expect(detail.view.factDetails).toEqual({});
    expect(JSON.stringify(detail)).not.toContain("9.9 倍");

    const listed = listReports("demo", reportsDir, TZ).reports.find((r) => r.id === "tampered1");
    expect(listed?.headline).toContain("旧报告无法核对出处");
    expect(listed?.headline).not.toContain("倍");

    // An abnormal headline unit (e.g. "倍") must NEVER downgrade into legacy migration and slip past block checks.
    const badUnit = JSON.parse(JSON.stringify(view)) as typeof view;
    (badUnit as { scoreUnit: string }).scoreUnit = "倍";
    const firstBlock = badUnit.blocks[0];
    if (firstBlock) {
      const bDetail = badUnit.factDetails[firstBlock.scoreFactId];
      if (bDetail) (bDetail as { summary: string }).summary = `${firstBlock.scoreText.replace(/\s*\/\s*10\s*分$/, "")} 倍`;
    }
    writeFileSync(
      join(reportsDir, "tampered2.json"),
      JSON.stringify({
        kind: "lynch",
        id: "tampered2",
        title: "彼得·林奇评估：苹果",
        savedAt: instantFromDate(new Date()),
        knownAt: view.knownAt,
        taskId: null,
        slot: null,
        view: badUnit,
      }),
    );
    const blockedBadUnit = getReport(reportsDir, "tampered2");
    if (blockedBadUnit.kind !== "lynch") throw new Error("wrong kind");
    expect(blockedBadUnit.view.blocked).toBe(true);
    expect(blockedBadUnit.view.blockedReason).toBe(LEGACY_REPORT_UNVERIFIABLE);
    expect(blockedBadUnit.view.blocks).toEqual([]);
    expect(blockedBadUnit.view.factDetails).toEqual({});

    // A block borrowing another provenance entry with the exact same numeric score must also be rejected.
    const spoofedBlock = JSON.parse(JSON.stringify(view)) as typeof view;
    const targetBlock = spoofedBlock.blocks[0];
    if (targetBlock) {
      const decoyId = "fact_decoy_same_score";
      const origDetail = spoofedBlock.factDetails[targetBlock.scoreFactId];
      if (origDetail) {
        (spoofedBlock.factDetails as Record<string, typeof origDetail>)[decoyId] = {
          ...origDetail,
          title: "AAPL 市盈率",
          summary: targetBlock.scoreText,
        };
        (targetBlock as { scoreFactId: string }).scoreFactId = decoyId;
      }
    }
    writeFileSync(
      join(reportsDir, "tampered3.json"),
      JSON.stringify({
        kind: "lynch",
        id: "tampered3",
        title: "彼得·林奇评估：苹果",
        savedAt: instantFromDate(new Date()),
        knownAt: view.knownAt,
        taskId: null,
        slot: null,
        view: spoofedBlock,
      }),
    );
    const blockedSpoof = getReport(reportsDir, "tampered3");
    if (blockedSpoof.kind !== "lynch") throw new Error("wrong kind");
    expect(blockedSpoof.view.blocked).toBe(true);
    expect(blockedSpoof.view.blockedReason).toBe(LEGACY_REPORT_UNVERIFIABLE);
    expect(blockedSpoof.view.blocks).toEqual([]);
    expect(blockedSpoof.view.factDetails).toEqual({});
  });

  it("[R1 F6/F7] rejects null port on sources.add, invalidates provider cache on AI error, surfaces honest AI failure, and rethrows cancel", async () => {
    const env = await liveEnv(demoProbeFactory);
    let detectCalls = 0;
    let shouldAbort = false;
    const fakeAssistant = {
      available: () => true,
      ask: async (_q: string, signal?: AbortSignal) => {
        if (shouldAbort || signal?.aborted) {
          const e = new Error("aborted");
          e.name = "AbortError";
          throw e;
        }
        throw new Error("request timeout");
      },
      transcribe: async () => {
        throw new Error("unused");
      },
      close: async () => {},
    } as unknown as AssistantBridge;

    const handlers = createHostFeatureHandlers({
      getServices: async () => ({ ...env.services, assistant: fakeAssistant }),
      onSourcesChanged: () => {},
      timeZone: TZ,
      stubProviders: false,
      detect: async () => {
        detectCalls += 1;
        return [
          {
            provider: "copilot",
            installed: true,
            loggedIn: true,
            executable: "/usr/local/bin/copilot",
            statusCode: "logged_in",
            statusLabel: "已登录",
          },
          {
            provider: "claude",
            installed: false,
            loggedIn: false,
            executable: "claude",
            statusCode: "not_installed",
            statusLabel: "未安装",
          },
          {
            provider: "codex",
            installed: false,
            loggedIn: false,
            executable: "codex",
            statusCode: "not_installed",
            statusLabel: "未安装",
          },
        ];
      },
    });

    // F6: explicit port: null (e.g. from Number("abc") -> NaN -> JSON null) must fail instead of defaulting to 11111.
    await expect(
      handlers["sources.add"]?.({
        mode: "live",
        kind: "futu-opend",
        name: "富途",
        host: "127.0.0.1",
        port: null,
        credentials: {},
      }),
    ).rejects.toThrow(/端口不正确/);

    // F7a: runtime timeout on an open-ended question returns honest Chinese error (not "暂不支持") and clears provider cache.
    const ans = (await handlers["advisor.ask"]?.({ mode: "live", question: "用一句话聊聊价值投资的护城河" })) as QaAnswer;
    const replyText = ans.paragraphs
      .flat()
      .map((s) => (s.type === "text" ? s.text : ""))
      .join("");
    expect(replyText).toContain("超时");
    expect(replyText).not.toContain("暂不支持");
    expect(detectCalls).toBe(1);

    // Because cache was invalidated on failure, next advisor.providers call re-runs detect().
    await handlers["advisor.providers"]?.({ mode: "live", refresh: false });
    expect(detectCalls).toBe(2);

    // F7b: caller cancellation is rethrown, never swallowed into offline fallback.
    shouldAbort = true;
    await expect(handlers["advisor.ask"]?.({ mode: "live", question: "你好" })).rejects.toThrow(/已取消/);
  });
});

describe("Portfolio scheduled review & home summary card", () => {
  it("creates default overall portfolio scheduled task, runs it, saves verified report, and passes V17 plain Chinese", async () => {
    const env = await demoEnv();
    const rHandlers = readerHandlers(env);
    const hHandlers = hostHandlers(env);

    // Omitting `kind` defaults to "portfolio" with optional `focus`.
    const added = (await hHandlers["advisor.tasks.add"]?.({
      mode: "demo",
      time: "09:15",
      focus: "留意单一重仓占比与现金比例",
    })) as { tasks: { id: string; kind: string; title: string; focus?: string | null; scheduleLabel: string }[] };
    expect(added.tasks).toHaveLength(1);
    const task = added.tasks[0];
    if (!task) throw new Error("missing task");
    expect(task.kind).toBe("portfolio");
    expect(task.focus).toBe("留意单一重仓占比与现金比例");
    expect(task.title).toContain("整体持仓定期分析");
    expect(task.scheduleLabel).toBe("每天 09:15");

    // Manual run persists a verified portfolio checkup report.
    const runResult = (await hHandlers["advisor.tasks.run"]?.({ mode: "demo", id: task.id })) as {
      message: string;
      report: { id: string; kind: string; headline: string; fromTask: boolean } | null;
      tasks: { tasks: { id: string; lastResult: string | null }[] };
    };
    expect(runResult.report?.kind).toBe("portfolio");
    expect(runResult.report?.fromTask).toBe(true);
    expect(runResult.tasks.tasks[0]?.lastResult).toContain("已完成");

    const reportId = runResult.report?.id;
    if (!reportId) throw new Error("missing report id");
    const detail = (await rHandlers["advisor.report"]?.({ mode: "demo", id: reportId })) as {
      report: {
        kind: string;
        taskId: string | null;
        review: Awaited<ReturnType<typeof evaluatePortfolioReview>>;
      };
    };
    expect(detail.report.kind).toBe("portfolio");
    expect(detail.report.taskId).toBe(task.id);
    const review = detail.report.review;
    expect(review.verified).toBe(true);
    expect(review.isEmpty).toBe(false);
    expect(review.focus).toBe("留意单一重仓占比与现金比例");
    expect(review.headline.length).toBeGreaterThan(8);
    expect(review.highlights.length).toBeGreaterThanOrEqual(2);
    expect(review.highlights.length).toBeLessThanOrEqual(3);
    expect(review.metrics.length).toBe(4);
    expect(review.metrics[0]?.factId).toBeTruthy();
    expect(review.topHoldings.length).toBeGreaterThan(0);
    expect(review.distributions.length).toBeGreaterThanOrEqual(2);
    expect(review.sections.map((s) => s.title)).toEqual([
      "资产与变动概览",
      "仓位与结构健康度",
      "持仓逻辑与复看提醒",
      "风险提示与下一步关注点",
    ]);
    expect(Object.keys(review.factDetails).length).toBeGreaterThan(0);

    // Every visible field of the generated report is V17 pure Chinese.
    expectPlainLanguage({
      title: task.title,
      scheduleLabel: task.scheduleLabel,
      headline: review.headline,
      highlights: review.highlights,
      metrics: review.metrics.map((m) => ({ label: m.label, valueText: m.valueText, subtext: m.subtext })),
      alerts: review.alerts.map((a) => ({ category: a.category, title: a.title, detail: a.detail })),
      sections: review.sections.map((s) => ({
        title: s.title,
        text: s.paragraphs.flatMap((p) => p.map((seg) => (seg.type === "text" ? seg.text : ""))).join("\n"),
      })),
      footer: review.footer,
      modeLabel: review.modeLabel,
    });
  });

  it("scans due thesis reviews and missing theses, runs on schedule/catch-up, and isolates latestScheduledReport by ledger mode", async () => {
    const demo = await demoEnv();
    const live = await liveEnv(demoProbeFactory);

    // Add/update a thesis note with an overdue review_by date in the demo ledger.
    const demoReaderHandlers = readerHandlers(demo);
    const existingAapl = (await demoReaderHandlers["notes.get"]?.({ mode: "demo", instrument: "AAPL" })) as {
      revision: number;
    };
    demo.services.cognition.save(
      {
        instrument: "AAPL",
        status: "holding",
        since: null,
        reviewBy: "2020-01-15",
        falsifiers: ["核心服务增速连续下滑"],
        buyThesis: "生态护城河稳固，现金流充沛。",
        assumptions: "",
        sellCriteria: "",
      },
      existingAapl.revision,
    );

    let clock = new Date("2027-04-10T00:45:00.000Z"); // 08:45 Asia/Shanghai
    const demoService = new AdvisorHostService({
      mode: "demo",
      db: demo.writer.db,
      openReadOnly: () => openLedgerReader(demo.layout.dbPath),
      tasksFile: demo.layout.tasksFile,
      taskRunsFile: demo.layout.taskRunsFile,
      reportsDir: demo.layout.reportsDir,
      timeZone: TZ,
      displayCurrency: () => "USD" as never,
      now: () => clock,
    });
    const added = demoService.addTask({ kind: "portfolio", time: "09:00", focus: "检查复看提醒" });
    const taskId = added.tasks[0]?.id;
    if (!taskId) throw new Error("missing taskId");

    // Advance clock to 09:30 (30 min past 09:00 slot, inside catch-up window).
    clock = new Date("2027-04-10T01:30:00.000Z");
    await demoService.runDueTasks();
    const latestDemo = getLatestScheduledReport("demo", demo.layout.reportsDir, TZ);
    expect(latestDemo.hasReport).toBe(true);
    expect(latestDemo.ledgerMode).toBe("demo");
    expect(latestDemo.catchUp).toBe(true);
    expect(latestDemo.slotDate).toBe("2027-04-10");
    expect(latestDemo.highlights.length).toBeGreaterThanOrEqual(2);
    expectPlainLanguage(latestDemo);

    // Verify thesis review alert was captured inside the saved portfolio report.
    const report = getReport(demo.layout.reportsDir, latestDemo.id as string);
    expect(report.kind).toBe("portfolio");
    if (report.kind !== "portfolio") throw new Error("wrong report kind");
    expect(report.review.alerts.some((a) => a.category === "到期复看" && a.instrument === "AAPL")).toBe(true);
    expect(report.review.alerts.some((a) => a.category === "待补持仓逻辑")).toBe(true);

    // Live ledger must remain completely isolated (no report leaked from demo).
    const liveReaderHandlers = readerHandlers(live);
    const liveLatest = (await liveReaderHandlers["advisor.latestScheduledReport"]?.({ mode: "live" })) as ReturnType<
      typeof getLatestScheduledReport
    >;
    expect(liveLatest.ledgerMode).toBe("live");
    expect(liveLatest.hasReport).toBe(false);
    expect(liveLatest.id).toBeNull();

    // Re-running on the same slot stays idempotent; running manually later becomes the newest scheduled report.
    const beforeCount = listReports("demo", demo.layout.reportsDir, TZ).reports.length;
    clock = new Date("2027-04-10T01:45:00.000Z");
    await demoService.runDueTasks();
    expect(listReports("demo", demo.layout.reportsDir, TZ).reports.length).toBe(beforeCount);

    clock = new Date("2027-04-10T02:00:00.000Z");
    const manual = await demoService.runTask(taskId);
    const newestDemo = getLatestScheduledReport("demo", demo.layout.reportsDir, TZ);
    expect(newestDemo.id).toBe(manual.report?.id);
    demoService.close();
  });

  it("uses verified live AI narrative when available and falls back cleanly to deterministic report on failure or demo mode", async () => {
    const env = await demoEnv();
    const knownAt = instantFromDate(new Date());

    // Live mode with verified AI narrative merges AI insight into the 4th section.
    const withAi = await evaluatePortfolioReview({
      db: env.reader,
      mode: "live",
      knownAt,
      timeZone: TZ,
      displayCurrency: "USD" as never,
      focus: "留意仓位平衡",
      aiNarrative: async () => ({
        paragraphs: [[{ type: "text", text: "结合当前组合结构，建议优先复核第一大重仓的基本面变化，并保持适度现金缓冲。" }]],
        factDetails: {},
        usage: "使用约 120 字",
        verified: true,
      }),
    });
    expect(withAi.engine).toBe("assistant");
    expect(withAi.modeLabel).toBe("本机 AI 结合账本事实生成");
    const riskSection = withAi.sections.find((s) => s.title === "风险提示与下一步关注点");
    expect(riskSection?.paragraphs.flatMap((p) => p.map((s) => (s.type === "text" ? s.text : ""))).join("")).toContain(
      "优先复核第一大重仓",
    );

    // Live mode when AI throws falls back cleanly without failing the scheduled run.
    const aiFallback = await evaluatePortfolioReview({
      db: env.reader,
      mode: "live",
      knownAt,
      timeZone: TZ,
      displayCurrency: "USD" as never,
      aiNarrative: async () => {
        throw new Error("timeout");
      },
    });
    expect(aiFallback.engine).toBe("offline");
    expect(aiFallback.verified).toBe(true);
    expect(aiFallback.sections).toHaveLength(4);

    // Demo mode never calls live AI narrative.
    let demoAiCalled = false;
    const demoReview = await evaluatePortfolioReview({
      db: env.reader,
      mode: "demo",
      knownAt,
      timeZone: TZ,
      displayCurrency: "USD" as never,
      aiNarrative: async () => {
        demoAiCalled = true;
        return null;
      },
    });
    expect(demoAiCalled).toBe(false);
    expect(demoReview.engine).toBe("offline");
  });

  it("reads legacy lynch & question tasks.json and reports/*.json without error while latestScheduledReport selects only scheduled portfolio reports", async () => {
    const env = await demoEnv();
    const tasksDir = tempDir();
    const tasksFile = join(tasksDir, "tasks.json");
    const reportsDir = join(tasksDir, "reports");
    mkdirSync(reportsDir, { recursive: true });

    // Write legacy lynch + question tasks on disk (pre-portfolio schema, no `focus` field).
    writeFileSync(
      tasksFile,
      JSON.stringify([
        {
          id: "legacy_lynch_1",
          kind: "lynch",
          title: "彼得·林奇评估：苹果",
          instrumentId: instrumentIdOf(env.reader, "AAPL"),
          question: null,
          time: "08:30",
          enabled: true,
          lastRunAt: null,
          lastSlot: null,
          lastResult: null,
          createdAt: "2026-03-01T00:00:00.000Z",
        },
        {
          id: "legacy_q_1",
          kind: "question",
          title: "最大持仓是什么？",
          instrumentId: null,
          question: "最大持仓是什么？",
          time: "09:00",
          enabled: false,
          lastRunAt: null,
          lastSlot: null,
          lastResult: null,
          createdAt: "2026-03-02T00:00:00.000Z",
        },
      ]),
    );

    const listedTasks = listTasks("demo", tasksFile, TZ);
    expect(listedTasks.tasks.map((t) => t.kind)).toEqual(["lynch", "question"]);

    // Write a legacy scheduled question report on disk.
    writeFileSync(
      join(reportsDir, "legacy_q_report.json"),
      JSON.stringify({
        kind: "question",
        id: "legacy_q_report",
        title: "最大持仓是什么？",
        savedAt: "2026-04-09T01:00:00.000Z",
        knownAt: "2026-04-09T01:00:00.000Z",
        taskId: "legacy_q_1",
        slot: "2026-04-09",
        answer: {
          question: "最大持仓是什么？",
          paragraphs: [[{ type: "text", text: "目前账本已完成汇总。" }]],
          factDetails: {},
          usage: "未调用外部 AI",
          footer: "数据截止 2026-04-09 09:00",
          engine: "offline",
          modeLabel: OFFLINE_QA_LABEL,
          verified: true,
          knownAt: "2026-04-09T01:00:00.000Z",
          knownTime: "2026-04-09 09:00",
        },
      }),
    );

    const reports = listReports("demo", reportsDir, TZ);
    expect(reports.reports).toHaveLength(1);
    expect(reports.reports[0]?.kind).toBe("question");
    expect(getReport(reportsDir, "legacy_q_report").kind).toBe("question");

    // latestScheduledReport must ignore legacy question reports and report hasReport: false until a scheduled portfolio report exists.
    const latestBefore = getLatestScheduledReport("demo", reportsDir, TZ);
    expect(latestBefore.hasReport).toBe(false);
    expect(latestBefore.id).toBeNull();
  });

  it("wires advisor.js portfolio scheduled UI and renderer.js home summary card with strict mode isolation and zero innerHTML", async () => {
    // 1. Verify no innerHTML in modified static JS files and V17 pure Chinese in new static HTML sections.
    const advisorJs = readFileSync(join(APP_DIR, "static", "advisor.js"), "utf8");
    const rendererJs = readFileSync(join(APP_DIR, "static", "renderer.js"), "utf8");
    const indexHtml = readFileSync(join(APP_DIR, "static", "index.html"), "utf8");
    expect(advisorJs).not.toMatch(/\binnerHTML\b/);
    const homeCardStart = rendererJs.indexOf("function clearHomeScheduledReport()");
    const homeCardEnd = rendererJs.indexOf("async function refreshPortfolio(");
    expect(rendererJs.slice(homeCardStart, homeCardEnd)).not.toMatch(/\binnerHTML\b/);

    const homeSectionMatch = /<section id="home-scheduled-report"[\s\S]*?<\/section>/.exec(indexHtml);
    const taskSectionMatch = /<section id="scheduled-tasks-card"[\s\S]*?<\/section>/.exec(indexHtml);
    expect(homeSectionMatch).not.toBeNull();
    expect(taskSectionMatch).not.toBeNull();
    const stripTags = (html: string) =>
      html
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    expectPlainLanguage(stripTags(homeSectionMatch?.[0] ?? ""));
    expectPlainLanguage(stripTags(taskSectionMatch?.[0] ?? ""));

    // 2. Test advisor.js portfolio task creation, 「立即运行一次」 dispatch, and portfolio report view rendering.
    const calls: { method: string; params: Record<string, unknown> | undefined }[] = [];
    const record =
      (method: string, impl: (params?: Record<string, unknown>) => unknown) => async (params?: Record<string, unknown>) => {
        calls.push({ method, params });
        return impl(params);
      };

    const sampleReview = {
      ledgerMode: "live",
      knownAt: "2026-04-10T01:00:00.000Z",
      knownTime: "2026-04-10 09:00",
      displayCurrency: "USD",
      focus: "留意单一重仓占比",
      isEmpty: false,
      headline: "当前总资产折合 100,000.00 美元，第一大重仓占比偏高，建议留意集中度。",
      highlights: ["第一大重仓苹果占总资产 45.0%。", "有 1 只持仓逻辑已到复看时间。"],
      metrics: [{ label: "当前总资产", valueText: "100,000.00 USD", subtext: "数据截止 2026-04-10 09:00", factId: "f1" }],
      topHoldings: [{ label: "苹果（AAPL）", valueText: "45,000.00 USD", weightText: "45.0%", factId: "f2", weightFactId: "f3" }],
      distributions: [
        {
          title: "资产类别分布",
          items: [{ label: "股票", valueText: "80,000.00 USD", weightText: "80.0%", factId: "f4", weightFactId: "f5" }],
        },
      ],
      alerts: [
        {
          level: "warning",
          category: "集中度提醒",
          title: "单一标的苹果占比偏高",
          detail: "苹果占总资产 45.0%，高于 30% 经验线。",
          instrument: "AAPL",
          factId: "f3",
        },
      ],
      sections: [
        {
          title: "资产与变动概览",
          paragraphs: [[{ type: "text", text: "整体持仓概况如下。" }]],
        },
      ],
      factDetails: {
        f1: {
          title: "当前总资产",
          summary: "100,000.00 USD",
          time: "2026-04-10 09:00",
          source: "账本",
          pricingLabel: "直接取自本机账本",
        },
        f2: {
          title: "苹果市值",
          summary: "45,000.00 USD",
          time: "2026-04-10 09:00",
          source: "账本",
          pricingLabel: "直接取自本机账本",
        },
        f3: {
          title: "苹果占比",
          summary: "45.0%",
          time: "2026-04-10 09:00",
          source: "账本",
          pricingLabel: "由账本数据按固定公式计算",
        },
        f4: {
          title: "股票市值",
          summary: "80,000.00 USD",
          time: "2026-04-10 09:00",
          source: "账本",
          pricingLabel: "由账本数据按固定公式计算",
        },
        f5: {
          title: "股票占比",
          summary: "80.0%",
          time: "2026-04-10 09:00",
          source: "账本",
          pricingLabel: "由账本数据按固定公式计算",
        },
      },
      engine: "offline",
      modeLabel: "按当前账本事实本地生成",
      usage: "未调用外部 AI",
      verified: true,
      footer: "数据截止 2026-04-10 09:00",
    };

    const page = loadPages(
      {
        advisor: {
          candidates: record("advisor.candidates", () => ({ candidates: [], categories: [] })),
          tasks: record("advisor.tasks", () => ({
            tasks: [
              {
                id: "t1",
                kind: "portfolio",
                title: "整体持仓定期分析：留意单一重仓占比",
                instrumentId: null,
                question: null,
                focus: "留意单一重仓占比",
                time: "08:30",
                scheduleLabel: "每天 08:30",
                enabled: true,
                lastRunTime: null,
                lastResult: null,
                recentRuns: [],
              },
            ],
          })),
          addTask: record("advisor.addTask", (p) => ({
            tasks: [
              {
                id: "t2",
                kind: p?.kind ?? "portfolio",
                title: `整体持仓定期分析：${p?.focus ?? ""}`,
                instrumentId: null,
                question: null,
                focus: p?.focus ?? null,
                time: p?.time ?? "08:30",
                scheduleLabel: `每天 ${p?.time ?? "08:30"}`,
                enabled: true,
                lastRunTime: null,
                lastResult: null,
                recentRuns: [],
              },
            ],
          })),
          runTask: record("advisor.runTask", () => ({
            message: "已生成并保存报告",
            report: { id: "rep_portfolio_1", kind: "portfolio", title: "整体持仓定期分析", headline: sampleReview.headline },
            tasks: { tasks: [] },
          })),
          reports: record("advisor.reports", () => ({
            reports: [
              {
                id: "rep_portfolio_1",
                kind: "portfolio",
                title: "整体持仓定期分析",
                headline: sampleReview.headline,
                savedTime: "2026-04-10 09:01",
                fromTask: true,
              },
            ],
          })),
          report: record("advisor.report", () => ({
            report: {
              kind: "portfolio",
              id: "rep_portfolio_1",
              title: "整体持仓定期分析",
              savedTime: "2026-04-10 09:01",
              knownTime: "2026-04-10 09:00",
              taskId: "t1",
              slot: null,
              catchUp: false,
              review: sampleReview,
            },
          })),
        },
      },
      ["feature-common.js", "advisor.js"],
    );

    page.show("live", 1);
    await page.run("loadAdvisorPage()");

    // Submitting #task-form sends kind: "portfolio" with time & focus.
    page.el("task-time").value = "09:30";
    page.el("task-focus").value = "留意现金比例";
    await page.el("task-form").fire("submit");
    const addCall = calls.find((c) => c.method === "advisor.addTask");
    expect(addCall?.params?.kind).toBe("portfolio");
    expect(addCall?.params?.time).toBe("09:30");
    expect(addCall?.params?.focus).toBe("留意现金比例");

    // Dispatching chaosland:open-report renders the full portfolio review view cleanly.
    let updatedEvents = 0;
    page.run(
      'document.addEventListener("chaosland:scheduled-report-updated", () => { globalThis.__updated = (globalThis.__updated || 0) + 1; });',
    );
    await page.run('openSavedReport("rep_portfolio_1", { scroll: false })');
    expect(page.el("report-view").hidden).toBe(false);
    const renderedReportText = page
      .el("report-view")
      .all()
      .map((n) => n.textContent)
      .join(" ");
    expect(renderedReportText).toContain("当前总资产折合 100,000.00 美元");
    expect(renderedReportText).toContain("集中度提醒");
    expect(renderedReportText).toContain("前几大重仓");
    expect(renderedReportText).toContain("资产类别分布");

    // Clicking 「立即运行一次」 triggers advisor.runTask and emits chaosland:scheduled-report-updated.
    const runBtn = page
      .el("task-list")
      .all()
      .find((n) => n.className.includes("task-run-btn"));
    expect(runBtn?.textContent).toBe("立即运行一次");
    await runBtn?.fire("click");
    updatedEvents = Number(page.run("globalThis.__updated || 0"));
    expect(updatedEvents).toBe(1);

    // 3. Test renderer.js home summary card state, empty state, CTA dispatch, and ledger-mode isolation.
    const homeNodes = new Map<string, FakeNode>();
    const homeEl = (id: string) => {
      let n = homeNodes.get(id);
      if (!n) {
        n = new FakeNode(id.endsWith("-btn") ? "button" : "div");
        homeNodes.set(id, n);
      }
      return n;
    };
    const dispatched: { type: string; detail?: unknown }[] = [];
    let activeTab = "portfolio";
    let latestResponse: Record<string, unknown> = {
      ledgerMode: "live",
      hasReport: true,
      id: "rep_live_1",
      title: "整体持仓定期分析",
      savedTime: "2026-04-10 09:01",
      knownTime: "2026-04-10 09:00",
      headline: "正式账本最新组合体检摘要",
      highlights: ["要点一：现金比例稳健。", "要点二：暂无到期复看。"],
      slotDate: "2026-04-10",
      catchUp: false,
      modeLabel: "按当前账本事实本地生成",
    };

    // Extract clearHomeScheduledReport, renderHomeScheduledReport, refreshHomeScheduledReport from renderer.js
    const fnStart = rendererJs.indexOf("function clearHomeScheduledReport()");
    const fnEnd = rendererJs.indexOf("async function refreshPortfolio(");
    expect(fnStart).toBeGreaterThan(0);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const homeCardFns = rendererJs.slice(fnStart, fnEnd);

    const homeCtx = vm.createContext({
      el: homeEl,
      clear: (n: FakeNode | null) => {
        if (n) n.children = [];
      },
      create: (tag: string, cls = "", text = "") => Object.assign(new FakeNode(tag), { className: cls, textContent: text }),
      state: {
        ledgerMode: "live",
        modeEpoch: 1,
        modeSwitching: false,
        latestScheduledReportSeq: 0,
        latestScheduledReportId: null,
      },
      api: {
        advisor: {
          latestScheduledReport: async () => latestResponse,
        },
      },
      switchTab: (tab: string) => {
        activeTab = tab;
      },
      document: {
        dispatchEvent: (e: { type: string; detail?: unknown }) => {
          dispatched.push({ type: e.type, detail: e.detail });
          return true;
        },
      },
      CustomEvent: class {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
    });
    vm.runInContext(homeCardFns, homeCtx);

    // Populated home card
    await vm.runInContext("refreshHomeScheduledReport()", homeCtx);
    expect(homeEl("home-scheduled-report").dataset.hasReport).toBe("true");
    expect(homeEl("home-review-headline").textContent).toBe("正式账本最新组合体检摘要");
    expect(homeEl("home-review-highlights").children.map((c) => c.textContent)).toEqual([
      "要点一：现金比例稳健。",
      "要点二：暂无到期复看。",
    ]);
    expect(homeEl("home-review-open-btn").hidden).toBe(false);
    expect(homeEl("home-review-empty").hidden).toBe(true);

    // Stale/mismatched ledger response after mode switch is strictly ignored and card stays cleared.
    vm.runInContext('state.ledgerMode = "demo"; state.modeEpoch = 2; clearHomeScheduledReport();', homeCtx);
    expect(homeEl("home-scheduled-report").dataset.hasReport).toBe("false");
    expect(homeEl("home-review-open-btn").hidden).toBe(true);
    expect(homeEl("home-review-empty").hidden).toBe(false);
    // latestResponse still has ledgerMode: "live" -> must be ignored under demo mode!
    await vm.runInContext("refreshHomeScheduledReport()", homeCtx);
    expect(homeEl("home-scheduled-report").dataset.hasReport).toBe("false");
    expect(homeEl("home-review-empty").hidden).toBe(false);

    // Matching demo empty response renders unobtrusive empty state.
    latestResponse = {
      ledgerMode: "demo",
      hasReport: false,
      id: null,
      title: null,
      savedTime: null,
      knownTime: null,
      headline: null,
      highlights: [],
      slotDate: null,
      catchUp: false,
      modeLabel: null,
    };
    await vm.runInContext("refreshHomeScheduledReport()", homeCtx);
    expect(homeEl("home-scheduled-report").dataset.hasReport).toBe("false");
    expect(homeEl("home-review-empty").hidden).toBe(false);
    expect(activeTab).toBe("portfolio");
    expect(dispatched).toHaveLength(0);
  });
});
