import { describe, expect, it, vi } from "vitest";
import type { TestModule } from "vitest/node";
import { parseInstant } from "../../kernel/src/instant.js";
import {
  type CheckDefinition,
  CheckReporter,
  type CollectedTestSummary,
  createMockConnector,
  evaluateChecks,
  formatCheckTable,
  REGISTERED_CHECKS,
  SAMPLE_FIXTURES,
} from "../src/index.js";

const V2_REQUIRED_PROPERTY_TEST =
  "[V2] daily change decomposition, §8-D/E/F & 1,000-round Decimal Inexact property tests > conserves USD, display-fx (§8-E), and largest-remainder display rounding (§8-F) with zero error across 1,000 randomized rounds";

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
      relativeModuleId: "packages/ledger/test/v2-daily-change.test.ts",
      ok: true,
      tests: [{ fullName: V2_REQUIRED_PROPERTY_TEST, state: "passed" }],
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
  it("reports PASS for all 10 checks including V1, V2, V3, and V4 with zero stubs", () => {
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
      ["V2", "PASS", "CI"],
      ["V3", "PASS", "CI"],
      ["V4", "PASS", "CI"],
    ]);

    const table = formatCheckTable(clean.rows);
    expect(table).toContain("检查编号");
    expect(table).toContain("P0-DB");
    expect(table).toContain("V1");
    expect(table).toContain("V2");
    expect(table).toContain("V3");
    expect(table).toContain("V4");
    expect(table).toContain("汇总：PASS 10 | FAIL 0 | STUB 0");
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

    const v2MissingRequiredCoreTest = evaluateChecks(
      createAllPassingModules().map((mod) =>
        mod.relativeModuleId === "packages/ledger/test/v2-daily-change.test.ts"
          ? {
              ...mod,
              tests: [{ fullName: "unrelated passing V2 test", state: "passed" as const }],
            }
          : mod,
      ),
      0,
    );
    expect(v2MissingRequiredCoreTest.hasFailure).toBe(true);
    expect(v2MissingRequiredCoreTest.rows.find((row) => row.id === "V2")?.status).toBe("FAIL");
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

  it("fails and sets non-zero exitCode when an unregistered skipped or todo test appears inside a stub file", () => {
    const sampleStubName = "Sample stubs > [VX] registered stub";
    const defsWithStub: readonly CheckDefinition[] = [
      ...REGISTERED_CHECKS,
      {
        id: "VX",
        description: "synthetic stub check",
        location: "CI",
        stub: true,
        stubTestName: sampleStubName,
        expectedModules: ["packages/testkit/test/sample.stub.test.ts"],
        matchModule: (id) => id === "packages/testkit/test/sample.stub.test.ts",
        matchTestName: (name) => name === sampleStubName,
      },
    ];

    const withValidStub: CollectedTestSummary[] = [
      ...createAllPassingModules(),
      {
        relativeModuleId: "packages/testkit/test/sample.stub.test.ts",
        ok: true,
        tests: [{ fullName: sampleStubName, state: "skipped" }],
      },
    ];
    const validStubResult = evaluateChecks(withValidStub, 0, defsWithStub);
    expect(validStubResult.hasFailure).toBe(false);
    expect(validStubResult.rows.find((row) => row.id === "VX")?.status).toBe("STUB");

    const withUnregisteredStubSkip = withValidStub.map((mod) =>
      mod.relativeModuleId === "packages/testkit/test/sample.stub.test.ts"
        ? {
            ...mod,
            tests: [...mod.tests, { fullName: "Sample stubs > unregistered extra skip", state: "skipped" as const }],
          }
        : mod,
    );
    const evaluated = evaluateChecks(withUnregisteredStubSkip, 0, defsWithStub);
    expect(evaluated.hasFailure).toBe(true);
    expect(evaluated.rows.some((row) => row.id === "UNREGISTERED-STUB" && row.status === "FAIL")).toBe(true);

    const withUnregisteredPending = withValidStub.map((mod) =>
      mod.relativeModuleId === "packages/testkit/test/sample.stub.test.ts"
        ? {
            ...mod,
            tests: [...mod.tests, { fullName: "Sample stubs > unregistered todo", state: "pending" as const }],
          }
        : mod,
    );
    expect(evaluateChecks(withUnregisteredPending, 0, defsWithStub).hasFailure).toBe(true);

    // Also verify CheckReporter sets exitCode = 1 when an unmapped failing/skipped test file appears
    const reporter = new CheckReporter();
    const previousExitCode = process.exitCode;
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      process.exitCode = undefined;
      const fakeModules = [
        ...createAllPassingModules(),
        {
          relativeModuleId: "packages/testkit/test/unmapped-extra.test.ts",
          ok: true,
          tests: [{ fullName: "unmapped skip", state: "skipped" as const }],
        },
      ].map(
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
