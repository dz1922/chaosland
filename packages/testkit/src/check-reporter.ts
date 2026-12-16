import type { Reporter, SerializedError, TestModule } from "vitest/node";
import { type CheckDefinition, type CheckRow, formatCheckTable, REGISTERED_CHECKS } from "./checks.js";

export type CollectedTestSummary = {
  readonly relativeModuleId: string;
  readonly ok: boolean;
  readonly tests: readonly {
    readonly fullName: string;
    readonly state: "passed" | "failed" | "skipped" | "pending";
  }[];
};

export function evaluateChecks(
  modules: readonly CollectedTestSummary[],
  unhandledErrorCount: number,
  definitions: readonly CheckDefinition[] = REGISTERED_CHECKS,
): { readonly rows: readonly CheckRow[]; readonly hasFailure: boolean } {
  const rows: CheckRow[] = [];
  const moduleById = new Map(modules.map((mod) => [mod.relativeModuleId, mod]));

  for (const def of definitions) {
    const missingExpected = def.expectedModules.some((expectedId) => {
      const mod = moduleById.get(expectedId);
      return !mod || mod.tests.length === 0;
    });
    const matchedModules = modules.filter((mod) => def.matchModule(mod.relativeModuleId));
    const matchedTests = matchedModules.flatMap((mod) =>
      def.matchTestName ? mod.tests.filter((test) => def.matchTestName?.(test.fullName)) : mod.tests,
    );

    const passed = matchedTests.filter((test) => test.state === "passed").length;
    const failed = matchedTests.filter((test) => test.state === "failed").length;
    const skippedOrPending = matchedTests.filter((test) => test.state === "skipped" || test.state === "pending").length;
    const moduleFailed = matchedModules.some((mod) => !mod.ok);

    if (def.stub) {
      const status = missingExpected || failed > 0 || moduleFailed || matchedTests.length === 0 ? "FAIL" : "STUB";
      rows.push({ id: def.id, description: def.description, status, location: def.location });
      continue;
    }

    const status = missingExpected || failed > 0 || skippedOrPending > 0 || moduleFailed || passed === 0 ? "FAIL" : "PASS";
    rows.push({ id: def.id, description: def.description, status, location: def.location });
  }

  for (const mod of modules) {
    const mapped = definitions.some((def) => def.matchModule(mod.relativeModuleId));
    if (!mapped && (!mod.ok || mod.tests.some((test) => test.state !== "passed"))) {
      rows.push({
        id: "UNMAPPED",
        description: `未登记测试文件异常：${mod.relativeModuleId}`,
        status: "FAIL",
        location: "CI",
      });
    }
  }

  if (unhandledErrorCount > 0) {
    rows.push({
      id: "UNHANDLED",
      description: `测试运行期间出现 ${unhandledErrorCount} 个未捕获异常`,
      status: "FAIL",
      location: "CI",
    });
  }

  return { rows, hasFailure: rows.some((row) => row.status === "FAIL") };
}

function summarizeModules(testModules: readonly TestModule[]): CollectedTestSummary[] {
  return testModules.map((mod) => {
    const tests: { fullName: string; state: "passed" | "failed" | "skipped" | "pending" }[] = [];
    for (const testCase of mod.children.allTests()) {
      const state = testCase.result().state;
      tests.push({ fullName: testCase.fullName, state });
    }
    return {
      relativeModuleId: mod.relativeModuleId.replaceAll("\\", "/"),
      ok: mod.ok(),
      tests,
    };
  });
}

export default class CheckReporter implements Reporter {
  onTestRunEnd(testModules: readonly TestModule[], unhandledErrors: readonly SerializedError[]): void {
    const summary = summarizeModules(testModules);
    const { rows, hasFailure } = evaluateChecks(summary, unhandledErrors.length);
    process.stdout.write(formatCheckTable(rows));
    if (hasFailure) {
      process.exitCode = 1;
    }
  }
}
