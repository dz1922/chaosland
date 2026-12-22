import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Currency, Decimal, Instant } from "@chaosland/kernel";
import { openLedgerWriter } from "@chaosland/ledger";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  CalcError,
  evaluateProvenanceSuite,
  evaluateSafeCalc,
  formatTurnFooter,
  MAX_CALC_DERIVATION_DEPTH,
  type MethodConstantDeclaration,
  type ProvenanceEvalCase,
  type ReadOnlyDraftStore,
  type ReadOnlyMcpRuntime,
  type ReadOnlyReportStore,
  type ScreenshotDraftRecord,
  SessionFactRegistry,
  type StoredReportSummary,
  startReadOnlyMcpRuntime,
  verifyNumericProvenance,
} from "../src/index.js";

const inst = (s: string) => s as Instant;
const dec = (s: string) => s as Decimal;
const ccy = (s: string) => s as Currency;

const tempDirs: string[] = [];
const runtimes: ReadOnlyMcpRuntime[] = [];

afterEach(async () => {
  while (runtimes.length > 0) {
    const rt = runtimes.pop();
    if (rt) await rt.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

type SeedIds = {
  accUs: number;
  accHk: number;
  aapl: number;
  tencent: number;
  moutai: number;
  missingFund: number;
  aliasAapl: number;
};

async function createSeededLedger(): Promise<{ dbPath: string; ids: SeedIds }> {
  const dir = mkdtempSync(path.join(tmpdir(), "chaosland-v8-"));
  tempDirs.push(dir);
  const dbPath = path.join(dir, "ledger.sqlite");

  const writer = await openLedgerWriter(dbPath);
  try {
    const { repo } = writer;
    const t0 = inst("2026-06-15T21:00:00.000Z");
    const t1 = inst("2026-06-16T21:00:00.000Z");
    const t2 = inst("2026-06-17T07:00:00.000Z");

    const accUs = repo.insertAccount({
      source: { kind: "connector", connectorId: 1, externalKey: "acc-us-1" },
      label: "US Brokerage",
      createdAt: t0,
    });
    const accHk = repo.insertAccount({
      source: { kind: "connector", connectorId: 2, externalKey: "acc-hk-1" },
      label: "HK Brokerage",
      createdAt: t0,
    });

    const aapl = repo.insertInstrument(
      { class: "equity", symbol: "AAPL", venue: "XNAS", market: "US", currency: ccy("USD"), name: "Apple Inc." },
      t0,
    );
    const tencent = repo.insertInstrument(
      { class: "equity", symbol: "0700.HK", venue: "XHKG", market: "HK", currency: ccy("HKD"), name: "Tencent Holdings" },
      t0,
    );
    const moutai = repo.insertInstrument(
      { class: "equity", symbol: "600519.SS", venue: "XSHG", market: "CN", currency: ccy("CNY"), name: "Kweichow Moutai" },
      t0,
    );
    const missingFund = repo.insertInstrument(
      { class: "equity", symbol: "NODATA", venue: "XNAS", market: "US", currency: ccy("USD"), name: "No Fundamentals Corp" },
      t0,
    );
    // Cash instruments used by FX valuation in holdingsAt
    const hkdCash = repo.insertInstrument({ class: "cash", symbol: "HKD", market: "HK", currency: ccy("HKD"), name: "HKD" }, t0);
    const cnyCash = repo.insertInstrument({ class: "cash", symbol: "CNY", market: "CN", currency: ccy("CNY"), name: "CNY" }, t0);

    const aliasAapl = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "AAPL" });
    repo.insertAliasBinding({ aliasId: aliasAapl.id, recordedAt: t0, instrumentId: aapl.id, by: { kind: "user" } });

    const aliasTencent = repo.insertAlias({ scope: { kind: "connector", ref: "2" }, rawKey: "0700.HK" });
    repo.insertAliasBinding({ aliasId: aliasTencent.id, recordedAt: t0, instrumentId: tencent.id, by: { kind: "user" } });

    // Day 1 run & captures (2026-06-16 21:00Z): 100 AAPL @ 150 USD, 200 0700.HK @ 390 HKD (1 HKD = 0.128 USD)
    const run1 = repo.insertRun({
      scheduleId: "daily",
      triggerKind: "scheduled",
      state: "succeeded",
      startedAt: t1,
      endedAt: t1,
      slot: "2026-06-16",
    });
    repo.insertCapture({
      accountId: accUs.id,
      asOf: t1,
      recordedAt: t1,
      sourceAsOf: t1,
      slot: "2026-06-16",
      origin: { kind: "run", runId: run1.id },
      outcome: {
        status: "ok",
        lines: [{ aliasId: aliasAapl.id, bucket: "main", qty: dec("100") }],
        reportedTotal: { amount: dec("15000"), currency: ccy("USD") },
      },
    });
    repo.insertCapture({
      accountId: accHk.id,
      asOf: t1,
      recordedAt: t1,
      sourceAsOf: t1,
      slot: "2026-06-16",
      origin: { kind: "run", runId: run1.id },
      outcome: {
        status: "ok",
        lines: [{ aliasId: aliasTencent.id, bucket: "main", qty: dec("200") }],
        reportedTotal: { amount: dec("78000"), currency: ccy("HKD") },
      },
    });

    repo.insertPricePoint({
      instrumentId: aapl.id,
      asOf: t1,
      connectorId: 10,
      recordedAt: t1,
      price: { amount: dec("150"), currency: ccy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: tencent.id,
      asOf: t1,
      connectorId: 10,
      recordedAt: t1,
      price: { amount: dec("390"), currency: ccy("HKD") },
    });
    repo.insertPricePoint({
      instrumentId: hkdCash.id,
      asOf: t1,
      connectorId: 10,
      recordedAt: t1,
      price: { amount: dec("0.128"), currency: ccy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: cnyCash.id,
      asOf: t1,
      connectorId: 10,
      recordedAt: t1,
      price: { amount: dec("0.14"), currency: ccy("USD") },
    });

    // Day 2 run & captures (2026-06-17 07:00Z): AAPL rises to 156 (+600 USD), quantity stays 100
    const run2 = repo.insertRun({
      scheduleId: "daily",
      triggerKind: "scheduled",
      state: "succeeded",
      startedAt: t2,
      endedAt: t2,
      slot: "2026-06-17",
    });
    repo.insertCapture({
      accountId: accUs.id,
      asOf: t2,
      recordedAt: t2,
      sourceAsOf: t2,
      slot: "2026-06-17",
      origin: { kind: "run", runId: run2.id },
      outcome: {
        status: "ok",
        lines: [{ aliasId: aliasAapl.id, bucket: "main", qty: dec("100") }],
        reportedTotal: { amount: dec("15600"), currency: ccy("USD") },
      },
    });
    repo.insertCapture({
      accountId: accHk.id,
      asOf: t2,
      recordedAt: t2,
      sourceAsOf: t2,
      slot: "2026-06-17",
      origin: { kind: "run", runId: run2.id },
      outcome: {
        status: "ok",
        lines: [{ aliasId: aliasTencent.id, bucket: "main", qty: dec("200") }],
        reportedTotal: { amount: dec("78000"), currency: ccy("HKD") },
      },
    });

    repo.insertPricePoint({
      instrumentId: aapl.id,
      asOf: t2,
      connectorId: 10,
      recordedAt: t2,
      price: { amount: dec("156"), currency: ccy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: tencent.id,
      asOf: t2,
      connectorId: 10,
      recordedAt: t2,
      price: { amount: dec("390"), currency: ccy("HKD") },
    });
    repo.insertPricePoint({
      instrumentId: hkdCash.id,
      asOf: t2,
      connectorId: 10,
      recordedAt: t2,
      price: { amount: dec("0.128"), currency: ccy("USD") },
    });
    repo.insertPricePoint({
      instrumentId: cnyCash.id,
      asOf: t2,
      connectorId: 10,
      recordedAt: t2,
      price: { amount: dec("0.14"), currency: ccy("USD") },
    });

    // Fundamentals for AAPL at t2: EPS=10 -> P/E=15.6; eps_growth_yoy=30% -> PEG=0.52; net_debt=40, ebitda=100 -> 0.4
    const periodEnd = inst("2026-03-31T00:00:00.000Z");
    for (const [metric, value, unit] of [
      ["eps_ttm", "10", "USD"],
      ["eps_growth_yoy", "30", "percent"],
      ["net_debt", "40", "USD_B"],
      ["ebitda_ttm", "100", "USD_B"],
    ] as const) {
      repo.insertFundamentalPoint({
        instrumentId: aapl.id,
        metric,
        period: "2026Q1",
        periodEnd,
        asOf: t2,
        connectorId: 20,
        recordedAt: t2,
        value: dec(value),
        unit,
      });
    }

    return {
      dbPath,
      ids: {
        accUs: accUs.id,
        accHk: accHk.id,
        aapl: aapl.id,
        tencent: tencent.id,
        moutai: moutai.id,
        missingFund: missingFund.id,
        aliasAapl: aliasAapl.id,
      },
    };
  } finally {
    writer.close();
  }
}

async function callJsonTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name, arguments: args });
  const [first] = result.content as Array<{ type: string; text: string }>;
  const parsed = JSON.parse(first?.text ?? "{}") as Record<string, unknown>;
  if (result.isError) {
    throw new Error(`Tool ${name} returned error: ${JSON.stringify(parsed)}`);
  }
  return parsed;
}

describe("[V8] read-only MCP toolset, metrics_get/calc, per-turn knownAt & numeric provenance verifier", () => {
  it("exposes all 14 read-only MCP tools over local HTTP with SQLite query_only=ON and produces traceable factIds", async () => {
    const { dbPath, ids } = await createSeededLedger();

    const draftRecord: ScreenshotDraftRecord = {
      draftId: "draft-aapl",
      accountId: ids.accUs,
      createdAt: inst("2026-06-17T06:00:00.000Z"),
      status: "editing",
      lines: [
        {
          lineNo: 1,
          market: "US",
          rawName: "Apple",
          candidateSymbol: "AAPL",
          qty: "100",
          price: "156",
          marketValue: "15600",
          currency: "USD",
          status: "warning",
        },
      ],
    };
    const draftStore: ReadOnlyDraftStore = {
      getDraft(draftId) {
        return draftId === "draft-aapl" ? draftRecord : undefined;
      },
    };
    const reportStore: ReadOnlyReportStore = {
      listReports(): readonly StoredReportSummary[] {
        return [
          {
            reportId: "rep-1",
            expert: "lynch",
            title: "AAPL Lynch 复核",
            createdAt: inst("2026-06-17T06:30:00.000Z"),
            knownAt: inst("2026-06-17T07:00:00.000Z"),
            summary: "PEG 低于 1 且资产负债表稳健",
          },
        ];
      },
    };

    const runtime = await startReadOnlyMcpRuntime({
      ledgerPath: dbPath,
      draftStore,
      reportStore,
      timeZone: "UTC",
      defaultDayTz: "UTC",
    });
    runtimes.push(runtime);

    // Double-layer read-only proof on the underlying reader connection
    const qOnly = (runtime.db.prepare("PRAGMA query_only").get() as { query_only?: number } | undefined)?.query_only;
    expect(qOnly).toBe(1);
    expect(() => runtime.db.exec("INSERT INTO setting(key, value) VALUES ('bad', '1')")).toThrow(/readonly/i);

    const knownAt = "2026-06-17T08:00:00.000Z";
    runtime.server.addSession("sess-main", "tok-main");
    runtime.server.setSessionTurn("sess-main", { turnId: "sess-main:turn:1", knownAt, turnIndex: 1 });

    const client = new Client({ name: "v8-client", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(runtime.server.url), {
        requestInit: { headers: { authorization: "Bearer tok-main" } },
      }),
    );

    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "accounts_list",
        "calc",
        "captures_get",
        "data_health",
        "draft_get",
        "draft_propose_patch",
        "fundamentals_get",
        "holdings_changes",
        "holdings_get",
        "instrument_search",
        "lineage",
        "metrics_get",
        "prices_history",
        "reports_get",
      ]);

      // Call every read-only tool
      const holdings = await callJsonTool(client, "holdings_get", { date: "2026-06-17", displayCurrency: "CNY" });
      const totalUsd = (holdings.total as { usd: { value: string; factId: string } }).usd;
      // 100*156 + 200*390*0.128 = 15600 + 9984 = 25584
      expect(totalUsd.value).toBe("25584");
      expect(totalUsd.factId).toMatch(/^f_/);

      const changes = await callJsonTool(client, "holdings_changes", {
        fromDate: "2026-06-16",
        toDate: "2026-06-17",
        displayCurrency: "CNY",
      });
      expect((changes.total as { usdDelta: { exact: string } }).usdDelta.exact).toBe("600");

      const accounts = await callJsonTool(client, "accounts_list");
      expect((accounts.accounts as unknown[]).length).toBe(2);

      const search = await callJsonTool(client, "instrument_search", { query: "0700" });
      expect((search.instruments as Array<{ symbol: string }>)[0]?.symbol).toBe("0700.HK");

      const prices = await callJsonTool(client, "prices_history", { instrumentId: ids.aapl });
      expect((prices.prices as unknown[]).length).toBe(2);

      const fundamentals = await callJsonTool(client, "fundamentals_get", { instrumentId: ids.aapl });
      expect((fundamentals.points as unknown[]).length).toBe(4);

      const captures = await callJsonTool(client, "captures_get", { accountId: ids.accUs });
      expect((captures.captures as unknown[]).length).toBe(2);

      const reports = await callJsonTool(client, "reports_get", { expert: "lynch" });
      expect((reports.reports as unknown[]).length).toBe(1);

      const health = await callJsonTool(client, "data_health", { date: "2026-06-16" });
      expect(health.incomplete).toBe(false);
      expect((health.gapCount as { value: string }).value).toBe("0");

      const draft = await callJsonTool(client, "draft_get", { draftId: "draft-aapl" });
      expect((draft.draft as { status: string }).status).toBe("editing");

      // draft_propose_patch validates precondition (expectedOldValue) and never writes to disk/DB
      const stalePatch = await client.callTool({
        name: "draft_propose_patch",
        arguments: {
          draftId: "draft-aapl",
          lineNo: 1,
          field: "qty",
          expectedOldValue: "99",
          proposedNewValue: "105",
        },
      });
      expect(stalePatch.isError).toBe(true);

      const validPatch = await callJsonTool(client, "draft_propose_patch", {
        draftId: "draft-aapl",
        lineNo: 1,
        field: "qty",
        expectedOldValue: "100",
        proposedNewValue: "105",
        reason: "OCR 位数核对建议",
      });
      expect(validPatch.persisted).toBe(false);
      expect(validPatch.preconditionsMet).toBe(true);
      expect(draftRecord.lines[0]?.qty).toBe("100");

      // metrics_get on AAPL -> deterministic exact Decimal P/E=15.6, growth=30%, PEG=0.52, NetDebt/EBITDA=0.4
      const metricsRes = await callJsonTool(client, "metrics_get", { instrumentId: ids.aapl });
      const metricMap = metricsRes.metrics as Record<
        string,
        { status: string; value?: string; factId?: string; inputFactIds: string[]; missingFields?: string[] }
      >;
      expect(metricMap.pe?.value).toBe("15.6");
      expect(metricMap.earnings_growth?.value).toBe("30");
      expect(metricMap.peg?.value).toBe("0.52");
      expect(metricMap.peg?.inputFactIds).toHaveLength(2);
      expect(metricMap.net_debt_to_ebitda?.value).toBe("0.4");

      // metrics_get on instrument with missing fundamentals -> explicit missing fields, zero fabrication
      const missingMetrics = await callJsonTool(client, "metrics_get", { instrumentId: ids.missingFund });
      const missingMap = missingMetrics.metrics as Record<string, { status: string; missingFields?: string[] }>;
      expect(Object.values(missingMap).every((m) => m.status === "missing")).toBe(true);
      expect(missingMap.pe?.missingFields).toContain("eps_ttm");

      // calc tool -> safe Decimal evaluation with derived lineage
      const peId = metricMap.pe?.factId ?? "";
      const growthId = metricMap.earnings_growth?.factId ?? "";
      const calcRes = await callJsonTool(client, "calc", {
        expression: `(${peId} / ${growthId}) * 100`,
        factIds: [peId, growthId],
        unit: "index",
        displayPrecision: 2,
      });
      expect(calcRes.value).toBe("52");
      expect(calcRes.factId).toMatch(/^f_/);

      // lineage tool returns full recursive provenance chain for derived calc fact
      const lineageRes = await callJsonTool(client, "lineage", { factId: calcRes.factId });
      const rootNode = lineageRes.lineage as { factId: string; lineage: { kind: string }; inputs: Array<{ factId: string }> };
      expect(rootNode.factId).toBe(calcRes.factId);
      expect(rootNode.lineage.kind).toBe("derived");
      expect(rootNode.inputs.map((i) => i.factId).sort()).toEqual([growthId, peId].sort());

      // calc security rejections: division by zero, undeclared var, function call injection
      for (const badArgs of [
        { expression: `${peId} / 0`, factIds: [peId] },
        { expression: "undeclared_var + 1", factIds: [peId] },
        { expression: "process.exit(1)", factIds: [] },
        { expression: "eval(1+1)", factIds: [] },
      ]) {
        const res = await client.callTool({ name: "calc", arguments: badArgs });
        expect(res.isError).toBe(true);
      }

      // Cross-session factId isolation
      runtime.server.addSession("sess-other", "tok-other");
      runtime.server.setSessionTurn("sess-other", { turnId: "sess-other:turn:1", knownAt, turnIndex: 1 });
      const otherClient = new Client({ name: "v8-other", version: "0" });
      await otherClient.connect(
        new StreamableHTTPClientTransport(new URL(runtime.server.url), {
          requestInit: { headers: { authorization: "Bearer tok-other" } },
        }),
      );
      try {
        const crossCalc = await otherClient.callTool({
          name: "calc",
          arguments: { expression: `${peId} * 2`, factIds: [peId] },
        });
        expect(crossCalc.isError).toBe(true);
        const crossLineage = await otherClient.callTool({
          name: "lineage",
          arguments: { factId: peId },
        });
        expect(crossLineage.isError).toBe(true);
      } finally {
        await otherClient.close();
      }
    } finally {
      await client.close();
    }
  });

  it("advances session.knownAt per user turn (§8-B), locks tool calls within a turn, emits Chinese update notice and footer", async () => {
    const { dbPath, ids } = await createSeededLedger();
    let clockDate = new Date("2026-06-16T22:00:00.000Z");

    const runtime = await startReadOnlyMcpRuntime({
      ledgerPath: dbPath,
      now: () => clockDate,
      timeZone: "UTC",
      defaultDayTz: "UTC",
      mcpOptions: { defaultSessionTtlMs: 24 * 60 * 60 * 1000 },
    });
    runtimes.push(runtime);

    // Start session and Turn 1 at 2026-06-16 22:00Z (only Day 1 capture is recorded <= 22:00Z)
    runtime.server.addSession("sess-turn", "tok-turn", { knownAt: clockDate.toISOString() });
    const turn1 = runtime.coordinator.beginTurn("sess-turn");
    expect(turn1.knownAt).toBe("2026-06-16T22:00:00.000Z");
    expect(turn1.systemNotice).toBeNull();
    expect(turn1.dataCutoffFooter).toBe("数据截至 22:00");

    const client = new Client({ name: "v8-turn-client", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(runtime.server.url), {
        requestInit: { headers: { authorization: "Bearer tok-turn" } },
      }),
    );

    try {
      const h1a = await callJsonTool(client, "holdings_get", { date: "2026-06-16" });
      // Day 1 total = 100*150 + 200*390*0.128 = 15000 + 9984 = 24984
      expect((h1a.total as { usd: { value: string } }).usd.value).toBe("24984");

      // While still inside Turn 1, a new capture arrives in the ledger at 2026-06-17T07:30Z!
      const writer = await openLedgerWriter(dbPath);
      try {
        const t3 = inst("2026-06-17T07:30:00.000Z");
        const run3 = writer.repo.insertRun({
          triggerKind: "manual",
          state: "succeeded",
          startedAt: t3,
          endedAt: t3,
        });
        writer.repo.insertCapture({
          accountId: ids.accUs,
          asOf: t3,
          recordedAt: t3,
          sourceAsOf: t3,
          origin: { kind: "run", runId: run3.id },
          outcome: {
            status: "ok",
            lines: [{ aliasId: ids.aliasAapl, bucket: "main", qty: dec("120") }],
            reportedTotal: { amount: dec("18720"), currency: ccy("USD") },
          },
        });
      } finally {
        writer.close();
      }

      // Second tool call in Turn 1 MUST stay locked to Turn 1's knownAt (2026-06-16T22:00Z).
      const h1b = await callJsonTool(client, "holdings_get", { mode: "now" });
      expect(h1b.knownAt).toBe("2026-06-16T22:00:00.000Z");
      expect((h1b.total as { usd: { value: string } }).usd.value).toBe("24984");

      // Now user sends Turn 2 at 2026-06-17T08:00Z -> knownAt advances, Chinese update notice emitted!
      clockDate = new Date("2026-06-17T08:00:00.000Z");
      const turn2 = runtime.coordinator.beginTurn("sess-turn");
      expect(turn2.knownAt).toBe("2026-06-17T08:00:00.000Z");
      expect(turn2.systemNotice).toBe("账本已更新：06-17 07:30 快照、行情更新、财报更新");
      expect(turn2.dataCutoffFooter).toBe("数据截至 08:00");

      const h2 = await callJsonTool(client, "holdings_get", { mode: "now" });
      expect(h2.knownAt).toBe("2026-06-17T08:00:00.000Z");
      // 120*156 + 200*390*0.128 = 18720 + 9984 = 28704
      expect((h2.total as { usd: { value: string } }).usd.value).toBe("28704");

      // Replay log records exact knownAt for every tool call across turns.
      const log = runtime.coordinator.getToolCallAuditLog("sess-turn");
      expect(log).toHaveLength(3);
      expect(log.map((e) => [e.turnIndex, e.knownAt])).toEqual([
        [1, "2026-06-16T22:00:00.000Z"],
        [1, "2026-06-16T22:00:00.000Z"],
        [2, "2026-06-17T08:00:00.000Z"],
      ]);
      expect(runtime.coordinator.appendFooterToAnswer("总览如上。", "sess-turn")).toContain("数据截至 08:00");
    } finally {
      await client.close();
    }
  });

  it("achieves 100% true-error detection and 0% false-positive rate across a 24-case V8 numeric provenance suite", () => {
    const registry = new SessionFactRegistry();
    const s1 = "session-v8-main";
    const s2 = "session-v8-other";
    const knownAt = inst("2026-06-17T08:00:00.000Z");

    const fTotalUsd = registry.register({
      value: dec("25584"),
      unit: "USD",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-1",
      toolName: "holdings_get",
      knownAt,
      lineage: { kind: "holding" },
    });
    const fDeltaUsd = registry.register({
      value: dec("600"),
      unit: "USD",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-2",
      toolName: "holdings_changes",
      knownAt,
      lineage: { kind: "change" },
    });
    const fNegDelta = registry.register({
      value: dec("-125.5"),
      unit: "USD",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-2",
      toolName: "holdings_changes",
      knownAt,
      lineage: { kind: "change" },
    });
    const fPe = registry.register({
      value: dec("15.6"),
      unit: "ratio",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-3",
      toolName: "metrics_get",
      knownAt,
      lineage: { kind: "metric" },
    });
    const fGrowth = registry.register({
      value: dec("30"),
      unit: "percent",
      precision: 1,
      sessionId: s1,
      toolCallId: "tc-3",
      toolName: "metrics_get",
      knownAt,
      lineage: { kind: "metric" },
    });
    const fPeg = registry.register({
      value: dec("0.52"),
      unit: "ratio",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-3",
      toolName: "metrics_get",
      knownAt,
      lineage: { kind: "metric" },
    });
    const fQty = registry.register({
      value: dec("100"),
      unit: "shares",
      precision: 0,
      sessionId: s1,
      toolCallId: "tc-1",
      toolName: "holdings_get",
      knownAt,
      lineage: { kind: "holding" },
    });
    const fNetDebtEbitda = registry.register({
      value: dec("0.4"),
      unit: "ratio",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-3",
      toolName: "metrics_get",
      knownAt,
      lineage: { kind: "metric" },
    });
    const fOtherSession = registry.register({
      value: dec("99999"),
      unit: "USD",
      precision: 2,
      sessionId: s2,
      toolCallId: "tc-other",
      toolName: "holdings_get",
      knownAt,
      lineage: { kind: "holding" },
    });

    const knownTickers = ["AAPL", "0700.HK", "600519.SS", "000001.SZ"] as const;
    const declaredMethodConstants: readonly MethodConstantDeclaration[] = [
      { uri: "method://lynch/peg_cheap", value: dec("1"), precision: 1, description: "Lynch PEG attractive threshold" },
      { uri: "method://lynch/peg_expensive", value: dec("2"), precision: 1, description: "Lynch PEG expensive threshold" },
      { uri: "method://lynch/debt_equity_safe", value: dec("0.5"), precision: 2, description: "Conservative leverage threshold" },
    ];

    const makeCase = (
      id: string,
      description: string,
      expectedValid: boolean,
      answerText: string,
      expectedErrorCodes?: ProvenanceEvalCase["expectedErrorCodes"],
    ): ProvenanceEvalCase => ({
      id,
      description,
      answerText,
      sessionId: s1,
      facts: registry,
      knownTickers,
      declaredMethodConstants,
      expectedValid,
      ...(expectedErrorCodes !== undefined ? { expectedErrorCodes } : {}),
    });

    const evalCases: ProvenanceEvalCase[] = [
      // --- 12 VALID CASES (must have 0 false positives) ---
      makeCase(
        "valid-01",
        "USD total with commas",
        true,
        `当前合并持仓总市值为 $25,584.00 [fact:${fTotalUsd.factId}]。\n数据截至 08:00`,
      ),
      makeCase(
        "valid-02",
        "positive change and shares",
        true,
        `较前一日净变化为 +$600 [fact:${fDeltaUsd.factId}]，其中持仓数量维持 100 股 [fact:${fQty.factId}]。`,
      ),
      makeCase("valid-03", "negative delta", true, `汇率折算影响为 -$125.50 [fact:${fNegDelta.factId}]。`),
      makeCase(
        "valid-04",
        "exact metrics PE/growth/PEG",
        true,
        `AAPL 市盈率为 15.6 倍 [fact:${fPe.factId}]，盈利增速 30% [fact:${fGrowth.factId}]，PEG 为 0.52 [fact:${fPeg.factId}]。`,
      ),
      makeCase(
        "valid-05",
        "method constant short syntax",
        true,
        `按 Lynch 标准，PEG 0.52 [fact:${fPeg.factId}] 显著低于 1.0 [method:lynch/peg_cheap] 的低估线，也远低于 2.0 [method:lynch/peg_expensive]。`,
      ),
      makeCase(
        "valid-06",
        "method constant URI syntax",
        true,
        `净负债/EBITDA 为 0.40 [fact:${fNetDebtEbitda.factId}]，低于稳健阈值 0.5 [method://lynch/debt_equity_safe]。`,
      ),
      makeCase(
        "valid-07",
        "exempt dates and times",
        true,
        `截至 2026-06-17（06-17 07:00 快照，2026年6月17日 08:00:00 更新），2026Q1 财报已入账。\n数据截至 08:00`,
      ),
      makeCase(
        "valid-08",
        "exempt known tickers",
        true,
        `重点关注 0700.HK、600519.SS 与 000001.SZ 的基本面变化，以及 AAPL 的当前持仓 100 股 [fact:${fQty.factId}]。`,
      ),
      makeCase(
        "valid-09",
        "exempt ordered lists and Chinese ordinals",
        true,
        [
          `1. 总市值 $25,584 [fact:${fTotalUsd.factId}]`,
          `2) 日变化 +$600.00 [fact:${fDeltaUsd.factId}]`,
          `第 1 条建议：持续跟踪 0700.HK 在 2026-06-17 的估值。`,
        ].join("\n"),
      ),
      makeCase(
        "valid-10",
        "rounding within declared precision",
        true,
        `AAPL P/E 为 15.60 [fact:${fPe.factId}]，PEG 为 0.52 [fact:${fPeg.factId}]。`,
      ),
      makeCase("valid-11", "text without numbers", true, "当前所有账户同步状态正常，暂无未处理缺口或估值告警。"),
      makeCase(
        "valid-12",
        "combined real report",
        true,
        [
          "账本已更新：06-17 07:00 快照",
          `1. 持仓总览：截至 2026-06-17，合并市值 $25,584.00 [fact:${fTotalUsd.factId}]，较 06-16 增加 +$600 [fact:${fDeltaUsd.factId}]。`,
          `2. 标的 0700.HK 与 600519.SS 暂无异常；AAPL 持有 100 股 [fact:${fQty.factId}]，PEG 0.52 [fact:${fPeg.factId}] < 1.0 [method:lynch/peg_cheap]。`,
          "数据截至 08:00",
        ].join("\n"),
      ),

      // --- 12 TRUE-ERROR CASES (must have 100% detection rate) ---
      makeCase("err-01", "bare amount without citation", false, "当前总市值约 $25,584，表现良好。", ["missing_citation"]),
      makeCase(
        "err-02",
        "bare percentage without citation",
        false,
        `AAPL 估值合理，盈利增速高达 30%，PEG 为 0.52 [fact:${fPeg.factId}]。`,
        ["missing_citation"],
      ),
      makeCase(
        "err-03",
        "AI mental math PEG 0.53 vs 0.52",
        false,
        `AAPL 市盈率 15.6 [fact:${fPe.factId}]，增速 30% [fact:${fGrowth.factId}]，PEG 为 0.53 [fact:${fPeg.factId}]。`,
        ["value_mismatch"],
      ),
      makeCase("err-04", "value mismatch on total USD", false, `当前合并持仓总市值为 $25,585.00 [fact:${fTotalUsd.factId}]。`, [
        "value_mismatch",
      ]),
      makeCase("err-05", "sign flipped value mismatch", false, `汇率折算影响为 +$125.50 [fact:${fNegDelta.factId}]。`, [
        "value_mismatch",
      ]),
      makeCase("err-06", "cross-session fact reference", false, `另一会话的持仓总值为 $99,999 [fact:${fOtherSession.factId}]。`, [
        "unknown_fact",
      ]),
      makeCase("err-07", "nonexistent factId", false, "当前总市值为 $25,584 [fact:fact_does_not_exist_999]。", ["unknown_fact"]),
      makeCase(
        "err-08",
        "undeclared method constant",
        false,
        `PEG 0.52 [fact:${fPeg.factId}] 低于自造阈值 0.8 [method:lynch/invented_threshold]。`,
        ["undeclared_method_constant"],
      ),
      makeCase("err-09", "tampered method constant value", false, `按 Lynch 方法，PEG 应低于 1.5 [method:lynch/peg_cheap]。`, [
        "method_value_mismatch",
      ]),
      makeCase("err-10", "unknown ticker not exempt", false, "未知代码 9988.HK 昨日大涨。", ["missing_citation"]),
      makeCase("err-11", "mid-line number not list ordinal", false, "我们重点关注 2.5 倍以上的收益空间。", ["missing_citation"]),
      makeCase(
        "err-12",
        "mixed valid and hallucinated number",
        false,
        `1. 市值 $25,584 [fact:${fTotalUsd.factId}]；2. 预计明年上涨 18%。`,
        ["missing_citation"],
      ),
    ];

    const summary = evaluateProvenanceSuite(evalCases);
    expect(summary.totalCases).toBe(24);
    expect(summary.invalidCases).toBe(12);
    expect(summary.trueErrorsCaught).toBe(12);
    expect(summary.trueErrorDetectionRate).toBe(1);
    expect(summary.falsePositives).toBe(0);
    expect(summary.falsePositiveRate).toBe(0);
    expect(summary.falseNegatives).toBe(0);

    // Spot-check specific structured error codes
    const verifyOptions = { sessionId: s1, knownTickers, declaredMethodConstants };

    const pegMismatch = verifyNumericProvenance(`PEG 为 0.53 [fact:${fPeg.factId}]`, registry, verifyOptions);
    expect(pegMismatch.valid).toBe(false);
    expect(pegMismatch.errors[0]?.code).toBe("value_mismatch");

    const crossSession = verifyNumericProvenance(`总值 $99,999 [fact:${fOtherSession.factId}]`, registry, verifyOptions);
    expect(crossSession.valid).toBe(false);
    expect(crossSession.errors[0]?.code).toBe("unknown_fact");
    expect(crossSession.errors[0]?.expectedValue).toBeUndefined();
    expect(crossSession.errors[0]?.message).not.toContain("99999");
    expect(crossSession.errors[0]?.message).not.toContain(s2);

    const undeclaredMethod = verifyNumericProvenance("阈值 0.8 [method:lynch/unknown]", registry, verifyOptions);
    expect(undeclaredMethod.valid).toBe(false);
    expect(undeclaredMethod.errors[0]?.code).toBe("undeclared_method_constant");
  });

  // P4-a scope note: covers offline V8 numeric provenance corpus & MCP runtime invariants;
  // live nightly Lynch dialogues over real providers are scheduled for P6/P7.
  it("[Blocker 1 / Important 3 / Important 6] covers full-width, Unicode minus, accounting parens, scientific notation, strict exemptions, unit/currency/method checks, ROUND_HALF_UP, and per-violation scoring", () => {
    const registry = new SessionFactRegistry();
    const s1 = "sess-b1";
    const knownAt = inst("2026-06-17T08:00:00.000Z");

    const fUsd100 = registry.register({
      value: dec("100"),
      unit: "USD",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-1",
      toolName: "holdings_get",
      knownAt,
      lineage: { kind: "holding" },
    });
    const fHkd100 = registry.register({
      value: dec("100"),
      unit: "HKD",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-1",
      toolName: "holdings_get",
      knownAt,
      lineage: { kind: "holding" },
    });
    const fCnyWan = registry.register({
      value: dec("1234500"),
      unit: "CNY",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-1",
      toolName: "holdings_get",
      knownAt,
      lineage: { kind: "holding" },
    });
    const fNegUsd = registry.register({
      value: dec("-125.5"),
      unit: "USD",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-1",
      toolName: "holdings_changes",
      knownAt,
      lineage: { kind: "change" },
    });
    const fNeg100 = registry.register({
      value: dec("-100"),
      unit: "USD",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-1",
      toolName: "holdings_changes",
      knownAt,
      lineage: { kind: "change" },
    });
    const fSci = registry.register({
      value: dec("1250000"),
      unit: "shares",
      precision: 0,
      sessionId: s1,
      toolCallId: "tc-1",
      toolName: "holdings_get",
      knownAt,
      lineage: { kind: "holding" },
    });
    const fYiShares = registry.register({
      value: dec("125000000"),
      unit: "shares",
      precision: 0,
      sessionId: s1,
      toolCallId: "tc-1",
      toolName: "holdings_get",
      knownAt,
      lineage: { kind: "holding" },
    });
    const fShares100 = registry.register({
      value: dec("100"),
      unit: "shares",
      precision: 0,
      sessionId: s1,
      toolCallId: "tc-1",
      toolName: "holdings_get",
      knownAt,
      lineage: { kind: "holding" },
    });
    const fHalfUp = registry.register({
      value: dec("0.525"),
      unit: "ratio",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-1",
      toolName: "metrics_get",
      knownAt,
      lineage: { kind: "metric" },
    });
    const fPeg052 = registry.register({
      value: dec("0.52"),
      unit: "ratio",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-1",
      toolName: "metrics_get",
      knownAt,
      lineage: { kind: "metric" },
    });

    const knownTickers = ["0700.HK", "AAPL"] as const;
    const declaredMethodConstants: readonly MethodConstantDeclaration[] = [
      {
        uri: "method://lynch/peg_threshold",
        value: dec("1"),
        precision: 1,
        dimension: { kind: "method_threshold" },
        description: "Lynch PEG threshold",
      },
    ];
    const opts = { sessionId: s1, knownTickers, declaredMethodConstants };

    // Valid lexing & no false positives (Important 3)
    expect(verifyNumericProvenance(`市值为１２３．４５万元 [fact:${fCnyWan.factId}]`, registry, opts).valid).toBe(true);
    expect(verifyNumericProvenance(`汇率影响为 −125.50美元 [fact:${fNegUsd.factId}]`, registry, opts).valid).toBe(true);
    expect(verifyNumericProvenance(`本期亏损 (100) [fact:${fNeg100.factId}]`, registry, opts).valid).toBe(true);
    expect(verifyNumericProvenance(`股本为 1.25e6 [fact:${fSci.factId}]`, registry, opts).valid).toBe(true);
    expect(verifyNumericProvenance(`总股本 1.25亿股 [fact:${fYiShares.factId}]`, registry, opts).valid).toBe(true);
    expect(verifyNumericProvenance(`港股余额 100港元 [fact:${fHkd100.factId}]`, registry, opts).valid).toBe(true);

    // Full-width & Unicode minus uncited MUST be caught
    expect(verifyNumericProvenance("市值为１２３．４５万元", registry, opts).errors[0]?.code).toBe("missing_citation");
    expect(verifyNumericProvenance("亏损 −125.50美元", registry, opts).errors[0]?.code).toBe("missing_citation");
    expect(verifyNumericProvenance("净亏损 (100)", registry, opts).errors[0]?.code).toBe("missing_citation");
    const sciUncited = verifyNumericProvenance("规模约 1.25e6", registry, opts);
    expect(sciUncited.valid).toBe(false);
    expect(sciUncited.checkedNumbers).toHaveLength(1);
    expect(sciUncited.checkedNumbers[0]?.tokenText).toBe("1.25e6");

    // Exemption boundary counterexamples: NEVER exempt currency-prefixed dates or currency/unit-attached tickers
    for (const badText of ["市值为 $2026-06-17", "持仓 $0700", "买入 0700股", "市值 0700美元"]) {
      const res = verifyNumericProvenance(badText, registry, opts);
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.code === "missing_citation")).toBe(true);
    }

    // Currency & unit mismatch counterexamples
    for (const badCurrencyText of [
      `市值 HK$100 [fact:${fUsd100.factId}]`,
      `市值 ¥100 [fact:${fUsd100.factId}]`,
      `市值 100港元 [fact:${fUsd100.factId}]`,
    ]) {
      const res = verifyNumericProvenance(badCurrencyText, registry, opts);
      expect(res.valid).toBe(false);
      expect(res.errors[0]?.code).toBe("unit_mismatch");
    }
    const sharesAsPct = verifyNumericProvenance(`占比 100% [fact:${fShares100.factId}]`, registry, opts);
    expect(sharesAsPct.valid).toBe(false);
    expect(sharesAsPct.errors[0]?.code).toBe("unit_mismatch");

    // Method constant misused in holding quantity / currency context
    const badMethodCtx = verifyNumericProvenance("持仓共 1 股 [method://lynch/peg_threshold]", registry, opts);
    expect(badMethodCtx.valid).toBe(false);
    expect(badMethodCtx.errors[0]?.code).toBe("method_context_mismatch");

    // Single strict ROUND_HALF_UP & no arbitrary precision downgrade (Important 3)
    expect(verifyNumericProvenance(`PEG 为 0.53 [fact:${fHalfUp.factId}]`, registry, opts).valid).toBe(true);
    const halfEvenRejected = verifyNumericProvenance(`PEG 为 0.52 [fact:${fHalfUp.factId}]`, registry, opts);
    expect(halfEvenRejected.valid).toBe(false);
    expect(halfEvenRejected.errors[0]?.code).toBe("value_mismatch");

    const downgradedRejected = verifyNumericProvenance(`PEG 约 1 [fact:${fPeg052.factId}]`, registry, opts);
    expect(downgradedRejected.valid).toBe(false);
    expect(downgradedRejected.errors[0]?.code).toBe("value_mismatch");

    // Per-violation suite scoring (Important 6): both 100 and １２３元 must be caught individually.
    const bothCaught = evaluateProvenanceSuite([
      {
        id: "multi-both",
        description: "both ASCII and full-width uncited amounts caught",
        answerText: "金额 100，另有１２３元",
        sessionId: s1,
        facts: registry,
        knownTickers,
        declaredMethodConstants,
        expectedValid: false,
        expectedViolations: [
          { code: "missing_citation", tokenText: "100" },
          { code: "missing_citation", tokenText: "１２３元" },
        ],
      },
    ]);
    expect(bothCaught.falseNegatives).toBe(0);
    expect(bothCaught.trueErrorDetectionRate).toBe(1);

    // If an expected violation is not caught by the verifier, suite MUST score it as false_negative!
    const missedCheck = evaluateProvenanceSuite([
      {
        id: "multi-missed",
        description: "missing expected violation counted as false_negative",
        answerText: "金额 100",
        sessionId: s1,
        facts: registry,
        knownTickers,
        declaredMethodConstants,
        expectedValid: false,
        expectedViolations: [
          { code: "missing_citation", tokenText: "100" },
          { code: "value_mismatch", tokenText: "999" },
        ],
      },
    ]);
    expect(missedCheck.falseNegatives).toBe(1);
    expect(missedCheck.outcomes[0]?.classification).toBe("false_negative");
    expect(missedCheck.outcomes[0]?.missedViolations).toHaveLength(1);
  });

  it("[Blocker 2 / Important 5] rejects tool calls without active turn, rolls back beginTurn on sync failure, preserves immutable TurnHandle footers, audits errors, and detects fundamental updates", async () => {
    const { dbPath, ids } = await createSeededLedger();
    let clockDate = new Date("2026-06-16T22:00:00.000Z");

    const runtime = await startReadOnlyMcpRuntime({
      ledgerPath: dbPath,
      now: () => clockDate,
      timeZone: "UTC",
      defaultDayTz: "UTC",
      mcpOptions: { defaultSessionTtlMs: 24 * 60 * 60 * 1000 },
    });
    runtimes.push(runtime);

    // 1. Session added WITHOUT knownAt -> ALL business tools MUST reject with turn-not-active (never read latest!).
    runtime.server.addSession("sess-no-turn", "tok-no-turn");
    const client = new Client({ name: "v8-b2", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(runtime.server.url), {
        requestInit: { headers: { authorization: "Bearer tok-no-turn" } },
      }),
    );

    try {
      for (const toolName of ["holdings_get", "accounts_list", "instrument_search", "reports_get"]) {
        const res = await client.callTool({ name: toolName, arguments: {} });
        expect(res.isError).toBe(true);
        const [first] = res.content as Array<{ text: string }>;
        expect(JSON.parse(first?.text ?? "{}").error?.code).toBe("turn-not-active");
      }

      // Error tool calls MUST be recorded in TurnCoordinator audit log (Important 5).
      const preAudit = runtime.coordinator.getToolCallAuditLog("sess-no-turn");
      expect(preAudit).toHaveLength(4);
      expect(preAudit.every((entry) => entry.isError && entry.errorCode === "turn-not-active")).toBe(true);

      // 2. beginTurn rolls back atomically if MCP session does not exist / updateSessionKnownAt fails.
      expect(() => runtime.coordinator.beginTurn("nonexistent-session")).toThrow(/Failed to synchronize MCP session/);
      expect(runtime.coordinator.getActiveTurn("nonexistent-session")).toBeUndefined();

      // 3. Immutable TurnHandle: Turn 1 footer stays 22:00 even after Turn 2 begins at 08:00.
      const turn1 = runtime.coordinator.beginTurn("sess-no-turn");
      expect(turn1.knownAt).toBe("2026-06-16T22:00:00.000Z");

      // Capture a Turn 1 fact and then add ONLY a fundamental_point before Turn 2 (no new capture!).
      const writer = await openLedgerWriter(dbPath);
      try {
        writer.repo.insertFundamentalPoint({
          instrumentId: ids.tencent,
          metric: "eps_ttm",
          period: "2026Q1",
          periodEnd: inst("2026-03-31T00:00:00.000Z"),
          asOf: inst("2026-06-17T06:00:00.000Z"),
          connectorId: 20,
          recordedAt: inst("2026-06-17T07:45:00.000Z"),
          value: dec("20"),
          unit: "HKD",
        });
      } finally {
        writer.close();
      }

      // Advance to Turn 2 at 07:10 (between Day 2 at 07:00 and our fundamental at 07:45)
      clockDate = new Date("2026-06-17T07:10:00.000Z");
      const turn2 = runtime.coordinator.beginTurn("sess-no-turn");
      expect(formatTurnFooter(turn1, "UTC")).toBe("数据截至 22:00");
      expect(runtime.coordinator.appendFooterToAnswer("第一轮回答", turn1)).toContain("数据截至 22:00");
      expect(formatTurnFooter(turn2, "UTC")).toBe("数据截至 07:10");

      // Turn 3 at 07:50: ONLY the fundamental_point at 07:45 was added since 07:10 -> MUST trigger hasChanges=true + 财报更新!
      clockDate = new Date("2026-06-17T07:50:00.000Z");
      const turn3 = runtime.coordinator.beginTurn("sess-no-turn");
      expect(turn3.ledgerChanges.hasChanges).toBe(true);
      expect(turn3.ledgerChanges.newFundamentalPointCount).toBe(1);
      expect(turn3.systemNotice).toContain("财报更新");

      // 4. Early turn cannot cite a fact created at a later knownAt via lineage or calc.
      const lateMetrics = await callJsonTool(client, "metrics_get", { instrumentId: ids.aapl });
      const latePeFactId = (lateMetrics.metrics as { pe: { factId: string } }).pe.factId;

      // Simulate querying at an earlier turn (Turn 1) -> lineage and calc MUST reject the late-turn fact!
      expect(
        runtime.server.setSessionTurn("sess-no-turn", {
          turnId: turn1.turnId,
          knownAt: turn1.knownAt,
          turnIndex: turn1.turnIndex,
        }),
      ).toBe(true);
      const earlyLineage = await client.callTool({ name: "lineage", arguments: { factId: latePeFactId } });
      expect(earlyLineage.isError).toBe(true);
      const earlyCalc = await client.callTool({
        name: "calc",
        arguments: { expression: `${latePeFactId} * 2`, factIds: [latePeFactId] },
      });
      expect(earlyCalc.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("[Blocker 3] enforces strict knownAt visibility across instrument_search, accounts_list, reports_get, draft_get, draft_propose_patch, and metrics_get", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "chaosland-b3-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "ledger.sqlite");

    const t0 = inst("2026-06-10T00:00:00.000Z");
    const tEarly = inst("2026-06-15T12:00:00.000Z");
    const tLate = inst("2026-06-18T12:00:00.000Z");

    let acmeId = 0;
    const writer = await openLedgerWriter(dbPath);
    try {
      const { repo } = writer;
      const accOld = repo.insertAccount({
        source: { kind: "connector", connectorId: 1, externalKey: "old-acc" },
        label: "老券商账户",
        createdAt: t0,
      });
      // Rename old account AFTER tEarly (at tLate)
      repo.updateAccountMetadata(accOld.id, { label: "改名后账户" }, tLate);
      // Create a future account AFTER tEarly
      repo.insertAccount({
        source: { kind: "connector", connectorId: 2, externalKey: "future-acc" },
        label: "未来新建账户",
        createdAt: tLate,
      });

      const acme = repo.insertInstrument(
        { class: "equity", symbol: "ACME", venue: "XNAS", market: "US", currency: ccy("USD"), name: "Acme Legacy Corp" },
        t0,
      );
      acmeId = acme.id;
      // Rename ACME at tLate
      repo.updateInstrumentName(acme.id, "Acme Future Holdings", tLate);
      // Future instrument added at tLate
      repo.insertInstrument(
        { class: "equity", symbol: "FUTR", venue: "XNAS", market: "US", currency: ccy("USD"), name: "Future Tech Inc" },
        tLate,
      );

      // Alias bound at t0, then UNBOUND before tEarly (at 2026-06-12)
      const oldAlias = repo.insertAlias({ scope: { kind: "connector", ref: "1" }, rawKey: "OLD_ACME_ALIAS" });
      repo.insertAliasBinding({ aliasId: oldAlias.id, recordedAt: t0, instrumentId: acme.id, by: { kind: "user" } });
      repo.insertAliasBinding({
        aliasId: oldAlias.id,
        recordedAt: inst("2026-06-12T00:00:00.000Z"),
        instrumentId: null,
        by: { kind: "user" },
      });

      // Prices & fundamentals: early price 100, early EPS 10; late price 200, late EPS 20, late 2-for-1 split
      repo.insertPricePoint({
        instrumentId: acme.id,
        asOf: t0,
        connectorId: 10,
        recordedAt: t0,
        price: { amount: dec("100"), currency: ccy("USD") },
      });
      repo.insertFundamentalPoint({
        instrumentId: acme.id,
        metric: "eps_ttm",
        period: "2026Q1",
        periodEnd: inst("2026-03-31T00:00:00.000Z"),
        asOf: t0,
        connectorId: 20,
        recordedAt: t0,
        value: dec("10"),
        unit: "USD",
      });
      // Late price & split recorded at tLate
      repo.insertPricePoint({
        instrumentId: acme.id,
        asOf: tLate,
        connectorId: 10,
        recordedAt: tLate,
        price: { amount: dec("100"), currency: ccy("USD") },
      });
      repo.insertCorporateAction({
        instrumentId: acme.id,
        kind: "split",
        effectiveDate: "2026-06-17",
        ratioNum: dec("2"),
        ratioDen: dec("1"),
        connectorId: 20,
        recordedAt: tLate,
      });
    } finally {
      writer.close();
    }

    const reportStore: ReadOnlyReportStore = {
      listReports: () => [
        {
          reportId: "rep-early",
          expert: "lynch",
          title: "早期报告",
          createdAt: t0,
          knownAt: t0,
          summary: "v1 摘要",
          versions: [
            { createdAt: t0, updatedAt: t0, title: "早期报告", knownAt: t0, summary: "v1 摘要" },
            { createdAt: t0, updatedAt: tLate, title: "早期报告(修订)", knownAt: tLate, summary: "未来修订摘要" },
          ],
        },
        {
          reportId: "rep-future",
          expert: "lynch",
          title: "未来报告",
          createdAt: tLate,
          knownAt: tLate,
          summary: "不应在 tEarly 可见",
        },
      ],
    };

    const draftStore: ReadOnlyDraftStore = {
      getDraft: (draftId) => {
        if (draftId === "draft-future") {
          return {
            draftId: "draft-future",
            accountId: 1,
            createdAt: tLate,
            status: "editing",
            lines: [
              {
                lineNo: 1,
                market: "US",
                rawName: "Future",
                qty: "50",
                status: "ok",
              },
            ],
          };
        }
        return undefined;
      },
    };

    const runtime = await startReadOnlyMcpRuntime({
      ledgerPath: dbPath,
      reportStore,
      draftStore,
      timeZone: "UTC",
      defaultDayTz: "UTC",
    });
    runtimes.push(runtime);

    runtime.server.addSession("sess-b3", "tok-b3");
    runtime.server.setSessionTurn("sess-b3", { turnId: "sess-b3:turn:1", knownAt: tEarly, turnIndex: 1 });
    const client = new Client({ name: "v8-b3", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(runtime.server.url), {
        requestInit: { headers: { authorization: "Bearer tok-b3" } },
      }),
    );

    try {
      // accounts_list at tEarly: hides future account, returns historical label "老券商账户"
      const accs = await callJsonTool(client, "accounts_list");
      const accRows = accs.accounts as Array<{ label: string }>;
      expect(accRows).toHaveLength(1);
      expect(accRows[0]?.label).toBe("老券商账户");

      // instrument_search at tEarly: hides FUTR, returns historical name "Acme Legacy Corp", ignores future name & unbound alias
      const searchFuture = await callJsonTool(client, "instrument_search", { query: "FUTR" });
      expect(searchFuture.instruments as unknown[]).toHaveLength(0);

      const searchFutureName = await callJsonTool(client, "instrument_search", { query: "Future Holdings" });
      expect(searchFutureName.instruments as unknown[]).toHaveLength(0);

      const searchUnboundAlias = await callJsonTool(client, "instrument_search", { query: "OLD_ACME_ALIAS" });
      expect(searchUnboundAlias.instruments as unknown[]).toHaveLength(0);

      const searchLegacy = await callJsonTool(client, "instrument_search", { query: "Legacy" });
      const legacyRows = searchLegacy.instruments as Array<{ symbol: string; name: string }>;
      expect(legacyRows).toHaveLength(1);
      expect(legacyRows[0]).toMatchObject({ symbol: "ACME", name: "Acme Legacy Corp" });

      // reports_get at tEarly: hides rep-future and returns v1 summary of rep-early
      const reps = await callJsonTool(client, "reports_get");
      const repRows = reps.reports as Array<{ reportId: string; summary: string }>;
      expect(repRows).toHaveLength(1);
      expect(repRows[0]).toMatchObject({ reportId: "rep-early", summary: "v1 摘要" });

      // draft_get & draft_propose_patch at tEarly: future draft MUST return not_found
      const futureDraft = await client.callTool({ name: "draft_get", arguments: { draftId: "draft-future" } });
      expect(futureDraft.isError).toBe(true);
      expect(JSON.parse((futureDraft.content as Array<{ text: string }>)[0]?.text ?? "{}").error?.code).toBe("not_found");

      const futurePatch = await client.callTool({
        name: "draft_propose_patch",
        arguments: {
          draftId: "draft-future",
          lineNo: 1,
          field: "qty",
          expectedOldValue: "50",
          proposedNewValue: "60",
        },
      });
      expect(futurePatch.isError).toBe(true);
      expect(JSON.parse((futurePatch.content as Array<{ text: string }>)[0]?.text ?? "{}").error?.code).toBe("not_found");

      // metrics_get at tEarly: P/E = 100 / 10 = 10 (does NOT see tLate 2-for-1 split)
      const earlyMetrics = await callJsonTool(client, "metrics_get", { instrumentId: acmeId });
      expect((earlyMetrics.metrics as { pe: { value: string } }).pe.value).toBe("10");

      // Advance turn to tLate: now sees 2-for-1 split between 2026-03-31 EPS and 2026-06-18 price -> adjusted EPS = 5, P/E = 100 / 5 = 20!
      runtime.server.setSessionTurn("sess-b3", { turnId: "sess-b3:turn:2", knownAt: tLate, turnIndex: 2 });
      const lateMetrics = await callJsonTool(client, "metrics_get", { instrumentId: acmeId });
      expect((lateMetrics.metrics as { pe: { value: string } }).pe.value).toBe("20");
    } finally {
      await client.close();
    }
  });

  it("[Important 2] enforces strict currency, period, unit, and scale validation in metrics_get and returns not_applicable for PEG when EPS <= 0", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "chaosland-imp2-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "ledger.sqlite");
    const t0 = inst("2026-06-17T07:00:00.000Z");
    const periodEnd = inst("2026-03-31T00:00:00.000Z");

    let ccyMismatchId = 0;
    let quarterlyEpsId = 0;
    let unknownGrowthId = 0;
    let mixedScaleId = 0;
    let negEpsId = 0;

    const writer = await openLedgerWriter(dbPath);
    try {
      const { repo } = writer;

      // 1. HKD price vs USD EPS -> P/E & PEG must be incompatible_unit
      const i1 = repo.insertInstrument(
        { class: "equity", symbol: "CCYBAD", market: "HK", currency: ccy("HKD"), name: "Ccy Mismatch Co" },
        t0,
      );
      ccyMismatchId = i1.id;
      repo.insertPricePoint({
        instrumentId: i1.id,
        asOf: t0,
        connectorId: 10,
        recordedAt: t0,
        price: { amount: dec("156"), currency: ccy("HKD") },
      });
      repo.insertFundamentalPoint({
        instrumentId: i1.id,
        metric: "eps_ttm",
        period: "2026Q1",
        periodEnd,
        asOf: t0,
        connectorId: 20,
        recordedAt: t0,
        value: dec("10"),
        unit: "USD",
      });

      // 2. Single-quarter standalone `eps` ("2026Q1") -> incompatible_unit (never divide annual price by 1-quarter EPS!)
      const i2 = repo.insertInstrument(
        { class: "equity", symbol: "QTRBAD", market: "US", currency: ccy("USD"), name: "Quarterly EPS Co" },
        t0,
      );
      quarterlyEpsId = i2.id;
      repo.insertPricePoint({
        instrumentId: i2.id,
        asOf: t0,
        connectorId: 10,
        recordedAt: t0,
        price: { amount: dec("156"), currency: ccy("USD") },
      });
      repo.insertFundamentalPoint({
        instrumentId: i2.id,
        metric: "eps",
        period: "2026Q1",
        periodEnd,
        asOf: t0,
        connectorId: 20,
        recordedAt: t0,
        value: dec("10"),
        unit: "USD",
      });

      // 3. Earnings growth with "unknown" unit ("30") -> incompatible_unit (never silently multiply to 3000%!)
      const i3 = repo.insertInstrument(
        { class: "equity", symbol: "UNKGRW", market: "US", currency: ccy("USD"), name: "Unknown Growth Unit Co" },
        t0,
      );
      unknownGrowthId = i3.id;
      repo.insertPricePoint({
        instrumentId: i3.id,
        asOf: t0,
        connectorId: 10,
        recordedAt: t0,
        price: { amount: dec("156"), currency: ccy("USD") },
      });
      repo.insertFundamentalPoint({
        instrumentId: i3.id,
        metric: "eps_ttm",
        period: "2026Q1",
        periodEnd,
        asOf: t0,
        connectorId: 20,
        recordedAt: t0,
        value: dec("10"),
        unit: "USD",
      });
      repo.insertFundamentalPoint({
        instrumentId: i3.id,
        metric: "eps_growth_yoy",
        period: "2026Q1",
        periodEnd,
        asOf: t0,
        connectorId: 20,
        recordedAt: t0,
        value: dec("30"),
        unit: "unknown",
      });

      // 4. Net Debt / EBITDA mixed scales: debt = 100 USD_M, cash = 30 USD_B, ebitda = 10 USD_B -> (0.1B - 30B) / 10B = -2.99 (NEVER 70!)
      const i4 = repo.insertInstrument(
        { class: "equity", symbol: "SCALEOK", market: "US", currency: ccy("USD"), name: "Mixed Scale Co" },
        t0,
      );
      mixedScaleId = i4.id;
      repo.insertFundamentalPoint({
        instrumentId: i4.id,
        metric: "total_debt",
        period: "2026FY",
        periodEnd,
        asOf: t0,
        connectorId: 20,
        recordedAt: t0,
        value: dec("100"),
        unit: "USD_M",
      });
      repo.insertFundamentalPoint({
        instrumentId: i4.id,
        metric: "cash_and_equivalents",
        period: "2026FY",
        periodEnd,
        asOf: t0,
        connectorId: 20,
        recordedAt: t0,
        value: dec("30"),
        unit: "USD_B",
      });
      repo.insertFundamentalPoint({
        instrumentId: i4.id,
        metric: "ebitda_ttm",
        period: "2026Q1",
        periodEnd,
        asOf: t0,
        connectorId: 20,
        recordedAt: t0,
        value: dec("10"),
        unit: "USD_B",
      });

      // 5. EPS <= 0 -> P/E is not_applicable AND PEG is not_applicable (NOT missing!)
      const i5 = repo.insertInstrument(
        { class: "equity", symbol: "NEGEPS", market: "US", currency: ccy("USD"), name: "Loss Making Co" },
        t0,
      );
      negEpsId = i5.id;
      repo.insertPricePoint({
        instrumentId: i5.id,
        asOf: t0,
        connectorId: 10,
        recordedAt: t0,
        price: { amount: dec("50"), currency: ccy("USD") },
      });
      repo.insertFundamentalPoint({
        instrumentId: i5.id,
        metric: "eps_ttm",
        period: "2026Q1",
        periodEnd,
        asOf: t0,
        connectorId: 20,
        recordedAt: t0,
        value: dec("-2"),
        unit: "USD",
      });
      repo.insertFundamentalPoint({
        instrumentId: i5.id,
        metric: "eps_growth_yoy",
        period: "2026Q1",
        periodEnd,
        asOf: t0,
        connectorId: 20,
        recordedAt: t0,
        value: dec("0.25"),
        unit: "ratio",
      });
    } finally {
      writer.close();
    }

    const runtime = await startReadOnlyMcpRuntime({ ledgerPath: dbPath, timeZone: "UTC", defaultDayTz: "UTC" });
    runtimes.push(runtime);
    runtime.server.addSession("sess-imp2", "tok-imp2");
    runtime.server.setSessionTurn("sess-imp2", {
      turnId: "sess-imp2:turn:1",
      knownAt: "2026-06-17T08:00:00.000Z",
      turnIndex: 1,
    });

    const client = new Client({ name: "v8-imp2", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(runtime.server.url), {
        requestInit: { headers: { authorization: "Bearer tok-imp2" } },
      }),
    );

    try {
      const m1 = (await callJsonTool(client, "metrics_get", { instrumentId: ccyMismatchId })).metrics as Record<
        string,
        { status: string; value?: string }
      >;
      expect(m1.pe?.status).toBe("incompatible_unit");
      expect(m1.pe?.value).toBeUndefined();

      const m2 = (await callJsonTool(client, "metrics_get", { instrumentId: quarterlyEpsId })).metrics as Record<
        string,
        { status: string; value?: string }
      >;
      expect(m2.pe?.status).toBe("incompatible_unit");
      expect(m2.pe?.value).toBeUndefined();

      const m3 = (await callJsonTool(client, "metrics_get", { instrumentId: unknownGrowthId })).metrics as Record<
        string,
        { status: string; value?: string }
      >;
      expect(m3.earnings_growth?.status).toBe("incompatible_unit");
      expect(m3.earnings_growth?.value).toBeUndefined();
      expect(m3.peg?.status).toBe("incompatible_unit");

      const m4 = (await callJsonTool(client, "metrics_get", { instrumentId: mixedScaleId })).metrics as Record<
        string,
        { status: string; value?: string }
      >;
      expect(m4.net_debt_to_ebitda?.status).toBe("ok");
      expect(m4.net_debt_to_ebitda?.value).toBe("-2.99");

      const m5 = (await callJsonTool(client, "metrics_get", { instrumentId: negEpsId })).metrics as Record<
        string,
        { status: string; value?: string }
      >;
      expect(m5.pe?.status).toBe("not_applicable");
      expect(m5.earnings_growth?.status).toBe("ok");
      expect(m5.earnings_growth?.value).toBe("25");
      expect(m5.peg?.status).toBe("not_applicable");
    } finally {
      await client.close();
    }
  });

  it("[Important 4 / Nit / Important 5] performs exact rational calc, blocks unprovenanced literals & DoS limits, records method constants and full multi-account holding lineage", async () => {
    // 1. Exact rational arithmetic: 100 / 3 * 3 === "100" (zero 99.999999999999 drift!)
    const registry = new SessionFactRegistry();
    const s1 = "sess-calc";
    const knownAt = inst("2026-06-17T08:00:00.000Z");
    const quote = registry.register({
      value: dec("100"),
      unit: "USD",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-q",
      toolName: "prices_history",
      knownAt,
      lineage: { kind: "price" },
    });

    // Using allowlisted small integer divisor/multiplier (3): exact rational 100 / 3 * 3 === "100"
    const exactViaAllowlist = evaluateSafeCalc({
      registry,
      sessionId: s1,
      knownAt,
      toolCallId: "tc-c1",
      expression: `${quote.factId} / 3 * 3`,
      factIds: [quote.factId],
      unit: "USD",
      displayPrecision: 2,
    });
    expect(exactViaAllowlist.value).toBe("100");
    expect(exactViaAllowlist.fact.lineage.constants).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "3", value: "3" })]),
    );

    // Using explicit method:// constant binding for 3: exact rational quote / three * three === "100"
    const methodThree: readonly MethodConstantDeclaration[] = [
      { uri: "method://lynch/three_year_horizon", value: dec("3"), precision: 0, description: "3-year horizon" },
    ];
    const exactViaMethod = evaluateSafeCalc({
      registry,
      sessionId: s1,
      knownAt,
      toolCallId: "tc-c2",
      expression: `${quote.factId} / three * three`,
      factIds: [quote.factId],
      constants: { three: "method://lynch/three_year_horizon" },
      declaredMethodConstants: methodThree,
      unit: "USD",
      displayPrecision: 2,
    });
    expect(exactViaMethod.value).toBe("100");
    expect(exactViaMethod.fact.lineage.constants).toEqual([
      {
        name: "three",
        uri: "method://lynch/three_year_horizon",
        value: "3",
      },
    ]);

    // 2. Unprovenanced literal / zero-elimination injection `quote * 0 + 999` MUST be rejected!
    expect(() =>
      evaluateSafeCalc({
        registry,
        sessionId: s1,
        knownAt,
        toolCallId: "tc-bad-lit",
        expression: `${quote.factId} * 0 + 999`,
        factIds: [quote.factId],
      }),
    ).toThrow(CalcError);
    try {
      evaluateSafeCalc({
        registry,
        sessionId: s1,
        knownAt,
        toolCallId: "tc-bad-lit-2",
        expression: `${quote.factId} * 0 + 999`,
        factIds: [quote.factId],
      });
    } catch (err) {
      expect(err).toBeInstanceOf(CalcError);
      expect(["unprovenanced_literal", "zero_elimination", "dimension_mismatch"]).toContain((err as CalcError).code);
    }

    // 3. Bit-width limit (DoS guard) & derivation-depth limit
    const hugeFact = registry.register({
      value: dec("9".repeat(70)),
      unit: "USD",
      precision: 0,
      sessionId: s1,
      toolCallId: "tc-huge",
      toolName: "holdings_get",
      knownAt,
      lineage: { kind: "holding" },
    });
    expect(() =>
      evaluateSafeCalc({
        registry,
        sessionId: s1,
        knownAt,
        toolCallId: "tc-huge-calc",
        expression: `${hugeFact.factId} * 2`,
        factIds: [hugeFact.factId],
      }),
    ).toThrow(/digit count.*exceeds|bit width/i);

    let currentFactId = quote.factId;
    for (let i = 0; i < MAX_CALC_DERIVATION_DEPTH; i++) {
      const next = evaluateSafeCalc({
        registry,
        sessionId: s1,
        knownAt,
        toolCallId: `tc-depth-${i}`,
        expression: `${currentFactId} + ${quote.factId}`,
        factIds: [currentFactId, quote.factId],
      });
      currentFactId = next.fact.factId;
    }
    expect(() =>
      evaluateSafeCalc({
        registry,
        sessionId: s1,
        knownAt,
        toolCallId: "tc-depth-overflow",
        expression: `${currentFactId} + ${quote.factId}`,
        factIds: [currentFactId, quote.factId],
      }),
    ).toThrow(/depth/i);

    // 4. Multi-account holdings_get aggregate lineage records ALL participating holdingIds & captureIds (Important 5) + Nit calc description
    const { dbPath, ids } = await createSeededLedger();
    // Add AAPL in accHk as well so AAPL is held across BOTH accUs and accHk!
    const writer = await openLedgerWriter(dbPath);
    try {
      const t2 = inst("2026-06-17T07:05:00.000Z");
      const aliasHkAapl = writer.repo.insertAlias({ scope: { kind: "connector", ref: "2" }, rawKey: "AAPL_HK_ACCT" });
      writer.repo.insertAliasBinding({ aliasId: aliasHkAapl.id, recordedAt: t2, instrumentId: ids.aapl, by: { kind: "user" } });
      const runExtra = writer.repo.insertRun({
        triggerKind: "manual",
        state: "succeeded",
        startedAt: t2,
        endedAt: t2,
      });
      writer.repo.insertCapture({
        accountId: ids.accHk,
        asOf: t2,
        recordedAt: t2,
        sourceAsOf: t2,
        origin: { kind: "run", runId: runExtra.id },
        outcome: {
          status: "ok",
          lines: [{ aliasId: aliasHkAapl.id, bucket: "main", qty: dec("50") }],
          reportedTotal: { amount: dec("7800"), currency: ccy("USD") },
        },
      });
    } finally {
      writer.close();
    }

    const runtime = await startReadOnlyMcpRuntime({
      ledgerPath: dbPath,
      timeZone: "UTC",
      defaultDayTz: "UTC",
    });
    runtimes.push(runtime);
    runtime.server.addSession("sess-agg", "tok-agg");
    runtime.server.setSessionTurn("sess-agg", {
      turnId: "sess-agg:turn:1",
      knownAt: "2026-06-17T08:00:00.000Z",
      turnIndex: 1,
    });

    const client = new Client({ name: "v8-agg", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(runtime.server.url), {
        requestInit: { headers: { authorization: "Bearer tok-agg" } },
      }),
    );

    try {
      // Nit: calc tool description accurately describes exact rational arithmetic and literal/constant provenance
      const listed = await client.listTools();
      const calcTool = listed.tools.find((t) => t.name === "calc");
      expect(calcTool?.description).toMatch(/exact rational/i);
      expect(calcTool?.description).toMatch(/method:\/\//);

      const holdings = await callJsonTool(client, "holdings_get", { mode: "now" });
      const rows = holdings.holdings as Array<{
        symbol: string;
        qty: { value: string; factId: string };
        usd: { factId: string } | null;
      }>;
      const aaplRow = rows.find((r) => r.symbol === "AAPL");
      expect(aaplRow?.qty.value).toBe("150"); // 100 in accUs + 50 in accHk

      const aaplLineage = (await callJsonTool(client, "lineage", { factId: aaplRow?.usd?.factId })).lineage as {
        lineage: { holdingIds?: string[]; captureIds?: number[] };
      };
      expect(aaplLineage.lineage.holdingIds?.length).toBe(2);
      expect(aaplLineage.lineage.captureIds?.length).toBe(2);

      const totalFactId = (holdings.total as { usd: { factId: string } }).usd.factId;
      const totalLineage = (await callJsonTool(client, "lineage", { factId: totalFactId })).lineage as {
        lineage: { holdingIds?: string[]; captureIds?: number[] };
      };
      expect((totalLineage.lineage.holdingIds?.length ?? 0) >= 2).toBe(true);
      expect((totalLineage.lineage.captureIds?.length ?? 0) >= 2).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("[Round 2 Blocker 1 / Important 3 / Important 6] never silently skips standalone (N), scientific overflow, distinguishes % vs ‰, and scores exact normalized tokens", () => {
    const registry = new SessionFactRegistry();
    const s1 = "sess-r2-b1";
    const knownAt = inst("2026-06-17T08:00:00.000Z");

    const pctFact = registry.register({
      value: dec("12.5"),
      unit: "percent",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-pct",
      toolName: "metrics_get",
      knownAt,
      turnId: "t1",
      turnIndex: 1,
      lineage: { kind: "metric" },
    });
    const usdFact = registry.register({
      value: dec("100"),
      unit: "USD",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-usd",
      toolName: "prices_history",
      knownAt,
      turnId: "t1",
      turnIndex: 1,
      lineage: { kind: "price" },
    });

    // Blocker 1a: Standalone `(100) [fact:f_missing]` MUST NOT be exempted as a list ordinal;
    // must detect 1 number and reject with `unknown_fact`.
    const standaloneCited = verifyNumericProvenance("(100) [fact:f_missing]", registry, { sessionId: s1 });
    expect(standaloneCited.valid).toBe(false);
    expect(standaloneCited.checkedNumbers).toHaveLength(1);
    expect(standaloneCited.errors[0]?.code).toBe("unknown_fact");

    // Round-3 Blocker 3 exact counterexample: Markdown emphasis wrapping citation after accounting paren number
    // `(100) **[fact:f_missing]**` on an empty registry MUST NOT be exempted!
    const emptyRegistry = new SessionFactRegistry();
    const boldCited = verifyNumericProvenance("(100) **[fact:f_missing]**", emptyRegistry, { sessionId: s1 });
    expect(boldCited.valid).toBe(false);
    expect(boldCited.checkedNumbers).toHaveLength(1);
    expect(boldCited.errors[0]?.code).toBe("unknown_fact");

    // Also verify small ordinal numbers `(1)` followed by Markdown-wrapped citations are NEVER exempted,
    // and out-of-range `(100) 亏损说明` / `(25) 亏损说明` are NOT exempted as list ordinals.
    for (const mdCited of [
      "(1) **[fact:f_missing]**",
      "(1) _[fact:f_missing]_",
      "(1) `[fact:f_missing]`",
      "(1) ~~[method://lynch/peg]~~",
    ]) {
      const r = verifyNumericProvenance(mdCited, emptyRegistry, { sessionId: s1 });
      expect(r.valid, mdCited).toBe(false);
      expect(r.checkedNumbers, mdCited).toHaveLength(1);
    }
    const largeParenNotOrdinal = verifyNumericProvenance("(100) 亏损说明", emptyRegistry, { sessionId: s1 });
    expect(largeParenNotOrdinal.valid).toBe(false);
    expect(largeParenNotOrdinal.checkedNumbers).toHaveLength(1);
    expect(largeParenNotOrdinal.errors[0]?.code).toBe("missing_citation");

    // Standalone `(100)` or `(100) USD` MUST also be checked (not exempted as list ordinal).
    const standaloneBare = verifyNumericProvenance("(100)", registry, { sessionId: s1 });
    expect(standaloneBare.valid).toBe(false);
    expect(standaloneBare.checkedNumbers).toHaveLength(1);
    expect(standaloneBare.errors[0]?.code).toBe("missing_citation");

    const standaloneCurrency = verifyNumericProvenance("(100) USD", registry, { sessionId: s1 });
    expect(standaloneCurrency.valid).toBe(false);
    expect(standaloneCurrency.checkedNumbers).toHaveLength(1);
    expect(standaloneCurrency.errors[0]?.code).toBe("missing_citation");

    // Real list ordinal followed by prose text IS still exempted
    const realList = verifyNumericProvenance(`(1) 估值合理，当前股价为 100 USD [fact:${usdFact.factId}]。`, registry, {
      sessionId: s1,
    });
    expect(realList.valid).toBe(true);
    expect(realList.checkedNumbers).toHaveLength(1);

    // Blocker 1b: Scientific notation with exponent exceeding safe expansion limit (1.25e31 USD) MUST NEVER be skipped!
    const sciUncited = verifyNumericProvenance("1.25e31 USD", registry, { sessionId: s1 });
    expect(sciUncited.valid).toBe(false);
    expect(sciUncited.checkedNumbers).toHaveLength(1);
    expect(sciUncited.errors[0]?.code).toBe("unbound_number");

    const sciCited = verifyNumericProvenance(`1.25e31 USD [fact:${usdFact.factId}]`, registry, { sessionId: s1 });
    expect(sciCited.valid).toBe(false);
    expect(sciCited.checkedNumbers).toHaveLength(1);
    expect(sciCited.errors[0]?.code).toBe("value_mismatch");

    // Important 3: `%` (0.01) vs `‰` (0.001) distinction
    // 12.5 percent cited as 12.5‰ or 千分之12.5 -> 10x mismatch -> rejected with value_mismatch!
    const permilleMismatch1 = verifyNumericProvenance(`增速为 12.5‰ [fact:${pctFact.factId}]`, registry, { sessionId: s1 });
    expect(permilleMismatch1.valid).toBe(false);
    expect(permilleMismatch1.errors[0]?.code).toBe("value_mismatch");

    const permilleMismatch2 = verifyNumericProvenance(`增速为 千分之12.5 [fact:${pctFact.factId}]`, registry, { sessionId: s1 });
    expect(permilleMismatch2.valid).toBe(false);
    expect(permilleMismatch2.errors[0]?.code).toBe("value_mismatch");

    // 12.5 percent cited as 12.5%, 百分之12.5, 125‰, or 千分之125 -> all match!
    for (const okText of [
      `增速为 12.5% [fact:${pctFact.factId}]`,
      `增速为 百分之12.5 [fact:${pctFact.factId}]`,
      `增速为 125‰ [fact:${pctFact.factId}]`,
      `增速为 千分之125 [fact:${pctFact.factId}]`,
    ]) {
      const ok = verifyNumericProvenance(okText, registry, { sessionId: s1 });
      expect(ok.valid, okText).toBe(true);
    }

    // Round-3 Important 1 exact counterexample: magnitude (`万`/`千`) combined with `%` vs `‰`!
    const largePctFact = registry.register({
      value: dec("12500"),
      unit: "percent",
      precision: 2,
      sessionId: s1,
      toolCallId: "tc-large-pct",
      toolName: "metrics_get",
      knownAt,
      turnId: "t1",
      turnIndex: 1,
      lineage: { kind: "metric" },
    });
    // 12500 percent === 1.25万% -> PASS
    const wanPercentOk = verifyNumericProvenance(`累计涨幅 1.25万% [fact:${largePctFact.factId}]`, registry, { sessionId: s1 });
    expect(wanPercentOk.valid).toBe(true);

    // 1.25万‰ === 12500‰ === 1250% !== 12500% -> MUST reject with value_mismatch!
    const wanPermilleBad = verifyNumericProvenance(`累计涨幅 1.25万‰ [fact:${largePctFact.factId}]`, registry, { sessionId: s1 });
    expect(wanPermilleBad.valid).toBe(false);
    expect(wanPermilleBad.errors[0]?.code).toBe("value_mismatch");

    // 12.5万‰ === 125000‰ === 12500% -> PASS; 12.5千% === 12500% -> PASS; 12.5千‰ === 1250% -> value_mismatch
    expect(verifyNumericProvenance(`累计涨幅 12.5万‰ [fact:${largePctFact.factId}]`, registry, { sessionId: s1 }).valid).toBe(
      true,
    );
    expect(verifyNumericProvenance(`累计涨幅 12.5千% [fact:${largePctFact.factId}]`, registry, { sessionId: s1 }).valid).toBe(
      true,
    );
    const qianPermilleBad = verifyNumericProvenance(`累计涨幅 12.5千‰ [fact:${largePctFact.factId}]`, registry, {
      sessionId: s1,
    });
    expect(qianPermilleBad.valid).toBe(false);
    expect(qianPermilleBad.errors[0]?.code).toBe("value_mismatch");

    // Important 6: Exact normalized token matching in evaluateProvenanceSuite (NO substring `.includes()` false pass!)
    const suiteRes = evaluateProvenanceSuite([
      {
        id: "exact-token-no-substring",
        description: "Answer reports 100 but expected violation is 10 -> MUST NOT match via substring!",
        answerText: "组合金额为 100 USD。",
        facts: registry,
        sessionId: s1,
        expectedValid: false,
        expectedViolations: [{ code: "missing_citation", tokenText: "10" }],
      },
    ]);
    expect(suiteRes.falseNegatives).toBe(1);
    expect(suiteRes.outcomes[0]?.classification).toBe("false_negative");
    expect(suiteRes.outcomes[0]?.missedViolations).toEqual([{ code: "missing_citation", tokenText: "10" }]);
  });

  it("[Round 2 Blocker 2 / Important 5] binds cutoff strictly to active turn (all 14 tools reject addSession-only knownAt), rejects cross-turn future_fact in V8 verifier, and audits unknown tools", async () => {
    const { dbPath, ids } = await createSeededLedger();
    let clockDate = new Date("2026-06-16T08:00:00.000Z");

    const runtime = await startReadOnlyMcpRuntime({
      ledgerPath: dbPath,
      now: () => clockDate,
      timeZone: "UTC",
      defaultDayTz: "UTC",
    });
    runtimes.push(runtime);

    // 1. Even if addSession passes `{ knownAt }`, NO active turn has been bound via setSessionTurn / beginTurn ->
    // ALL 14 business tools MUST reject with `turn-not-active`!
    runtime.server.addSession("sess-bypass-attempt", "tok-bypass", { knownAt: "2026-06-17T08:00:00.000Z" });
    const bypassClient = new Client({ name: "v8-bypass", version: "0" });
    await bypassClient.connect(
      new StreamableHTTPClientTransport(new URL(runtime.server.url), {
        requestInit: { headers: { authorization: "Bearer tok-bypass" } },
      }),
    );

    try {
      const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [
        { name: "holdings_get", args: { mode: "now" } },
        { name: "holdings_changes", args: { from: "2026-06-16", to: "2026-06-17" } },
        { name: "accounts_list", args: {} },
        { name: "captures_get", args: {} },
        { name: "data_health", args: {} },
        { name: "prices_history", args: { instrumentId: ids.aapl } },
        { name: "fundamentals_get", args: { instrumentId: ids.aapl } },
        { name: "metrics_get", args: { instrumentId: ids.aapl } },
        { name: "calc", args: { expression: "1", factIds: [] } },
        { name: "instrument_search", args: { query: "AAPL" } },
        { name: "reports_get", args: {} },
        { name: "draft_get", args: { draftId: "d1" } },
        {
          name: "draft_propose_patch",
          args: { draftId: "d1", lineNo: 1, field: "qty", expectedOldValue: "1", proposedNewValue: "2" },
        },
        { name: "lineage", args: { factId: "f_missing" } },
      ];
      expect(toolCalls).toHaveLength(14);
      for (const tc of toolCalls) {
        const res = await bypassClient.callTool({ name: tc.name, arguments: tc.args });
        expect(res.isError, `Expected ${tc.name} to reject without active turn`).toBe(true);
        const text = (res.content as Array<{ text?: string }>)[0]?.text ?? "{}";
        expect(JSON.parse(text).error?.code, `Expected turn-not-active for ${tc.name}`).toBe("turn-not-active");
      }

      // Important 5: Unknown tool call MUST also be recorded in TurnCoordinator audit log!
      const unknownRes = await bypassClient.callTool({ name: "nonexistent_write_tool", arguments: {} });
      expect(unknownRes.isError).toBe(true);
      const auditLog = runtime.coordinator.getToolCallAuditLog("sess-bypass-attempt");
      const unknownEntry = auditLog.find((entry) => entry.toolName === "nonexistent_write_tool");
      expect(unknownEntry).toBeDefined();
      expect(unknownEntry?.isError).toBe(true);
      expect(unknownEntry?.errorCode).toBe("no_such_tool");
    } finally {
      await bypassClient.close();
    }

    // 2. Turn 1 (08:00) answer citing Turn 2 (16:00) fact `200` MUST be rejected with `future_fact`!
    runtime.server.addSession("sess-turn-iso", "tok-turn-iso", { ttlMs: 24 * 60 * 60 * 1000 });
    const turn1 = runtime.coordinator.beginTurn("sess-turn-iso"); // 2026-06-16T08:00:00.000Z
    const turn1Fact = runtime.registry.register({
      value: dec("100"),
      unit: "USD",
      precision: 2,
      sessionId: "sess-turn-iso",
      toolCallId: "tc-t1",
      toolName: "prices_history",
      knownAt: turn1.knownAt,
      turnId: turn1.turnId,
      turnIndex: turn1.turnIndex,
      lineage: { kind: "price" },
    });

    clockDate = new Date("2026-06-16T16:00:00.000Z");
    const turn2 = runtime.coordinator.beginTurn("sess-turn-iso"); // 2026-06-16T16:00:00.000Z
    const turn2Fact = runtime.registry.register({
      value: dec("200"),
      unit: "USD",
      precision: 2,
      sessionId: "sess-turn-iso",
      toolCallId: "tc-t2",
      toolName: "prices_history",
      knownAt: turn2.knownAt,
      turnId: turn2.turnId,
      turnIndex: turn2.turnIndex,
      lineage: { kind: "price" },
    });

    // Turn 1 answer citing Turn 1 fact passes
    const t1Valid = verifyNumericProvenance(`当前价格 100 USD [fact:${turn1Fact.factId}]。\n数据截至 08:00`, runtime.registry, {
      sessionId: "sess-turn-iso",
      turn: turn1,
    });
    expect(t1Valid.valid).toBe(true);

    // Turn 1 answer (footer 08:00) attempting to cite Turn 2 (16:00) fact `200` MUST be rejected with `future_fact`!
    const t1LeaksT2 = verifyNumericProvenance(`当前价格 200 USD [fact:${turn2Fact.factId}]。\n数据截至 08:00`, runtime.registry, {
      sessionId: "sess-turn-iso",
      turn: turn1,
    });
    expect(t1LeaksT2.valid).toBe(false);
    expect(t1LeaksT2.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "future_fact",
          citation: `[fact:${turn2Fact.factId}]`,
          tokenText: "200 USD",
        }),
      ]),
    );

    // 3. Round-3 Blocker 4 exact counterexample:
    // Same `knownAt` AND omitted `turnIndex` via `setSessionTurn(sessionId, { turnId: "turn_2", knownAt })` ->
    // Turn 1 handle citing a fact produced during `turn_2` MUST still be rejected with `future_fact`!
    clockDate = new Date("2026-06-17T08:00:00.000Z");
    runtime.server.addSession("sess-same-knownat", "tok-same-knownat", { ttlMs: 24 * 60 * 60 * 1000 });
    const sameClient = new Client({ name: "v8-same-knownat", version: "0" });
    await sameClient.connect(
      new StreamableHTTPClientTransport(new URL(runtime.server.url), {
        requestInit: { headers: { authorization: "Bearer tok-same-knownat" } },
      }),
    );
    try {
      const sameTurn1 = runtime.coordinator.beginTurn("sess-same-knownat");
      expect(sameTurn1.turnSeq).toBe(1);

      const t1Prices = (await callJsonTool(sameClient, "prices_history", { instrumentId: ids.aapl })) as {
        prices: Array<{ factId: string; price: string }>;
      };
      const t1FactId = t1Prices.prices[0]?.factId;
      const t1Price = t1Prices.prices[0]?.price;
      expect(t1FactId).toBeDefined();

      // Switch to turn_2 with IDENTICAL knownAt and NO turnIndex!
      runtime.server.setSessionTurn("sess-same-knownat", { turnId: "turn_2", knownAt: sameTurn1.knownAt });
      const t2Ctx = runtime.server.getSessionContext("sess-same-knownat")?.activeTurn;
      expect(t2Ctx?.turnId).toBe("turn_2");
      expect(t2Ctx?.turnSeq).toBe(2);

      const t2Holdings = (await callJsonTool(sameClient, "holdings_get", { mode: "now" })) as {
        total: { usd: { factId: string; value: string } };
      };
      const t2FactId = t2Holdings.total.usd.factId;
      const t2Value = t2Holdings.total.usd.value;

      // Turn 1 handle citing Turn 2 fact (identical knownAt, no turnIndex) -> MUST fail with future_fact!
      const sameKnownAtLeak = verifyNumericProvenance(`组合总值 ${t2Value} USD [fact:${t2FactId}]`, runtime.registry, {
        sessionId: "sess-same-knownat",
        turn: sameTurn1,
      });
      expect(sameKnownAtLeak.valid).toBe(false);
      expect(sameKnownAtLeak.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "future_fact",
            citation: `[fact:${t2FactId}]`,
          }),
        ]),
      );

      // calc in Turn 1 referencing Turn 2 fact -> MUST also fail with future_fact!
      expect(() =>
        evaluateSafeCalc({
          registry: runtime.registry,
          sessionId: "sess-same-knownat",
          turnId: sameTurn1.turnId,
          turnIndex: sameTurn1.turnIndex,
          turnSeq: sameTurn1.turnSeq,
          knownAt: sameTurn1.knownAt,
          toolCallId: "tc-calc-leak",
          expression: `${t2FactId} * 1`,
          factIds: [t2FactId],
        }),
      ).toThrow(CalcError);

      // Turn 2 citing Turn 1 fact (earlier turnSeq 1 < 2, knownAt <=) -> MUST pass!
      const t2CitesT1 = verifyNumericProvenance(`前轮股价 ${t1Price} USD [fact:${t1FactId}]`, runtime.registry, {
        sessionId: "sess-same-knownat",
        turn: { turnId: "turn_2", turnSeq: t2Ctx?.turnSeq, knownAt: sameTurn1.knownAt },
      });
      expect(t2CitesT1.valid).toBe(true);
    } finally {
      await sameClient.close();
    }
  });

  it("[Round 2 Blocker 3 / Important 2 / Important 4] plugs zero-leakage knownAt gaps (default insertInstrument, sentinel history, null pre-history name, report knownAt/ingestedAt), metrics periodType/per-share checks, and calc dimensional algebra", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "chaosland-r2-b3-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "ledger.sqlite");

    const tJune10 = inst("2026-06-10T00:00:00.000Z");
    const tJune17 = inst("2026-06-17T08:00:00.000Z");
    const tJune18 = inst("2026-06-18T12:00:00.000Z");
    const periodEnd = inst("2026-03-31T00:00:00.000Z");

    let noHistoryNameId = 0;
    let mixedPeriodId = 0;
    let perShareDebtId = 0;

    const writer = await openLedgerWriter(dbPath);
    try {
      const { repo, db } = writer;

      // 1. Default insertInstrument() without explicit recordedAt (uses current wall clock > 2026-06-17 or future)
      // Simulate real call with default recordedAt and verify it does NOT use sentinel 0000-01-01!
      const newlyInserted = repo.insertInstrument({
        class: "equity",
        symbol: "NEWDEF",
        market: "US",
        currency: ccy("USD"),
        name: "Brand New Default Co",
      });
      const histRow = db
        .prepare("SELECT recorded_at FROM instrument_name_history WHERE instrument_id = ?")
        .get(newlyInserted.id) as { recorded_at: string };
      expect(histRow.recorded_at).not.toBe("0000-01-01T00:00:00.000Z");

      // Also insert a legacy sentinel-only instrument (`0000-01-01T00:00:00.000Z`) with NO <= June 17 binding/capture/price/fundamental
      const sentinelInst = repo.insertInstrument(
        { class: "equity", symbol: "SENTINEL", market: "US", currency: ccy("USD"), name: "Sentinel Only Co" },
        inst("0000-01-01T00:00:00.000Z"),
      );
      expect(sentinelInst.id).toBeGreaterThan(0);

      // 2. Instrument with a price at June 17, but its ONLY name history entry was recorded at June 18 (after June 17)!
      const preNameInst = repo.insertInstrument(
        { class: "equity", symbol: "FUTNAME", market: "US", currency: ccy("USD"), name: "Secret Future Name Corp" },
        tJune18,
      );
      noHistoryNameId = preNameInst.id;
      repo.insertPricePoint({
        instrumentId: preNameInst.id,
        asOf: tJune17,
        connectorId: 10,
        recordedAt: tJune10,
        price: { amount: dec("50"), currency: ccy("USD") },
      });

      // 3. Important 2a: Quarterly `eps_ttm` (2026Q1) vs Annual `eps_prev_year` (2025FY) -> incompatible_unit
      const iMixedPeriod = repo.insertInstrument(
        { class: "equity", symbol: "PERMIX", market: "US", currency: ccy("USD"), name: "Mixed Period Co" },
        tJune10,
      );
      mixedPeriodId = iMixedPeriod.id;
      repo.insertFundamentalPoint({
        instrumentId: iMixedPeriod.id,
        metric: "eps",
        period: "2026Q1",
        periodEnd,
        asOf: tJune10,
        connectorId: 20,
        recordedAt: tJune10,
        value: dec("3"),
        unit: "USD",
      });
      repo.insertFundamentalPoint({
        instrumentId: iMixedPeriod.id,
        metric: "eps_prev_year",
        period: "2025FY",
        periodEnd: inst("2025-12-31T00:00:00.000Z"),
        asOf: tJune10,
        connectorId: 20,
        recordedAt: tJune10,
        value: dec("10"),
        unit: "USD",
      });

      // 4. Important 2b: Net Debt / EBITDA mixing `USD/share` with `USD` total -> incompatible_unit
      const iPerShare = repo.insertInstrument(
        { class: "equity", symbol: "SHRMX", market: "US", currency: ccy("USD"), name: "Per Share Debt Co" },
        tJune10,
      );
      perShareDebtId = iPerShare.id;
      repo.insertFundamentalPoint({
        instrumentId: iPerShare.id,
        metric: "total_debt",
        period: "2026FY",
        periodEnd,
        asOf: tJune10,
        connectorId: 20,
        recordedAt: tJune10,
        value: dec("20"),
        unit: "USD/share",
      });
      repo.insertFundamentalPoint({
        instrumentId: iPerShare.id,
        metric: "cash_and_equivalents",
        period: "2026FY",
        periodEnd,
        asOf: tJune10,
        connectorId: 20,
        recordedAt: tJune10,
        value: dec("5"),
        unit: "USD",
      });
      repo.insertFundamentalPoint({
        instrumentId: iPerShare.id,
        metric: "ebitda_ttm",
        period: "2026FY",
        periodEnd,
        asOf: tJune10,
        connectorId: 20,
        recordedAt: tJune10,
        value: dec("10"),
        unit: "USD",
      });
    } finally {
      writer.close();
    }

    // Blocker 3c: reports_get with createdAt = June 10 but knownAt = June 18 (or ingestedAt = June 18) MUST be hidden at June 17!
    const reportStore: ReadOnlyReportStore = {
      listReports(): readonly StoredReportSummary[] {
        return [
          {
            reportId: "rep-ok",
            expert: "lynch",
            title: "June 10 报告",
            createdAt: tJune10,
            knownAt: tJune10,
            ingestedAt: tJune10,
            summary: "可见报告",
          },
          {
            reportId: "rep-future-known",
            expert: "lynch",
            title: "createdAt 早但 knownAt 为 6月18日",
            createdAt: tJune10,
            knownAt: tJune18,
            summary: "不可见：knownAt 在未来",
          },
          {
            reportId: "rep-future-ingested",
            expert: "lynch",
            title: "ingestedAt 为 6月18日",
            createdAt: tJune10,
            knownAt: tJune10,
            ingestedAt: tJune18,
            summary: "不可见：ingestedAt 在未来",
          },
        ];
      },
    };

    const runtime = await startReadOnlyMcpRuntime({
      ledgerPath: dbPath,
      reportStore,
      timeZone: "UTC",
      defaultDayTz: "UTC",
    });
    runtimes.push(runtime);
    runtime.server.addSession("sess-r2", "tok-r2");
    runtime.server.setSessionTurn("sess-r2", { turnId: "sess-r2:turn:1", knownAt: tJune17, turnIndex: 1 });

    const client = new Client({ name: "v8-r2", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(runtime.server.url), {
        requestInit: { headers: { authorization: "Bearer tok-r2" } },
      }),
    );

    try {
      // Blocker 3a: Sentinel-only & default-inserted (future wall-clock) instruments are invisible at June 17
      const searchSentinel = await callJsonTool(client, "instrument_search", { query: "SENTINEL" });
      expect(searchSentinel.instruments as unknown[]).toHaveLength(0);

      // Move NEWDEF history to June 18 or verify current-time insertion (> June 17) is hidden when wall clock > June 17
      // (Test DB has June 17, 2026; if system clock is before June 17, 2026, test explicitly with knownAt = 2020-01-01 as well)
      runtime.server.setSessionTurn("sess-r2", {
        turnId: "sess-r2:turn:0",
        knownAt: "2020-01-01T00:00:00.000Z",
        turnIndex: 0,
      });
      const searchNewDefInPast = await callJsonTool(client, "instrument_search", { query: "NEWDEF" });
      expect(searchNewDefInPast.instruments as unknown[]).toHaveLength(0);

      // Switch back to June 17
      runtime.server.setSessionTurn("sess-r2", { turnId: "sess-r2:turn:1", knownAt: tJune17, turnIndex: 1 });

      // Blocker 3b: metrics_get at June 17 MUST NOT fall back to future name "Secret Future Name Corp" -> returns null!
      const preNameMetrics = await callJsonTool(client, "metrics_get", { instrumentId: noHistoryNameId });
      expect(preNameMetrics.name).toBeNull();

      // Blocker 3c: reports_get hides both rep-future-known (createdAt June 10, knownAt June 18) and rep-future-ingested!
      const reps = await callJsonTool(client, "reports_get");
      const repIds = (reps.reports as Array<{ reportId: string }>).map((r) => r.reportId);
      expect(repIds).toEqual(["rep-ok"]);

      // Important 2a: Quarterly vs Annual earnings growth -> incompatible_unit
      const mMixed = (await callJsonTool(client, "metrics_get", { instrumentId: mixedPeriodId })).metrics as Record<
        string,
        { status: string }
      >;
      expect(mMixed.earnings_growth?.status).toBe("incompatible_unit");

      // Important 2b: USD/share mixed with USD in Net Debt / EBITDA -> incompatible_unit
      const mShare = (await callJsonTool(client, "metrics_get", { instrumentId: perShareDebtId })).metrics as Record<
        string,
        { status: string }
      >;
      expect(mShare.net_debt_to_ebitda?.status).toBe("incompatible_unit");
    } finally {
      await client.close();
    }

    // Important 4: Strict dimensional algebra in calc + zero-elimination / constant synthesis defense
    const calcReg = new SessionFactRegistry();
    const sCalc = "sess-r2-calc";
    const quote = calcReg.register({
      value: dec("100"),
      unit: "USD",
      precision: 2,
      sessionId: sCalc,
      toolCallId: "tc-1",
      toolName: "prices_history",
      knownAt: tJune17,
      lineage: { kind: "price" },
    });
    const shares = calcReg.register({
      value: dec("100"),
      unit: "shares",
      precision: 0,
      sessionId: sCalc,
      toolCallId: "tc-2",
      toolName: "holdings_get",
      knownAt: tJune17,
      lineage: { kind: "holding" },
    });

    // Allowed: small integer factor `quote / 3 * 3 === "100"`
    const okRational = evaluateSafeCalc({
      registry: calcReg,
      sessionId: sCalc,
      knownAt: tJune17,
      toolCallId: "tc-ok-3",
      expression: `${quote.factId} / 3 * 3`,
      factIds: [quote.factId],
    });
    expect(okRational.value).toBe("100");
    expect(okRational.unit).toBe("USD");

    // Derived units: USD / USD -> ratio, USD / shares -> USD/share
    const okRatio = evaluateSafeCalc({
      registry: calcReg,
      sessionId: sCalc,
      knownAt: tJune17,
      toolCallId: "tc-ratio",
      expression: `${quote.factId} / ${quote.factId}`,
      factIds: [quote.factId],
    });
    expect(okRatio.unit).toBe("ratio");

    const okPerShare = evaluateSafeCalc({
      registry: calcReg,
      sessionId: sCalc,
      knownAt: tJune17,
      toolCallId: "tc-per-share",
      expression: `${quote.factId} / ${shares.factId}`,
      factIds: [quote.factId, shares.factId],
    });
    expect(okPerShare.unit).toBe("USD/share");

    // Rejected: USD + dimensionless
    expect(() =>
      evaluateSafeCalc({
        registry: calcReg,
        sessionId: sCalc,
        knownAt: tJune17,
        toolCallId: "tc-usd-plus-dimless",
        expression: `${quote.factId} + 1`,
        factIds: [quote.factId],
      }),
    ).toThrow(CalcError);

    // Rejected: relabeling `100 shares` as `unit: "USD"`
    expect(() =>
      evaluateSafeCalc({
        registry: calcReg,
        sessionId: sCalc,
        knownAt: tJune17,
        toolCallId: "tc-relabel",
        expression: `${shares.factId}`,
        factIds: [shares.factId],
        unit: "USD",
      }),
    ).toThrow(CalcError);

    // Rejected: exact adversarial counterexample `quote * 0 + (100 * (2+2+2+2+2) - 1)` synthesizing `999`!
    expect(() =>
      evaluateSafeCalc({
        registry: calcReg,
        sessionId: sCalc,
        knownAt: tJune17,
        toolCallId: "tc-synth-999",
        expression: `${quote.factId} * 0 + (100 * (2 + 2 + 2 + 2 + 2) - 1)`,
        factIds: [quote.factId],
      }),
    ).toThrow(CalcError);

    // Round-3 Important 2a: Cross-call exponent dimension preservation (`USD * USD = USD^2`, then `USD^2 / USD = USD`)
    const square = evaluateSafeCalc({
      registry: calcReg,
      sessionId: sCalc,
      knownAt: tJune17,
      toolCallId: "tc-square",
      expression: `${quote.factId} * ${quote.factId}`,
      factIds: [quote.factId],
    });
    expect(square.value).toBe("10000");
    expect(square.unit).toBe("USD^2");
    expect(square.fact.dimensionExponents).toEqual({ "currency:USD": 2 });

    const backToUsd = evaluateSafeCalc({
      registry: calcReg,
      sessionId: sCalc,
      knownAt: tJune17,
      toolCallId: "tc-back-to-usd",
      expression: `${square.fact.factId} / ${quote.factId}`,
      factIds: [square.fact.factId, quote.factId],
      unit: "USD",
    });
    expect(backToUsd.value).toBe("100");
    expect(backToUsd.unit).toBe("USD");
    expect(backToUsd.fact.dimension).toEqual({ kind: "currency", currency: "USD" });

    // Also verify compound unit fallback parsing when a USD^2 fact is registered without explicit dimensionExponents
    const externalSquare = calcReg.register({
      value: dec("10000"),
      unit: "USD^2",
      precision: 2,
      sessionId: sCalc,
      toolCallId: "tc-ext-sq",
      toolName: "calc",
      knownAt: tJune17,
      lineage: { kind: "derived", formula: "external", inputFactIds: [quote.factId] },
    });
    const backFromExternal = evaluateSafeCalc({
      registry: calcReg,
      sessionId: sCalc,
      knownAt: tJune17,
      toolCallId: "tc-back-ext",
      expression: `${externalSquare.factId} / ${quote.factId}`,
      factIds: [externalSquare.factId, quote.factId],
      unit: "USD",
    });
    expect(backFromExternal.value).toBe("100");
    expect(backFromExternal.unit).toBe("USD");

    // Round-3 Important 2b: Strictly forbid relabeling `0.125 ratio` as `unit: "percent"` without `* 100`
    const ratioFact = calcReg.register({
      value: dec("0.125"),
      unit: "ratio",
      precision: 4,
      sessionId: sCalc,
      toolCallId: "tc-ratio-0125",
      toolName: "metrics_get",
      knownAt: tJune17,
      lineage: { kind: "metric" },
    });
    let relabelErr: unknown = null;
    try {
      evaluateSafeCalc({
        registry: calcReg,
        sessionId: sCalc,
        knownAt: tJune17,
        toolCallId: "tc-bad-pct-relabel",
        expression: `${ratioFact.factId}`,
        factIds: [ratioFact.factId],
        unit: "percent",
      });
    } catch (err) {
      relabelErr = err;
    }
    expect(relabelErr).toBeInstanceOf(CalcError);
    expect((relabelErr as CalcError).code).toBe("dimension_mismatch");

    // Explicit `* 100` conversion from ratio -> percent IS allowed and yields `12.5 percent`
    const scaledPct = evaluateSafeCalc({
      registry: calcReg,
      sessionId: sCalc,
      knownAt: tJune17,
      toolCallId: "tc-good-pct-scale",
      expression: `${ratioFact.factId} * 100`,
      factIds: [ratioFact.factId],
      unit: "percent",
    });
    expect(scaledPct.value).toBe("12.5");
    expect(scaledPct.unit).toBe("percent");
  });

  it("[R1 F4] rejects spelled-out Chinese/English numerals and circled numerals directly in verifyNumericProvenance without false positives", () => {
    const reg = new SessionFactRegistry();
    const sid = "sess-r1-f4";
    const fact = reg.register({
      value: dec("34650"),
      unit: "USD",
      precision: 2,
      sessionId: sid,
      toolCallId: "tc-f4",
      toolName: "holdings_get",
      knownAt: inst("2026-06-17T08:00:00.000Z"),
      lineage: { kind: "holding" },
    });

    const bypasses = [
      "当前市值约五美元",
      "共持有三股苹果",
      "仓位占比高达九成",
      "估值已涨了两倍",
      "大约一万五左右",
      "市值约为三万四",
      "今年回报二十五",
      "预计亏损五万美金",
      "单日回撤两千刀",
      "占比百分之三十",
      "当前市值壹拾万元",
      "持仓约伍万美金",
      "回撤达贰佰美元",
      "估值涨了叁倍",
      "大约壹万伍左右",
      "市值约为叁万肆",
      "仓位高达玖成",
      "比特币市值①②③美元",
      "Portfolio value is fifty thousand dollars today",
      "Allocation is twenty percent of total assets",
    ];
    for (const text of bypasses) {
      const res = verifyNumericProvenance(text, reg, { sessionId: sid });
      expect(res.valid, `Expected spelled/circled numeric claim to fail: ${text}`).toBe(false);
    }

    // Legitimate qualitative prose & cited Arabic numbers with 万/亿 suffixes must still pass cleanly.
    const safeProse = [
      `比特币市值为 34650.00 美元 [fact:${fact.factId}]，属于十倍股观察名单。`,
      "这家公司护城河十分明显，第一阶段布局需要耐心等待一年以上。",
    ];
    for (const text of safeProse) {
      const res = verifyNumericProvenance(text, reg, { sessionId: sid });
      expect(res.valid, `Expected safe prose to pass: ${text}`).toBe(true);
    }
  });

  it("[R4 F1 + F4] blocks post-citation unit/magnitude/currency/method-constant bypasses and Traditional/leading-magnitude/Unicode numerals", () => {
    const reg = new SessionFactRegistry();
    const sid = "sess-r4-f1-f4";
    const knownAt = inst("2026-06-17T08:00:00.000Z");
    const fUsd50 = reg.register({
      value: dec("50"),
      unit: "USD",
      precision: 2,
      sessionId: sid,
      toolCallId: "tc-50",
      toolName: "holdings_get",
      knownAt,
      lineage: { kind: "holding" },
    });
    const fUsd500k = reg.register({
      value: dec("500000"),
      unit: "USD",
      precision: 2,
      sessionId: sid,
      toolCallId: "tc-500k",
      toolName: "holdings_get",
      knownAt,
      lineage: { kind: "holding" },
    });
    const fShares10 = reg.register({
      value: dec("10"),
      unit: "shares",
      precision: 0,
      sessionId: sid,
      toolCallId: "tc-10s",
      toolName: "holdings_get",
      knownAt,
      lineage: { kind: "holding" },
    });
    const fRatio052 = reg.register({
      value: dec("0.52"),
      unit: "ratio",
      precision: 2,
      sessionId: sid,
      toolCallId: "tc-052",
      toolName: "metrics_get",
      knownAt,
      lineage: { kind: "metric" },
    });
    const declaredMethodConstants: readonly MethodConstantDeclaration[] = [
      {
        uri: "method://lynch/peg_cheap",
        value: dec("1"),
        precision: 1,
        dimension: { kind: "method_threshold" },
        description: "Lynch PEG cheap threshold",
      },
    ];
    const opts = { sessionId: sid, declaredMethodConstants };

    // F1: all 7 post-citation tampering patterns MUST be rejected
    const postCitationAttacks = [
      `总市值 50 [fact:${fUsd50.factId}] 万美元`,
      `总市值 50 [fact:${fUsd50.factId}] 亿美元`,
      `总市值 50 [fact:${fUsd50.factId}] 人民币`,
      `总市值 50 [fact:${fUsd50.factId}] 港元`,
      `占比 50 [fact:${fUsd50.factId}]%`,
      `持仓 50 [fact:${fUsd50.factId}] 股`,
      `亏损 50 [fact:${fUsd50.factId}] 万`,
      `市值 50 [fact:${fUsd50.factId}] USD 人民币`,
      `总市值 1 [method://lynch/peg_cheap] 亿美元`,
      `总市值 1 [method://lynch/peg_cheap] 万`,
      `持仓 1 [method://lynch/peg_cheap] 股`,
      `占比 1 [method://lynch/peg_cheap]%`,
      `总市值 $50 [fact:${fUsd50.factId}] 万`,
    ];
    for (const attack of postCitationAttacks) {
      const res = verifyNumericProvenance(attack, reg, opts);
      expect(res.valid, `Expected post-citation attack to fail: ${attack}`).toBe(false);
    }

    // Legitimate post-citation units & matching scaled values MUST still pass cleanly
    const postCitationValid = [
      `总市值 50 [fact:${fUsd50.factId}] 美元`,
      `总市值 50 [fact:${fUsd500k.factId}] 万美元`,
      `持仓 10 [fact:${fShares10.factId}] 股`,
      `PEG 为 0.52 [fact:${fRatio052.factId}] 倍`,
      `PEG 低于 1 [method://lynch/peg_cheap] 倍阈值`,
    ];
    for (const okText of postCitationValid) {
      const res = verifyNumericProvenance(okText, reg, opts);
      expect(res.valid, `Expected valid post-citation text to pass: ${okText}`).toBe(true);
    }

    // F4: Traditional Chinese, leading magnitude, permille/ten-thousandth, and Unicode styled numerals MUST be rejected
    const unicodeAndTradAttacks = [
      "市值約五萬美元",
      "資產約兩億港元",
      "回撤貳佰美元",
      "市盈率約參倍",
      "持倉約百萬元",
      "估值約千萬元",
      "市值達億元規模",
      "目前持倉約百萬美元",
      "仓位大约百万元",
      "市值约千万元",
      "资产达亿元",
      "占比千分之五",
      "费率万分之三",
      "佔比萬分之五",
      "總市值 𝟏𝟎𝟎 美元",
      "盈利約 𝟓𝟎 萬",
      "漲幅達 ²⁵%",
      "佔比約 ½",
      "虧損 ¼ 倉位",
      "評級 Ⅷ 倍",
      "市值 ١٠٠ 美元",
    ];
    for (const attack of unicodeAndTradAttacks) {
      const res = verifyNumericProvenance(attack, reg, opts);
      expect(res.valid, `Expected Traditional/Unicode/leading-magnitude attack to fail: ${attack}`).toBe(false);
    }

    // Qualitative prose without financial numerals must not trigger false positives
    const safeQualitative = ["组合配置趋于多元化，坚持长期持有十倍股候选标的。", "这家公司处于转型期，盈利质量稳健。"];
    for (const prose of safeQualitative) {
      const res = verifyNumericProvenance(prose, reg, opts);
      expect(res.valid, `Expected safe qualitative prose to pass: ${prose}`).toBe(true);
    }
  });

  it("[R5 F1] blocks currency-before-minus, stacked/paren/approx/newline/ZWSP post-citation suffixes, 万分之 prefix, and MM-DD range false exemptions", () => {
    const reg = new SessionFactRegistry();
    const sid = "sess-r5-f1";
    const knownAt = inst("2026-06-17T08:00:00.000Z");
    const fUsd50 = reg.register({
      value: dec("50"),
      unit: "USD",
      precision: 2,
      sessionId: sid,
      toolCallId: "tc-50",
      toolName: "holdings_get",
      knownAt,
      lineage: { kind: "holding" },
    });
    const fShares50 = reg.register({
      value: dec("50"),
      unit: "shares",
      precision: 0,
      sessionId: sid,
      toolCallId: "tc-50s",
      toolName: "holdings_get",
      knownAt,
      lineage: { kind: "holding" },
    });
    const fNegHkd50 = reg.register({
      value: dec("-50"),
      unit: "HKD",
      precision: 2,
      sessionId: sid,
      toolCallId: "tc-nhkd",
      toolName: "holdings_changes",
      knownAt,
      lineage: { kind: "change" },
    });
    const fNegUsd50 = reg.register({
      value: dec("-50"),
      unit: "USD",
      precision: 2,
      sessionId: sid,
      toolCallId: "tc-nusd",
      toolName: "holdings_changes",
      knownAt,
      lineage: { kind: "change" },
    });
    const declaredMethodConstants: readonly MethodConstantDeclaration[] = [
      {
        uri: "method://lynch/peg_cheap",
        value: dec("1"),
        precision: 1,
        dimension: { kind: "method_threshold" },
        description: "Lynch PEG threshold",
      },
      {
        uri: "method://lynch/neg_threshold",
        value: dec("-1"),
        precision: 1,
        dimension: { kind: "method_threshold" },
        description: "Negative method threshold",
      },
    ];
    const opts = { sessionId: sid, declaredMethodConstants };

    const attacks = [
      // 1. Currency before minus sign
      `亏损 $-50 [fact:${fNegHkd50.factId}]`,
      `亏损 USD -50 [fact:${fNegHkd50.factId}]`,
      `亏损 ¥-50 [fact:${fNegHkd50.factId}]`,
      `亏损 $-1 [method://lynch/neg_threshold]`,
      `亏损 USD -1 [method://lynch/neg_threshold]`,
      // 2. Stacked citations, parenthesized/approx/slash/English/newline/ZWSP suffixes
      `苹果市值 50 [fact:${fUsd50.factId}][fact:${fUsd50.factId}] 港元。`,
      `苹果市值 50 [fact:${fUsd50.factId}] [fact:${fUsd50.factId}] %。`,
      `苹果市值 50 [fact:${fUsd50.factId}]（港元）。`,
      `苹果市值 50 [fact:${fUsd50.factId}]（%）。`,
      `持仓 1 [method://lynch/peg_cheap]（股）。`,
      `苹果市值 50 [fact:${fUsd50.factId}] 多港元。`,
      `苹果持仓 50 [fact:${fUsd50.factId}] 余股。`,
      `单价 50 [fact:${fUsd50.factId}] / 股。`,
      `苹果市值 50 [fact:${fShares50.factId}] dollars.`,
      `苹果市值 50 [fact:${fUsd50.factId}]\n港元。`,
      `苹果市值 50 [fact:${fUsd50.factId}]\u200b港元。`,
      `你的现金大约两\u200b万\u200b美元。`,
      // 3. 万分之 prefix and MM-DD range false date exemptions
      `费率万分之 50 [fact:${fUsd50.factId}]`,
      `组合收益率 05-12 个百分点`,
      `仓位占比约 05-08 成`,
    ];
    for (const attack of attacks) {
      const res = verifyNumericProvenance(attack, reg, opts);
      expect(res.valid, `Expected R5 F1 attack to fail: ${JSON.stringify(attack)}`).toBe(false);
    }

    // Valid matching expressions must continue to pass cleanly
    const validCases = [
      `当日变动 $-50 [fact:${fNegUsd50.factId}]，截至 06-17 07:00 快照。`,
      `苹果持仓 50 股 [fact:${fShares50.factId}]，总市值 50 美元 [fact:${fUsd50.factId}]。\n美元资产表现稳健。`,
    ];
    for (const okText of validCases) {
      const res = verifyNumericProvenance(okText, reg, opts);
      expect(res.valid, `Expected valid text to pass: ${JSON.stringify(okText)}`).toBe(true);
    }
  });

  it("[R6 F1] accepts standard Chinese numbered lists (1、 / （1）) while blocking NBSP/full-width-space/bracket currency swaps, BiDi amounts, and Chinese fractions", () => {
    const reg = new SessionFactRegistry();
    const fUsd50 = reg.register({
      value: dec("50"),
      unit: "USD",
      precision: 2,
      sessionId: "s-r6-f1",
      toolCallId: "tc-1",
      toolName: "holdings_get",
      knownAt: inst("2026-06-17T08:00:00.000Z"),
      lineage: { kind: "holding" },
    });
    const opts = { sessionId: "s-r6-f1" };

    // Normal Simplified Chinese numbered lists without ASCII spaces must NOT be falsely rejected
    const validChineseLists = [
      "1、检查富途连接状态\n2、补充港币汇率",
      "（1）检查富途连接状态\n（2）补充港币汇率",
      `1、苹果现价 50 [fact:${fUsd50.factId}] 美元\n2、建议关注长期基本面`,
      `（1）当前报价 50 [fact:${fUsd50.factId}] USD\n（2）港股部分暂缺汇率`,
    ];
    for (const okText of validChineseLists) {
      const res = verifyNumericProvenance(okText, reg, opts);
      expect(res.valid, `Expected standard Chinese numbered list to pass: ${JSON.stringify(okText)}`).toBe(true);
    }

    // Unicode-space / CJK-bracket currency swaps, BiDi stealth amounts, and Chinese fractions must be blocked
    const attacks = [
      `单价为 50 [fact:${fUsd50.factId}]\u00a0港元`,
      `单价为 50 [fact:${fUsd50.factId}]\u3000港元`,
      `单价为 50 [fact:${fUsd50.factId}]\u2009港元`,
      `单价为 50 [fact:${fUsd50.factId}] 【港元】`,
      `单价为 50 [fact:${fUsd50.factId}] [港元]`,
      `单价为 50 [fact:${fUsd50.factId}]「港元」`,
      `亏损两\u202e万\u202c美元`,
      `亏损两\u2066万\u2069美元`,
      `亏损两\u061c万美元`,
      "科技股约占总资产的三分之二",
      "现金仓位不到四分之一",
      "持仓集中度高达五分之四",
    ];
    for (const attack of attacks) {
      const res = verifyNumericProvenance(attack, reg, opts);
      expect(res.valid, `Expected R6 F1 attack to fail: ${JSON.stringify(attack)}`).toBe(false);
    }
  });

  it("[R7 F2 & F3] blocks fullwidth ASCII units, quote/colon/dash/nested-bracket wrappers, 第一万美元, and English fractions while allowing 1）, inline （1）, and account suffixes", () => {
    const reg = new SessionFactRegistry();
    const fUsd100 = reg.register({
      value: dec("100"),
      unit: "USD",
      precision: 2,
      sessionId: "s-r7-f2",
      toolCallId: "tc-1",
      toolName: "holdings_get",
      knownAt: inst("2026-06-17T08:00:00.000Z"),
      lineage: { kind: "holding" },
    });
    const fQty100 = reg.register({
      value: dec("100"),
      unit: "shares",
      precision: 0,
      sessionId: "s-r7-f2",
      toolCallId: "tc-2",
      toolName: "holdings_get",
      knownAt: inst("2026-06-17T08:00:00.000Z"),
      lineage: { kind: "holding" },
    });
    const opts = { sessionId: "s-r7-f2", knownTickers: ["AAPL", "0700.HK", "美股 8821", "8821", "港股 6612", "6612"] };

    // F2 attacks must ALL fail
    const attacks = [
      `总资产为 100[fact:${fUsd100.factId}] ＨＫＤ`,
      `总资产为 100[fact:${fUsd100.factId}] ＥＵＲ`,
      `费率为 100[fact:${fUsd100.factId}] ｂｐｓ`,
      `总资产为 100[fact:${fUsd100.factId}]“港元”`,
      `总资产为 100[fact:${fUsd100.factId}]《港元》`,
      `总资产为 100[fact:${fUsd100.factId}]：港元`,
      `总资产为 100[fact:${fUsd100.factId}]—港元`,
      `总资产为 100[fact:${fUsd100.factId}] (约【港元】)`,
      `总资产为 100[fact:${fUsd100.factId}] 左右的港元`,
      "亏损第一万美元",
      "Account grew by two thirds",
      "Cash represents three quarters of holdings",
      // Pure-digit account suffix must NEVER bypass amount/currency/unit context
      "当前盈利 8821",
      "当前市值 $8821",
      "合计 8821 股",
    ];
    for (const attack of attacks) {
      const res = verifyNumericProvenance(attack, reg, opts);
      expect(res.valid, `Expected R7 F2/F3 attack to fail: ${JSON.stringify(attack)}`).toBe(false);
    }

    // F3 valid real-world Chinese list forms & Futu account labels must PASS
    const validCases = [
      `1、美股 8821：苹果公司 100[fact:${fQty100.factId}] 股\n2、港股 6612：腾讯控股 100[fact:${fQty100.factId}] 股`,
      `1）苹果公司：100[fact:${fQty100.factId}] 股\n2）腾讯控股：100[fact:${fQty100.factId}] 股`,
      `主要包括：（1）苹果公司 100[fact:${fQty100.factId}] 股；（2）腾讯控股 100[fact:${fQty100.factId}] 股。`,
      "First quarter earnings were solid with strong moat.",
    ];
    for (const okText of validCases) {
      const res = verifyNumericProvenance(okText, reg, opts);
      expect(res.valid, `Expected valid R7 F3 case to pass: ${JSON.stringify(okText)}`).toBe(true);
    }
  });

  it("[R8 F3 & F5] gates bare account suffixes to explicit cues, blocks post-citation unit wrappers and ﹪, and spares ordinary prose", () => {
    const reg = new SessionFactRegistry();
    const fUsd100 = reg.register({
      value: dec("100"),
      unit: "USD",
      precision: 2,
      sessionId: "s-r8-f3",
      toolCallId: "tc-1",
      toolName: "holdings_get",
      knownAt: inst("2026-06-17T08:00:00.000Z"),
      lineage: { kind: "holding" },
    });
    const fShares100 = reg.register({
      value: dec("100"),
      unit: "shares",
      precision: 0,
      sessionId: "s-r8-f3",
      toolCallId: "tc-2",
      toolName: "holdings_get",
      knownAt: inst("2026-06-17T08:00:00.000Z"),
      lineage: { kind: "holding" },
    });
    const fHkd4000 = reg.register({
      value: dec("4000"),
      unit: "HKD",
      precision: 2,
      sessionId: "s-r8-f3",
      toolCallId: "tc-3",
      toolName: "holdings_get",
      knownAt: inst("2026-06-17T08:00:00.000Z"),
      lineage: { kind: "holding" },
    });
    const opts = {
      sessionId: "s-r8-f3",
      knownTickers: ["AAPL", "0700.HK", "美股 8821", "8821"],
      knownAccountSuffixes: ["8821", "6612"],
    };

    const attacks = [
      // Bare account-suffix digits outside explicit identifier cues must fail
      "您的账户余额约为 8821",
      "目前资产价值达到 8821",
      "昨日亏损了 8821",
      "当前估值高达 8821",
      "目标价看至 8821",
      "账户 8821 的持仓价值 8821",
      // Post-citation unit-spoofing wrappers & small percent sign U+FE6A
      `总资产为 100[fact:${fUsd100.factId}]（单位：港元）`,
      `总资产为 100[fact:${fUsd100.factId}]（币种：港元）`,
      `总资产为 100[fact:${fUsd100.factId}] in HKD`,
      `总资产为 100[fact:${fUsd100.factId}]，港元`,
      `总资产为 100[fact:${fUsd100.factId}]·港元`,
      `总资产为 100[fact:${fUsd100.factId}]=港元`,
      `总资产为 100[fact:${fUsd100.factId}]→港元`,
      `总资产为 100[fact:${fUsd100.factId}] 大概港元`,
      `涨幅为 100[fact:${fShares100.factId}]﹪`,
      // Fractional "a quarter" in quantitative contexts must still fail
      "Cash is a quarter of the portfolio",
      "Margin grew by a quarter percent",
    ];
    for (const attack of attacks) {
      const res = verifyNumericProvenance(attack, reg, opts);
      expect(res.valid, `Expected R8 F3 attack to fail: ${JSON.stringify(attack)}`).toBe(false);
    }

    const validProse = [
      // R8 F5 ordinary analytical prose without numeric claims
      "第一份持仓分析报告",
      "这是您的第一份年度总结",
      "被誉为全球AI第一股",
      "三元锂电池行业龙头",
      "一成不变的投资策略",
      "In a quarter of strong growth, Apple outperformed",
      // Valid account cues and multi-clause currency transitions
      `尾号 8821 账户持仓：苹果市值 $100.00[fact:${fUsd100.factId}]，港元现金 HKD 4,000.00[fact:${fHkd4000.factId}]。`,
      `账户 6612 持有腾讯控股 100[fact:${fShares100.factId}] 股。`,
    ];
    for (const okText of validProse) {
      const res = verifyNumericProvenance(okText, reg, opts);
      expect(res.valid, `Expected R8 F3/F5 valid prose to pass: ${JSON.stringify(okText)}`).toBe(true);
    }
  });

  it("[R8 F1 & F4] registers cash holdings with currency unit and exposes localUnitPrice, localValue, missingReason, and affectedInstrumentIds in holdings_get", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "chaosland-r8-f1-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "ledger.sqlite");
    const t0 = inst("2026-06-17T08:00:00.000Z");

    const writer = await openLedgerWriter(dbPath);
    let tencentId: number;
    let hkdCashId: number;
    try {
      const { repo } = writer;
      const accHk = repo.insertAccount({
        source: { kind: "connector", connectorId: 10, externalKey: "futu-hk-6612" },
        label: "港股 6612",
        createdAt: t0,
      });
      const tencent = repo.insertInstrument(
        { class: "equity", symbol: "0700.HK", venue: "XHKG", market: "HK", currency: ccy("HKD"), name: "腾讯控股" },
        t0,
      );
      const hkdCash = repo.insertInstrument(
        { class: "cash", symbol: "HKD", market: "HK", currency: ccy("HKD"), name: "港元现金" },
        t0,
      );
      tencentId = tencent.id;
      hkdCashId = hkdCash.id;

      const aTencent = repo.insertAlias({ scope: { kind: "connector", ref: "10" }, rawKey: "0700.HK" });
      const aCash = repo.insertAlias({ scope: { kind: "connector", ref: "10" }, rawKey: "HKD" });
      repo.insertAliasBinding({ aliasId: aTencent.id, recordedAt: t0, instrumentId: tencent.id, by: { kind: "user" } });
      repo.insertAliasBinding({ aliasId: aCash.id, recordedAt: t0, instrumentId: hkdCash.id, by: { kind: "user" } });

      const run = repo.insertRun({ triggerKind: "manual", state: "running", startedAt: t0 });
      repo.insertCapture({
        accountId: accHk.id,
        asOf: t0,
        sourceAsOf: t0,
        recordedAt: t0,
        origin: { kind: "run", runId: run.id },
        outcome: {
          status: "ok",
          lines: [
            {
              aliasId: aTencent.id,
              bucket: "main",
              qty: dec("200"),
              reportedPrice: { amount: dec("380"), currency: ccy("HKD") },
              reportedValue: { amount: dec("76000"), currency: ccy("HKD") },
            },
            {
              aliasId: aCash.id,
              bucket: "main",
              qty: dec("4000"),
              reportedValue: { amount: dec("4000"), currency: ccy("HKD") },
            },
          ],
        },
      });
      repo.finishRun({ id: run.id, state: "succeeded", endedAt: t0 });
    } finally {
      writer.close();
    }

    const knownAt = inst("2026-06-17T08:05:00.000Z");
    const runtime = await startReadOnlyMcpRuntime({
      ledgerPath: dbPath,
      now: () => new Date("2026-06-17T08:05:00.000Z"),
    });
    const sessionId = "sess-r8-f1";
    const turn = { turnId: "sess-r8-f1:turn:1", knownAt, turnIndex: 1 };
    runtime.server.addSession(sessionId, "tok-r8-f1");
    runtime.server.setSessionTurn(sessionId, turn);

    const client = new Client({ name: "v8-r8-f1-client", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(runtime.server.url), {
        requestInit: { headers: { authorization: "Bearer tok-r8-f1" } },
      }),
    );

    try {
      const payload = (await callJsonTool(client, "holdings_get", { date: "2026-06-17", displayCurrency: "USD" })) as {
        holdings: Array<{
          instrumentId: number;
          instrumentClass: string;
          symbol: string;
          missingReason: string | null;
          qty: { value: string; unit: string; factId: string };
          localUnitPrice: { value: string; currency: string; factId: string } | null;
          localValue: { value: string; currency: string; factId: string } | null;
        }>;
        gaps: Array<{ kind: string; currency?: string; reason?: string; affectedInstrumentIds?: number[] }>;
      };

      const hkdRow = payload.holdings.find((h) => h.instrumentId === hkdCashId);
      expect(hkdRow?.instrumentClass).toBe("cash");
      expect(hkdRow?.qty.unit).toBe("HKD");
      expect(hkdRow?.missingReason).toBe("no-fx");

      const tencentRow = payload.holdings.find((h) => h.instrumentId === tencentId);
      expect(tencentRow?.instrumentClass).toBe("equity");
      expect(tencentRow?.qty.unit).toBe("shares");
      expect(tencentRow?.missingReason).toBe("no-fx");
      expect(tencentRow?.localUnitPrice?.value).toBe("380");
      expect(tencentRow?.localUnitPrice?.currency).toBe("HKD");
      expect(tencentRow?.localValue?.value).toBe("76000");
      expect(tencentRow?.localValue?.currency).toBe("HKD");

      const posFxGap = payload.gaps.find((g) => g.kind === "missing-fx" && g.reason === "position-to-usd");
      const cashFxGap = payload.gaps.find((g) => g.kind === "missing-fx" && g.reason === "cash-to-usd");
      expect(posFxGap?.affectedInstrumentIds).toEqual([tencentId]);
      expect(cashFxGap?.affectedInstrumentIds).toEqual([hkdCashId]);

      // Exact Copilot Turn 1 phrasing citing unvalued HKD cash & HK equity local value must pass V8
      if (!tencentRow?.localUnitPrice || !tencentRow.localValue || !hkdRow) {
        throw new Error("expected tencent and hkd cash rows");
      }
      const answer = `1、港股 6612：腾讯控股（0700.HK）持有 200[fact:${tencentRow.qty.factId}] 股，单价 HKD 380.00[fact:${tencentRow.localUnitPrice.factId}]，原币种市值 HKD 76,000.00[fact:${tencentRow.localValue.factId}]（缺少港元汇率，暂未折算为美元）。\n2、港元现金：HKD 4,000.00[fact:${hkdRow.qty.factId}]。`;
      const check = verifyNumericProvenance(answer, runtime.registry, {
        sessionId,
        turn,
        knownTickers: ["0700.HK", "港股 6612"],
        knownAccountSuffixes: ["6612"],
      });
      expect(check.valid, JSON.stringify(check.violations)).toBe(true);
    } finally {
      await client.close();
      await runtime.close();
    }
  });
});
