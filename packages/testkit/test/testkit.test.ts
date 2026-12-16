import { describe, expect, it } from "vitest";
import { createMockConnector, evaluateChecks, formatCheckTable, SAMPLE_FIXTURES } from "../src/index.js";

describe("testkit fixtures and mock connector", () => {
  it("provides sanitized sample fixtures and a read-only mock connector", async () => {
    expect(SAMPLE_FIXTURES.length).toBeGreaterThanOrEqual(2);
    const fixture = SAMPLE_FIXTURES[0];
    if (!fixture) throw new Error("expected at least one sample fixture");

    const connector = createMockConnector(fixture);
    expect(connector.readOnly).toBe(true);
    expect(Object.keys(connector).sort()).toEqual(["fetchSnapshot", "id", "readOnly", "source"]);

    const snapshot = await connector.fetchSnapshot("2026-01-16T21:00:00Z");
    expect(snapshot.asOf).toBe("2026-01-16T21:00:00Z");
    expect(snapshot.baseCurrency).toBe("USD");
    expect(snapshot.positions).toEqual(fixture.positions);
    expect(snapshot.positions).not.toBe(fixture.positions);
  });
});

describe("check reporter evaluation and formatting", () => {
  it("reports PASS for passing checks, STUB for stubbed V1/V2, and FAIL when any test fails", () => {
    const clean = evaluateChecks(
      [
        {
          relativeModuleId: "packages/kernel/test/decimal.test.ts",
          ok: true,
          tests: [{ fullName: "parseDecimal", state: "passed" }],
        },
        {
          relativeModuleId: "packages/host/test/db.test.ts",
          ok: true,
          tests: [{ fullName: "WAL", state: "passed" }],
        },
        {
          relativeModuleId: "packages/testkit/test/testkit.test.ts",
          ok: true,
          tests: [{ fullName: "fixtures", state: "passed" }],
        },
        {
          relativeModuleId: "packages/testkit/test/v1-v2.stub.test.ts",
          ok: true,
          tests: [
            { fullName: "P0 verification stubs > [V1] append-only", state: "skipped" },
            { fullName: "P0 verification stubs > [V2] daily diff", state: "skipped" },
          ],
        },
      ],
      0,
    );

    expect(clean.hasFailure).toBe(false);
    expect(clean.rows.map((row) => [row.id, row.status, row.location])).toEqual([
      ["P0-KERNEL", "PASS", "CI"],
      ["P0-DB", "PASS", "CI"],
      ["P0-TESTKIT", "PASS", "CI"],
      ["V1", "STUB", "CI"],
      ["V2", "STUB", "CI"],
    ]);

    const table = formatCheckTable(clean.rows);
    expect(table).toContain("检查编号");
    expect(table).toContain("P0-DB");
    expect(table).toContain("V1");
    expect(table).toContain("STUB");
    expect(table).toContain("汇总：PASS 3 | FAIL 0 | STUB 2");

    const broken = evaluateChecks(
      [
        {
          relativeModuleId: "packages/host/test/db.test.ts",
          ok: false,
          tests: [{ fullName: "WAL", state: "failed" }],
        },
      ],
      0,
    );
    expect(broken.hasFailure).toBe(true);
    expect(broken.rows.find((row) => row.id === "P0-DB")?.status).toBe("FAIL");
  });
});
