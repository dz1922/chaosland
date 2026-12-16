# 04 领域模型（v1）

状态：
- arena 合成稿已经过可执行验证：64 个用例，另有 4 个预期失败，用来证明原稿的漏洞存在。验证代码在 `~/chaosland-spikes/arena-domain/verify/`。
- 验证发现的漏洞已经修进正文，第 7 节汇总了修订。
- 待第 7 阶段（Sonnet 质询）和第 8 阶段（架构图）。

来源：
- 底子：候选 1（Fable）。
- 嫁接：候选 2（Opus）、候选 3（Sonnet）、spike 2b。
- 评审：我先独立打分，见 `.audit/arena-domain-lead-scores.md`；Sonnet 交叉评审打分 28 / 24 / 25。两份打分都推荐候选 1 做底子。
- 候选 1 读到过泄漏进仓库的评分标准，评分时已打折扣。它领先靠的是实测性能和不落派生数据，跟措辞是否贴合评分标准无关。

原稿在 `~/chaosland-spikes/arena-domain/candidate-{1,2,3}/domain-model.md`。本文是定稿，原稿只作参考。

## 0. 一句话

账本只存三类只追加的事实：
1. **数量事实**：某账户在某时刻持有什么。
2. **身份事实**：某个名字是哪只证券，由谁确认。
3. **价格事实**：某证券在某时刻的价格；汇率也是价格。

持仓、总额、每日变化都由这三类事实在读取时算出来，不作为真相存储。

为什么这样拆：
- 平安证券这样的账户只在用户传截图时才有数量，但价格每天在动。拆开以后，可以每天重新估值，不用伪造一条数量观测。
- 「中国平安」可能是 A 股也可能是 H 股，一开始可能认错。改一次绑定，就能修好整段历史。

## 1. 实体

以下是候选 1 的类型，加上标了 **[嫁接]** 的改动。

```ts
// kernel
type Decimal = Brand<string,'Decimal'>;   // 规范十进制字符串，绝不用浮点
type Instant = Brand<string,'Instant'>;   // UTC ISO 8601
type Currency = Brand<string,'Currency'>; // 'USD' 'HKD' 'CNY' 'USDT'
type Money = { amount: Decimal; currency: Currency };
type Usd = Brand<Decimal,'Usd'>;          // 只有估值代码能产生

type Untrusted<T> = Brand<T,'Untrusted'>; // [嫁接 C3] 外部文本：截图字符串、券商返回的名字、错误信息。
                                          // 只能当数据显示或交给 AI 当数据，不能拼进系统提示词。
type SafeError = { code: string; message: string };  // [嫁接 C3] 入库前脱敏：去掉 URL 参数、key、账号全号
```

### 身份（模块 `instruments`）

```ts
type Instrument = { id; class: 'equity'|'etf'|'fund'|'crypto'|'cash'|'other';
  symbol; venue: Mic|null; market: 'US'|'HK'|'CN'|'CRYPTO'|'OTHER';
  currency: Currency; name: string };          // name 是唯一可变字段
type AliasScope = { kind:'connector'; connectorKind } | { kind:'account'; accountId };
type Alias = { id; scope: AliasScope; rawKey: string; rawName: Untrusted<string>|null };
type AliasBinding = { aliasId; recordedAt: Instant; instrumentId: InstrumentId|null;
  by: { kind:'user' } | { kind:'connector'; connectorId } };   // 没有 AI 这一支
```

### 账本（模块 `ledger`）

```ts
type Account = { id; source: {kind:'connector';connectorId;externalKey} | {kind:'manual'};
  label; institution: string|null; maskedNumber: string|null;
  hidden: boolean };                              // [嫁接 C2] 隐藏账户不进合并总额，但数据保留

type Capture = { id; accountId; asOf: Instant; recordedAt: Instant;
  origin: {kind:'run';runId} | {kind:'import';draftId} | {kind:'correction';supersedes:CaptureId};
  outcome:
    | { status:'ok';      lines: PositionLine[]; reportedTotal: Money|null }
    | { status:'partial'; lines: PositionLine[]; reportedTotal: Money|null; missing: SafeError[] } // [嫁接 C3] 例如 Binance 现货成功、理财失败
    | { status:'failed';  error: SafeError } };   // 失败没有 lines，永远不会被读成 0

type PositionLine = { lineNo; aliasId; bucket: string; qty: Decimal; availableQty: Decimal|null;
  costBasis: Money|null; reported: { price: Money|null; value: Money|null } };
```

### 价格（模块 `market`）

```ts
type PricePoint = { instrumentId; asOf: Instant; recordedAt: Instant; price: Money; connectorId };
  // 现金证券的价格 = 每单位多少 USD，也就是汇率

type PriceFetch = { id; runId: RunId|null; connectorId; at: Instant;     // [嫁接 C2] 拉价尝试本身也记下来
  outcome: { status:'ok'; got: number } | { status:'failed'; error: SafeError; wanted: InstrumentId[] } };
```

### 财报（模块 `market`，**[新增]** Lynch 需要）

```ts
type FundamentalPoint = { instrumentId; metric: FundamentalMetric;   // eps, revenue, debt_to_equity, ...
  period: string; periodEnd: Instant;      // '2026Q3', 'FY2025'
  asOf: Instant; recordedAt: Instant; value: Decimal; unit: string; connectorId };
```

数据源还没定，等用户选择：Twelve Data、FMP、OpenD 或 SEC EDGAR。表结构不依赖具体数据源。

### 派生视图（`ledger` 里的纯函数，不落库）

```ts
type ViewKey = { cutoff: Instant; knownAt: Instant|null };

type Valuation =
  | { kind:'quoted';   price: PricePoint; fx: PricePoint|'base'; usd: Usd; stale: boolean }   // [嫁接 C2] stale
  | { kind:'reported'; value: Money; asOf: Instant; fx: PricePoint|'base'; usd: Usd; stale: boolean }
  | { kind:'unpriced'; why: 'no-price'|'no-fx' };

type Gap =
  | { kind:'source-failed';  accountId; failure: CaptureId }
  | { kind:'source-partial'; accountId; capture: CaptureId }             // [嫁接 C3]
  | { kind:'never-captured'; accountId }
  | { kind:'unpriced';       capture: CaptureId; lineNo }
  | { kind:'stale-price';    instrumentId; lastAsOf: Instant }          // [嫁接 C2]
  | { kind:'manual-old';     accountId; lastAsOf: Instant }             // [新增] 手动账户的数量太久没更新
  | { kind:'price-fetch-failed'; instrumentId; fetch: PriceFetchId }    // [验证后新增]
  | { kind:'capture-old';    accountId; lastAttempt: Instant };         // [验证后新增] 连接器账户停更

type HoldingsView = { key: ViewKey; accounts: Map<AccountId,AccountState>; holdings: Holding[];
  total: { usd: Usd; gaps: Gap[] } };   // gaps 非空时显示「数据不完整」，并列出原因

type Change =   // 各项效应之和精确等于总额变化
  | { reason:'price'; holding; localPriceEffect: Usd; fxEffect: Usd }
  | { reason:'quantity'; holding; before; after; effect: Usd }
  | { reason:'opened'|'closed'; holding; effect: Usd }
  | { reason:'suspected-corporate-action'; holding; ratio: [number,number] }
  | { reason:'source-missing'; accountId; failure: CaptureId|null };
```

**过期规则 [嫁接 C2，验证后修订]：**
- 价格比所在市场最近一个交易时段还旧，就标为 `stale`，并加一条 `stale-price` 缺口。交易日历随应用打包，细则见第 7 节。
- 某证券最近一次拉价失败时，加一条 `price-fetch-failed` 缺口。
- 连接器账户超过 36 小时没有 capture，加一条 `capture-old` 缺口。
- 手动账户的数量超过 `manualMaxAge`（默认 30 天）没更新，加一条 `manual-old` 缺口。这时价格照样每天重新估值，缺口只是提醒用户数量可能变了。

**显示币种 [修复三个候选的共同缺口]：**
- `sync.refreshPrices` 要拉的证券集合 = 有效快照里绑定的证券 ∪ 持仓涉及币种的现金证券 ∪ 当前显示币种的现金证券。
- 用户切换到一个新的显示币种时，先补拉该币种的历史汇率，补拉范围从最早一条快照开始。补拉完成前，历史日期用 USD 显示，并标出原因。

### 连接器（模块 `connectors`）

同候选 1。另外：
- `Capability` 增加 `'fundamentals'`。
- 只读校验来自 spike 2a 和候选 1：`probe` 返回的 `scopes` 里如果有 `trade` 或 `withdraw`，界面要警告。保存连接器时必须带着 `probe` 成功后返回的令牌。

### 截图补录草稿（模块 `intake`，**[嫁接 spike 2b]**）

```ts
type Cell<T> = {
  raw: Untrusted<string>|null;      // AI 原样抄下的字符串
  legible: boolean;                 // AI 自己判断能否看清；看不清时 value 必须是 null
  value: T|null;                    // 由代码解析出来，AI 不产出这个值
  from: 'extracted'|'derived'|'user'|'chat' };

type DraftRow = { rowId; market: Cell<Market>;     // 每行单独记市场
  name: Cell<string>; code: Cell<string>; currency: Cell<Currency>;
  qty: Cell<Decimal>; availableQty: Cell<Decimal>; cost: Cell<Decimal>;
  price: Cell<Decimal>; value: Cell<Decimal>;
  identity: {kind:'candidates'; options:{key:InstrumentKey;confidence:number}[]}
          | {kind:'chosen'; instrumentId} | {kind:'left-unresolved'};
  confirmed: { at; acceptedWarnings: CheckId[] } | null };   // 任何改动都会把它清空

type DraftEdit = { seq; rowId; field; expect: string|null;   // 前置条件：字段当前值等于 expect 才生效
  value: string|null; by:'user'|'chat'; at };
type ReviewedDraft = Brand<Draft,'Reviewed'>;   // 每行都确认后，review() 才返回它
```

被接受的警告 `acceptedWarnings` 随 capture 一起存下来（**[嫁接 C3]** 持久化豁免），事后能查到「这一行是带着哪条警告入账的」。

### AI、扩展、运行（模块 `ai`、`extensions`）

同候选 1，改动如下：
- **引用 [嫁接 C2]：**
  - `Fact` 由工具调用产生，记在 `tool_call` 上，`Fact.id` 绑定 `toolCallId`。
  - 报告和对话里的数字必须引用**本会话内**工具调用产出的 `FactId`；校验器拒绝没有引用的数字。
  - `RecordRef` 对外序列化成 `chaos://capture/<id>/line/<n>#qty` 这样的 URI，界面点击后跳回账本。
- **Run 状态 [嫁接 C3]：**
  - 增加 `{ s:'missed'; slot }`：补跑时被跳过的更早时段，各写一条 `missed`。
  - 只补最近一次，旧时段不补，因为今天看不到昨天的持仓；但「跳过了」这件事要让用户看到。
- 扩展模型保持候选 1 的写法：`Extension.entries` 有 `prompt`、`native`、`page` 三种。
  - `native` 只允许内置扩展使用。
  - `page` 在 v1 的加载器里直接拒绝。
  - `grants` 只能写只读工具。
  - v1 内置两个扩展：
    - `core`：`daily-snapshot`、`daily-change`，以及承载用户自定义提示词的 `freeform`。
    - `lynch`：只有一个入口 `advise`。

## 2. 不变量

| 不变量 | 怎么保证 |
|---|---|
| capture 写入后永不改 | `ledger` 没有更新函数。每张只追加表有三层触发器：拦 UPDATE、拦 DELETE、`BEFORE INSERT` 拦主键已存在的插入（`INSERT OR REPLACE` 会绕过前两层，已实测）。capture 存 `line_count`，行数达到它以后再往这份 capture 加行会被拦下；`failed` 的 `line_count` 是 0。更正只能替换同一账户的 capture，由触发器检查。 |
| 拉取失败不等于空账户 | `failed` 分支没有 lines。视图沿用上一份好的快照，并加一条缺口。 |
| 价格拉不到不会被静默沿用 | **[嫁接]** 价格比所在市场最近一个交易时段还旧，就标 `stale` 并加缺口。某证券最近一次拉价失败时，即使旧价还在有效期内，也加一条 `price-fetch-failed` 缺口。 |
| 连接器账户停更不会被静默沿用 | **[验证后新增]** 连接器账户超过 36 小时没有任何 capture（成功或失败都算），加一条 `capture-old` 缺口。这覆盖 host 没开、连接器被禁用、券商账户消失三种情况。 |
| 缺价不等于价格为 0 | `unpriced` 分支没有 `usd` 字段。 |
| 没绑定就不合并 | 每一行只存 `aliasId`。合并按 `instrumentId` 分组，`null` 永不进组。 |
| AI 的猜测永远不算确认 | `AliasBinding.by` 没有 AI 分支。候选代码只存在于 `DraftRow.identity`。 |
| 看不清的格子不会被填成一个像样的值 | **[嫁接 2b]** `legible:false` 时 `value` 必须是 null，草稿必须由用户补填后才能确认。 |
| 草稿全部确认后才能入账 | `commit` 只接受 `ReviewedDraft`。任何编辑都会清空该行的确认。 |
| 对话修正不会覆盖用户刚改过的值 | **[嫁接 2b]** `DraftEdit.expect` 是前置条件，不满足就拒绝这条修正。 |
| 更正是追加一条记录 | `supersedes` 唯一，所以更正链是一条直线，旧快照仍然可读。 |
| 密钥不进库、不进日志 | 库里只存 `SecretRef`。`Secret` 的字符串形式固定为 `[redacted]`。`SafeError` 在入库前脱敏。 |
| 不能交易 | 连接器适配器没有写方法。MCP 进程没有可写的数据库句柄，也没有网络。 |
| 同一个调度时段只跑一次 | `UNIQUE(schedule_id, slot)`。 |
| AI 给出的每个数字都有出处 | 工具返回 `Fact[]`；校验器检查每个数字引用的 `FactId` 是否来自本会话。 |
| 一次 AI 会话看到的账本不会被别人中途改掉 | 每个会话在 `session.known_at` 记一个读取时刻，所有工具都按它读，每次工具调用都记下它当时用的时刻。只有**用户本人在这个会话里确认的写入**（截图入账、持仓逻辑修改）会把这个时刻往前推，对话里同时插一条「账本已更新到 hh:mm」。见第 8 节 B。 |
| 外部文本不当指令执行 | **[嫁接 C3]** 外部文本都是 `Untrusted<T>`。交给 AI 时放进数据块，并注明「以下是数据」。 |

**双时态。** 每条事实都有两个时间：`asOf`（事实成立的时间）和 `recordedAt`（chaosland 记下它的时间）。
- 浏览历史用 `knownAt: null`，也就是当前掌握的最好知识。
- 报告固定 `knownAt`，同时存下 `ViewPolicy` 快照：过期阈值、隐藏账户集合、显示币种、日界时区。这样事后更正、重新绑定或改设置以后，仍然能复现当时那份报告。
- 验证发现，只固定 `knownAt` 不够：改一次 `hidden` 或阈值，同一个 ViewKey 算出的结果就变了。

```ts
type ViewPolicy = { staleRule: 'market-calendar'; manualMaxAgeDays: number; captureMaxAgeHours: number;
  hidden: AccountId[]; display: Currency; dayTz: string };   // IANA 时区，例如 'Asia/Shanghai'
type ViewKey = { cutoff: Instant; knownAt: Instant|null; policy: ViewPolicy };
```

`diff(a, b)` 的两边必须用同一个 `knownAt`，否则重新绑定会被算成价格变化。验证里出现过 A 股价格和 H 股价格直接相比。

## 3. 存储

一个 SQLite 文件，WAL 模式，路径 `~/Library/Application Support/chaosland/chaosland.db`。
- 截图存在 `blobs/<sha256>`。
- 扩展存在 `extensions/<id>/<version>/`。
- Decimal 用 TEXT 存，不用 REAL。

表沿用候选 1 §3，有以下改动：
- `price_point` 主键改为 `(instrument_id, as_of, connector_id, recorded_at)`。原来的主键没有 `recorded_at`，错价永远无法更正。读取时，同一个 `(as_of, connector)` 取 `recorded_at ≤ knownAt` 里最新的一条；多个连接器同时有价时，按 `capability_rank` 取。
- `fundamental_point` 同理，财报重述靠追加新行。
- `instrument.venue` 用空串代替 NULL，因为 SQLite 的唯一约束不认 NULL 相等，否则能插进两个 `cash CNY`。`instrument` 除 `name` 外的字段由触发器锁死。
- `account` 加 `created_at`，账户创建之前的日期不报 `never-captured`。`hidden` 改成只追加的 `account_flag` 表，走双时态。
- 外键检查（`PRAGMA foreign_keys=ON`）在 host 唯一的建连函数里打开。

另外新增：
- `price_fetch`：PK `id`；只追加。
- `fundamental_point`：PK `(instrument_id, metric, period, as_of, connector_id)`，`WITHOUT ROWID`；只追加。
- `capture_waiver`：PK `(capture_id, line_no, check_id)`；只追加。

**备份、加密、导出、删除、升级（建议，待用户确认）。** 示意图见 `architecture/v1-4-storage.html`。
- **备份**：每天 07:00 的任务跑完后，用 SQLite 的在线备份 API 生成完整副本到 `backups/`，保留 7 份日备份和每月 1 号的月备份。Time Machine 会覆盖这个文件夹。用户可以另选一个备份目录，默认关闭。禁止用 iCloud 同步正在使用的库文件。
- **加密**：v1 依赖 FileVault，启动时检查，没开就提醒。SQLCipher 放到 v2 再评估。
- **导出**：持仓历史和每日变化可以导出为 CSV 或 JSON。
- **删除**：新增「清除账户」操作。用户确认后，在一次事务里写入 `purge_grant`，只追加触发器检查到这条授权就放行该账户相关行的 DELETE；事务结束前删掉授权，并留下一条不含内容的清除记录。截图文件同时删除。
- **升级**：表结构变更写成带版本号的迁移脚本。迁移前自动备份，失败时回滚。

只读连接一律 `mode=ro` 并执行 `PRAGMA query_only=1`（**[嫁接 C2]**）。

**切换日期的性能。** 预算是 100 ms。

| 测法 | 中位数 | p95 | 来源 |
|---|---|---|---|
| 内存库，热读 | 1.6 ms | 2.4 ms | 候选 1 |
| 磁盘库，只读打开，热读（含嫁接后的规则） | 约 7.7 ms | 约 13 ms | 验证 |
| 清掉系统页缓存后的第一次查询 | 218–254 ms | — | 验证 |

数据规模是一年合成数据：12 个账户，约 3,400 份 capture，7 万行持仓，7 万个价格点。机器是 4 核 Linux 云机，Python 3.9。

- 热读的余量足够。
- 冷读超预算。解决办法是启动时把整个库文件顺序读一遍预热：实测 33 ms，之后第一次查询只要 12 ms。
- 主要开销在每只证券一次价格查询，正式实现改成一次批量查询。
- 第 5 阶段在 Mac 上做冷读基线，预热是必测项。

## 4. 进程和写入归属

- **Electron 主进程**（菜单栏图标，开机启动，隐藏 Dock 图标）：负责托盘和窗口，并把 host 作为子进程拉起来。它不写库。
- **host**（Electron 主进程用 `utilityProcess` 启动的 Node 进程）：唯一写库的进程。它负责读 Keychain、调用连接器、跑调度、启动 agent，通过本地 socket 接收窗口发来的命令。依据见 [spike 3](spikes/3-shell.md)。
- **窗口**：只读连接直接读库，写操作都发命令给 host。
  - host 没在运行时，窗口先把它拉起来，再发命令。
  - 窗口自己不跑 `tick()`，不采用候选 3 的多写者方案。
  - 候选 3 担心的两件事这里都不成立：冷启动时窗口直接读库就能显示，不用等握手；host 崩溃时窗口照样能看历史。
- **MCP 服务器**：**已由第 8 节 H 改为本机 http 服务**，不再是 stdio 子进程。下面关于只读的说明仍然适用。
  - 「只读」在这里指 SQL 连接用 `mode=ro` 加 `query_only`。
  - WAL 模式下，读者也要写共享内存文件 `-shm`，所以数据库目录必须可写。验证中，只读目录加上 host 没在运行时，`mode=ro` 打不开库。
  - agent 总是由 host 启动，所以 host 在、目录可写，这个条件始终满足。
  - 触发器只防程序 bug，不防有意破坏：持有写句柄的 host 本身就能删掉触发器。

MCP 工具：
- `holdings_get`
- `holdings_changes`
- `accounts_list`
- `instrument_search`
- `prices_history`
- `fundamentals_get` **[新增]**
- `captures_get`
- `reports_get`
- `data_health`
- `lineage` **[嫁接 C2]**：给一个数字，返回它的来源链。
- `draft_get`
- `draft_propose_patch`：只校验，不写入。

host 从 ACP 事件流里记下每次工具调用。如果某个 agent 的事件流不带完整工具结果，就改由 MCP 服务器把结果发给 host。这一点属于 spike 2a 的遗留项，接入 Codex 和 Copilot 时验证。

## 5. 已定的开放问题

候选 1 §8 里的开放问题，处理如下：
- **对话修正什么时候生效：** 校验通过后直接改进草稿（不是改账本），该行回到「待确认」，用户需要再点一次确认。
- **日期边界：** 已由第 8 节 C 和 J 取代。
- **公司行动：** v1 只提示「疑似拆股」，不存储公司行动事实。v2 再加。
- **代码库：** A 股和港股的名称查代码用一份随应用打包的离线代码表。OpenFIGI 作为可选连接器，用户配置了才会访问。这符合 N1：只访问用户配置过的服务。
- **成本的口径**（每股还是总额）、各连接器的 `bucket` 取值、校验容差：在接入各连接器时逐个定，写进适配器的测试数据。

## 6. 没有采纳的方案

- **估值冻结进快照（候选 2、候选 3）。**
  - 好处：读取最快；昨天的日变化不会因为补数据而变。
  - 不采纳的理由：错的价格、错的代码会冻进不可变的行，只能靠成批追加修订来修。候选 3 还会导致手动账户不能每天重新估值。
  - 「报告不变」这个好处，靠报告固定 `ViewKey` 一样能拿到。
- **交易流水事件溯源。** 数据源给的是持仓，不是成交。如果从两份快照的差推出交易，成交价和成交时间都是编造的。
- **多写者（候选 3）。** 见第 4 节。
- **`instrument_redirect`（候选 3）。** v1 用重新绑定别名就能修错认，不需要合并两个证券实体。v2 如果出现重复证券，再加。

## 7. 验证后的修订汇总

验证用一个可执行的小模型实现本设计，跑了 8 个场景，并在磁盘库上测了性能。正文已改的内容：
- 只追加改为三层触发器。
- 价格可以更正。
- 报告存下 `ViewPolicy` 快照。
- 新增 `price-fetch-failed` 和 `capture-old` 缺口。
- 补了 MCP 只读的前提。
- 性能数字换成磁盘实测，并加上预热要求。

以下规则是验证时发现文档没写、现在定下来的：

**估值口径**
- **capture 当天用券商自己的数，之后用报价。** 原规则是「取最新的那个」，但 capture 的时间是拉取时间（07:00），报价的时间是行情时间（前一晚收盘），两种时间不能直接比。
  - 新规则：截止日和 capture 是同一天（按 `dayTz`）时，用 capture 自带的价格或市值；其余日期用报价。
  - 后果是：每天抓取的连接器账户，数字和券商 app 一致；手动账户在上传当天和截图一致，之后跟着报价走。
- **过期按交易日历判断，不再按固定天数。** 价格比所在市场最近一个交易时段还旧才算过期。应用打包美股、港股、A 股的交易日历，加密货币按 24 小时算。否则 A 股黄金周会把所有 A 股标成过期。`class='other'` 默认按 7 天。
- **金额精度。** 内部用全精度 Decimal，只在显示时舍入到 2 位小数，所以求和是精确的。拆股比例也用 Decimal 字符串，不用 number。

**日界**
- 「D 日」用 `dayTz` 时区，默认取 Mac 系统时区。
- 「D 日持仓」的取法见第 8 节 C：按定时运行的时段归属，不拿拉取时刻和 07:00 去比。

**`Instant` 格式**
- 一律是 `YYYY-MM-DDTHH:MM:SS.sssZ`，固定 3 位毫秒，由 CHECK 约束保证。这样按字符串比较的顺序才正确。

**现金和汇率**
- 现金证券的 `currency` 是它本身的币种，它的价格币种固定是 USD（表示每单位值多少美元）。
- 其他证券的价格币种必须等于证券币种。`market.record` 检查这一点，触发器兜底。

**绑定优先级**
- 用户给出的绑定永远优先。连接器给的绑定只在该别名没有用户绑定时生效，所以下一次同步不会撤销用户的修正。
- 重新绑定后，自动补拉新证券的历史价格，补拉范围从该别名最早出现的 capture 开始。补拉完成前，相关日期标「待补价」。

**partial capture**
- `missing` 要写明缺的是哪个 bucket，例如 `{ bucket: 'earn', error }`。
- 视图对缺失的 bucket 沿用上一份好数据，并加 `source-partial` 缺口，不会把它算成「清仓」。

**运行重试**
- `UNIQUE(schedule_id, slot)` 改为 `UNIQUE(schedule_id, slot, attempt)`。
- 每次重试都是新的一次 run，`attempt` 加 1，只补拉上一次失败或缺少的账户。
- capture 的 `UNIQUE(run_id, account_id)` 不变。

**Change 规则**
- **拆分顺序：** 数量效应按旧价算，价格效应按新数量算，汇率效应按新价格算。各项之和精确等于总额变化，已用 400 轮随机数据验证。
- **只有市值、没有单价的行：** 本币变化全部记为 `quantity`，并注明「无单价，无法拆分」。
- **新增原因：**
  - `tracking-started`：账户第一次 capture，不算作「开仓」。
  - `priced`：从无价变成有价。
  - `instrument-changed`：只有两边 `knownAt` 不同时才会出现；按上面的规则，正常的每日变化不会出现。
- **疑似拆股的检测：** 数量比是简单分数（2:1、3:1、1:10 等），并且市值变化在 ±10% 以内。

**缺口细则**
- 只有失败记录、从没成功过的账户，只报 `source-failed`。`never-captured` 指从没尝试过。
- 隐藏账户的缺口不显示。
- 未绑定的行过期时，缺口指向 `(capture, lineNo)`，不指向证券。

## 8. 对抗审查后的修订（第 7 阶段）

三位审查员是 Fable、Opus 和 Sonnet。每条发现都由我重跑复现过，记录在 `.audit/interrogate-verified.md`。同一根源的发现已经合并。

**A. 只追加还能被 `INSERT OR REPLACE` 绕过（Sonnet 1，Opus 3）**
- 问题：REPLACE 撞上主键以外的唯一约束（例如 capture 的 `(run_id, account_id)`）时，会先删旧行，而默认设置下删除触发器不会触发。结果一条「失败」记录被静默换成「成功」。
- 修法：
  - host 唯一的建连函数里加 `PRAGMA recursive_triggers=ON`，这样 REPLACE 引起的删除也会触发删除触发器，已实测能拦下。
  - 每个唯一约束都加一个插入前守卫，作为双保险。
  - V1 检查覆盖所有唯一键，不只是主键。

**B. 会话的读取时刻（Sonnet 2，Opus 4，Fable 5；已按 Fable 5 修订）**
- 问题：
  - 读取时刻在会话开始时固定，会话中途入账的数据，AI 读不到。
  - 只让「用户本人确认的写入」推进读取时刻也不够：隔天在同一个对话里接着问，AI 读的仍是昨天的账。
- 修法：读取时刻按**每一轮**来定。
  - 用户每发一条消息，host 就把 `session.known_at` 推进到当前时刻；同一轮回答里的所有工具调用都用这个时刻。也就是说，一轮回答之内账本不会变，两轮之间可以更新。
  - 如果两轮之间账本变了（新快照、同步、入账），对话里插一条系统消息，例如「账本已更新：12-17 07:00 快照」。
  - 每个回答的末尾标「数据截至 hh:mm」。
  - 每条 `tool_call` 记下它用的 `known_at`，所以每个数字的出处仍然可以复现。

**C. 「D 日持仓」整体晚一天，补跑的数据当天看不到（Opus 1，Sonnet 3）**
- 问题：拉取总在 07:00:00 之后几秒才完成，拿拉取时刻和截止时刻比，当天的快照就永远被排除在外。
- 修法：capture 增加 `slot`，记录它属于哪个定时时段；手动同步和截图入账的 capture，`slot` 为空。
  - **D 日视图**：对每个账户，先取 `slot = D` 的那份；没有时，取 `slot < D` 的最新一份，或者 `slot` 为空且 `asOf ≤ D 的时段时刻` 的最新一份，两者取较晚的。补跑仍属于 D，但会标「补跑」，并显示真实拉取时间。
  - **「现在」视图**：取每个账户最新的一份，不管属于哪个时段。
  - 当天定时任务完全没跑（例如整天关机）时，D 日视图加一条 `missed-slot` 缺口，不会把前一天的数据悄悄当成当天的。

**D. 估值来源切换被记成「价格变动」（Opus 7）**
- 修法：Change 增加原因 `valuation-source`。某只持仓在两天里的估值口径不同（券商报价和第三方报价互换）时，整行记为「估值来源切换」，并注明两边各用了什么口径，不再混进价格效应。

**E. 显示币种不是美元时，变化各项加起来不等于总额变化（Sonnet 4）**
- 修法：显示币种不是 USD 时，Change 加一项 `display-fx`（显示币种汇率），等于前一天的 USD 总额乘以两天汇率之差。其余各项按后一天的汇率换算。这样各项之和精确等于显示总额的变化。V2 检查要覆盖这种情况。

**F. 界面上各行舍入后，加起来和总额差一分钱（Sonnet 5）**
- 修法：显示层用最大余数法分配尾差，保证显示出来的各行之和等于显示出来的总额。V2 检查增加显示层断言。

**G. 「清除账户」后，数据还能从库文件和备份里恢复（Opus 2）**
- 修法：
  - host 的连接打开 `secure_delete=ON`，清除后执行一次 VACUUM。
  - 清除时把 `backups/` 里含该账户数据的副本一并删掉，再立即做一份新备份。
  - 界面明确告诉用户：Time Machine 里的旧副本 chaosland 删不掉。
  - V14 检查改为扫描原始文件字节，不只查 SQL。

**H. 正式版关掉 RunAsNode 以后，MCP 子进程没有 Node 可用（Opus 5）**
- 决定：MCP 改为**本机 http 服务**。ACP 适配器本身靠随应用带的签名 Node 运行，见 R。
  - 由一个专门的 `utilityProcess`（mcp 进程）提供服务，只绑定 127.0.0.1，端口随机。
  - 每个会话发一个一次性令牌。令牌对应的会话决定读取时刻（见 B）和允许使用的工具。
  - Claude 适配器声明支持 http 方式的 MCP，但 Codex 和 Copilot 是否支持，要在 Mac 上验证。不支持时，退回到随应用带一个签名 Node 的方案。
- 只读和不联网仍然成立：
  - mcp 进程用 `mode=ro` 加 `query_only` 打开数据库，不碰 Keychain。
  - 它只监听本机端口，不发起任何外部连接，V12 用 `lsof` 检查。
  - 拿不到令牌的本机程序，读不到任何持仓。

**I. Lynch 的核心数字是推导值，会被「每个数字都来自工具」的规则全部拒绝（Opus 6）**
- 修法：增加确定性的计算工具。
  - `metrics_get(instrument)`：返回 P/E、增速、PEG、净负债/EBITDA 等指标，每个都附公式和输入出处。
  - `calc(expression, factIds)`：用于临时算式，结果是一个 `derived` 出处，里面列出全部输入。
  - 校验器只接受工具产出的数字。AI 自己心算出来的数字一律拒绝；原型里 AI 把 PEG 算成了 0.53，正确值是 0.52。

**J. 07:00 只对亚洲用户成立（Opus 8）**
- 修法：快照时间不再固定写成 07:00。首次设置时，根据用户持有的市场和所在时区，选一个所有持仓市场都已收盘的时刻作为默认值，用户可以改。
  - 如果找不到所有市场都收盘的时刻，就选美股收盘后的时刻，并按市场分别标注，例如「美股：D-1 收盘；港股：截至 14:00 盘中」。
  - 这些标签由交易日历算出来，不写死。
  - 「最近一个交易时段」如果正在进行中，就以当前时段为准，所以盘中价不会被误判为过期。

**K. 架构图和 N1 说法冲突（Opus 9）**
- 已修：N1 明确列出「检查应用更新」这一个例外；代码表随应用打包，跟着应用更新一起下发。架构图已同步修改。

**L. 数据源自己的数据时间（Sonnet 7）**
- 修法：capture 增加 `sourceAsOf`，记录数据源报告的数据时间，可以为空。
  - 为空，或者比拉取时间早一个交易时段以上（例如 SnapTrade 当天还没刷新）时，加 `source-old` 缺口，估值改用报价，不用券商自报的价格。
  - 账户的数量仍然采用这份数据，同时标注「数据源时间」。

**M. Claude 订阅登录的条款问题（Sonnet 6）**
- 用户决定：v1 按 T3 的模式支持，见需求「已定的产品决定」第 7 条。

**N. 手动同步（用户新增需求，C12）**
- 「立即同步」就是一次 `trigger: manual` 的 Run，`slot` 为空，不占用定时时段。
  - 已有 Run 正在进行时，直接复用那一次。
  - 判断「正在进行」用 host 内存里的锁，加上 `run.state='running'`。
- 进度：host 通过 socket 向窗口推送每个来源的阶段事件。每个来源的结果本来就会写进 `capture` 和 `price_fetch`，所以同步历史和失败原因在重启后仍然可以查看，不需要另建进度表。
- 结束时，由 Electron 主进程发 macOS 系统通知。host 通过 socket 告诉主进程「Run 已结束」，点通知打开这次 Run 的详情页。

### Fable 审查新增的修订（O–T）

**O. 截图账户遇到拆股，市值静默掉 90%（Fable 1）**
- 问题：
  - 截图账户在拆股当天没有新的数量，所以「数量比是简单分数」这条检测不会触发，10 拆 1 被记成价格下跌。
  - Twelve Data 的历史价默认按拆股复权，补拉回来的历史价乘以旧数量，市值错 10 倍。
- 修法：
  - **价格一律存不复权的原始价**：Twelve Data 请求时用 `adjust=none`，其他数据源同理。
  - 新增只追加的 `corporate_action` 事实（拆股、合股、送股），从行情或财报数据源拉取。读取时，用它调整截图账户在公司行动之后的数量，并标注「按拆股调整」。这一项从 v2 提前到 v1。
  - 两个连续价格点出现简单分数比例的跳变、又没有对应的公司行动事实时，加 `suspected-corporate-action` 缺口，界面标「疑似拆股，待确认」，不把它算成价格变动。

**P. 多屏截图，后一屏顶掉前一屏（Fable 2）**
- 修法：一份草稿可以包含同一账户的多张截图（多页）。
  - 校验对合并后的所有行做。
  - 跨页重复的行（名称和数量都相同）自动合并，并提示用户。
  - 任何一页上出现的「总市值」，都和全部行的合计比对。
  - 用户点「还有下一屏」继续添加；全部确认后，只生成一份 capture。

**Q. 持仓逻辑的历史版本库会被强杀损坏（Fable 3）**
- 修法：历史版本改存 SQLite，见 04b 第 3 节。

**R. `utilityProcess` 没有标准输入，ACP 适配器不能用它启动（Fable 4）**
- 决定：**随应用带一个签名的 Node 运行时**，专门用来跑 ACP 适配器。
  - 代价是安装包变大，以及多一个要签名的二进制。
  - 以后可以考虑把适配器作为库在 host 进程里直接运行，省掉这个 Node，但 v1 不做。
- Codex（codex-acp）和 Copilot（`copilot --acp`）自带可执行文件，不需要这个 Node。

**S. 隔天接着聊，AI 读的还是昨天的账（Fable 5）**
- 已并入上面的 B：读取时刻按每一轮来定。

**T. 校验器没有定义什么算「数字」，正常回答被误拒（Fable 6）**
- 问题：spike 2a 的 6 份记录里有 3 份因为「今天是 12-16」被拒，方法里的阈值（PEG 高于 1）也会被拒。
- 修法：明确定义要检查的记号。
  1. **要检查**：所有数值，包括金额、数量、百分比、比率、价格。这些必须引用本会话内工具产出的出处，并且在声明的显示精度内等于出处里的值。百分比、占比这类推导值，必须来自 `calc` 或 `metrics_get`。
  2. **不检查，但要识别**：
     - 日期和时间：只认标准格式。
     - 证券代码：和证券表比对。
     - 列表序号。
  3. **方法常量**：例如「PEG 低于 1 算便宜」。由扩展在清单里声明成常量，作为 `method://lynch/peg_cheap` 这样的出处引用。没有声明过的阈值一律拒绝。
- V8 检查要把被拒的情况按「真错误」和「误拒」分开统计，误拒率要逐步压到 0。
