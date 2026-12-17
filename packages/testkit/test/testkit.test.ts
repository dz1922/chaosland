import { describe, expect, it, vi } from "vitest";
import type { TestModule } from "vitest/node";
import { parseInstant } from "../../kernel/src/instant.js";
import {
  CheckReporter,
  type CollectedTestSummary,
  createMockConnector,
  evaluateChecks,
  formatCheckTable,
  SAMPLE_FIXTURES,
  V2_STUB_TEST_NAME,
} from "../src/index.js";

function createAllPassingModules(): CollectedTestSummary[] {
  return [
    {
      relativeModuleId: "packages/kernel/test/currency.test.ts",
      ok: true,
      tests: [{ fullName: "parseCurrency", state: "passed" }],
    },
    {
      relativeModuleId: "packages/kernel/test/decimal.test.ts",
      ok: true,
      tests: [{ fullName: "parseDecimal", state: "passed" }],
    },
    {
      relativeModuleId: "packages/kernel/test/decimal-math.test.ts",
      ok: true,
      tests: [{ fullName: "decimalMath", state: "passed" }],
    },
    {
      relativeModuleId: "packages/kernel/test/domain.test.ts",
      ok: true,
      tests: [{ fullName: "domainPrimitives", state: "passed" }],
    },
    {
      relativeModuleId: "packages/kernel/test/instant.test.ts",
      ok: true,
      tests: [{ fullName: "parseInstant", state: "passed" }],
    },
    {
      relativeModuleId: "packages/host/test/db.test.ts",
      ok: true,
      tests: [{ fullName: "WAL", state: "passed" }],
    },
    {
      relativeModuleId: "packages/host/test/server.test.ts",
      ok: true,
      tests: [{ fullName: "host protocol", state: "passed" }],
    },
    {
      relativeModuleId: "packages/mcp/test/server.test.ts",
      ok: true,
      tests: [{ fullName: "mcp auth", state: "passed" }],
    },
    {
      relativeModuleId: "packages/testkit/test/testkit.test.ts",
      ok: true,
      tests: [{ fullName: "fixtures", state: "passed" }],
    },
    {
      relativeModuleId: "packages/ledger/test/migrate-and-repo.test.ts",
      ok: true,
      tests: [{ fullName: "migrateAndRepo", state: "passed" }],
    },
    {
      relativeModuleId: "packages/ledger/test/v1-append-only.test.ts",
      ok: true,
      tests: [{ fullName: "v1AppendOnly", state: "passed" }],
    },
    {
      relativeModuleId: "packages/ledger/test/calendar.test.ts",
      ok: true,
      tests: [{ fullName: "calendar", state: "passed" }],
    },
    {
      relativeModuleId: "packages/ledger/test/v3-gaps-and-staleness.test.ts",
      ok: true,
      tests: [{ fullName: "v3GapsAndStaleness", state: "passed" }],
    },
    {
      relativeModuleId: "packages/ledger/test/v4-bitemporal-reproducibility.test.ts",
      ok: true,
      tests: [{ fullName: "v4Bitemporal", state: "passed" }],
    },
    {
      relativeModuleId: "packages/testkit/test/v1-v2.stub.test.ts",
      ok: true,
      tests: [{ fullName: V2_STUB_TEST_NAME, state: "skipped" }],
    },
  ];
}

describe("testkit fixtures and mock connector", () => {
  it("provides sanitized sample fixtures with valid Instant timestamps and a read-only mock connector", async () => {
    expect(SAMPLE_FIXTURES.length).toBeGreaterThanOrEqual(2);
    for (const sample of SAMPLE_FIXTURES) {
      const parsed = parseInstant(sample.asOf);
      expect(parsed.ok).toBe(true);
    }

    const fixture = SAMPLE_FIXTURES[0];
    if (!fixture) throw new Error("expected at least one sample fixture");

    const connector = createMockConnector(fixture);
    expect(connector.readOnly).toBe(true);
    expect(Object.keys(connector).sort()).toEqual(["fetchSnapshot", "id", "readOnly", "source"]);

    const snapshot = await connector.fetchSnapshot("2026-01-16T21:00:00.000Z");
    expect(parseInstant(snapshot.asOf).ok).toBe(true);
    expect(snapshot.asOf).toBe("2026-01-16T21:00:00.000Z");
    expect(snapshot.baseCurrency).toBe("USD");
    expect(snapshot.positions).toEqual(fixture.positions);
    expect(snapshot.positions).not.toBe(fixture.positions);
  });
});

describe("check reporter evaluation and formatting", () => {
  it("reports PASS only when every expected module ran and passed, including V1, and STUB for V2", () => {
    const clean = evaluateChecks(createAllPassingModules(), 0);

    expect(clean.hasFailure).toBe(false);
    expect(clean.rows.map((row) => [row.id, row.status, row.location])).toEqual([
      ["P0-KERNEL", "PASS", "CI"],
      ["P0-DB", "PASS", "CI"],
      ["P0-HOST", "PASS", "CI"],
      ["P0-MCP", "PASS", "CI"],
      ["P0-TESTKIT", "PASS", "CI"],
      ["P1-MIGRATE", "PASS", "CI"],
      ["V1", "PASS", "CI"],
      ["V2", "STUB", "CI"],
      ["V3", "PASS", "CI"],
      ["V4", "PASS", "CI"],
    ]);

    const table = formatCheckTable(clean.rows);
    expect(table).toContain("检查编号");
    expect(table).toContain("P0-DB");
    expect(table).toContain("V1");
    expect(table).toContain("V3");
    expect(table).toContain("V4");
    expect(table).toContain("STUB");
    expect(table).toContain("汇总：PASS 9 | FAIL 0 | STUB 1");
  });

  it("fails when an expected test module is missing or a non-stub check contains skipped/pending/failed tests", () => {
    const missingKernelFile = evaluateChecks(
      createAllPassingModules().filter((mod) => mod.relativeModuleId !== "packages/kernel/test/instant.test.ts"),
      0,
    );
    expect(missingKernelFile.hasFailure).toBe(true);
    expect(missingKernelFile.rows.find((row) => row.id === "P0-KERNEL")?.status).toBe("FAIL");

    const withSkippedTest = evaluateChecks(
      createAllPassingModules().map((mod) =>
        mod.relativeModuleId === "packages/host/test/db.test.ts"
          ? {
              ...mod,
              tests: [
                { fullName: "WAL", state: "passed" as const },
                { fullName: "skipped-case", state: "skipped" as const },
              ],
            }
          : mod,
      ),
      0,
    );
    expect(withSkippedTest.hasFailure).toBe(true);
    expect(withSkippedTest.rows.find((row) => row.id === "P0-DB")?.status).toBe("FAIL");

    const withTodoTest = evaluateChecks(
      createAllPassingModules().map((mod) =>
        mod.relativeModuleId === "packages/mcp/test/server.test.ts"
          ? {
              ...mod,
              tests: [
                { fullName: "mcp auth", state: "passed" as const },
                { fullName: "todo-case", state: "pending" as const },
              ],
            }
          : mod,
      ),
      0,
    );
    expect(withTodoTest.hasFailure).toBe(true);
    expect(withTodoTest.rows.find((row) => row.id === "P0-MCP")?.status).toBe("FAIL");

    const withUnhandledError = evaluateChecks(createAllPassingModules(), 1);
    expect(withUnhandledError.hasFailure).toBe(true);
    expect(withUnhandledError.rows.find((row) => row.id === "UNHANDLED")?.status).toBe("FAIL");
  });

  it("sets a non-zero process.exitCode in CheckReporter when any expected check fails", () => {
    const reporter = new CheckReporter();
    const previousExitCode = process.exitCode;
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      process.exitCode = undefined;
      const incompleteModule = {
        relativeModuleId: "packages/host/test/db.test.ts",
        ok: () => true,
        children: {
          allTests: () => [{ fullName: "WAL", result: () => ({ state: "passed" as const }) }],
        },
      } as unknown as TestModule;

      reporter.onTestRunEnd([incompleteModule], []);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode;
      writeSpy.mockRestore();
    }
  });

  it("fails and sets non-zero exitCode when an unregistered skipped or todo test appears inside the stub file", () => {
    const withUnregisteredStubSkip = createAllPassingModules().map((mod) =>
      mod.relativeModuleId === "packages/testkit/test/v1-v2.stub.test.ts"
        ? {
            ...mod,
            tests: [
              ...mod.tests,
              { fullName: "P0 verification stubs > [V1] unregistered extra skip", state: "skipped" as const },
            ],
          }
        : mod,
    );
    const evaluated = evaluateChecks(withUnregisteredStubSkip, 0);
    expect(evaluated.hasFailure).toBe(true);
    expect(evaluated.rows.some((row) => row.id === "UNREGISTERED-STUB" && row.status === "FAIL")).toBe(true);

    const withUnregisteredPending = createAllPassingModules().map((mod) =>
      mod.relativeModuleId === "packages/testkit/test/v1-v2.stub.test.ts"
        ? {
            ...mod,
            tests: [...mod.tests, { fullName: "P0 verification stubs > unregistered todo", state: "pending" as const }],
          }
        : mod,
    );
    expect(evaluateChecks(withUnregisteredPending, 0).hasFailure).toBe(true);

    const reporter = new CheckReporter();
    const previousExitCode = process.exitCode;
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      process.exitCode = undefined;
      const fakeModules = withUnregisteredStubSkip.map(
        (mod) =>
          ({
            relativeModuleId: mod.relativeModuleId,
            ok: () => mod.ok,
            children: {
              allTests: () =>
                mod.tests.map((test) => ({
                  fullName: test.fullName,
                  result: () => ({ state: test.state }),
                })),
            },
          }) as unknown as TestModule,
      );
      reporter.onTestRunEnd(fakeModules, []);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode;
      writeSpy.mockRestore();
    }
  });
});
