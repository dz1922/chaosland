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

const P0_MCP_REQUIRED_TESTS = [
  "MCP HTTP session authorization, revocation, and TTL expiry > re-verifies session instance identity across async tool completion and rejects replaced or revoked sessions",
  "MCP HTTP session authorization, revocation, and TTL expiry > [Important 1 / Important 5] re-verifies session instance in async catch path without leaking exception text and audits unknown/unauthorized tool calls",
] as const;

const V2_REQUIRED_PROPERTY_TEST =
  "[V2] daily change decomposition, §8-D/E/F & 1,000-round Decimal Inexact property tests > conserves USD, display-fx (§8-E), and largest-remainder display rounding (§8-F) with zero error across 1,000 randomized rounds";

const V5_REQUIRED_TESTS = [
  "[V5] 5-source replay reconciliation, partial buckets, sourceAsOf & price router failover > syncs all 5 replay sources into SQLite ledger and reconciles every position quantity and native value with zero error",
  "[V5] 5-source replay reconciliation, partial buckets, sourceAsOf & price router failover > handles partial bucket failure (OKX earn), stale SnapTrade sourceAsOf (§8-L), and PriceSourceRouter failover (C3)",
] as const;

const V6_REQUIRED_TESTS = [
  "[V6] screenshot import: B2 transcription, deterministic checks, §8-P multi-page drafts & guarded patches > synthetic degradation eval (clear, blur, compress, crop, 40%/28% small fonts, unreadable) has zero silent misreads and flags every illegible cell as pending",
  "[V6] screenshot import: B2 transcription, deterministic checks, §8-P multi-page drafts & guarded patches > real PNG degradation eval: PNG bytes → BlobStore → B2 image transcription → parse/validate/merge keeps silent misreads at 0, flags every blurred/small cell pending, catches the cropped row and asks to re-upload an unreadable image",
  "[V6] screenshot import: B2 transcription, deterministic checks, §8-P multi-page drafts & guarded patches > mutation test: deterministic checks catch single-figure tampering across every row and field",
  "[V6] screenshot import: B2 transcription, deterministic checks, §8-P multi-page drafts & guarded patches > §8-P multi-page draft merges cross-page duplicates, checks totals from any page and commits one import capture",
  "[V6] screenshot import: B2 transcription, deterministic checks, §8-P multi-page drafts & guarded patches > guarded chat patches reject row-order drift and ambiguous targets, reset rows to pending, re-run checks and interoperate with packages/ai MCP draft tools",
  "[V6] screenshot import: B2 transcription, deterministic checks, §8-P multi-page drafts & guarded patches > re-upload for the same account creates a new capture, keeps the old snapshot immutable and persists waivers in capture_waiver",
] as const;

const V6_REVIEW_REQUIRED_TESTS = [
  "[V6] adversarial review regressions (P5-a) > #1 digits split by spaces never merge, currency markers are extracted, a stated row currency never falls back to the header, and conflicts block the row",
  "[V6] adversarial review regressions (P5-a) > #2 cross-page duplicates need the same currency, and removing a page rebuilds every row from the remaining pages' own rows",
  "[V6] adversarial review regressions (P5-a) > #3 JSON patches are anchored to the stable lineNo: a stale patch on a same-name same-qty row never lands on its twin",
  "[V6] adversarial review regressions (P5-a) > #4 every read hands out an independent, deeply frozen snapshot that cannot touch the workspace",
  "[V6] adversarial review regressions (P5-a) > #5 an unreadable 'other' column blocks its row, and the weight sum states which basis it uses and never calls 120% ≈ 100%",
  "[V6] adversarial review regressions (P5-a) > #6 ledger price checks match the full instrument identity as known at knownAt and never compare an unknown row currency",
  "[V6] adversarial review regressions (P5-a) > #7 commit checks the account and draft_id inside the write lock, fixes its metadata before COMMIT, reports rollback failures and recovers a committed draft by draft_id",
] as const;

const V6_BLOB_REQUIRED_TESTS = [
  "[V6] screenshot blob store hardening (review #8) > keeps writing through short writes until every byte is stored, then reads it back verified",
  "[V6] screenshot blob store hardening (review #8) > removes the temp file and stores nothing when a write or the fsync fails",
  "[V6] screenshot blob store hardening (review #8) > validates the directory chain: no linked root or blobs/, private permissions, fixed name",
  "[V6] screenshot blob store hardening (review #8) > never follows a link planted at the blob's name and rejects damaged or non-regular files",
] as const;

const V7_REQUIRED_TESTS = [
  "[V7] AI lockdown, ACP adapter guard, env allowlist & Decision 7 redlines > enforces builtInTools=[] before launch and immediately SIGKILLs a live child process advertising forbidden tools",
  "[V7] AI lockdown, ACP adapter guard, env allowlist & Decision 7 redlines > denies all unauthorized command, file read/write, and web fetch requests via runtime fallback gate",
  "[V7] AI lockdown, ACP adapter guard, env allowlist & Decision 7 redlines > strips all secrets and non-allowlisted keys in a real child process environment",
  "[V7] AI lockdown, ACP adapter guard, env allowlist & Decision 7 redlines > pins exact adapter versions, enforces Decision 7 & §8-R redlines, detects C1 providers, and enforces MCP session auth",
  "[V7] AI lockdown, ACP adapter guard, env allowlist & Decision 7 redlines > enforces strict own-property env sanitization, PATH fallback, read-only tool intersection, and C1 probe_error classification",
  "[V7] AI lockdown, ACP adapter guard, env allowlist & Decision 7 redlines > runs LockedAcpSession over real JSON-RPC stdin/stdout: verifies full normal ACP chain (initialize -> session/new -> session/prompt -> session/update), env isolation, and flushed ACP deny before SIGKILL",
] as const;

const V8_REQUIRED_TESTS = [
  "[V8] read-only MCP toolset, metrics_get/calc, per-turn knownAt & numeric provenance verifier > exposes all 14 read-only MCP tools over local HTTP with SQLite query_only=ON and produces traceable factIds",
  "[V8] read-only MCP toolset, metrics_get/calc, per-turn knownAt & numeric provenance verifier > advances session.knownAt per user turn (§8-B), locks tool calls within a turn, emits Chinese update notice and footer",
  "[V8] read-only MCP toolset, metrics_get/calc, per-turn knownAt & numeric provenance verifier > achieves 100% true-error detection and 0% false-positive rate across a 24-case V8 numeric provenance suite",
  "[V8] read-only MCP toolset, metrics_get/calc, per-turn knownAt & numeric provenance verifier > [Round 2 Blocker 1 / Important 3 / Important 6] never silently skips standalone (N), scientific overflow, distinguishes % vs ‰, and scores exact normalized tokens",
  "[V8] read-only MCP toolset, metrics_get/calc, per-turn knownAt & numeric provenance verifier > [Round 2 Blocker 2 / Important 5] binds cutoff strictly to active turn (all 14 tools reject addSession-only knownAt), rejects cross-turn future_fact in V8 verifier, and audits unknown tools",
  "[V8] read-only MCP toolset, metrics_get/calc, per-turn knownAt & numeric provenance verifier > [Round 2 Blocker 3 / Important 2 / Important 4] plugs zero-leakage knownAt gaps (default insertInstrument, sentinel history, null pre-history name, report knownAt/ingestedAt), metrics periodType/per-share checks, and calc dimensional algebra",
] as const;

const V9_REQUIRED_TESTS = [
  "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > implements every Block A/B/C/K formula and all six valuation rulers exactly per lynch-source.md, reproducing MRVL=5.3 and POOL=6.6",
  "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > declares every method constant in the extension manifest and converts them to verifier MethodConstantDeclarations",
  "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > normalizes US/HK/A-share symbols without misclassifying HK or A-shares as US",
  "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > recomputes valuation inputs and composite score from live ledger prices instead of freezing them",
  "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > parses and compares thesis falsifiers into triggered/clear/missing_data/qualitative_review with note line citations",
  "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > evaluates 10 sample companies from a SQLite ledger into six-section advice with cited falsifiers, explicit missing data, and zero provenance violations",
  "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > rejects method-constant laundering, hollow or smuggled sections, foreign or altered thesis quotes, thesis numbers used as evidence, and facts outside the report's own evaluation",
  "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > refuses asOf after knownAt, requires per-share EPS/BVPS/DPS, degrades negative dividends, aligns financial periods, and labels the Fast Grower trailing fallback",
  "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > compares thresholds on exact rationals, rounds once for display, and keeps ambiguous percents and Chinese-numeral quantities out of automatic judgments",
] as const;

const V10_REQUIRED_TESTS = [
  "[V10] scheduler deduplication, 3-day sleep catch-up, crash recovery, manual sync (C12) & snapshot time (§8-J) > runs on-time slot once, handles 3-day sleep wake-up catch-up with missed slot records, recovers after crash, and deduplicates concurrent triggers",
  "[V10] scheduler deduplication, 3-day sleep catch-up, crash recovery, manual sync (C12) & snapshot time (§8-J) > supports manual sync deduplication without occupying scheduled slots, isolates single-source failure, and emits progress & summary notification (C12 / §8-N)",
  "[V10] scheduler deduplication, 3-day sleep catch-up, crash recovery, manual sync (C12) & snapshot time (§8-J) > recommends default snapshot time per held markets & timezone (§8-J), including 07:00 for Asia/Shanghai US+HK+CN and intraday fallback labels",
] as const;

const V11_REQUIRED_TESTS = [
  "[V11] canary secret leak prevention, Keychain boundary & dangerous key permission warnings > leaves zero canary secret remnants across SQLite DB, WAL, SHM, outbound logs, progress events, and error objects",
  "[V11] canary secret leak prevention, Keychain boundary & dangerous key permission warnings > raises DANGEROUS_KEY_PERMISSIONS Chinese security warnings when OKX, Binance, or SnapTrade keys carry trade/withdraw permissions",
  "[V11] canary secret leak prevention, Keychain boundary & dangerous key permission warnings > enforces MacKeychainSecretStore darwin-only guard and feeds secrets over stdin (never argv)",
] as const;

const V12_REQUIRED_TESTS = [
  "[V12] strict read-only connector audit & outbound network domain whitelist > audits all 5 adapters statically and at runtime to confirm zero trading/write methods",
  "[V12] strict read-only connector audit & outbound network domain whitelist > blocks unconfigured domains, unconfigured loopback/localhost ports, and non-GET methods while keeping sanitized outbound audit logs",
] as const;

const V13_REQUIRED_TESTS = [
  "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > exposes only read-only tools; note_propose writes nothing, rejection changes nothing, confirmation appends exactly one revision, and stale baseRevision is refused",
  "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > survives repeated real SIGKILLs mid-save: integrity_check ok, zero lost revisions, startup check recovers, and later saves succeed",
  "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > records outside edits on startup as external_edit, restores any revision by number or knownAt, and diffs any two revisions line by line",
  "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > searches Chinese and English with FTS5 trigram, falls back to a line scan for 1–2 character queries, and rebuilds the index after deletion",
  "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > reminds about due review_by dates for holding theses only, in plain language, and keeps exited/archived theses out",
  "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > rejects path traversal, absolute/hidden paths and symlink escapes at every entry point",
  "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > archives as one recoverable move: real SIGKILLs at every archive step converge to exactly one archived file and complete history",
  "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > expires suggestions after their lifetime and never silently overwrites an outside edit made before or during confirmation",
  "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > note_propose only sees what was saved up to the turn's knownAt, and such a suggestion is refused once newer content exists",
  "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > notes_search never writes: read-only folders, a missing, stale, damaged or redirected index and a writer holding the index lock all fall back to a line scan",
  "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > matches note files by their exact name on case-insensitive disks: a case-only outside rename is put back and recorded the same way for reading, the startup check and search",
  "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > records an emptied (0-byte) file as an empty version, never as a deletion, and only a missing file as a removal",
  "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > keeps two saves within the same millisecond at the real time and makes the second one visible immediately",
  "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > parses inline lists with '#' inside quotes, explains format problems in plain language, and refuses to write an unreadable header",
] as const;

const V14_REQUIRED_TESTS = [
  "[V14] online backup, restore, migration rollback & §8-G account purge > backs up online, deletes DB and WAL/SHM, restores atomically, and preserves every table, trigger, index, and query result",
  "[V14] online backup, restore, migration rollback & §8-G account purge > automatically rolls back database file from pre-migration backup on migration failure with 100% table parity",
  "[V14] online backup, restore, migration rollback & §8-G account purge > purges an account completely per §8-G and leaves zero raw-byte canary remnants across DB, WAL, backups, and screenshots",
] as const;

const V15_REQUIRED_TEST =
  "[V15] hot-read performance & reader warmup > meets hot-read p95 < 100ms across 60+ date switches on a 10-account x 64-instrument x 365-day read-only ledger";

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
      tests: P0_MCP_REQUIRED_TESTS.map((fullName) => ({ fullName, state: "passed" as const })),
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
    {
      relativeModuleId: "packages/connectors/test/v5-reconciliation.test.ts",
      ok: true,
      tests: V5_REQUIRED_TESTS.map((fullName) => ({ fullName, state: "passed" as const })),
    },
    {
      relativeModuleId: "packages/screenshot/test/v6-screenshot-import.test.ts",
      ok: true,
      tests: V6_REQUIRED_TESTS.map((fullName) => ({ fullName, state: "passed" as const })),
    },
    {
      relativeModuleId: "packages/screenshot/test/screenshot-units.test.ts",
      ok: true,
      tests: [{ fullName: "screenshotUnits", state: "passed" }],
    },
    {
      relativeModuleId: "packages/screenshot/test/v6-review-regressions.test.ts",
      ok: true,
      tests: V6_REVIEW_REQUIRED_TESTS.map((fullName) => ({ fullName, state: "passed" as const })),
    },
    {
      relativeModuleId: "packages/screenshot/test/blob-store-hardening.test.ts",
      ok: true,
      tests: V6_BLOB_REQUIRED_TESTS.map((fullName) => ({ fullName, state: "passed" as const })),
    },
    {
      relativeModuleId: "packages/ai/test/v7-ai-lockdown.test.ts",
      ok: true,
      tests: V7_REQUIRED_TESTS.map((fullName) => ({ fullName, state: "passed" as const })),
    },
    {
      relativeModuleId: "packages/ai/test/v8-numeric-provenance.test.ts",
      ok: true,
      tests: V8_REQUIRED_TESTS.map((fullName) => ({ fullName, state: "passed" as const })),
    },
    {
      relativeModuleId: "packages/lynch/test/v9-lynch-scoring.test.ts",
      ok: true,
      tests: V9_REQUIRED_TESTS.map((fullName) => ({ fullName, state: "passed" as const })),
    },
    {
      relativeModuleId: "packages/connectors/test/v10-scheduler-sync.test.ts",
      ok: true,
      tests: V10_REQUIRED_TESTS.map((fullName) => ({ fullName, state: "passed" as const })),
    },
    {
      relativeModuleId: "packages/connectors/test/v11-secret-safety.test.ts",
      ok: true,
      tests: V11_REQUIRED_TESTS.map((fullName) => ({ fullName, state: "passed" as const })),
    },
    {
      relativeModuleId: "packages/connectors/test/v12-readonly-network.test.ts",
      ok: true,
      tests: V12_REQUIRED_TESTS.map((fullName) => ({ fullName, state: "passed" as const })),
    },
    {
      relativeModuleId: "packages/cognition/test/v13-cognition-notes.test.ts",
      ok: true,
      tests: V13_REQUIRED_TESTS.map((fullName) => ({ fullName, state: "passed" as const })),
    },
    {
      relativeModuleId: "packages/ledger/test/v14-backup-restore-purge.test.ts",
      ok: true,
      tests: V14_REQUIRED_TESTS.map((fullName) => ({ fullName, state: "passed" as const })),
    },
    {
      relativeModuleId: "packages/ledger/test/v15-hot-read-perf.test.ts",
      ok: true,
      tests: [{ fullName: V15_REQUIRED_TEST, state: "passed" }],
    },
    {
      relativeModuleId: "apps/desktop/test/p3-ui-view.test.ts",
      ok: true,
      tests: [{ fullName: "p3UiView", state: "passed" }],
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
  it("reports PASS for all 22 checks including V1-V15 and P3-UI with zero stubs", () => {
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
      ["V5", "PASS", "CI"],
      ["V6", "PASS", "CI"],
      ["V7", "PASS", "CI"],
      ["V8", "PASS", "CI"],
      ["V9", "PASS", "CI"],
      ["V10", "PASS", "CI"],
      ["V11", "PASS", "CI"],
      ["V12", "PASS", "CI"],
      ["V13", "PASS", "CI"],
      ["V14", "PASS", "CI"],
      ["V15", "PASS", "CI"],
      ["P3-UI", "PASS", "CI"],
    ]);

    const table = formatCheckTable(clean.rows);
    expect(table).toContain("检查编号");
    expect(table).toContain("P0-DB");
    expect(table).toContain("V1");
    expect(table).toContain("V2");
    expect(table).toContain("V3");
    expect(table).toContain("V4");
    expect(table).toContain("V5");
    expect(table).toContain("V6");
    expect(table).toContain("V7");
    expect(table).toContain("V8");
    expect(table).toContain("V9");
    expect(table).toContain("V10");
    expect(table).toContain("V11");
    expect(table).toContain("V12");
    expect(table).toContain("V13");
    expect(table).toContain("V14");
    expect(table).toContain("V15");
    expect(table).toContain("P3-UI");
    expect(table).toContain("汇总：PASS 22 | FAIL 0 | STUB 0");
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
                ...P0_MCP_REQUIRED_TESTS.map((fullName) => ({ fullName, state: "passed" as const })),
                { fullName: "todo-case", state: "pending" as const },
              ],
            }
          : mod,
      ),
      0,
    );
    expect(withTodoTest.hasFailure).toBe(true);
    expect(withTodoTest.rows.find((row) => row.id === "P0-MCP")?.status).toBe("FAIL");

    // Round-3 Important 3: Removing the async revocation regression test MUST cause P0-MCP to FAIL!
    const p0McpMissingAsyncRevocationTest = evaluateChecks(
      createAllPassingModules().map((mod) =>
        mod.relativeModuleId === "packages/mcp/test/server.test.ts"
          ? {
              ...mod,
              tests: [
                {
                  fullName: P0_MCP_REQUIRED_TESTS[0],
                  state: "passed" as const,
                },
              ],
            }
          : mod,
      ),
      0,
    );
    expect(p0McpMissingAsyncRevocationTest.hasFailure).toBe(true);
    expect(p0McpMissingAsyncRevocationTest.rows.find((row) => row.id === "P0-MCP")?.status).toBe("FAIL");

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

    const v6MissingRequiredTest = evaluateChecks(
      createAllPassingModules().map((mod) =>
        mod.relativeModuleId === "packages/screenshot/test/v6-screenshot-import.test.ts"
          ? {
              ...mod,
              tests: V6_REQUIRED_TESTS.slice(1).map((fullName) => ({ fullName, state: "passed" as const })),
            }
          : mod,
      ),
      0,
    );
    expect(v6MissingRequiredTest.hasFailure).toBe(true);
    expect(v6MissingRequiredTest.rows.find((row) => row.id === "V6")?.status).toBe("FAIL");

    const v6MissingUnitsModule = evaluateChecks(
      createAllPassingModules().filter((mod) => mod.relativeModuleId !== "packages/screenshot/test/screenshot-units.test.ts"),
      0,
    );
    expect(v6MissingUnitsModule.rows.find((row) => row.id === "V6")?.status).toBe("FAIL");

    const v6MissingReviewRegressions = evaluateChecks(
      createAllPassingModules().filter(
        (mod) => mod.relativeModuleId !== "packages/screenshot/test/v6-review-regressions.test.ts",
      ),
      0,
    );
    expect(v6MissingReviewRegressions.rows.find((row) => row.id === "V6")?.status).toBe("FAIL");

    const v7MissingRequiredTest = evaluateChecks(
      createAllPassingModules().map((mod) =>
        mod.relativeModuleId === "packages/ai/test/v7-ai-lockdown.test.ts"
          ? {
              ...mod,
              tests: V7_REQUIRED_TESTS.slice(0, 3).map((fullName) => ({ fullName, state: "passed" as const })),
            }
          : mod,
      ),
      0,
    );
    expect(v7MissingRequiredTest.hasFailure).toBe(true);
    expect(v7MissingRequiredTest.rows.find((row) => row.id === "V7")?.status).toBe("FAIL");

    const v8MissingRequiredTest = evaluateChecks(
      createAllPassingModules().map((mod) =>
        mod.relativeModuleId === "packages/ai/test/v8-numeric-provenance.test.ts"
          ? {
              ...mod,
              tests: V8_REQUIRED_TESTS.slice(0, 2).map((fullName) => ({ fullName, state: "passed" as const })),
            }
          : mod,
      ),
      0,
    );
    expect(v8MissingRequiredTest.hasFailure).toBe(true);
    expect(v8MissingRequiredTest.rows.find((row) => row.id === "V8")?.status).toBe("FAIL");

    const v9MissingRequiredTest = evaluateChecks(
      createAllPassingModules().map((mod) =>
        mod.relativeModuleId === "packages/lynch/test/v9-lynch-scoring.test.ts"
          ? {
              ...mod,
              tests: V9_REQUIRED_TESTS.slice(0, 5).map((fullName) => ({ fullName, state: "passed" as const })),
            }
          : mod,
      ),
      0,
    );
    expect(v9MissingRequiredTest.hasFailure).toBe(true);
    expect(v9MissingRequiredTest.rows.find((row) => row.id === "V9")?.status).toBe("FAIL");

    const v9MissingModule = evaluateChecks(
      createAllPassingModules().filter((mod) => mod.relativeModuleId !== "packages/lynch/test/v9-lynch-scoring.test.ts"),
      0,
    );
    expect(v9MissingModule.hasFailure).toBe(true);
    expect(v9MissingModule.rows.find((row) => row.id === "V9")?.status).toBe("FAIL");

    // V13: the SIGKILL drill (or any other required V13 test) can never be silently skipped or dropped
    const v13MissingCrashDrill = evaluateChecks(
      createAllPassingModules().map((mod) =>
        mod.relativeModuleId === "packages/cognition/test/v13-cognition-notes.test.ts"
          ? {
              ...mod,
              tests: V13_REQUIRED_TESTS.filter((name) => !name.includes("SIGKILL")).map((fullName) => ({
                fullName,
                state: "passed" as const,
              })),
            }
          : mod,
      ),
      0,
    );
    expect(v13MissingCrashDrill.hasFailure).toBe(true);
    expect(v13MissingCrashDrill.rows.find((row) => row.id === "V13")?.status).toBe("FAIL");
    const v13SkippedCrashDrill = evaluateChecks(
      createAllPassingModules().map((mod) =>
        mod.relativeModuleId === "packages/cognition/test/v13-cognition-notes.test.ts"
          ? {
              ...mod,
              tests: V13_REQUIRED_TESTS.map((fullName) => ({
                fullName,
                state: fullName.includes("SIGKILL") ? ("skipped" as const) : ("passed" as const),
              })),
            }
          : mod,
      ),
      0,
    );
    expect(v13SkippedCrashDrill.rows.find((row) => row.id === "V13")?.status).toBe("FAIL");

    const v14MissingRequiredPurgeTest = evaluateChecks(
      createAllPassingModules().map((mod) =>
        mod.relativeModuleId === "packages/ledger/test/v14-backup-restore-purge.test.ts"
          ? {
              ...mod,
              tests: V14_REQUIRED_TESTS.slice(0, 2).map((fullName) => ({ fullName, state: "passed" as const })),
            }
          : mod,
      ),
      0,
    );
    expect(v14MissingRequiredPurgeTest.hasFailure).toBe(true);
    expect(v14MissingRequiredPurgeTest.rows.find((row) => row.id === "V14")?.status).toBe("FAIL");

    const v15MissingRequiredBenchTest = evaluateChecks(
      createAllPassingModules().map((mod) =>
        mod.relativeModuleId === "packages/ledger/test/v15-hot-read-perf.test.ts"
          ? {
              ...mod,
              tests: [{ fullName: "unrelated passing V15 test", state: "passed" as const }],
            }
          : mod,
      ),
      0,
    );
    expect(v15MissingRequiredBenchTest.hasFailure).toBe(true);
    expect(v15MissingRequiredBenchTest.rows.find((row) => row.id === "V15")?.status).toBe("FAIL");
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
