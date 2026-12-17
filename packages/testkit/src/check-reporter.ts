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
    const passedNames = new Set(matchedTests.filter((test) => test.state === "passed").map((test) => test.fullName));
    const missingRequiredTest = (def.requiredTests ?? []).some((requiredName) => !passedNames.has(requiredName));

    if (def.stub) {
      const exactStubTests = def.stubTestName
        ? matchedModules.flatMap((mod) => mod.tests.filter((test) => test.fullName === def.stubTestName))
        : [];
      const stubFailed = exactStubTests.filter((test) => test.state === "failed").length;
      const status = missingExpected || stubFailed > 0 || moduleFailed || exactStubTests.length !== 1 ? "FAIL" : "STUB";
      rows.push({ id: def.id, description: def.description, status, location: def.location });
      continue;
    }

    const status =
      missingExpected || missingRequiredTest || failed > 0 || skippedOrPending > 0 || moduleFailed || passed === 0
        ? "FAIL"
        : "PASS";
    rows.push({ id: def.id, description: def.description, status, location: def.location });
  }

  const nonStubDefs = definitions.filter((def) => !def.stub);
  const stubDefs = definitions.filter((def) => def.stub && def.stubTestName);

  for (const mod of modules) {
    const mapped = definitions.some((def) => def.matchModule(mod.relativeModuleId));
    if (!mapped) {
      if (!mod.ok || mod.tests.some((test) => test.state !== "passed")) {
        rows.push({
          id: "UNMAPPED",
          description: `未登记测试文件异常：${mod.relativeModuleId}`,
          status: "FAIL",
          location: "CI",
        });
      }
      continue;
    }

    for (const test of mod.tests) {
      if (test.state === "passed") continue;
      const coveredByNonStub = nonStubDefs.some(
        (def) => def.matchModule(mod.relativeModuleId) && (!def.matchTestName || def.matchTestName(test.fullName)),
      );
      if (coveredByNonStub) continue;

      const matchesRegisteredStub = stubDefs.some(
        (def) => def.matchModule(mod.relativeModuleId) && def.stubTestName === test.fullName,
      );
      if (matchesRegisteredStub) continue;

      rows.push({
        id: "UNREGISTERED-STUB",
        description: `发现未登记的跳过/待办/失败用例：${mod.relativeModuleId} (${test.fullName})`,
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
