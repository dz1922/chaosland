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
    runtime.server.addSession("sess-main", "tok-main", { knownAt });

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
      runtime.server.addSession("sess-other", "tok-other", { knownAt });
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

      // Simulate querying at an earlier knownAt (Turn 1) -> lineage and calc MUST reject the late-turn fact!
      expect(runtime.server.updateSessionKnownAt("sess-no-turn", turn1.knownAt)).toBe(true);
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

    runtime.server.addSession("sess-b3", "tok-b3", { knownAt: tEarly });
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

      // Advance knownAt to tLate: now sees 2-for-1 split between 2026-03-31 EPS and 2026-06-18 price -> adjusted EPS = 5, P/E = 100 / 5 = 20!
      runtime.server.updateSessionKnownAt("sess-b3", tLate);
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
    runtime.server.addSession("sess-imp2", "tok-imp2", { knownAt: "2026-06-17T08:00:00.000Z" });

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

    // Using allowlisted literals (1 + 2 = 3): exact rational 100 / 3 * 3 === "100"
    const exactViaAllowlist = evaluateSafeCalc({
      registry,
      sessionId: s1,
      knownAt,
      toolCallId: "tc-c1",
      expression: `${quote.factId} / (1 + 2) * (1 + 2)`,
      factIds: [quote.factId],
      unit: "USD",
      displayPrecision: 2,
    });
    expect(exactViaAllowlist.value).toBe("100");
    expect(exactViaAllowlist.fact.lineage.constants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "1", value: "1" }),
        expect.objectContaining({ name: "2", value: "2" }),
      ]),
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

    // 2. Unprovenanced literal injection `quote * 0 + 999` MUST be rejected!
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
      expect((err as CalcError).code).toBe("unprovenanced_literal");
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
        expression: `${currentFactId} + 1`,
        factIds: [currentFactId],
      });
      currentFactId = next.fact.factId;
    }
    expect(() =>
      evaluateSafeCalc({
        registry,
        sessionId: s1,
        knownAt,
        toolCallId: "tc-depth-overflow",
        expression: `${currentFactId} + 1`,
        factIds: [currentFactId],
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
    runtime.server.addSession("sess-agg", "tok-agg", { knownAt: "2026-06-17T08:00:00.000Z" });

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
});
