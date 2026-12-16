export type SampleMarket = "US" | "HK" | "CN" | "CRYPTO";

export type SamplePosition = {
  readonly symbol: string;
  readonly market: SampleMarket;
  readonly quantity: string;
  readonly price: string;
  readonly currency: string;
};

export type SampleSnapshotFixture = {
  readonly source: "mock-broker" | "mock-exchange";
  readonly accountId: string;
  readonly asOf: string;
  readonly baseCurrency: "USD";
  readonly positions: readonly SamplePosition[];
};

/**
 * Sanitized, synthetic sample portfolio fixtures for P0/P1 verification.
 * Contains no real holdings, account identifiers, or credentials.
 */
export const SAMPLE_FIXTURES: readonly SampleSnapshotFixture[] = [
  {
    source: "mock-broker",
    accountId: "sample-broker-01",
    asOf: "2026-01-15T21:00:00.000Z",
    baseCurrency: "USD",
    positions: [
      { symbol: "SAMPLE_US_A", market: "US", quantity: "10", price: "120.5", currency: "USD" },
      { symbol: "SAMPLE_HK_B", market: "HK", quantity: "200", price: "45.2", currency: "HKD" },
    ],
  },
  {
    source: "mock-exchange",
    accountId: "sample-exchange-01",
    asOf: "2026-01-15T21:00:00.000Z",
    baseCurrency: "USD",
    positions: [{ symbol: "SAMPLE_COIN", market: "CRYPTO", quantity: "0.5", price: "50000", currency: "USD" }],
  },
];
