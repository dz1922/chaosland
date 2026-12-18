import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Currency, Decimal, Instant } from "@chaosland/kernel";
import { openLedgerWriter } from "@chaosland/ledger";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateProvenanceSuite,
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
      ["ebitda", "100", "USD_B"],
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
      expect(turn2.systemNotice).toBe("账本已更新：06-17 07:30 快照");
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
        "cross_session_fact",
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
    expect(crossSession.errors[0]?.code).toBe("cross_session_fact");

    const undeclaredMethod = verifyNumericProvenance("阈值 0.8 [method:lynch/unknown]", registry, verifyOptions);
    expect(undeclaredMethod.valid).toBe(false);
    expect(undeclaredMethod.errors[0]?.code).toBe("undeclared_method_constant");
  });
});
