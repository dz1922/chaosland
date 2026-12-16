import type { SampleSnapshotFixture } from "./fixtures.js";

/**
 * Read-only mock connector interface reserved for offline ledger and sync verification.
 * Intentionally exposes no order placement, transfer, or write methods.
 */
export type MockConnector = {
  readonly id: string;
  readonly source: SampleSnapshotFixture["source"];
  readonly readOnly: true;
  fetchSnapshot(asOf?: string): Promise<SampleSnapshotFixture>;
};

export function createMockConnector(fixture: SampleSnapshotFixture): MockConnector {
  return {
    id: fixture.accountId,
    source: fixture.source,
    readOnly: true,
    async fetchSnapshot(asOf?: string): Promise<SampleSnapshotFixture> {
      return {
        ...fixture,
        asOf: asOf ?? fixture.asOf,
        positions: fixture.positions.map((position) => ({ ...position })),
      };
    },
  };
}
