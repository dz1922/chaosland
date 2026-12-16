# chaosland v1 domain model (candidate 1)

## The shape

The ledger stores three kinds of fact. Each kind is append-only and has one owning module.

1. **Quantity facts.** A `Capture` records what one account's source said it held at one time. Its lines point at an `Alias`, the source's own name for a thing. A line never points at an instrument.
2. **Identity facts.** An `AliasBinding` says that an alias is a given instrument, and who said so.
3. **Price facts.** A `PricePoint` is one price for one instrument from one connector at one time. An FX rate is the price point of a cash instrument.

Holdings on a date, totals, and the daily change are pure functions of those three kinds of fact. The app computes them at read time and stores none of them as truth.

This split follows from the user's real data. A 平安证券 account is observed only when the user uploads a screenshot, but its prices move every day. A Chinese name such as 中国平安 can be an A-share or an H-share, so its identity depends on the account and can be wrong at first. Separate facts let the app reprice a manual account daily without inventing a quantity observation. They also let one rebinding repair the whole history of a wrongly identified position.

## 1. Entities

```ts
// kernel: branded primitives. A Decimal is a canonical decimal string, never a float.
type Brand<T, B> = T & { readonly __brand: B };
type Decimal   = Brand<string, 'Decimal'>;
type Instant   = Brand<string, 'Instant'>;    // UTC, ISO 8601
type Currency  = Brand<string, 'Currency'>;   // 'USD', 'HKD', 'CNY', 'USDT'
type Money     = { amount: Decimal; currency: Currency };
type Usd       = Brand<Decimal, 'Usd'>;       // only valuation code produces it
// Every `...Id` type is a branded string. Other names that these sketches do not
// define, such as HoldingRef and SourceError, are plain records.
```

### Identity (module `instruments`)

```ts
type AssetClass = 'equity' | 'etf' | 'fund' | 'crypto' | 'cash' | 'other';
type Market     = 'US' | 'HK' | 'CN' | 'CRYPTO' | 'OTHER';

type InstrumentKey = { class: AssetClass; symbol: string; venue: string | null }; // venue is an ISO 10383 MIC, null for crypto and cash
type Instrument = InstrumentKey & {
	id: InstrumentId;
	market: Market;
	currency: Currency;   // quote currency. For cash, the currency itself.
	name: string;         // display only, the one mutable field
};

type AliasScope =
	| { kind: 'connector'; connectorKind: ConnectorKind }  // one code space per broker API
	| { kind: 'account'; accountId: AccountId };           // names read off a screenshot or typed

type Alias = { id: AliasId; scope: AliasScope; rawKey: string; rawName: string | null };

type AliasBinding = {
	aliasId: AliasId;
	recordedAt: Instant;
	instrumentId: InstrumentId | null;   // null unbinds
	by: { kind: 'user' } | { kind: 'connector'; connectorId: ConnectorId };
};
```

### Ledger (module `ledger`)

```ts
type Account = {
	id: AccountId;
	source: { kind: 'connector'; connectorId: ConnectorId; externalKey: string } | { kind: 'manual' };
	label: string;                 // user-editable
	institution: string | null;    // the Hong Kong screenshot shows none
	maskedNumber: string | null;   // '**0000', used to match a new upload to its account
};

type CaptureOrigin =
	| { kind: 'run'; runId: RunId }                    // scheduled, catch-up, or manual refresh
	| { kind: 'import'; draftId: DraftId }             // C4, shown as "manual"
	| { kind: 'correction'; supersedes: CaptureId };   // C7

type Capture = {
	id: CaptureId;
	accountId: AccountId;
	asOf: Instant;        // when the source's statement was true
	recordedAt: Instant;  // when chaosland wrote it
	origin: CaptureOrigin;
	outcome:
		| { status: 'ok'; lines: PositionLine[]; reportedTotal: Money | null }
		| { status: 'failed'; error: SourceError };
};

type PositionLine = {
	lineNo: number;
	aliasId: AliasId;
	bucket: string;                 // '', 'spot', 'earn', 'margin'. Unique with aliasId inside a capture.
	qty: Decimal;                   // signed
	availableQty: Decimal | null;
	costBasis: Money | null;        // as the source reports it
	reported: { price: Money | null; value: Money | null };  // the source's own numbers
};
```

### Prices (module `market`)

```ts
type PricePoint = {
	instrumentId: InstrumentId;
	asOf: Instant;         // market time of the price
	recordedAt: Instant;
	price: Money;          // for a cash instrument: USD per unit, which is the FX rate
	connectorId: ConnectorId;
};
```

### Derived views (pure functions in `ledger`, never stored)

```ts
type ViewKey = { cutoff: Instant; knownAt: Instant | null };  // knownAt null means "everything recorded so far"

type Valuation =
	| { kind: 'quoted';   price: PricePoint; fx: PricePoint | 'base'; usd: Usd }
	| { kind: 'reported'; value: Money; asOf: Instant; fx: PricePoint | 'base'; usd: Usd }
	| { kind: 'unpriced'; why: 'no-price' | 'no-fx' };

type Holding = {
	accountId: AccountId; capture: CaptureId; lineNo: number;
	instrumentId: InstrumentId | null;   // null is unresolved and never merges
	qty: Decimal; valuation: Valuation;
};

type AccountState =
	| { kind: 'captured'; capture: CaptureId; asOf: Instant; failedSince: CaptureId | null }
	| { kind: 'never-captured' };

type Gap =
	| { kind: 'source-failed'; accountId: AccountId; failure: CaptureId }
	| { kind: 'never-captured'; accountId: AccountId }
	| { kind: 'unpriced'; capture: CaptureId; lineNo: number };

type HoldingsView = {
	key: ViewKey;
	accounts: Map<AccountId, AccountState>;
	holdings: Holding[];
	total: { usd: Usd; gaps: Gap[] };    // a non-empty gaps list renders as "incomplete"
};

type Change =                            // one row per holding per reason. Effects sum to the change in total.
	| { reason: 'price';    holding: HoldingRef; localPriceEffect: Usd; fxEffect: Usd }
	| { reason: 'quantity'; holding: HoldingRef; before: Decimal; after: Decimal; effect: Usd }
	| { reason: 'opened';   holding: HoldingRef; effect: Usd }
	| { reason: 'closed';   holding: HoldingRef; effect: Usd }
	| { reason: 'suspected-corporate-action'; holding: HoldingRef; ratio: [number, number] }
	| { reason: 'source-missing'; accountId: AccountId; failure: CaptureId | null };
```

`holdingsAt(key)` picks, for each account, the latest `ok` capture with `asOf <= cutoff` that no later capture supersedes. It values each line with the freshest of two candidates: the latest price point at or before the cutoff, and the line's own reported price or value. `diff(a, b)` compares two views by the key `(accountId, aliasId, bucket)`.

### Connectors (module `connectors`)

```ts
type Capability = 'holdings' | 'quotes';        // v2 adds 'macro' and 'content'
type KeyScope   = 'read' | 'trade' | 'withdraw';
type SecretRef  = Brand<string, 'SecretRef'>;   // the name of a Keychain item

type Connector = {
	id: ConnectorId; kind: ConnectorKind; label: string;
	config: ConnectorConfig;      // per kind and non-secret: host, port, region
	secret: SecretRef | null;     // null for OpenD
	probe: { at: Instant; capabilities: Capability[]; scopes: KeyScope[] };
	enabled: boolean;
};

interface ConnectorAdapter {      // one per kind
	probe(config: ConnectorConfig, secret: Secret | null): Result<Probe, ProbeError>;
	holdings?(config: ConnectorConfig, secret: Secret | null): Result<RawAccount[], SourceError>;
	quotes?(config: ConnectorConfig, secret: Secret | null, wanted: Instrument[]): Result<RawQuote[], SourceError>;
}
```

### Intake drafts (module `intake`)

```ts
type Field<T> = { value: T | null; from: 'extracted' | 'derived' | 'user' | 'chat' };

type DraftRow = {
	rowId: number;
	name: Field<string>; code: Field<string>; currency: Field<Currency>;
	qty: Field<Decimal>; availableQty: Field<Decimal>; cost: Field<Decimal>;
	price: Field<Decimal>; value: Field<Decimal>;
	identity:
		| { kind: 'candidates'; options: { key: InstrumentKey; confidence: number }[] }  // AI output stops here
		| { kind: 'chosen'; instrumentId: InstrumentId }   // the user picked it, or this account's alias is already bound
		| { kind: 'left-unresolved' };                     // the user books it unmerged
	confirmed: { at: Instant; acceptedWarnings: CheckId[] } | null;   // any later edit resets it to null
};

type DraftEdit = { seq: number; rowId: number; field: DraftFieldName; value: string | null; by: 'user' | 'chat'; at: Instant };

type Draft = {
	id: DraftId;
	target: { kind: 'existing'; accountId: AccountId } | { kind: 'new'; label: string; institution: string | null; maskedNumber: string | null };
	asOf: Instant; statedTotal: Money | null; blobs: BlobHash[];
	state: { s: 'extracting' } | { s: 'review' } | { s: 'committed'; captureId: CaptureId } | { s: 'discarded' };
};
type ReviewedDraft = Brand<Draft, 'Reviewed'>;   // only review(draft) returns it, and only when every row is confirmed
```

### AI and extensions (modules `ai`, `extensions`)

```ts
type Fact = { id: FactId; value: Decimal; unit: string; ref: RecordRef };
type RecordRef =
	| { t: 'line'; capture: CaptureId; lineNo: number; field: 'qty' | 'cost' | 'reportedPrice' | 'reportedValue' }
	| { t: 'price'; instrumentId: InstrumentId; asOf: Instant; connectorId: ConnectorId }
	| { t: 'derived'; view: ViewKey; path: string; inputs: RecordRef[] };   // a total, a weight, a change row

type Session  = { id: SessionId; kind: 'chat' | 'run' | 'extract'; entry: EntryRef | null; provider: ProviderId; model: string };
type Message  = { sessionId: SessionId; seq: number; role: 'user' | 'assistant'; content: Content; usage: TokenUsage | null };
type ToolCall = { sessionId: SessionId; seq: number; tool: ToolName; args: unknown; facts: Fact[] };

type Extension = { id: ExtensionId; version: string; origin: 'builtin' | 'user'; grants: ToolName[]; entries: Entry[] };
type Entry =
	| { kind: 'prompt'; name: string; skill: FilePath; output: 'advice' | 'freeform' }
	| { kind: 'native'; name: 'daily-snapshot' | 'daily-change' }   // builtin origin only
	| { kind: 'page';   name: string; file: FilePath };             // v3. The v1 loader rejects it.
type EntryRef = { extension: ExtensionId; version: string; name: string };

type Schedule = { id: ScheduleId; entry: EntryRef; params: { prompt?: string }; rule: { kind: 'daily'; localTime: string }; enabled: boolean };

type Trigger =
	| { kind: 'scheduled'; scheduleId: ScheduleId; slot: Instant }
	| { kind: 'catch-up';  scheduleId: ScheduleId; slot: Instant }
	| { kind: 'manual' };

type Run = {
	id: RunId; entry: EntryRef; params: { prompt?: string }; trigger: Trigger;
	sessionId: SessionId | null;          // set for prompt entries. Token usage lives on its messages.
	state:
		| { s: 'running'; startedAt: Instant; bootId: string }
		| { s: 'succeeded'; startedAt: Instant; endedAt: Instant; reportId: ReportId | null }
		| { s: 'failed'; startedAt: Instant; endedAt: Instant; error: string }
		| { s: 'abandoned'; startedAt: Instant };   // the host died during the run
};

type Cited  = { text: string; facts: FactId[] };
type Advice = { kind: 'advice'; conclusion: Cited; thesis: Cited[]; evidence: Cited[]; risks: Cited[]; falsifiers: Cited[]; missingData: string[] };
type Report = { id: ReportId; runId: RunId; body: Advice | { kind: 'change'; rows: Change[] } | { kind: 'freeform'; text: Cited }; inputs: ViewKey[]; createdAt: Instant };
```

## 2. Invariants

| Invariant | What enforces it |
|---|---|
| A capture never changes after it is written (C7). | `ledger` has no update function. SQLite triggers abort `UPDATE` and `DELETE` on every append-only table. The window and the MCP server open the database read-only. |
| A failed fetch is not an empty account (C5). | `outcome` is a union, and the `failed` arm has no lines. A view keeps the last good capture, sets `failedSince`, and adds a `Gap`. No code path turns a missing source into 0. |
| Nothing merges without a binding. | A line holds an `aliasId`. Consolidation groups by `instrumentId`, and `null` never groups. |
| An AI guess is never a confirmation (C4). | `AliasBinding.by` has no AI variant. A candidate lives only in `DraftRow.identity`. |
| A correction adds a record (C7). | `supersedes` is unique, so each capture is superseded at most once and the chain is linear. The old capture stays readable. |
| A missing price is not a zero price. | `Valuation` has an `unpriced` arm that has no `usd` field. |
| A secret never reaches the database or a log. | The persisted model has no secret type, only `SecretRef`. `Secret` is opaque, the `secrets` module alone creates it, and its string form is `[redacted]`. |
| A saved connector was tested (C2). | `probe` is required. `connectors.save` takes the token that a successful `probe` call returns. |
| No trading. | `ConnectorAdapter` has no write method. The MCP process has no write handle. |
| A draft commits only after every row is confirmed (C4). | `intake.commit` accepts `ReviewedDraft` only. Each edit clears the row's `confirmed`. |
| A schedule slot runs once (C10). | `UNIQUE(schedule_id, slot)` on `run`. |
| Every number from the AI has a source (C8, C9). | Tools return `Fact[]`. Report text carries `FactId`s. |

Each fact has two times. `asOf` is when the fact was true, and `recordedAt` is when chaosland learned it. A view takes a `cutoff` on `asOf` and an optional `knownAt` on `recordedAt`. History browsing uses `knownAt: null`, the best current knowledge. A report pins `knownAt`, so a script can recompute the report after later corrections or rebindings.

## 3. Storage

I keep the default, one SQLite file in WAL mode at `~/Library/Application Support/chaosland/chaosland.db`. Screenshots and files go to `blobs/<sha256>`. Extension manifests and skill files go to `extensions/<id>/<version>/`. Decimals are `TEXT`, not `REAL` as in the older project. I keep that project's as-of idea but use one index seek per instrument where it used a window scan.

| Table | Key and indexes | Writes |
|---|---|---|
| `instrument` | PK `id`. Unique `(class, symbol, venue)`. | Insert. Update `name` only. |
| `alias` | PK `id`. Unique `(scope, raw_key)`. | Insert only. |
| `alias_binding` | PK `(alias_id, recorded_at)`. | Append-only. |
| `connector`, `capability_rank` | PK `id`. PK `(capability, rank)`. | Mutable. |
| `account` | PK `id`. Unique `(connector_id, external_key)`. | Insert. Update `label`. |
| `capture` | PK `id`. Index `(account_id, as_of DESC, recorded_at DESC)`. Unique `supersedes`, `(run_id, account_id)`, `draft_id`. | Append-only. |
| `position_line` | PK `(capture_id, line_no)`, `WITHOUT ROWID`. Unique `(capture_id, alias_id, bucket)`. | Append-only. |
| `price_point` | PK `(instrument_id, as_of, connector_id)`, `WITHOUT ROWID`. | Append-only. |
| `import_draft`, `draft_row`, `draft_edit` | PK `id`. PK `(draft_id, row_id)`. PK `(draft_id, seq)`. | Draft state is mutable. Rows are insert-only. Edits are append-only. |
| `session`, `message`, `tool_call` | PK `id`. PK `(session_id, seq)`. | Append-only. |
| `extension`, `schedule` | PK `(id, version)`. PK `id`. | Mutable. |
| `run` | PK `id`. Unique `(schedule_id, slot)`. | `state` moves forward only. |
| `report` | PK `id`. Unique `run_id`. | Append-only. |
| `setting` | PK `key`. | Mutable. |

**Date switch.** A date switch runs one capture seek per account, one clustered range read per capture, and one as-of seek per instrument. I measured it on one synthetic year: 12 accounts, 250 lines a day, 3,361 captures, 68,471 lines, and 72,303 price points. The median was 1.6 ms and the p95 was 2.4 ms over 7 runs of 300 random dates. The worst case was 6 ms. SQL took 1.1 ms of the median, and decimal arithmetic took the rest. The database was in memory and warm, on Python 3 with SQLite 3.40 on a 4-core Linux machine. A cold read from disk on the Mac will be slower, and the 100 ms budget leaves 40 times the measured p95 for it. I add no materialized valuation table.

**Cold start.** The window opens the database read-only and calls `holdingsAt` for now. It needs no network and does not wait for the host.

## 4. Access paths

| Story | Reads | Writes | Module path |
|---|---|---|---|
| C2 add holdings connector | None. | Keychain item, `connector`, `capability_rank`. The first sync adds `account` and `capture`. | UI calls `connectors.probe`, which calls the adapter. The UI shows capabilities and warns when `scopes` has `trade` or `withdraw`. `connectors.save` calls `secrets.put`. |
| C3 quotes | Instruments bound in effective captures, `capability_rank`. | `price_point`. | `sync.refreshPrices` asks the `quotes` connectors in rank order for each instrument and stops at the first success. The UI reads the source and time from `Valuation`. |
| C4 intake | `alias`, `alias_binding` for the target account, `draft_*`. | Blob, `import_draft`, `draft_row`, `draft_edit`. On commit, in one transaction: `account` if new, `alias`, `alias_binding` by `user`, `capture` with origin `import`, lines, draft state. | `intake.createDraft` calls `ai.extract`, a session with no tools. Checks are pure functions run on read. `intake.commit` calls `instruments` and `ledger`. A second upload makes a second capture. |
| C4 chat fix | The draft. | One `draft_edit` per changed field, `by: 'chat'`. | The agent calls the tool `draft_propose_patch`, which validates and writes nothing. The host sees the result and calls `intake.applyEdit`. The user must confirm the row again. |
| C5 merged holdings | `account`, `capture`, `position_line`, `alias_binding`, `instrument`, `price_point`, `setting`. | None. | `ledger.holdingsAt({cutoff: now})`. Grouping is pure code. The display currency divides by the price of that currency's cash instrument. |
| C6 daily change | The same tables, at two cutoffs. | `run`, one `capture` per account that is `ok` or `failed`, `price_point`, `report`. | The scheduler starts `core/daily-snapshot`, which calls `sync.captureAll` and `sync.refreshPrices`. Then `core/daily-change` calls `ledger.diff` on the previous and current run cutoffs and stores a report with both `ViewKey`s pinned. |
| C7 history | The same tables as C5. | A correction writes one `capture` with origin `correction`. | `ledger.holdingsAt({cutoff: endOfDay(date)})`. `ledger.correct` copies the lines with the fix. The UI walks the `supersedes` chain to show old values. |
| C8 chat | Everything the tools read. | `session`, `message`, `tool_call`. | `ai.chat` starts the agent with the MCP server as its only tool source. The UI opens `Fact.ref` in the ledger. An image in chat goes to `intake.createDraft`. |
| C9 expert | The same as C8, plus `extension`. | `run`, `session`, `message`, `tool_call`, `report`. | The user picks `lynch/advise`. `extensions.runEntry` calls `ai.runPrompt` with the skill and the grants. The host parses the output as `Advice` and rejects it when a number in the text has no cited fact. |
| C10 schedules | `schedule`, `run`. | `schedule`, `run`, then the same as C6 or C9. | The host scheduler handles a timer or a wake. For each schedule it takes the latest slot at or before now and inserts a run. The trigger is `catch-up` when the slot is older than a grace period. The scheduler skips older missed slots, because nobody can observe yesterday's holdings today. |

## 5. Modules and processes

| Module | Owns | Exposes | Calls |
|---|---|---|---|
| `kernel` | Nothing. | Branded types, `Result`, decimal arithmetic. | Nothing. |
| `secrets` | Keychain items. | `put`, `use(ref, fn)`, `delete`. | Keychain. |
| `connectors` | `connector`, `capability_rank`, adapters. | `probe`, `save`, `fetchHoldings`, `fetchQuotes`. | `secrets`, network. |
| `instruments` | `instrument`, `alias`, `alias_binding`. | `aliasFor`, `bind`, `candidates`, `unresolved`. | Nothing. |
| `market` | `price_point`. | `record`, `priceAsOf`. | Nothing. |
| `ledger` | `account`, `capture`, `position_line`. | `recordCapture`, `correct`, `holdingsAt`, `diff`. | `instruments`, `market` for reads. |
| `sync` | Nothing. | `captureAll`, `refreshPrices`. | `connectors`, `ledger`, `instruments`, `market`. |
| `intake` | `import_draft`, `draft_row`, `draft_edit`, blobs. | `createDraft`, `applyEdit`, `confirmRow`, `review`, `commit`. | `ai`, `instruments`, `ledger`. |
| `ai` | AI provider settings, `session`, `message`, `tool_call`. | `chat`, `extract`, `runPrompt`. | `secrets`, agent subprocesses over ACP. |
| `mcp` | Nothing. | The read-only tools. | The read functions of `ledger`, `market`, `instruments`, `intake`, `extensions`. |
| `extensions` | `extension`, `schedule`, `run`, `report`. | `entries`, `runEntry`, `tick`. | `sync`, `ledger`, `ai`. |

The call graph has no cycle. Three kinds of process run this code.

- **The host** is the menu-bar process and starts at login. It alone writes the database, reads the Keychain, calls connectors, runs the scheduler, and starts agents. With one writing process, no two actors share a write target.
- **The window** is a view. It reads on a read-only connection and sends commands to the host. Closing it stops nothing.
- **The MCP server** is a stdio child of each agent. It opens the database read-only, has no Keychain access, and makes no network call. A tool reads only what jobs have already stored, so every number it returns is a stored record or a function of stored records.

The MCP tools are `holdings_get`, `holdings_changes`, `accounts_list`, `instrument_search`, `prices_history`, `captures_get`, `reports_get`, `data_health`, `draft_get`, and `draft_propose_patch`. The host records each call from the ACP event stream into `tool_call`.

When the host starts, it marks every `running` run from an earlier `bootId` as `abandoned`. A retried snapshot run inserts only the captures that are missing, because `(run_id, account_id)` is unique.

## 6. Extension model

An extension is a versioned folder with a manifest. The manifest lists entries and the tools the extension may call. The host loads the extension, runs its entries, and stores the outputs.

An entry has one of three kinds, one for each way the host can run something. A `prompt` entry is an AI session with a skill file, the granted tools, and a fixed output shape. A `native` entry is a host function, and only builtin extensions may declare one. A `page` entry is the v3 sandboxed page.

A trigger is separate from an entry. The user picks an entry in chat, binds it to a `Schedule`, or runs it by hand. Every execution is a `Run`, and its output is a `Report` or chat messages. The Lynch expert works in chat and on a schedule with no expert-specific code.

v1 ships two builtin extensions. `core` has the native entries `daily-snapshot` and `daily-change` and a `freeform` prompt entry for user-written prompts. `lynch` has one prompt entry, `advise`, with output `advice`.

A v3 user-built feature is an extension with `origin: 'user'`, a `page` entry, and optional prompt entries and schedules. It reads through the same granted MCP tools. Its version is its folder. Uninstalling it disables the row and deletes the folder, and its runs and reports stay. The four tables of `extensions` need no change. v3 adds the sandbox renderer, the bridge from a page to MCP, and the chat flow that writes the folder. No extension can break a ledger invariant, because a grant can name only read tools.

## 7. Alternatives for the riskiest part

The riskiest part is what a snapshot contains and where valuation happens. Every other choice depends on it.

**Rejected: a valued, self-contained daily snapshot.** Each line would store its instrument, price, FX rate, and USD value at write time. A read becomes one range scan, and a diff needs only two snapshots. I rejected it for three reasons. First, a manual account has no daily quantity observation, so the daily job would copy old quantities forward under today's date. The copy claims an observation that nobody made. Second, a wrong price, a missing price, or a wrong ticker becomes part of an immutable row. Repairing one bad binding would mean superseding every snapshot since the mistake. Third, section 3 shows that the speed is not needed. The chosen design gets the self-contained diff back by pinning `ViewKey`s in the report.

**Rejected: a transaction ledger with derived positions.** Portfolio Performance and Ghostfolio work this way, and it gives cost basis and returns. I rejected it because the sources do not supply transactions. Screenshots and most position APIs give positions only. Deriving trades from snapshot differences would invent the trade price and time. A quantity change between two captures is a fact, and a trade is a guess. A later `transactions` capability can add its own append-only table beside `capture` without changing it.

## 8. Open questions

1. **Tool results.** Does the ACP event stream of all three agents carry full MCP tool results? If one does not, the MCP server must send each result to the host.
2. **Reference data.** N1 allows requests only to services the user configured. Does name-to-code lookup for A-shares and Hong Kong stocks need a bundled symbol list, or OpenFIGI as an optional connector?
3. **The day boundary.** The 07:00 capture on date D holds the United States close of D-1. Is "holdings on D" the capture taken on D, as assumed here?
4. **Corporate actions.** Should a confirmed split become a stored fact, so that `diff` stops flagging it? This design has no such table.
5. **Chat patches.** Does the host apply a validated patch at once, as assumed here, or wait for one click?
6. **Source semantics.** Cost basis is per unit at some brokers and total at others. Funds price with a lag. `bucket` names and check tolerances need values. The Hong Kong sample's rows and total differ by 0.02%.
7. **Window reads.** Whether the window reads the file directly or through the host depends on the shell arena. The single-writer rule holds either way.
