# Arena task: chaosland v1 domain model

Every candidate gets this same task.

## Produce

One Markdown file, `domain-model.md`, in your own output folder. It designs chaosland v1's domain model and module boundaries. Include:

1. The core entities and their fields, as type sketches. Use TypeScript-style notation as a neutral sketch language. The implementation language is not chosen yet, so do not assume a framework.
2. Invariants each entity must keep, and how the types make illegal states hard or impossible to represent.
3. The storage layout: tables or files, keys, indexes, append-only vs mutable. Local SQLite is the default assumption. Say so if you would pick something else, and why.
4. The access paths for every v1 user story (C2 to C10 in the spec). Trace each story through your entities: what is read, what is written, and by which module.
5. The module boundaries. Say which module owns which state, what each module exposes, and who calls whom. Include the AI layer's read-only tool surface (an MCP server) and the background menu-bar process that runs scheduled jobs while the main window is closed.
6. The extension model. Experts (v1: one Lynch expert), scheduled tasks, and, later in v3, user-built features should share one mechanism. Design it so v3 fits without building it now.
7. Two alternative shapes you considered for the riskiest part of the design, and why you rejected them.
8. Open questions.

Keep it under about 2,500 words, plus the type sketches.

## Inputs (read all)

- Product spec, the source of truth: ~/chaosland/docs/product/03-spec-v1.md
- Terms and prior art: ~/chaosland/docs/product/01-reframe.md
- Plan and phase context: ~/chaosland/docs/product/02-bootstrap-plan.md
- Optional lessons from an older, unrelated project. Do not copy it. It shows one way to do point-in-time series storage:
  - /tmp/claude-1002/-home-dachao-chaosland/1fad3c1c-2a93-4647-98ae-ab5f24fc7a88/scratchpad/repos/houseview/dataengine/sql/schema_series.sql
  - /tmp/claude-1002/-home-dachao-chaosland/1fad3c1c-2a93-4647-98ae-ab5f24fc7a88/scratchpad/repos/houseview/dataengine/sql/as_of.sql

## Facts from real screenshots

Account values are not shown here; only how the data looks.

- **Hong Kong broker app.**
  - Positions show Chinese names only, with no ticker.
  - The current-price column shows "-".
  - The sum of row market values differs from the displayed total by about 0.02%.
  - Weights do not sum to 100%.
  - No broker name or account number is visible.
- **平安证券 A-share app.**
  - Positions show Chinese names only.
  - The account number is masked as **0000.
  - Each row has qty, available qty, cost, price, market value and P&L.
  - The rows sum exactly to the total.
- **The user's real portfolio** spans US stocks, HK stocks, A-shares, crypto, funds and cash. It is spread across several brokers and exchanges. The same ticker can sit in two accounts.

## Constraints

- **Pure client.** All data stays on the user's machine, and secrets live in the macOS Keychain, never in the database.
- **No trading.** There is no trading capability anywhere.
- **Currency.** The ledger's base currency is USD, and the display currency is a user setting.
- **Daily snapshot.** It runs at 07:00 local time (configurable later). Missed runs catch up on wake, marked as catch-up.
- **Performance budget.**
  - Cold start under 2 s.
  - Switching the holdings page to another date, with 1 year of snapshots, under 100 ms.
