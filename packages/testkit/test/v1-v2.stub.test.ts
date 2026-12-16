import { describe, it } from "vitest";

/**
 * P0 verification stubs for V1 and V2 (see docs/product/05-verification.md).
 * Reported as STUB by CheckReporter until the P1 ledger core implements the real invariants.
 */
describe("P0 verification stubs", () => {
  it.todo(
    "[V1] append-only tables reject UPDATE, DELETE, INSERT OR REPLACE, late rows, failed captures, and cross-account fixes",
  );
  it.todo("[V2] daily change components sum exactly to total change across 1000 randomized Decimal cases");
});
