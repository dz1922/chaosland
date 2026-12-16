# chaosland v1 domain model (candidate 2)

Goal: one domain model that keeps an accurate, immutable, multi-source book, answers "what did I hold on date D" in under 100 ms, and gives the AI layer a read-only view where every number has an address.

The design rests on three layers of fact, each immutable:

1. **Snapshot.** What one source said about one account at one moment. Raw evidence.
2. **Run.** One execution of the valuation job. It decides which snapshot, which price and which FX rate count for every account, and freezes that decision as **marks**.
3. **Report.** What an agent concluded, with citations into marks and snapshots.

The holdings page reads marks only. Every mark points back to a snapshot line and a quote.

## 1. Type sketches

TypeScript notation is a sketch language only.

### Primitives

```ts
type Brand<T, B extends string> = T & { readonly __brand: B }

type ConnectorId = Brand<string, 'ConnectorId'>   // ULID
type AccountId   = Brand<string, 'AccountId'>
type InstrumentId = Brand<string, 'InstrumentId'>
type SnapshotId  = Brand<string, 'SnapshotId'>
type RunId       = Brand<string, 'RunId'>
type QuoteId     = Brand<string, 'QuoteId'>
type DraftId     = Brand<string, 'DraftId'>
type TaskId      = Brand<string, 'TaskId'>
type TaskRunId   = Brand<string, 'TaskRunId'>
type ReportId    = Brand<string, 'ReportId'>
type ExtensionVersionId = Brand<string, 'ExtensionVersionId'>
type BlobHash    = Brand<string, 'BlobHash'>      // sha256 of a file in blobs/
type SecretRef   = Brand<string, 'SecretRef'>     // Keychain account name; never the secret

type Instant   = Brand<string, 'Instant'>   // UTC ISO-8601, ms precision
type LocalDate = Brand<string, 'LocalDate'> // YYYY-MM-DD in the user's time zone
type LocalTime = Brand<string, 'LocalTime'> // HH:MM

type Decimal   = Brand<string, 'Decimal'>   // exact decimal text, parsed once at the boundary
type UsdMicros = Brand<bigint, 'UsdMicros'> // 1 USD = 1_000_000; summable in SQL
type Ccy       = Brand<string, 'Ccy'>       // ISO 4217 fiat only. BTC and USDT are instruments.
type Money     = { amount: Decimal; ccy: Ccy }

// A stable, clickable address for any number the app or an agent shows.
type Ref = Brand<string, 'Ref'>
// chaos://mark/<runId>/<accountId>/<revision>/<positionKey>
// chaos://snapshot/<snapshotId>/<lineNo>
// chaos://quote/<quoteId>
// chaos://report/<reportId>
```

### Connectors and accounts

```ts
type Capability = 'holdings' | 'quotes' | 'fx'

type ConnectorConfig =
  | { kind: 'snaptrade';  secret: SecretRef }                 // personal API key
  | { kind: 'futu_opend'; host: string; port: number }        // no secret
  | { kind: 'okx';        secret: SecretRef }
  | { kind: 'binance';    secret: SecretRef }
  | { kind: 'twelvedata'; secret: SecretRef }

interface Connector {
  id: ConnectorId
  label: string
  config: ConnectorConfig
  capabilities: Capability[]                      // what the connection test proved
  permissionWarnings: ('trade' | 'withdraw')[]    // shown, never acted on
  createdAt: Instant
  disabledAt: Instant | null
}

// One row per capability: the user's fallback order.
interface SourcePriority { capability: Capability; order: ConnectorId[] }

type Account =
  | { id: AccountId; kind: 'api'; connectorId: ConnectorId; externalId: string;
      label: string; hidden: boolean }
  | { id: AccountId; kind: 'manual'; label: string;
      brokerLabel: string | null;     // HK app shows none; user names it
      maskedNumber: string | null;    // "**0000", stored as shown, never completed
      hidden: boolean }
```

### Security master

```ts
type AssetClass = 'equity' | 'fund' | 'crypto' | 'cash' | 'other'
type Market = 'US' | 'HK' | 'CN_SH' | 'CN_SZ' | 'CRYPTO' | 'FUND' | 'NONE'

interface Instrument {
  id: InstrumentId
  assetClass: AssetClass
  market: Market
  symbol: string | null          // '9896', 'AAPL', 'BTC', 'HKD'; null for user-defined
  name: string
  nameZh: string | null
  quoteCcy: Ccy
  figi: string | null
  origin: 'catalog' | 'user_defined'
}
// Cash is an instrument: { assetClass: 'cash', symbol: 'HKD', quoteCcy: 'HKD' }, price 1.
// FX pairs are instruments too: { assetClass: 'other', symbol: 'HKD/USD', quoteCcy: 'USD' }.

type AliasNamespace =
  | 'futu_code' | 'snaptrade_symbol' | 'okx_ccy' | 'binance_asset' | 'figi'
  | 'display_name'               // Chinese or English name as a broker app shows it

interface Alias {
  namespace: AliasNamespace
  scope: AccountId | 'global'    // display_name aliases are always account-scoped
  value: string
  instrumentId: InstrumentId
  origin: 'deterministic' | 'provider' | 'user_confirmed'
  createdAt: Instant
  revokedAt: Instant | null
}

type Identity =
  | { kind: 'resolved'; instrumentId: InstrumentId }
  | { kind: 'unresolved'; rawCode: string | null; rawName: string }

// How positions are matched across runs and merged across accounts.
type PositionKey =
  | { kind: 'instrument'; instrumentId: InstrumentId }
  | { kind: 'raw'; accountId: AccountId; raw: string }   // never merged across accounts
```

### Snapshots (append-only)

```ts
interface Line<I> {
  lineNo: number
  identity: I
  qty: Decimal
  qtyAvailable: Decimal | null
  cost: Money | null
  price: { value: Money; origin: 'source' | 'derived_mv_over_qty' } | null
  marketValue: Money | null
}

interface SnapshotBase {
  id: SnapshotId
  accountId: AccountId
  observedAt: Instant        // when the source's numbers were true
  recordedAt: Instant        // when chaosland learned them
  reportedTotal: Money | null
  rawBlob: BlobHash | null   // API payload (secret-free) or the screenshot
}

interface ApiSnapshot extends SnapshotBase {
  source: 'api'
  connectorId: ConnectorId
  runId: RunId
  lines: Line<Identity>[]    // may hold unresolved lines
}

interface ManualSnapshot extends SnapshotBase {
  source: 'manual'
  draftId: DraftId
  supersedes: SnapshotId | null   // set only by a correction; same observedAt
  lines: Line<{ kind: 'resolved'; instrumentId: InstrumentId }>[]
}

type Snapshot = ApiSnapshot | ManualSnapshot
```

### Runs, marks, quotes (append-only)

```ts
type RunSpec =
  | { kind: 'daily';    slot: Instant; taskRunId: TaskRunId; quotePolicy: 'fetch' }
  | { kind: 'catch_up'; slot: Instant; taskRunId: TaskRunId; quotePolicy: 'fetch' }
  | { kind: 'refresh';  quotePolicy: 'fetch' }                    // user pressed refresh
  | { kind: 'import';   draftId: DraftId; quotePolicy: 'stored' } // a manual commit

interface Run {
  id: RunId
  spec: RunSpec
  startedAt: Instant
  completedAt: Instant | null
  fx: Record<Ccy, { usdPerUnit: Decimal; quoteId: QuoteId; stale: boolean }>
}

type AccountMark =
  | { state: 'fresh';   snapshotId: SnapshotId }
  | { state: 'carried'; snapshotId: SnapshotId; why: 'manual_account' | 'not_refetched' }
  | { state: 'stale';   lastGood: SnapshotId | null; error: FetchError }

interface MarkRevision {
  runId: RunId
  accountId: AccountId
  revision: number                  // 1 at run time; +1 per restatement
  recordedAt: Instant
  cause: { kind: 'initial' }
       | { kind: 'correction'; snapshotId: SnapshotId }
       | { kind: 'identity'; alias: Alias }
  mark: AccountMark
  lines: MarkLine[]                 // empty when stale with no lastGood
}

interface MarkLine {
  key: PositionKey
  qty: Decimal
  price: Money
  priceSource: { kind: 'quote'; quoteId: QuoteId }
             | { kind: 'snapshot'; snapshotId: SnapshotId; lineNo: number }
  priceAt: Instant
  priceStale: boolean
  usdPerUnit: Decimal
  valueUsd: UsdMicros
  from: { snapshotId: SnapshotId; lineNo: number }
}

interface Quote {
  id: QuoteId
  instrumentId: InstrumentId        // FX pairs included
  at: Instant                       // the source's data time
  price: Money
  source: { kind: 'connector'; connectorId: ConnectorId }
        | { kind: 'snapshot'; snapshotId: SnapshotId }   // price a holdings source reported
  fetchedAt: Instant
}

type FetchError = { code: 'network' | 'auth' | 'rate_limit' | 'parse' | 'not_running'; at: Instant; detail: string }
```

### Changes (derived, never stored)

```ts
type Change =
  | { kind: 'opened';  accountId: AccountId; key: PositionKey; qty: Decimal; valueUsd: UsdMicros; refs: Ref[] }
  | { kind: 'closed';  accountId: AccountId; key: PositionKey; prevQty: Decimal; prevValueUsd: UsdMicros; refs: Ref[] }
  | { kind: 'moved';   accountId: AccountId; key: PositionKey; qtyDelta: Decimal;
      qtyEffectUsd: UsdMicros; priceEffectUsd: UsdMicros; fxEffectUsd: UsdMicros; refs: Ref[] }
  | { kind: 'suspected_corporate_action'; accountId: AccountId; key: PositionKey;
      ratio: Decimal; prevQty: Decimal; qty: Decimal; refs: Ref[] }
  | { kind: 'source_missing'; accountId: AccountId; since: Instant; error: FetchError }

// Pure. The C6 acceptance script and the UI call it with the same two mark sets.
declare function diff(prev: MarkRevision[], next: MarkRevision[]): Change[]
```

### Import drafts (mutable until committed)

```ts
type DraftState =
  | { status: 'extracting' }
  | { status: 'reviewing' }
  | { status: 'committed'; snapshotId: SnapshotId }
  | { status: 'discarded' }

type LineIdentityStatus =
  | { status: 'proposed'; candidates: { instrumentId: InstrumentId; confidence: number; via: 'ai' | 'alias' }[] }
  | { status: 'confirmed'; instrumentId: InstrumentId; ackedChecks: CheckKind[] }
  | { status: 'excluded' }

type CheckKind = 'qty_x_price_vs_mv' | 'price_derived' | 'missing_qty'
interface Check { kind: CheckKind; ok: boolean; deviation: Decimal | null }

interface DraftLine {
  lineNo: number
  rawName: string
  rawCode: string | null
  qty: Decimal | null
  qtyAvailable: Decimal | null
  cost: Money | null
  price: { value: Money; origin: 'source' | 'derived_mv_over_qty' } | null
  marketValue: Money | null
  identity: LineIdentityStatus
  checks: Check[]
}

interface ImportDraft {
  id: DraftId
  blob: BlobHash | null
  conversationId: ConversationId | null
  target: { kind: 'existing'; accountId: AccountId }
        | { kind: 'new'; label: string; brokerLabel: string | null; maskedNumber: string | null }
        | null
  corrects: SnapshotId | null       // set when editing a committed manual snapshot
  observedAt: Instant               // from the screenshot if readable, else upload time; editable
  reportedTotal: Money | null
  totalCheck: { lineSum: Money; deviation: Decimal; ok: boolean } | null
  lines: DraftLine[]
  state: DraftState
}

// Every change to a draft is one of these, logged append-only.
type DraftEdit =
  | { op: 'set_field'; lineNo: number; field: 'qty' | 'qtyAvailable' | 'cost' | 'price' | 'marketValue'; value: Decimal | Money | null }
  | { op: 'confirm_identity'; lineNo: number; instrumentId: InstrumentId }
  | { op: 'ack_check'; lineNo: number; check: CheckKind }
  | { op: 'exclude'; lineNo: number }
  | { op: 'add_line'; line: Omit<DraftLine, 'lineNo' | 'checks'> }
  | { op: 'set_target'; target: ImportDraft['target'] }
  | { op: 'set_observed_at'; at: Instant }
```

### Extensions, tasks, AI artifacts

```ts
type McpToolName = 'book' | 'position' | 'changes' | 'history' | 'quote' | 'fx'
                 | 'instrument_search' | 'data_health' | 'lineage' | 'reports'

interface ExtensionManifest {
  id: string                        // 'expert.lynch', 'user.prompt.01J...'
  version: string
  title: string
  contributes: {
    agent?: {
      instructions: string          // file path inside the package
      tools: McpToolName[]          // subset of the read-only surface
      output: 'advice.v1' | 'markdown'
      evalSuite?: string            // fixed cases for C9's threshold
    }
    view?: { entry: string; tools: McpToolName[] }   // v3; v1 host rejects it at install
  }
  triggers: ('chat' | 'schedule')[]
}

interface ExtensionVersion {
  id: ExtensionVersionId
  manifest: ExtensionManifest
  contentHash: string
  origin: 'builtin' | 'user'
  installedAt: Instant
  disabledAt: Instant | null
}

type TaskTarget =
  | { kind: 'builtin'; job: 'daily_snapshot' }
  | { kind: 'extension'; extensionId: string; pin: ExtensionVersionId | 'latest'; input: Json }

interface Task {
  id: TaskId
  label: string
  schedule: { kind: 'daily'; at: LocalTime }   // system time zone
  target: TaskTarget
  enabled: boolean
}

interface TaskRun {
  id: TaskRunId
  taskId: TaskId
  slot: Instant                     // the scheduled time this run answers for
  trigger: 'on_time' | 'catch_up' | 'manual'
  state: { s: 'running'; heartbeatAt: Instant }
       | { s: 'succeeded'; output: { runId: RunId } | { reportId: ReportId } }
       | { s: 'failed'; error: string }
       | { s: 'missed' }            // an older slot superseded by a catch-up
  usage: Usage | null
}

type ConversationId = Brand<string, 'ConversationId'>
type ProviderRef =
  | { kind: 'acp'; agent: 'claude' | 'codex' | 'copilot' }
  | { kind: 'api_key'; vendor: string; model: string; secret: SecretRef }

interface Usage { inputTokens: number; outputTokens: number; estCostUsd: UsdMicros | null }

// A number in prose, tied to the tool result it came from.
interface Figure { span: [number, number]; value: Decimal; ref: Ref; toolCallId: string }
interface Para { text: string; figures: Figure[] }

interface AdviceV1 {
  conclusion: Para; thesis: Para[]; evidence: Para[]
  risks: Para[]; falsifiers: Para[]; missingData: Para[]
}

interface Report {
  id: ReportId
  producedBy: ExtensionVersionId
  invocation: { kind: 'task'; taskRunId: TaskRunId }
            | { kind: 'chat'; conversationId: ConversationId; messageId: string }
  body: { format: 'advice.v1'; advice: AdviceV1 } | { format: 'markdown'; paras: Para[] }
  usage: Usage
  createdAt: Instant
}
```

## 2. Invariants and how the types hold them

**Money and identity**

- `Ccy` is fiat only. Crypto and stablecoins are instruments, so each line has exactly one FX input.
- Quantities and prices are exact `Decimal` text. Only `valueUsd` is an integer, so SQL can `SUM` it.
- A position merges across accounts only through `PositionKey.instrument`. An unresolved line gets a `raw` key that carries its `accountId`, so the type cannot merge two unknowns that merely share a name.
- `display_name` aliases are account-scoped. "示例股票丁" in an HK app means 9896.HK, and in a US app it might mean MNSO.
- Aliases are revoked, never deleted.

**Snapshots**

- Snapshots are append-only. SQLite triggers abort any `UPDATE` or `DELETE` on `snapshot` and `snapshot_line`.
- `ManualSnapshot.lines` only accepts resolved identities. The commit gate is the type: a draft line that is still `proposed` cannot become a `Line`.
- Only a `ManualSnapshot` can carry `supersedes`, and a superseding snapshot copies the original's `observedAt`. A new screenshot of the same account is a new snapshot with a later `observedAt`, not a correction. That is C4's "new snapshot, old one kept".
- A failed fetch never creates a snapshot. Failure lives on the mark.

**Runs and marks**

- Every completed run is a full book. Each visible account has exactly one mark per revision: fresh, carried or stale. `PRIMARY KEY (run_id, account_id, revision)` enforces it.
- A stale mark keeps the last good holdings and flags them. Totals carry an "incomplete" badge and the stale subtotal. Nothing is counted as 0 (C5).
- Each `MarkLine` must name its price source, price time and source snapshot line.
- Restatement appends a revision. "As known now" reads the highest revision, and "as known at T" the highest with `recorded_at <= T`. That bitemporal read keeps an expert's back-look free of later knowledge.

**Drafts**

- Commit requires every line `confirmed` or `excluded`, and every failing check listed in `ackedChecks`. A failing line can only reach the ledger through an explicit acknowledgement (C4: no silent entry).
- A conversational correction becomes a list of `DraftEdit`s. `set_field` names one line and one field, so a correction cannot rewrite the draft (C4).

**AI**

- Every `Figure` names a `toolCallId` and a `Ref`. The report validator rejects a body whose prose contains a numeral not covered by a figure, or a figure whose value differs from the cited tool result. C8 and C9 share this check.
- An extension's `tools` list can only name members of the read-only `McpToolName` union. No member writes.

## 3. Storage layout

Local SQLite, one file at `~/Library/Application Support/chaosland/ledger.sqlite`, WAL, `foreign_keys=ON`, `STRICT` tables. Screenshots and raw API payloads are content-addressed files in `blobs/<sha256>`. Secrets sit in the Keychain under service `chaosland`, account = `SecretRef`. SQLite fits. The book is small (inferred: hundreds of lines), relational, and needs transactions across snapshot, run and mark.

| Table | Key | Mode | Notes |
|---|---|---|---|
| `connector` | `id` | mutable | config JSON without secrets; `disabled_at` instead of delete |
| `source_priority` | `(capability, rank)` | mutable | unique `(capability, connector_id)` |
| `account` | `id` | mutable labels | unique `(connector_id, external_id)` |
| `instrument` | `id` | mutable names | unique `(market, symbol)` where symbol not null |
| `alias` | `(namespace, scope, value)` where `revoked_at` null | append + revoke | partial unique index |
| `snapshot` | `id` | append-only | index `(account_id, observed_at, recorded_at)`; unique `(run_id, account_id)` for API |
| `snapshot_line` | `(snapshot_id, line_no)` | append-only | `WITHOUT ROWID` |
| `quote` | `id` | append-only | index `(instrument_id, at DESC)` |
| `run` | `id` | append, then one `completed_at` set | index `(kind, completed_at)`; unique `(kind, slot)` for daily and catch-up |
| `run_fx` | `(run_id, ccy)` | append-only | |
| `mark` | `(run_id, account_id, revision)` | append-only | `WITHOUT ROWID` |
| `mark_line` | `(run_id, account_id, revision, key)` | append-only | `WITHOUT ROWID`, clustered by run |
| `import_draft` | `id` | mutable until committed | current state, rebuilt from edits on load if needed |
| `draft_edit` | `(draft_id, seq)` | append-only | |
| `extension_version` | `id` | append-only | unique `(extension_id, version)` |
| `task` | `id` | mutable | |
| `task_run` | `id` | append, state transitions | unique `(task_id, slot)` for on-time, catch-up and missed |
| `conversation`, `message`, `tool_call` | `id` | append-only | `tool_call.result_json` keeps what the agent saw |
| `report` | `id` | append-only | |
| `setting` | `key` | mutable | display currency, tolerances |

Append-only tables get `BEFORE UPDATE` and `BEFORE DELETE` triggers that `RAISE(ABORT)`. The single exception is `run.completed_at`, written once from null.

**Performance (inferred, to be measured in phase 5).** A year of daily runs at ~300 lines is ~110k `mark_line` rows. A date switch is two indexed lookups: the run from `(kind, completed_at)`, then a clustered scan of a few hundred `mark_line` rows. Quotes and FX are not joined at read time because the run froze them. Cold start runs the same two queries on a read-only connection, with no network or daemon round trip.

## 4. Access paths for C2 to C10

The writer is always the daemon (section 5). "UI" means the window process.

**C2 holdings connector.** `connectors.test(config, secret)` calls the source and returns parsed capabilities and permission flags, writing nothing. On save, `vault.put` stores the secret, `connectors` writes `connector` and `source_priority`, and `ledger.discoverAccounts` writes `account` rows.

**C3 quote connector and fallback.** `connectors.setPriority` writes `source_priority`. At valuation `ledger` tries connectors in that order, writes the winner's `quote`, and records `priceSource` and `priceAt` on the `MarkLine`. A price reported by a holdings source (OpenD, SnapTrade) is also a `quote`, so it competes in the same list.

**C4 manual import.**
1. `imports.start(blob, target?)` stores the blob and calls `agents.extract` (structured output, no tools) to fill a draft.
2. Pure checks run. A missing price ("-" in the HK app) becomes `marketValue / qty`, origin `derived_mv_over_qty`. The HK app's 0.02% line-sum gap passes a 0.1% total tolerance and is stored as `totalCheck.deviation`. Weights are dropped, since marks derive them.
3. `instruments.candidates(rawName, account)` proposes identities, account-scoped aliases first, then AI suggestions. All stay `proposed`.
4. Chat corrections ("示例股票丁其实是 2000 股") go to `agents.parseDraftEdit(utterance, draft)`, a structured call that sees only the user's words and the draft. It returns `DraftEdit[]`, which `imports` validates and appends.
5. `imports.commit` checks the gate, writes `user_confirmed` aliases, and calls `ledger.recordManualSnapshot`. `ledger` writes the snapshot and an `import` run (`quotePolicy: 'stored'`, no network). That account is fresh and every other account is carried.

**C5 merged holdings.** UI reads `readmodel.book(latestRun)`. Grouping joins `mark_line` to `instrument` and `account`. The merged view groups by `key.instrumentId`, the per-account view by `account_id`, and unresolved lines fall under "未识别". Display currency applies that run's `run_fx`. Stale marks show "数据不完整".

**C6 daily change.** At 07:00 `scheduler` writes a `task_run` and calls `ledger.executeRun({kind: 'daily'})`. Per API account, `connectors.fetchHoldings` returns typed lines and `instruments.resolve` maps codes. `ledger` writes the snapshot, fetches quotes and FX by priority, and writes `run`, `run_fx`, `mark`, `mark_line`. Failed accounts get stale marks; manual accounts get carried marks with fresh quotes. UI calls `diff(previousDailyRun, run)`, which splits value change into `qtyDelta × prevPrice`, `qty × Δprice` and the FX remainder. A quantity ratio near a common split ratio with a price move near its inverse is flagged as a suspected corporate action. Offline viewing works because every read is local.

**C7 history.** UI picks date D. The read model resolves D to the last daily or catch-up run that completed on D, or else the last run before D ended, then reads its marks. Correcting a committed manual snapshot opens a draft with `corrects` set. Commit writes a `ManualSnapshot` with `supersedes`, and `ledger.restate` appends a revision for every run whose mark used the old snapshot. `lineage(ref)` shows the old value.

**C8 chat.** `agents.send` drives the ACP agent or BYOK model with the MCP server attached. Each tool call is logged in `tool_call` with its result. The answer's figures are validated and stored with the message, and clicking one resolves its `Ref` through `lineage`. An image attachment starts C4 with `conversationId` set.

**C9 expert.** `agents.invoke(lynchVersion, input)` runs the C8 loop with Lynch's instructions, tool subset and `output: 'advice.v1'`. A body that fails the figure validator is regenerated once, then fails visibly. The `report` names the extension version.

**C10 scheduled tasks.** `scheduler` writes `task`, wakes at each slot and on system wake, and dispatches `builtin` targets to `ledger.executeRun` and `extension` targets to `agents.invoke`. `task_run` links the resulting `run` or `report` and stores usage (N4).

**Catch-up and idempotency.** On start or wake the scheduler lists each task's slots since its last recorded slot. If the newest has no `task_run` and is over 10 minutes past, it runs once with `trigger: 'catch_up'`. Older missed slots get `missed` rows, since yesterday's holdings cannot be observed today. `unique(task_id, slot)` makes a double wake a no-op. A `running` run with a heartbeat older than 2 minutes resumes, skipping accounts that already have a mark. `unique(run_id, account_id)` on API snapshots stops double writes. Restatement writes nothing when the latest revision already uses the newest snapshot.

## 5. Module boundaries

**Processes.** Two processes, one writer.

- `chaosd`, the menu-bar login item, is the **only process that writes** the database. It hosts the scheduler, connectors, ledger, imports, AI runtime and MCP server.
- The window reads SQLite on its own read-only connection, so date switching never crosses IPC. It sends commands to `chaosd` over a local socket, receives events, and starts `chaosd` if it is not running.

**Modules.**

| Module | Owns (writes) | Exposes | Calls |
|---|---|---|---|
| `vault` | Keychain items | `put`, `get`, `delete` by `SecretRef` | none |
| `connectors` | `connector`, `source_priority` | `test`, `fetchHoldings`, `fetchQuotes`, `fetchFx`, `setPriority` | `vault` |
| `instruments` | `instrument`, `alias` | `resolve`, `candidates`, `confirmAlias`, `createUserInstrument` | none |
| `ledger` | `account`, `snapshot*`, `quote`, `run*`, `mark*` | `discoverAccounts`, `executeRun`, `recordManualSnapshot`, `restate`, `diff` | `connectors`, `instruments` |
| `imports` | `import_draft`, `draft_edit`, blobs | `start`, `edit`, `correct`, `commit`, `discard` | `agents.extract`, `agents.parseDraftEdit`, `instruments`, `ledger.recordManualSnapshot` |
| `scheduler` | `task`, `task_run` | `create`, `update`, `runNow`, `onWake` | `ledger.executeRun`, `agents.invoke` |
| `extensions` | `extension_version` | `install`, `disable`, `resolve(id, pin)` | none |
| `agents` | `conversation`, `message`, `tool_call`, `report` | `send`, `invoke`, `extract`, `parseDraftEdit` | `mcp`, `extensions`, `vault` |
| `readmodel` | nothing | typed queries: `book`, `runForDate`, `history`, `lineage`, `dataHealth`, `reports` | SQLite (read-only connection) |
| `mcp` | nothing | the tool list below | `readmodel` only |

`agents` never calls `ledger`, `imports` or `scheduler`, which is N2 in structural form. The only AI outputs the host applies come from `extract` and `parseDraftEdit`. Both are tool-less, both land in a draft, and the user still confirms.

**MCP tool surface (read-only).** The server gets a `readmodel` on a connection opened `mode=ro` with `PRAGMA query_only=ON`, and no command interface, so a write is not expressible. Every number returns as `{ value, ref }`.

| Tool | Returns |
|---|---|
| `book({ date?, groupBy?, displayCcy? })` | lines and subtotals from one run, with incompleteness flags |
| `position({ instrumentId })` | that instrument across accounts |
| `changes({ date? })` | `diff` of that daily run against the previous one |
| `history({ instrumentId?, accountId?, from, to })` | quantity and value per daily run |
| `quote({ instrumentId, at? })` | price, source, data time |
| `fx({ ccy, at? })` | rate and source |
| `instrument_search({ query })` | catalog matches |
| `data_health()` | stale accounts, unresolved lines, manual accounts by age |
| `lineage({ ref })` | the snapshot line, quote and blob behind a number |
| `reports({ id? })` | past reports |

Connector config, secrets, drafts and settings are not reachable. In v1 the server listens only on the stdio pipe `chaosd` hands to the agent subprocess.

## 6. Extension model

One mechanism, three uses: **an extension is a versioned, immutable package that may read through the MCP surface and produce reports or views. It can never write the ledger.**

- **Expert (v1).** `expert.lynch` is a builtin extension with an `agent` contribution. It carries instructions from chaosland-research, a tool subset, `output: 'advice.v1'` and an eval suite.
- **Scheduled task (v1).** A trigger bound to a target, either the one builtin job (`daily_snapshot`, the only writer) or an extension. A free-text prompt task is saved as a user extension (`user.prompt.<id>`, `output: 'markdown'`), so the scheduler knows two target kinds, not three.
- **User-built feature (v3).** The same manifest with a `view` contribution, rendered in a sandbox that reaches data only through `view.tools`. Versioning, uninstall and report lineage already exist. v1 rejects `view` at install.

Reports cite `ExtensionVersionId`, so an old report still names the Lynch that wrote it. v2's debate fits as an agent extension that may invoke other agent extensions.

## 7. Riskiest part, and two shapes I rejected

The riskiest part is the time and valuation model, meaning what is stored as truth and where valuation happens. It decides C5, C6, C7 and N3 together, and it is a one-way door because every report cites into it.

**Chosen: snapshots as evidence, runs freeze valuation into marks.** Valuation is a decision about which source won, which FX rate applied and whether an account was carried. The design records it once, immutably, and diffs, history, the holdings page and citations all read that record.

**Rejected A: transaction ledger as truth (event sourcing).** Positions would fold over BUY, SELL and DIVIDEND events, like Portfolio Performance. Our sources and screenshots give positions, not flows. Deriving flows from diffs invents events, and a split becomes a fake buy. Flows can join later as optional evidence beside snapshots.

**Rejected B: snapshots only, value on read.** Book(D) would be the latest snapshot per account at or before D, priced by an as-of join over quotes and FX, like houseview's `as_of.sql`. It stores less. I rejected it for three reasons.
1. Yesterday's diff could change today. A late quote or a new priority order re-prices the past, breaking C6's check and C7's immutability in spirit.
2. Priority, fallback, staleness and carry rules would be re-implemented in every reader (UI, MCP, acceptance script, eval).
3. A failed fetch has nowhere to live, so "source missing on D" must be inferred from an absence.

Houseview's idea survives in a narrower place. `quote` is append-only with data time and fetch time, and restatement prices as of the run's time.

## 8. Open questions

1. **Learned name aliases.** Once the user confirms "示例股票丁 → 9896.HK" for an account, should the next screenshot pre-confirm that line with a "learned" badge? I lean yes, because the alias is the user's confirmation, not an AI guess.
2. **Tolerances.** Proposed: 0.5% per line (qty × price vs value), 0.1% for line sum vs total. Needs the 2b screenshot results.
3. **Double counting.** A broker linked through both SnapTrade and OpenD yields duplicate accounts. v1 offers `account.hidden`. Should chaosland detect the overlap?
4. **Diff baseline.** Daily run vs previous daily run; refresh and import runs only update "now". Should a refresh restart "today's change"?
5. **Historical display currency.** A past date converts at that run's FX, not today's. Confirm.
6. **P&L.** v1 stores reported cost in source currency and computes no USD P&L. Enough for v1?
7. **API overrides.** Only manual snapshots are correctable. Is an override on API data needed in v1?
8. **Blobs.** Screenshots rely on FileVault. Encrypt `blobs/` with a Keychain key?
9. **External MCP.** Should the user's own Claude Code reach the read-only server? v1 keeps it on stdio.
