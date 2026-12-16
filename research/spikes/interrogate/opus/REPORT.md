# opus 质询报告：chaosland v1 设计

所有脚本都在本目录，没有改动 ~/chaosland，没有碰 .private/，没有发出需要凭证的网络请求。
账本相关测试用的是 arena-domain/verify 可执行模型的副本（ledger/）。

## F1 当天 07:00 的快照落不进「D 日持仓」，每日变化整体晚一天；补跑的数据当天看不到
- 依据：04 §7「capture 的时间是拉取时间（07:00）」，「D 日持仓的截止时刻是 D 日 07:00（dayTz）」；模型取有效 capture 用 `as_of <= cutoff`。拉取总是在 07:00:00 之后几秒才完成。
- 命令：`cd ledger && python3 test_cutoff.py`
- 输出：
  ```
  D=12-14 cutoff=2026-12-13T23:00:00Z  effective capture as_of=None  qty=[]  usd=0  gaps=['never-captured']
  D=12-15 cutoff=2026-12-14T23:00:00Z  effective capture as_of=2026-12-13T23:00:04Z  qty=['10']  usd=1100  gaps=[]
  D=12-16 cutoff=2026-12-15T23:00:00Z  effective capture as_of=2026-12-14T23:00:03Z  qty=['15']  usd=1800  gaps=[]
  daily change 12-15 -> 12-16: [('quantity', '10', '15'), ('price', 'None', 'None')]
  ```
  12-16 的 09:30 补跑拿到 20 股，但 12-16 视图显示的是 12-15 的 15 股；「12-16 的变化」报的其实是 12-15 发生的 10→15。12-14 有快照却报 never-captured。§7「capture 当天用券商自己的数」也因此永远不会生效。
- 意图要求：D 日 07:00 的快照（包括醒来后的补跑）必须出现在 D 日视图和 D 日变化里。日视图应按「D 日这个时段的那次运行」取 capture，而不是比较拉取时间和 07:00:00；补跑的 asOf 要保留真实拉取时间，另记所属时段。

## F2 「清除账户」后，数据仍可从库文件和备份里恢复
- 依据：04 §3、v1-4-storage「删除账户时必须能真的抹掉它的数据」；同时每天做完整备份，保留 7 份日备份和每月 1 号的月备份。
- 命令：`cd purge && node fl.mjs` 和 `python3 -I purge.py plain`
- 输出：
  ```
  node:sqlite version 3.53.1 | secure_delete default = 0
  sql rows left: 0 | raw hits in db file after purge+checkpoint: 257
  ---
  rows for account 7 via SQL: 0
  after checkpoint -> db hits: 0 | wal hits: 0 | backup hits: 200
  ```
  Node 自带的 SQLite 默认 `secure_delete=0`：300 行里有 257 行的原文仍留在库文件的空闲页里。（本机 Python 的 SQLite 编译时打开了 SECURE_DELETE，所以这一项在 Python 下测不出来；以运行时实际用的 SQLite 为准。）不管哪种构建，清除之前做的备份都还留着全部 200 行。
- 意图要求：清除时打开 `PRAGMA secure_delete=ON`（或者清除后执行 VACUUM），并删除或重写 backups/ 里含有该账户的副本；界面上要说明 Time Machine 里的旧副本 chaosland 删不掉。

## F3 用 INSERT OR REPLACE 撞上非主键 UNIQUE 时，三层只追加触发器拦不住，失败记录被静默删掉
- 依据：04 §2「三层触发器：拦 UPDATE、拦 DELETE、BEFORE INSERT 拦主键已存在的插入」。capture 上还有 UNIQUE(run_id, account_id)、UNIQUE(supersedes)、UNIQUE(draft_id)。
- 命令：`cd ledger && python3 test_replace.py`
- 输出：
  ```
  before: [(1, 'failed', 42)]
  plain DELETE -> blocked: append-only: capture
  after INSERT OR REPLACE (new id, same run_id/account_id): [(2, 'ok', 42)]
  recursive_triggers = 0
  with recursive_triggers=ON -> blocked: append-only: capture
  ```
  「拉取失败」这条 capture 是「失败不当 0」的证据，它被删掉了，而且没有报任何错。
- 意图要求：在建连函数里加上 `PRAGMA recursive_triggers=ON`（REPLACE 删除行时就会触发 DELETE 触发器），或者为每个 UNIQUE 键都加一道 BEFORE INSERT 检查。

## F4 在对话里补录截图后，同一会话的 AI 看不到刚入账的账户（KNOWN_AT 冻结）
- 依据：04 §2「所有工具都用 knownAt = KNOWN_AT（会话开始时刻）读取」；03 C8「在对话里上传截图，直接进入 C4 的补录流程」。
- 命令：`cd ledger && python3 test_knownat_chat.py`
- 输出：
  ```
  MCP (knownAt=KNOWN_AT) total_usd = 1000 | gaps = [('never-captured', 2)]
  window  (knownAt=null)  total_usd = 8000.00 | gaps = []
  ```
  用户在对话里确认平安截图之后问「现在总共多少」：窗口显示 8000，AI 回答 1000，还说平安「从未采集」。同样按 KNOWN_AT 读的 draft_get，也看不到会话开始后才建的草稿。
- 意图要求：会话里由用户本人提交的写操作（草稿、确认入账），要能让同一会话的 KNOWN_AT 往前推进，并在对话里标明；或者规定草稿和刚提交的数据不受 KNOWN_AT 冻结。

## F5 上线配置会关掉 RunAsNode，stdio MCP 服务器就没有 Node 可用；spike 3 给的 utilityProcess 方案只解决了适配器
- 依据：spike 3「正式版关掉 RunAsNode；适配器由 utilityProcess 代为启动，或者随应用带一个 Node」；04 §4「MCP 服务器：每个 agent 各起一个 stdio 子进程」。MCP 子进程是 Claude 二进制按 `command` 用 exec 拉起来的，不可能是 utilityProcess。spike 里它的启动方式是 `command: process.execPath` 加 `ELECTRON_RUN_AS_NODE=1`（shell-electron/main.mjs:150）。
- 命令：把 shell-electron/dist/linux-unpacked 复制一份，先运行一次，然后执行 `electron-fuses write --app ./app/chaosland-shell-spike RunAsNode=off`，再执行 `ELECTRON_RUN_AS_NODE=1 ./app/chaosland-shell-spike probe.js`
- 输出：
  ```
  --- before:
  MCP-STUB-RAN node 24.23.0
  exit=0
    RunAsNode is Disabled
  --- after:
  ...ERROR:ui/ozone/platform/x11/ozone_platform_x11.cc:257] Missing X server or $DISPLAY
  ...The platform failed to initialize.  Exiting.
  exit=1
  ```
  关掉 fuse 之后，同一个二进制不再当 Node 用，而是按 GUI 应用启动。另外，适配器在 initialize 时声明了 `mcpCapabilities: {'http': True, 'sse': True, 'acp': True}`（acp/transcripts/claude-locked.normal.summary.json）。
- 意图要求：在架构图上定下 MCP 的传输方式，二选一：随应用带一个签名的 Node 给 MCP 用；或者改用 ACP 的 http MCP，由 host 或一个 utilityProcess 在本机提供服务，这时要重新说明「只读句柄、不联网」靠什么保证。

## F6 Lynch 的核心估值数字都是推导值，按「每个数字都来自工具调用」的规则会被全部拒绝
- 依据：03 C9「建议里没有任何无出处的数字」，04 §1「校验器拒绝没有引用的数字」；04 §4 的 MCP 工具里没有计算工具。lynch-source §3、§7：Fast Grower 用 PEG，A1 用净负债/EBITDA，B1 用营收增速，这些都是在财报数字上算出来的。
- 命令：`cd cite && python3 -I validator.py`
- 输出：
  ```
  numbers in report: 9 | rejected (no FactId): ['60', '114', '0.53', '10', '-0.47']
  P/E = 60 | growth% = 114.3 | PEG = 0.52 | ND/EBITDA = -0.47
  ```
  P/E、增速、PEG、C 分、杠杆全部被拒。模型自己算的 PEG 是 0.53，正确值是 0.52，这也正是校验器要防的那类错误。
- 意图要求：加一个确定性的计算工具（例如 `metrics_compute`），由它产出 PEG、增速、ROIC、净负债/EBITDA、Block 分，作为带 lineage 的 Fact；或者让校验器接受「由已引用 Fact 按公式推导」的数字，并核对计算结果。

## F7 估值口径切换被记成「价格变动」
- 依据：04 §7「capture 当天用券商的数，其余日期用报价」；§2「拉取失败时视图沿用上一份好快照」。这个测试假设 F1 已经修好（capture 归入当天）。
- 命令：`cd ledger && python3 test_source_switch.py`
- 输出：
  ```
  12-24 total 26074.6200 reported | 12-25 total 26100.360000 quoted
    change: {'reason': 'price', 'key': (1, 1, ''), 'local_price_effect': '25.740000', 'fx_effect': '0.000000'}
    change: {'reason': 'source-missing', 'account_id': '1', 'failure': '2'}
  effects sum 25.740000 == total change 25.740000
  ```
  12-25 港股休市，没有新报价，却报出「价格变动 +25.74」。这笔钱其实是券商标价 101.30 和 Twelve Data 收盘价 101.40 的差。手动账户在上传次日也会遇到同样的情况。
- 意图要求：diff 两边用同一种估值口径，或者新增一个原因（例如「估值来源切换」），不要混进「价格变动」。

## F8 不在中国时区时，07:00 快照可能落在交易时段中间，「美股反映 D-1 收盘」不成立
- 依据：03 已定决定 3「7 点美股已经收盘，A 股和港股还没开盘」，04 §5「美股反映的是 D-1 的收盘」，04 §7「dayTz 默认取 Mac 系统时区」。
- 命令：`cd tz && python3 -I at0700.py`
- 输出（节选）：
  ```
  == 2026-12-16 (Wed)
    Europe/Berlin        US:closed      HK:OPEN 14:00  CN:OPEN 14:00
    America/Los_Angeles  US:OPEN 10:00  HK:closed      CN:closed
    Australia/Sydney     US:OPEN 15:00  HK:closed      CN:closed
  == 2026-07-15 (Wed)
    Europe/London        US:closed      HK:OPEN 14:00  CN:OPEN 14:00
  ```
- 意图要求：这个 app 面向任何地方的投资者，对住在欧洲、美西、澳洲的用户，界面上不能显示「截至 D-1 收盘」这样不成立的标签；「最近一个交易时段」遇到正在进行中的时段该怎么算（会不会天天报过期）要写清楚。或者快照时间按用户实际持有的市场来定默认值。

## F9 要批准的架构图和 N1 冲突：图上写着会连到「我们这边」
- 命令：`grep -o '只有检查应用更新[^<]*' architecture/v1-1-boundary-processes.html; grep -n '不发出任何其他网络请求' 03-spec-v1.md; grep -n '随应用打包的离线代码表' 04-domain-model.md`
- 输出：
  ```
  只有检查应用更新、下载代码表这两件事会连到我们这边。
  138:**N1 本地优先。** 所有数据都在本机。除了用户配置的服务和 AI 提供方，不发出任何其他网络请求。
  299:- **代码库：** A 股和港股的名称查代码用一份随应用打包的离线代码表。……这符合 N1：只访问用户配置过的服务。
  ```
- 意图要求：图、03 和 04 讲同一件事。要么在 N1 里明确写出「检查应用更新」这个例外，并删掉「下载代码表」（04 写的是代码表随应用打包）；要么从图上删掉这一句。
