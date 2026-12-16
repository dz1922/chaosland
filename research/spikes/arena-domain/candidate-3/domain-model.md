# chaosland v1 领域模型与模块边界（候选 3）

## 0. 设计立场

数据分三类，边界清楚，其余一律是派生物，可以丢弃重建：

1. **事实表**：只追加，数据库触发器拒绝 UPDATE 和 DELETE。包括 `capture`、`capture_line`、`capture_fx`、`quote`、`extension`、`report`。
2. **登记表**：可变，但每次变更都留历史或只能追加别名。包括 `instrument`、`alias`、`account`、`connector`。
3. **工作表**：纯可变。包括 `draft`、`conversation`、`run`、`settings`。工作表里的东西不进入账本，除非经过唯一的写入口 `ledger.commitCapture`。

三条原则贯穿全文：

- **账本只有一个写入口。** AI 永远拿不到它。AI 的所有输出，不管是截图草稿、对话修正还是专家建议，都是宿主解析的结构化数据，不是工具调用。
- **缺失是一种数据，不是零。** 拉取失败会写一条 `failed` 的 capture。`来源缺失` 因此是 diff 里能算出来的事实。
- **每个数字带 `Ref`。** `Ref` 是指向账本记录的类型化地址。

## 1. 实体与类型

```ts
// ── kernel：纯类型，无 IO ──
type Brand<T, B extends string> = T & { readonly __b: B };
type Decimal = Brand<string, 'Decimal'>;      // 规范十进制文本，全程不用 float（加密货币 18 位小数）
type Ccy = Brand<string, 'Ccy'>;              // 'USD' 'HKD' 'CNY' 'USDT' …
type Usd = Brand<Decimal, 'Usd'>;
type Money = Readonly<{ amount: Decimal; ccy: Ccy }>;
type Instant = Brand<string, 'Instant'>;      // UTC ISO-8601
type NonEmpty<T> = readonly [T, ...T[]];
type Ref = Brand<string, 'Ref'>;              // ledger://capture/<id>/line/<n> | quote://… | fx://… | calc://<toolcall>/<path>
type Cited<T> = Readonly<{ value: T; ref: Ref; source: string; observedAt: Instant }>;
type Untrusted<T> = Readonly<{ untrusted: T }>;   // 外部文本。类型上不能当作工具参数或指令用
class Secret { toString() { return '[redacted]'; } }  // 序列化和日志都只出 [redacted]

// ── registry：标的身份 ──
type AssetClass = 'equity' | 'fund' | 'crypto' | 'cash' | 'fx' | 'other';
type Instrument = Readonly<{
  id: InstrumentId; assetClass: AssetClass; venue: string | null; ccy: Ccy;
  symbol: string | null; names: { zh?: string; en?: string };
  status: 'confirmed' | 'provisional';        // provisional：占位标的，不参与合并，进待确认队列
}>;
type Alias = Readonly<{
  scheme: 'ticker' | 'futu' | 'snaptrade' | 'okx' | 'binance' | 'figi' | 'name';
  value: string; instrumentId: InstrumentId;
  state: { kind: 'candidate'; confidence: number; by: 'ai' | 'connector' }
       | { kind: 'confirmed'; by: 'user' | 'connector'; at: Instant };
}>;
type Resolution =
  | { kind: 'unique'; id: InstrumentId }       // 只有 confirmed 别名且唯一才会出现
  | { kind: 'ambiguous'; candidates: NonEmpty<{ id: InstrumentId; confidence: number }> }
  | { kind: 'unknown' };
// 合并两个标的：只追加 instrument_redirect(from → to)，读取时解析，不改任何 capture。

// ── ledger：账户与快照 ──
type Account = Readonly<{
  id: AccountId; label: string; broker: string | null; mask: string | null;   // mask 如 '**0000'
  source: { kind: 'linked'; connectorId: ConnectorId; externalId: string } | { kind: 'manual' };
  archivedAt: Instant | null;
}>;

type CaptureBase = Readonly<{
  id: CaptureId; accountId: AccountId;
  observedAt: Instant;     // 数据反映的时刻（拉取时刻，或用户声明的截图时刻）
  recordedAt: Instant;     // 写入账本的时刻
  trigger: 'scheduled' | 'catchup' | 'refresh' | 'manual';   // catchup = 补跑，不回填日期
  runId: RunId | null; corrects: CaptureId | null;           // 手动修正 = 新 capture 指向旧的
  origin: { kind: 'connector'; connectorId: ConnectorId } | { kind: 'manual'; draftId: DraftId; blob: BlobHash | null };
}>;
type Capture = CaptureBase & (
  | { status: 'complete'; lines: readonly Line[]; reportedTotal: Money | null; totalDelta: Decimal | null }
  | { status: 'partial';  lines: readonly Line[]; reportedTotal: Money | null; totalDelta: Decimal | null; gaps: NonEmpty<Gap> }
  | { status: 'failed';   error: SafeError }                 // 没有 lines 字段，无法被当成 0 持仓
);
// complete 且 lines=[] 是合法的“空账户”，和 failed 在类型上是两回事。

type Line = Readonly<{
  n: number; instrumentId: InstrumentId;
  qty: Decimal; qtyAvailable: Decimal | null; cost: Money | null; pnl: Money | null;
  price: Readonly<{ money: Money; at: Instant;
    basis: { kind: 'reported' } | { kind: 'derived_from_mv' }          // 港股截图现价是 "-"，用市值/数量补
         | { kind: 'quote'; source: string; ref: Ref } }>;
  value: Readonly<{ mv: Money; basis: 'reported' | 'qty_x_price' }>;
  mvUsd: Usd;                                  // 提交时用该 capture 钉住的汇率算好，之后不再变
  checks: readonly Check[];                    // 校验结果，含用户 waived 的
  raw: unknown;                                // 来源原始行，经纪商给的权重只留在这里，不当事实
}>;
type Check = Readonly<{ code: 'mv_mismatch' | 'total_mismatch' | 'price_derived' | 'unresolved_instrument' | 'qty_gt_available';
  severity: 'warn' | 'error'; waived: { by: 'user'; at: Instant } | null }>;

// ── market ──
type Quote = Readonly<{ instrumentId: InstrumentId; observedAt: Instant; source: string; price: Decimal; ccy: Ccy; fetchedAt: Instant }>;
// 汇率就是 assetClass='fx' 标的的 Quote（HKD→USD 等），不单设表。

// ── ledger：派生的每日变化 ──
type Reason =
  | { kind: 'price_move' } | { kind: 'qty_change' } | { kind: 'opened' } | { kind: 'closed' }
  | { kind: 'suspected_corporate_action'; ratio: string };                  // 数量成整比例变化且市值基本不变
type ChangeItem = Readonly<{
  accountId: AccountId; instrumentId: InstrumentId; reasons: NonEmpty<Reason>;
  from: Ref | null; to: Ref | null; deltaUsd: Usd;
  attribution: { price: Usd; qty: Usd; fx: Usd };   // 三项之和精确等于 deltaUsd
}>;
type ChangeSet =
  | { kind: 'diff'; accountId: AccountId; from: CaptureId; to: CaptureId; algo: string; items: readonly ChangeItem[] }
  | { kind: 'source_missing'; accountId: AccountId; lastGood: CaptureId; failed: CaptureId };

// ── intake：C4 草稿（工作表，可变）──
type Field<T> = { value: T | null; by: 'ai' | 'derived' | 'user' };
type InstrumentChoice =
  | { kind: 'unresolved'; candidates: readonly { id: InstrumentId; confidence: number }[] }
  | { kind: 'confirmed'; id: InstrumentId; by: 'user' };
type DraftRow = { id: RowId; rawName: string; qty: Field<Decimal>; price: Field<Decimal>; mv: Field<Decimal>; cost: Field<Decimal>;
  instrument: InstrumentChoice; checks: Check[] };
type Draft = { id: DraftId; revision: number; account: AccountId | { newAccount: Omit<Account, 'id' | 'archivedAt'> };
  blobs: BlobHash[]; observedAt: Instant | null; reportedTotal: Money | null; rows: DraftRow[]; status: 'extracting' | 'review' | 'committed' | 'discarded' };
type DraftPatch = { rowId: RowId; field: 'qty' | 'price' | 'mv' | 'cost'; value: Decimal; by: 'ai' | 'user'; baseRevision: number };
type ConfirmedDraft = Brand<Draft, 'Confirmed'>;   // 只有 intake.confirm() 能产出：所有行 confirmed 且无未 waived 的 error

// ── extensions（第 6 节）──
type ReadTool = 'accounts.list' | 'holdings.asOf' | 'holdings.byInstrument' | 'changes.between' | 'history.position'
              | 'quote.latest' | 'fx.rate' | 'instrument.lookup' | 'data.gaps' | 'reports.get';   // 联合类型里没有写工具
type Extension = Readonly<{ id: ExtId; version: number; origin: 'builtin' | 'user'; title: string;
  entry: Entry; grants: readonly ReadTool[]; output: OutputSpec; evalSet: EvalSetRef | null }>;
type Entry =
  | { kind: 'native'; action: ActionId }                       // 每日快照、每日变化
  | { kind: 'agent'; skill: SkillRef; params: JsonSchema }     // Lynch、自定义提示词
  | { kind: 'view'; bundle: BlobHash };                        // v3 预留，v1 不实现
type OutputSpec = { kind: 'none' } | { kind: 'report'; schema: SchemaRef } | { kind: 'view' /* v3 */ };
type Trigger = { kind: 'manual' } | { kind: 'cron'; expr: string; catchUp: 'latest' | 'skip' } | { kind: 'event'; on: string /* 预留 */ };
type Routine = { id: RoutineId; ext: ExtId; extVersion: number; trigger: Trigger; params: unknown; enabled: boolean };
type Run = { id: RunId; routineId: RoutineId | null; ext: ExtId; extVersion: number; scheduledFor: Instant | null;
  startedAt: Instant; finishedAt: Instant | null; catchUp: boolean; knownAt: Instant;   // 本次运行读账本的 recordedAt 上界
  status: 'running' | 'ok' | 'invalid_output' | 'failed' | 'skipped'; usage: Usage };
type Claimed = { text: string; refs: readonly Ref[] };
type AdviceV1 = { conclusion: Claimed; thesis: readonly Claimed[]; evidence: readonly Claimed[]; risks: readonly Claimed[];
  falsifiers: readonly Claimed[]; missingData: readonly string[] };      // C9 的六段，缺一段 schema 校验就失败
```

## 2. 不变量与类型怎么守住它们

| 不变量 | 怎么守 |
|---|---|
| 快照写入后不可改（C7） | 触发器拒绝 UPDATE/DELETE；`Capture` 全 `readonly`；修正只能 `corrects` 指向旧记录。 |
| 拉取失败不会被当成 0（C5） | `failed` 变体根本没有 `lines`；视图层的 `AccountState = { head: Capture; latestAttempt: Capture }`，`latestAttempt` 比 `head` 新且 failed 时强制显示“数据不完整”。 |
| 未经用户确认的标的不会入账（C4） | `commitCapture` 的草稿入参类型是 `ConfirmedDraft`。AI 给的 `candidate` 别名不会被 `resolve` 当作 `unique`。 |
| 校验不通过不会静默入账 | `error` 级 check 必须带 `waived`（用户点了“仍然入账”）才能通过 `confirm()`；waived 随 line 永久保存。 |
| 价格永远有出处和时间 | `Line.price` 非空，`basis` 三选一，都带 `at`。 |
| 币种不混加 | 加法只接受同 `Ccy` 的 `Money`；跨币种必须经 `Usd`，而 `Usd` 只能由 `toUsd(Money, fxQuote)` 产出。 |
| 变化列表等于相邻快照差 | `ChangeSet` 只由纯函数 `diff(prev, next)` 产生，不读其他表；`attribution` 三项之和等于 `deltaUsd`（价格项 = q1·(p1−p0)·fx0，数量项 = (q1−q0)·p0·fx0，汇率项 = q1·p1·(fx1−fx0)；开仓和清仓把缺失的一侧取成另一侧的价格和汇率）。 |
| 同一天同一账户只有一条定时快照 | `UNIQUE(account_id, day, trigger)` 且仅对 `scheduled` 生效的部分索引。 |
| agent 没有写能力 | 三层：`ReadTool` 联合类型不含写工具；MCP 进程以 `SQLITE_OPEN_READONLY` 打开库，不持有 Keychain 权限，没有网络；外部文本是 `Untrusted<T>`。 |
| 专家建议没有无出处数字 | `AdviceV1` 的每个 `Claimed.text` 里的数字都要被它的 `refs` 覆盖；校验函数 `provenance.check(output, toolCallLog)` 是纯函数，失败则 `Run.status='invalid_output'`，不保存为合格报告，最多重试一次。 |
| 密钥不进库、不进日志 | `connector.secret_ref` 只存 Keychain 条目名；`Secret` 类的序列化只输出 `[redacted]`；错误文本过 `SafeError` 脱敏。 |
| 无下单能力 | 连接器接口里只有 `fetchHoldings`、`getQuotes`、`testConnection`；带交易权限的 key 在 `testConnection` 返回 `permissions.dangerous=true`，界面警告。 |

## 3. 存储布局

**选 SQLite（WAL），一个文件 `chaosland.db`，加 `blobs/`（按 sha256 命名的截图原图）。** 不选别的：数据量小（1 年约几万行），读写模式是“追加加按日期查”，需要多进程读和单写。Keychain 放密钥。对话流式输出按“消息完成”写入，不按 token 写，避免占用写锁。

```sql
PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;

-- 登记表（可变）
instrument(id PK, asset_class, venue, ccy, symbol, name_zh, name_en, status, created_at)
alias(scheme, value, instrument_id, state_json, recorded_at, PRIMARY KEY(scheme,value,instrument_id))   -- 只追加
instrument_redirect(from_id PK, to_id, recorded_at)                                                     -- 只追加
connector(id PK, kind, label, config_json, secret_ref, capabilities_json, priority_json, disabled_at)
account(id PK, connector_id NULL, external_id, label, broker, mask, archived_at, UNIQUE(connector_id, external_id))

-- 事实表（追加，触发器锁死）
capture(id PK, account_id, status, trigger, observed_at, recorded_at, day, run_id, corrects_id, origin_json,
        reported_total, reported_ccy, total_delta, gaps_json, error_json)
  INDEX capture_head ON capture(account_id, observed_at DESC)         -- 历史页的热路径
  INDEX capture_corrects ON capture(corrects_id) WHERE corrects_id IS NOT NULL
  UNIQUE capture_daily ON capture(account_id, day) WHERE trigger='scheduled'
capture_line(capture_id, n, instrument_id, qty, qty_avail, cost, cost_ccy, price, price_ccy, price_at, price_basis_json,
             mv, mv_ccy, mv_basis, mv_usd, pnl, pnl_ccy, checks_json, raw_json, PRIMARY KEY(capture_id, n)) WITHOUT ROWID
  INDEX line_by_instrument ON capture_line(instrument_id, capture_id)  -- “这只股票在哪些账户”和历史曲线
capture_fx(capture_id, ccy, usd_per_unit, source, observed_at, PRIMARY KEY(capture_id, ccy))
quote(instrument_id, observed_at, source, price, ccy, fetched_at, PRIMARY KEY(instrument_id, observed_at, source)) WITHOUT ROWID
extension(id, version, origin, manifest_json, installed_at, disabled_at, PRIMARY KEY(id, version))       -- 版本不可变，禁用写 disabled_at 例外
report(id PK, run_id, kind, body_json, evidence_json, created_at)

-- 派生（可删可重建）
change_cache(account_id, from_capture, to_capture, algo, body_json, PRIMARY KEY(from_capture, to_capture, algo))

-- 工作表（可变）
draft(id PK, account_id, revision, body_json, status, updated_at); blob(hash PK, mime, size, created_at)
conversation(id PK, ext_id, provider, created_at); message(id PK, conversation_id, role, body_json, created_at)
tool_call(id PK, message_id|run_id, tool, args_json, result_json, result_refs_json, at); usage(owner_kind, owner_id, tokens_in, tokens_out, est_cost_usd)
routine(id PK, ext_id, ext_version, trigger_json, params_json, enabled)
run(id PK, routine_id, ext_id, ext_version, scheduled_for, started_at, finished_at, catch_up, known_at, status, heartbeat_at, usage_json,
    UNIQUE(routine_id, scheduled_for))                                -- 调度的“恰好一次”靠这个唯一约束
settings(key PK, value_json)
```

**历史页热路径**（1 年快照，目标 <100 ms）。对每个账户：

```sql
SELECT id FROM capture c
 WHERE account_id=:a AND status IN ('complete','partial') AND observed_at < :end_of_day
   AND (:known_at IS NULL OR recorded_at <= :known_at)
   AND NOT EXISTS (SELECT 1 FROM capture k WHERE k.corrects_id=c.id AND (:known_at IS NULL OR k.recorded_at <= :known_at))
 ORDER BY observed_at DESC LIMIT 1;
```

然后按主键取 `capture_line`。约 20 个账户、几千行，在应用里用 Decimal 汇总。`mv_usd` 在提交时就算好，所以读路径不连 `quote`。显示币种只需要一个“截至该日”的汇率，一次点查。`:known_at` 是双时态的 `recorded_at` 轴，用于重放“当时我们知道什么”。借鉴 houseview 的是 `as_of` 取最新、按双时间轴过滤的写法。区别是这里不存序列，只存快照。

冷启动：打开库，对比 `user_version`，不跑迁移就不做任何扫描；首屏只读上面的热路径。不阻塞等网络。

## 4. 各故事的访问路径

| 故事 | 读 | 写 | 模块 |
|---|---|---|---|
| C2 持仓 connector | 无 | `connector`；Keychain 写 key | `connectors.testConnection` 返回 `{capabilities, permissions}`，通过且用户确认才由 `connectors.save` 落库；key 经 `vault` 进 Keychain。 |
| C3 行情 connector | `connector.priority_json` | `quote`（追加） | `market.priceAsOf(inst, t)` 按优先级取来源，失败换下一个，返回的 `Quote` 带 `source` 和 `observedAt`。 |
| C4 补录 | `instrument`、`alias`、`draft` | `blob`、`draft`、`alias`（用户确认的）、最后 `capture` + `capture_line` + `capture_fx` | `intake.extract`（调 `ai-runtime` 的无工具结构化输出）→ `registry.candidates` → `intake.validate`（纯函数：qty×price≈mv、行和≈总额、缺现价用 mv/qty 补）→ 用户逐行确认或对话修正（`DraftPatch`，带 `baseRevision`，只改指定字段）→ `intake.confirm` 得到 `ConfirmedDraft` → `ledger.commitCapture`（trigger='manual'）。同账户再传图是新的 capture，旧的保留。 |
| C5 合并持仓 | `capture`（热路径）、`capture_line`、`instrument`、`instrument_redirect`、一个显示币种汇率 | 无 | `ledger.holdingsAsOf(date, groupBy)`；同一标的按 `instrument_id`（经 redirect 解析）合并，保留 `(account, instrument)` 明细。provisional 标的单独成“未确认”桶，不进合计。 |
| C6 每日变化 | 相邻两条 head capture | `capture`（`scheduled`/`catchup`）、`capture_line`、`capture_fx`、`quote`、`change_cache` | 内置 native routine `system.daily-snapshot` → `sync.snapshotAll`：每个 linked 账户 `connectors.fetchHoldings`（按能力优先级降级）→ `market` 补价和钉汇率 → `ledger.commitCapture`；失败写 `failed` capture。随后 `ledger.changes(from,to)` 调纯函数 `diff` 并缓存。断网只读本地表。 |
| C7 历史 | 同 C5，带 `:end_of_day` | 无 | 修正：`ledger.commitCapture({corrects})`，旧值仍可用 `known_at` 查。 |
| C8 对话 | 经 MCP 只读：`holdings.asOf` 等 | `conversation`、`message`、`tool_call`、`usage`；截图走 C4 的 `draft` | `ai-runtime` 起 ACP 会话并给它 `chaosland-mcp`；回答出来后 `provenance.check` 把数字对到本轮 `tool_call.result_refs`，通过的数字渲染为可点击的 `Ref`，未通过的标“未核实”。agent 在对话里“修正截图”时，输出的是结构化 `DraftPatch`，由 `intake` 校验后应用到草稿，agent 没有写工具。 |
| C9 专家 | 同 C8，`known_at` 固定 | `run`、`report`、`tool_call` | 选中 Lynch = 以 `manual` 触发 `extensions.runNow(lynch, params)`；输出按 `AdviceV1` 校验，再过 `provenance.check`。 |
| C10 定时任务 | `routine`、`run` | `run`（占位）、`report`、`capture`（snapshot 任务） | 菜单栏进程 `scheduler.tick()`（见第 5 节）。用户提示词任务 = 内置 extension `adhoc-prompt` 加一条 `routine`，参数里是提示词和可选的专家。 |

C1 的检测只写 `settings`，不涉及账本。N4 用量由 `ai-runtime` 把每次会话和每次 run 的 token 记到 `usage`，API key 时附估算费用。

## 5. 模块边界

```
kernel ← registry, vault
registry, vault ← connectors ← market
registry, market ← ledger（ledger 只依赖类型和 registry，不调 market；汇率由调用方传入）
connectors, market, ledger ← sync
registry, ledger ← intake ──→ ai-runtime（只用无工具的结构化输出）
ledger, market, registry, extensions-catalog ← mcp-read（只读库）
ai-runtime ← extensions ← shell     （extensions 通过 ActionRegistry 调 sync；组合根负责注册，避免环）
```

| 模块 | 拥有的状态 | 对外暴露 | 调用者 |
|---|---|---|---|
| `kernel` | 无 | 类型、Decimal、`Ref`、`Secret`、`provenance.check` | 全部 |
| `vault` | Keychain 条目 | `get/set/delete(ref): Secret` | `connectors`、`ai-runtime`。MCP 进程不链接它。 |
| `registry` | `instrument`、`alias`、`redirect` | `resolve`、`candidates`、`confirmAlias`、`merge`、`pendingQueue` | `intake`、`ledger`、`mcp-read` |
| `connectors` | `connector` | `testConnection`、`fetchHoldings`、`getQuotes`、能力路由和降级 | `sync`、`market`、设置页 |
| `market` | `quote` | `priceAsOf`、`fxAsOf`、`refresh` | `sync`、`ledger` 的读视图 |
| `ledger` | `account`、`capture*`、`change_cache` | 唯一写入口 `commitCapture(CaptureInput)`；读：`holdingsAsOf`、`changes`、`positionHistory`、`accountStates` | `sync`、`intake`、UI、`mcp-read` |
| `sync` | 无 | `snapshotAll`、`refreshAccount` | native action |
| `intake` | `draft`、`blob` | `extract`、`apply(DraftPatch)`、`validate`、`confirm` | UI、`ai-runtime` |
| `ai-runtime` | `conversation`、`message`、`tool_call`、`usage` | ACP 客户端、provider 实例（订阅或 API key 是同一抽象的两种认证）、`runSession(spec)`；C1 的 `detectProviders()` | UI、`extensions` |
| `extensions` | `extension`、`routine`、`run`、`report` | `install`（内置）、`runNow`、`scheduler.tick` | UI、菜单栏进程 |
| `mcp-read` | 无 | MCP server，工具即 `ReadTool` | 由 ACP agent 以 stdio 拉起 |
| `shell` | `settings` | 窗口 UI、菜单栏进程宿主 | 用户 |

**三个进程，同一套库，同一个库文件：**

- **窗口进程**：UI。读直接走 SQLite，不经 IPC，冷启动不等任何进程。
- **菜单栏常驻进程**（登录项）：跑 `scheduler.tick()`，在主窗口关闭后继续工作。窗口进程在后台进程未启用时也会自己调 `tick()`，两边竞争靠 `run` 的 `UNIQUE(routine_id, scheduled_for)`。插入成功的才执行，失败的跳过。
- **`chaosland-mcp`**：每个 agent 会话一个 stdio 子进程。`SQLITE_OPEN_READONLY` + `PRAGMA query_only=1`；环境变量传入 `KNOWN_AT`，所有查询上界取 `recorded_at <= KNOWN_AT`，所以同一次运行中账本不会在中途变化，事后可以重放。它不链接 `vault`，没有网络。每个返回的数字都包成 `Cited<T>`；汇总由工具在服务端算好并给出 `calc://` 引用，agent 自己不做算术。

**调度。** `tick()` 幂等：对每个启用的 cron routine，算出自上次以来错过的时刻，按 `catchUp: 'latest'` 只补最近一个，`run.catch_up=1`，界面标“补跑”。唤醒事件和每分钟定时器都调 `tick()`。`running` 的 run 靠 `heartbeat_at` 判断是否被遗弃，超过 5 分钟可被重新认领。补跑的快照不回填日期，`observed_at` 就是实际拉取时刻。

## 6. 扩展模型

一套机制：**Extension（版本不可变的清单）× Trigger = Routine，每次执行产生 Run，Run 产出 Output。**

- **Lynch 专家** = `entry: agent`（skill 文件、必须调用的工具、`AdviceV1` 输出 schema），`grants` 是 `ReadTool` 的子集，触发器 `manual`（对话里选中）。
- **用户定时分析** = 内置 extension `adhoc-prompt`（参数：提示词和可选的专家 id）加一条 `cron` routine。不需要新代码路径。
- **每日快照、每日变化** = `entry: native`，由 `ActionRegistry` 在组合根注册；同样走 routine 和 run，所以补跑、日志、重试只有一份实现。
- **v3 用户自建功能** = `origin: 'user'`、`entry: { kind: 'view', bundle }`、`output: { kind: 'view' }`。装在沙箱里渲染，经宿主桥调用同一批 `ReadTool`，权限就是清单里声明的 `grants`。卸载是写 `disabled_at`，版本可回退，因为 `(id, version)` 不可变。

v1 的预留只有三处：`Entry` 和 `OutputSpec` 联合里的 `view` 变体（v1 的加载器遇到就拒绝）、`origin` 字段、`blob` 的内容寻址存储。不建沙箱、不建 per-extension 存储、不建事件触发。`grants` 的类型里没有写工具，所以 v3 的用户代码也不可能越权到写账本。每个 extension 可以挂一个 `evalSet`，是 C9 评测用例的挂点。

## 7. 最风险的部分：账本的时间和身份模型，以及两个被否决的备选

我认为最难撤销的是“持仓怎么存”，因为它决定 C5 到 C7、每日变化、历史性能，所有上层都依赖它。采用的方案：**每个账户一条条不可变的快照（capture），逐行存，带双时间轴，标的经登记表统一**。

**备选 A：以交易流水为真相的事件溯源账本，持仓由流水推出。** 否决理由：数据源不支持。券商 API 多数只给当前持仓，截图只有快照，港股那张连现价都没有。要用流水就得凭空合成“入账”交易，合成出来的流水无法核对。公司行动在流水里要手工补事件，在快照里至少能被 diff 标成“疑似”。当某个来源将来能给出流水时，可以把流水作为 `Line.raw` 或另一类 capture 加进来，不用改现有结构。

**备选 B：每天一份全组合快照（一个 JSON blob 或宽表）。** 最简单，读一行就得到全部，性能最好。否决理由：各来源的节奏本来就不同。截图账户三天才更新一次，某个 connector 今天失败，“全组合一份”要么把过期数据混成假的同一时刻，要么整天作废。同样，“同账户再传图生成新快照、旧的保留”和“只修正一行”在 blob 里都变成整份重写，也没法按标的建索引（“这只票在哪些账户、历史怎么走”）。我用“每账户一条 capture”保留了独立节奏，用 `mv_usd` 预算保住了读性能。

补充一条被否决的拓扑：让常驻进程独占数据库、窗口只做 IPC 客户端（类似 Paseo）。它让写入点更集中，但冷启动要等进程握手，进程崩溃时窗口读不到历史，也违背“断网和后台挂掉都能看历史”。现方案用 WAL 加 `UNIQUE` 租约，把写冲突的代价压到最低。

## 8. 开放问题

1. **手动账户有没有每日重估？** 现设计里手动账户不产生每日 capture，它的历史只是用户每次补录的点。若要让合并总额每天反映平安证券的价格变动，需要一种 `trigger='revalue'` 的派生 capture（数量沿用、价格取行情）。它是不是“事实”需要用户拍板。
2. **中文名到代码的解析靠什么？** 现在是 AI 给候选，用户确认。是否接入 OpenFIGI 或行情源的搜索作为第二个候选来源，影响 `Alias` 的 `by` 取值。基金（净值、无盘中价）和 A 股场内外代码的覆盖也没验证。
3. **校验容差。** 港股样例的行和与总额差约 0.02%，平安的行和精确等于总额。现设计把差额记为 `totalDelta` 而不是报错。阈值应该是一条版本化的策略，还是常量，要等对真实截图跑一遍后定。
4. **同一资产在不同来源的标的合并**（OKX 的 BTC 和币安的 BTC，USDT 与 USD 的关系）。现在 USDT 当成独立币种，经汇率换算，是否应该视为 USD 等价？
5. **成本和盈亏**只作来源原样记录，没有跨来源统一。v1 不做收益率，TWR 之类需要流水，留到 v2 再评估。
6. **用户修正 linked 账户的某一行**（来源数据有错）：现在会生成 `corrects` capture，但下一次定时拉取会覆盖它。是否需要“账户级覆写规则”？
7. **补跑的 AI 任务会消耗用量**，是否默认补跑，还是只补快照。
8. **进程模型的验证**：Electron/Tauri 两个进程和 MCP 子进程共用一个 WAL 库的行为，需要在 Mac 上实测一遍（Linux 开发机验证不到登录项和睡眠唤醒）。
