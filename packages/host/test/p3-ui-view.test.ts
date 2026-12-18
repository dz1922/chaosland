import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addDecimal, type Decimal, parseDecimal } from "@chaosland/kernel";
import { afterEach, describe, expect, it } from "vitest";
import { openReader, openWriter } from "../src/db.js";
import type { GroupByMode, HostPortfolioService } from "../src/portfolio-view.js";
import {
  createHostPortfolioService,
  findForbiddenTechnicalTerms,
  recommendSnapshotSchedule,
  SUPPORTED_CURRENCIES,
} from "../src/portfolio-view.js";

const tempDirs: string[] = [];

async function createTestService(options?: {
  syncExecutor?: () => Promise<{
    runId: number;
    status: "ok" | "partial" | "failed";
    summary: string;
    startedAt: string;
    finishedAt: string;
  }>;
}): Promise<{ service: HostPortfolioService; dbPath: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-p3-ui-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "chaosland.db");
  const writer = openWriter(dbPath);
  const reader = openReader(dbPath);
  const service = await createHostPortfolioService(
    writer,
    reader,
    options?.syncExecutor ? { syncExecutor: options.syncExecutor } : undefined,
  );
  return {
    service,
    dbPath,
    cleanup: () => {
      reader.close();
      writer.close();
    },
  };
}

function mustDecimal(raw: string): Decimal {
  const res = parseDecimal(raw);
  if (!res.ok) throw new Error(`invalid decimal: ${raw}`);
  return res.value;
}

function sumRawDecimals(values: readonly string[]): Decimal {
  let acc = mustDecimal("0");
  for (const v of values) {
    acc = addDecimal(acc, mustDecimal(v));
  }
  return acc;
}

function collectStrings(value: unknown, skipKeys: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === "string") {
      out.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (skipKeys.has(k)) continue;
        walk(v);
      }
    }
  };
  walk(value);
  return out;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("[P3-UI] desktop main UI view model, display-layer V2 conservation & zero-jargon checks", () => {
  it("groups holdings by instrument, account, market, and assetClass with exact total parity", async () => {
    const { service, cleanup } = await createTestService();
    try {
      const modes: GroupByMode[] = ["instrument", "account", "market", "assetClass"];
      const totalsByMode = new Map<GroupByMode, string>();

      for (const mode of modes) {
        const overview = service.getPortfolioOverview({
          date: "2026-06-18",
          displayCurrency: "USD",
          groupBy: mode,
        });

        expect(overview.groupBy).toBe(mode);
        expect(overview.groups.length).toBeGreaterThan(0);
        totalsByMode.set(mode, overview.summary.totalDisplayDecimal);

        // Sum of group totals must equal portfolio display total exactly
        const groupsSum = sumRawDecimals(overview.groups.map((g) => g.totalDisplayDecimal));
        expect(groupsSum).toBe(mustDecimal(overview.summary.totalDisplayDecimal));

        // Within each group, sum of row display values must equal group display total exactly
        for (const group of overview.groups) {
          const rowsSum = sumRawDecimals(group.rows.map((r) => r.valueDisplayDecimal));
          expect(rowsSum).toBe(mustDecimal(group.totalDisplayDecimal));
          for (const row of group.rows) {
            expect(row.qtyLineage.title.length).toBeGreaterThan(0);
            expect(row.qtyLineage.breakdown.length).toBeGreaterThan(0);
            expect(row.valueLineage.title.length).toBeGreaterThan(0);
            expect(row.valueLineage.breakdown.length).toBeGreaterThan(0);
          }
        }
      }

      // All 4 grouping modes produce the exact same total portfolio value
      const uniqueTotals = new Set(totalsByMode.values());
      expect(uniqueTotals.size).toBe(1);

      // Verify C5 merge vs per-account separation for MSFT (held in 2 accounts: 45 + 10 = 55)
      const byInstrument = service.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD", groupBy: "instrument" });
      const msftMerged = byInstrument.groups.flatMap((g) => g.rows).filter((r) => r.symbol === "MSFT");
      expect(msftMerged).toHaveLength(1);
      expect(msftMerged[0]?.accountLabel).toContain("2 个账户");
      expect(msftMerged[0]?.qty).toBe("55");

      const byAccount = service.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD", groupBy: "account" });
      const msftPerAccount = byAccount.groups.flatMap((g) => g.rows).filter((r) => r.symbol === "MSFT");
      expect(msftPerAccount).toHaveLength(2);

      // Verify AAPL split adjustment badge on 2026-06-17+
      const aaplMerged = byInstrument.groups.flatMap((g) => g.rows).find((r) => r.symbol === "AAPL");
      expect(aaplMerged?.qty).toBe("200");
      expect(aaplMerged?.splitBadge).toContain("2:1");
    } finally {
      cleanup();
    }
  });

  it("enforces V2 display-layer largest-remainder conservation across all dates and display currencies", async () => {
    const { service, cleanup } = await createTestService();
    try {
      const initial = service.getPortfolioOverview({});
      expect(initial.availableDates).toEqual(["2026-06-18", "2026-06-17", "2026-06-16", "2026-06-15"]);

      const currencies = SUPPORTED_CURRENCIES.map((c) => c.code);
      expect(currencies).toEqual(["USD", "CNY", "HKD", "EUR", "JPY"]);

      // Test every date pair across all 5 display currencies
      for (const currency of currencies) {
        for (const date of ["2026-06-18", "2026-06-17", "2026-06-16"]) {
          const overview = service.getPortfolioOverview({
            date,
            displayCurrency: currency,
            groupBy: "instrument",
          });

          const dc = overview.dailyChanges;
          expect(dc.prevDate).not.toBeNull();
          expect(dc.rows.length).toBeGreaterThan(0);
          expect(dc.sumMatchesTotal).toBe(true);

          // Independently verify sum of rounded row decimals equals rounded total delta decimal
          const summed = sumRawDecimals(dc.rows.map((r) => r.deltaDisplayDecimal));
          expect(summed).toBe(mustDecimal(dc.totalDeltaDisplayDecimal));
          expect(dc.sumDisplayDecimal).toBe(dc.totalDeltaDisplayDecimal);

          // Summary card daily change must match dailyChanges total delta exactly
          expect(overview.summary.dailyChangeDisplayDecimal).toBe(dc.totalDeltaDisplayDecimal);

          // Non-USD currency must produce explicit display-fx row when FX changes
          if (currency !== "USD") {
            expect(dc.rows.some((r) => r.reasonCode === "display-fx")).toBe(true);
            const expectedChineseName = SUPPORTED_CURRENCIES.find((c) => c.code === currency)?.label.split(" ")[0] ?? currency;
            expect(overview.summary.displayFxNote).toContain(expectedChineseName);
          }

          // Every daily change row has complete lineage
          for (const row of dc.rows) {
            expect(row.lineage.title.length).toBeGreaterThan(0);
            expect(row.lineage.refLabel.length).toBeGreaterThan(0);
            expect(row.lineage.breakdown.length).toBeGreaterThan(0);
          }
        }
      }

      // Earliest date has no previous date
      const earliest = service.getPortfolioOverview({ date: "2026-06-15", displayCurrency: "CNY" });
      expect(earliest.prevDate).toBeNull();
      expect(earliest.dailyChanges.rows).toHaveLength(0);
      expect(earliest.summary.dailyChangeDisplay).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("translates data gaps into plain Chinese without zeroing failed sources across historical dates", async () => {
    const { service, cleanup } = await createTestService();
    try {
      // On 2026-06-18, the A-share connector timed out: must carry forward 2026-06-17 snapshot and flag gap
      const day18 = service.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "CNY", groupBy: "account" });
      expect(day18.summary.incomplete).toBe(true);
      expect(day18.summary.completenessLabel).toContain("未将失败计为 0");
      expect(day18.gaps.length).toBeGreaterThan(0);
      expect(
        day18.gaps.some(
          (g) => g.tag === "来源失败 · 已沿用旧快照" && g.title.includes("A 股证券账户") && g.reason.includes("未将该账户计为 0"),
        ),
      ).toBe(true);

      // A-share account holdings remain present (not zeroed!)
      const aShareGroup = day18.groups.find((g) => g.groupTitle.includes("A 股"));
      expect(aShareGroup).toBeDefined();
      expect(Number(aShareGroup?.totalDisplayDecimal)).toBeGreaterThan(0);

      // On 2026-06-16 (before A-share failure), holdings are complete with zero gaps
      const day16 = service.getPortfolioOverview({ date: "2026-06-16", displayCurrency: "USD" });
      expect(day16.summary.incomplete).toBe(false);
      expect(day16.gaps).toHaveLength(0);
    } finally {
      cleanup();
    }
  });

  it("persists settings, recommends snapshot times by held markets, and deduplicates concurrent manual syncs", async () => {
    let calls = 0;
    let releaseSync!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });

    const { service, cleanup } = await createTestService({
      syncExecutor: async () => {
        calls += 1;
        await gate;
        return {
          runId: 99,
          status: "ok",
          summary: "手动同步已完成",
          startedAt: "2026-06-18T22:00:00.000Z",
          finishedAt: "2026-06-18T22:00:02.000Z",
        };
      },
    });

    try {
      // Market-based snapshot time recommendations (deterministic Asia/Shanghai timezone)
      expect(recommendSnapshotSchedule(["CN"], "Asia/Shanghai").time).toBe("16:30");
      expect(recommendSnapshotSchedule(["HK"], "Asia/Shanghai").time).toBe("16:30");
      expect(recommendSnapshotSchedule(["US"], "Asia/Shanghai").time).toBe("06:30");
      expect(recommendSnapshotSchedule(["US", "HK", "CN", "CRYPTO"], "Asia/Shanghai").time).toBe("07:00");

      // Settings persistence
      const initialSettings = service.getSettings();
      expect(initialSettings.displayCurrency).toBe("USD");
      expect(initialSettings.backupNotice).toContain("时间机器");

      const updated = service.updateSettings({ displayCurrency: "CNY", dailySnapshotTime: "06:15" });
      expect(updated.displayCurrency).toBe("CNY");
      expect(updated.dailySnapshotTime).toBe("06:15");
      expect(service.getSettings().displayCurrency).toBe("CNY");
      expect(service.getSettings().dailySnapshotTime).toBe("06:15");

      // Default overview should now adopt persisted CNY displayCurrency
      const afterSettings = service.getPortfolioOverview({});
      expect(afterSettings.displayCurrency).toBe("CNY");

      // Invalid settings rejected cleanly
      expect(() => service.updateSettings({ displayCurrency: "GBP" })).toThrow();
      expect(() => service.updateSettings({ dailySnapshotTime: "25:99" })).toThrow();

      // Concurrent manual sync deduplication
      const p1 = service.triggerSync();
      const p2 = service.triggerSync();
      releaseSync();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(calls).toBe(1);
      expect(r1.reused).toBe(false);
      expect(r2.reused).toBe(true);
      expect(r2.runId).toBe(r1.runId);
    } finally {
      cleanup();
    }

    // Default mock sync executor writes a real manual run into sync.history
    const real = await createTestService();
    try {
      const before = real.service.getSyncHistory();
      const triggered = await real.service.triggerSync();
      expect(triggered.reused).toBe(false);
      expect(triggered.status).toBe("ok");
      const after = real.service.getSyncHistory();
      expect(after.runs.length).toBe(before.runs.length + 1);
      expect(after.runs[0]?.triggerLabel).toBe("手动立即同步");
      expect(after.runs[0]?.sources.length).toBe(4);
    } finally {
      real.cleanup();
    }
  });

  it("contains zero forbidden technical jargon across all view outputs and desktop static UI copy", async () => {
    const { service, cleanup } = await createTestService();
    try {
      // Skip purely internal enum/code keys that are never rendered as user-visible copy
      const internalCodeKeys = new Set([
        "id",
        "rowId",
        "groupKey",
        "groupBy",
        "reasonCode",
        "severity",
        "status",
        "direction",
        "code",
        "symbol",
        "displayCurrency",
      ]);

      const payloads: unknown[] = [
        service.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "USD", groupBy: "instrument" }),
        service.getPortfolioOverview({ date: "2026-06-18", displayCurrency: "CNY", groupBy: "account" }),
        service.getPortfolioOverview({ date: "2026-06-17", displayCurrency: "HKD", groupBy: "market" }),
        service.getPortfolioOverview({ date: "2026-06-16", displayCurrency: "EUR", groupBy: "assetClass" }),
        service.getSyncHistory(),
        await service.triggerSync(),
        service.getSettings(),
      ];

      for (const payload of payloads) {
        const strings = collectStrings(payload, internalCodeKeys);
        for (const str of strings) {
          const hits = findForbiddenTechnicalTerms(str);
          expect(hits, `Forbidden technical term in view output: "${str}"`).toEqual([]);
        }
      }

      // Scan desktop static index.html visible text (strip comments and tags)
      const htmlPath = join(import.meta.dirname, "..", "..", "..", "apps", "desktop", "static", "index.html");
      const htmlRaw = readFileSync(htmlPath, "utf8");
      const htmlVisibleText = htmlRaw
        .replace(/<!--[\s\S]*?-->/g, " ")
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ");
      expect(findForbiddenTechnicalTerms(htmlVisibleText)).toEqual([]);

      // Scan user-visible Chinese/display string literals in renderer.js
      const jsPath = join(import.meta.dirname, "..", "..", "..", "apps", "desktop", "static", "renderer.js");
      const jsRaw = readFileSync(jsPath, "utf8");
      const stringLiterals = jsRaw.match(/"[^"\\]*"|'[^'\\]*'|`[^`]*`/g) ?? [];
      const userCopyLiterals = stringLiterals.filter((lit) => /[\u4e00-\u9fff]/.test(lit));
      expect(userCopyLiterals.length).toBeGreaterThan(10);
      for (const lit of userCopyLiterals) {
        expect(findForbiddenTechnicalTerms(lit), `Forbidden technical term in renderer.js copy: ${lit}`).toEqual([]);
      }
    } finally {
      cleanup();
    }
  });
});
