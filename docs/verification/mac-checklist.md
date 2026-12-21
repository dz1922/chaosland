# 真 Mac 核查清单

本清单整理所有依赖真实 macOS（Apple Silicon）环境的检查项，对照 `docs/product/05-verification.md` 中的 **V5、V7、V10、V12、V15、V16**，并记录 P0 阶段在本机 Mac 上已完成的实测项。

> 说明：凡能自动化脚本化的项，随阶段推进逐步并入 `pnpm smoke` 或专门的 Mac 验证脚本；发版前须在真实 Mac 上全部勾选通过。

---

## 0. P0 本机已验证项（macOS arm64 + Electron 45）

- [x] **P0-MAC-1：菜单栏常驻托盘与双 `utilityProcess` 启动（原生冒烟测试）**
  - **检查步骤**：在 macOS 终端运行 `pnpm smoke`（不依赖 Xvfb / D-Bus）。
  - **预期结果**：
    1. 菜单栏真实创建 `Tray` 实例，未销毁且 `tray.getBounds()` 宽高均大于 0；
    2. `chaosland-host` 与 `chaosland-mcp` 作为两个独立 `utilityProcess` 存活；
    3. 窗口通过本机 Unix socket 读取 host 健康状态，`journal_mode = wal`，界面仅展示面向普通人的简洁中文状态「已就绪」；
    4. 公开 `host.sock` 拒绝 `session.open`（返回 `unknown-command`）；MCP 服务对无令牌/伪造令牌/撤销后令牌/过期令牌请求返回 HTTP `401`，凭受控 `parentPort` 签发的会话令牌调用 `health` 返回各自 `sessionId` 与 `queryOnly: true`。
  - **当前状态**：已通过（4/4 通过）。
  - **P0 四项故障注入反向验证记录**（每项单独注入故障运行 `pnpm smoke`，确认测试真实捕获失败并立即恢复源码）：

    | # | 对应测试断言（`apps/desktop/test/smoke.test.ts`） | 故障注入点 | 实测结果 | 退出码 |
    |---|---|---|---|---|
    | 1 | `shows a tray icon`（`inspectTray` 校验 `exists: true`、`destroyed: false` 与 `bounds.width/height > 0`） | `apps/desktop/src/main.ts` 跳过 `createTray()` 赋值 | `inspectTray` 轮询超时失败（`exists: false`） | `1` |
    | 2 | `runs host and mcp as live utility processes`（`utilityProcesses` 校验 `chaosland-host`、`chaosland-mcp` 均存活） | `apps/desktop/src/main.ts` 修改 `mcp` 的 `serviceName` 或不拉起子进程 | 进程名称断言失败 / 启动失败 | `1` |
    | 3 | `delivers host health to the window over the socket`（校验 `#health[data-status="ok"]`、`data-pid` 与 `db.journalMode === "wal"`） | `packages/host/src/db.ts` 注释 `PRAGMA journal_mode = WAL` | `expect(...journalMode).toBe("wal")` 收到 `"delete"` 失败 | `1` |
    | 4 | `rejects session.open on host.sock and enforces MCP session isolation, revocation, and TTL expiry`（校验 401 鉴权、撤销与过期） | `packages/mcp/src/server.ts` 放行未授权请求（绕过 `authorize()` 返回 401） | `expect((await post(sessionA.url, {})).status).toBe(401)` 收到 `200` 失败 | `1` |

- [x] **P0-MAC-2：SQLite（`node:sqlite`）arm64 与 Electron 45 `utilityProcess` 七项能力核验**
  - **检查步骤**：运行 `pnpm test`（执行 `packages/host/test/db.test.ts`）并在 Electron 45.7.0 双 `utilityProcess` 中验证全部 7 项需求（WAL、跨进程只读拒写、`recursive_triggers`、`secure_delete`、FTS5 `trigram`、`VACUUM INTO`/`backup()`、零原生编译）。
  - **预期结果**：Electron 45 内置 Node `v24.23.0` / SQLite `3.54.1` 与本机 Node `v22.22.2` / SQLite `3.51.3` 下 7 项全部通过。
  - **当前状态**：已通过，实测数据记录于 `docs/decisions/0001-sqlite-library.md`。

---

## 1. 后续阶段真 Mac 检查项（对照 05-verification.md）

### V5：合并结果和原始数据对得上（真实账户对账）

- [ ] **V5-MAC：真实券商/交易所只读账户逐行对账**（前置阶段：P2 连接器和同步）
  - **检查步骤**：
    1. 在本机接入真实只读来源（富途 OpenD、SnapTrade、OKX/Binance 只读 key）；
    2. 执行同步后运行对账脚本，将各来源原始返回与合并持仓视图逐行比对；
    3. 截图与真实数字仅放 `.private/`，不提交进仓库。
  - **预期结果**：按各来源精度比对，持仓数量与市值误差为 0；连接异常来源明确标为缺口而非 0。

### V7：AI 被锁住（正式打包与 macOS 环境变量隔离）

- [x] **V7-MAC-1：子进程环境变量白名单检查（合成金丝雀 + 白名单断言脚本）**（前置阶段：P4 AI 运行时）
  - **检查步骤**：
    1. 在受控测试运行前向父进程环境注入虚构的合成金丝雀变量（如 `CHAOSLAND_ENV_CANARY_TEST`），不涉及任何真实用户密钥；
    2. 启动白名单断言脚本，以最小环境变量集拉起受测子进程探针，在探针内部仅对 `Object.keys(process.env)` 与允许白名单集合做差集比对并断言合成金丝雀键不存在；
    3. 脚本仅输出 `PASS` / `FAIL` 结论与多余键名计数，**严禁在终端或日志中打印任何环境变量值、全量 `env` 或对真实进程执行 `ps eww`**。
  - **预期结果**：合成金丝雀变量在子进程环境中不可见，白名单之外的键数量为 0，脚本输出 `PASS` 且退出码为 `0`。
  - **当前状态**：已通过（2026-12-21，`pnpm verify:mac`）。`buildAdapterLaunchConfig` 交给子进程 5 个键，白名单外 0 个；子进程实际看到 6 个键，多出的 1 个是 macOS 对每个新进程自动加的 `__CF_USER_TEXT_ENCODING`（文本编码编号，不是 chaosland 传的），白名单外 0 个；金丝雀不可见。脚本只输出键数，不输出任何值。
- [ ] **V7-MAC-2：关闭 `RunAsNode` 的正式包内跑通 ACP 适配器**（前置阶段：P4 / P7）
  - **检查步骤**：在启用 Electron fuse 关闭 `RunAsNode` 的正式打包应用中，使用随应用分发的签名 Node 启动 Claude、Codex、Copilot 适配器并完成一轮对话。
  - **预期结果**：适配器正常拉起；去除 `tools: []` 时立即终止 agent；诱导执行命令、读文件、联网全部被拒绝；MCP 仅接受本机 HTTP + 有效会话令牌。

### V10：定时任务不重跑、不漏报（真实睡眠唤醒）

- [ ] **V10-MAC：合盖/系统睡眠跨过快照时间后的唤醒补跑**（前置阶段：P2 / P7）
  - **检查步骤**：
    1. 设定临近的快照时间，让 Mac 进入系统睡眠并跨过该时段；
    2. 唤醒 Mac，观察调度日志与同步记录；
    3. 再次在同日内触发睡眠/唤醒或手动同步。
  - **预期结果**：唤醒后自动补跑且仅成功入账一次；不会重复写入同一时段；被跳过的时段在日志中有明确记录。
  - **当前状态**：未在真机睡眠中验证。P7-b2 已接好 `powerMonitor` 的 `resume` / `unlock-screen` → 10 秒防抖 → 内部命令 `system.wake`（需 `ipcAuthToken`）→ 正式与演示账本 `runDueTasks()`，只有当天快照时段确实错过（无已成功的运行、同步不在进行中、本次启动内该时段未补跑过）才补一次 `triggerSync`。判定逻辑由 `apps/desktop/test/p7-macos-polish.test.ts` 覆盖；真实合盖跨时段仍待手测。

### V12：不交易、不乱联网（macOS 运行时网络审计）

- [ ] **V12-MAC：使用 `lsof` 检查 MCP 零外联与 host 出站域名白名单**（前置阶段：P2 / P4）
  - **检查步骤**：
    1. 在同步与 AI 对话运行期间，分别对 `chaosland-mcp` 和 `chaosland-host` 的 PID 执行 `lsof -nP -i -a -p <pid>`；
    2. 核对 MCP 的所有 socket 与 host 的出站目标。
  - **预期结果**：`chaosland-mcp` 仅监听 `127.0.0.1:<随机端口>`，无任何外部网络连接；`chaosland-host` 仅连接用户已配置的数据源域名，无任何未授权出站请求。
  - **当前状态**：部分通过（2026-12-21，`pnpm verify:mac`，空数据目录、未接来源、无 AI 对话）：`chaosland-mcp` 监听 1 个端口且为 `127.0.0.1`，外部连接 0；`chaosland-host` 外部连接 0。同步与 AI 对话进行中的审计仍待手测，因此暂不勾选。

### V15：性能达标（冷启动、内存与每日任务基线）

- [x] **V15-MAC-1：冷启动到首屏渲染耗时 < 2 s**（前置阶段：P3 / P7）
  - **检查步骤**：彻底退出应用后冷启动 5 次，测量从进程启动到主窗口首屏可交互（含合并持仓渲染）的 p95 耗时。
  - **预期结果**：冷启动到首屏 < 2 s。
  - **当前状态**：已通过（2026-12-21，`pnpm verify:mac`，未构建正式包的开发版 Electron，非冒烟模式，临时空数据目录）。5 次冷启动到「已就绪 + 首屏可见 + 工作台可交互」：1126 / 789 / 841 / 766 / 823 ms，p50 823 ms，p95 1126 ms。首次运行曾测得 1558 ms，仍低于 2 s。有持仓数据时的首屏耗时待正式包复测。
- [ ] **V15-MAC-2：日期切换与空闲资源基线**（前置阶段：P3 / P7）
  - **检查步骤**：切换历史日期测量热读与冷读+预热 p95 延迟；记录常驻空闲内存与每日定时任务总耗时基线。
  - **预期结果**：热读 p95 < 100 ms，冷读加预热 p95 < 100 ms；相对基线回退不超过 20%。

### V16：Mac 体验（外壳、安全与发版前打磨）

- [ ] **V16-MAC-1：签名与公证通过**（前置阶段：P7）
  - **检查步骤**：对正式 `.app` / `.dmg`（含随附 Node 与组件）执行 `codesign --verify --deep --strict` 与 `spctl -a -vv`。
  - **预期结果**：签名与公证全部通过，在干净 Mac 上无 Gatekeeper 拦截。
  - **当前状态**：待正式包。本机只读检查（2026-12-21）：Gatekeeper 已开启，`Developer ID Application` 签名身份 0 个，尚未构建 `.app`。全盘加密状态可读取，本机为未开启（引导页会提示打开）。
- [ ] **V16-MAC-2：Keychain 密钥读写与权限弹窗符合预期**（前置阶段：P2 / P7）
  - **检查步骤**：保存、读取、更新、删除数据源 API key，观察 macOS Keychain 授权提示并检查数据库与日志。
  - **预期结果**：密钥只存在 macOS Keychain，不出现在数据库、日志或崩溃报告中；弹窗文案清晰无异常重复弹窗。
- [ ] **V16-MAC-3：菜单栏常驻、隐藏 Dock 图标与开机启动**（前置阶段：P7）
  - **检查步骤**：关闭主窗口观察应用是否驻留菜单栏且隐藏 Dock 图标；开启「开机启动」后重启 Mac 验证。
  - **预期结果**：关闭窗口后后台常驻，点击菜单栏图标可随时唤出；重启后自动随系统启动。
  - **当前状态**：部分通过，暂不勾选。2026-12-21 本机用开发版实测：关窗后窗口隐藏、程序坞图标隐藏（`app.dock.isVisible() === false`）；触发 `activate` 后程序坞图标与窗口一起回来；在「本机设置」关掉「关闭窗口时隐藏程序坞图标」后再关窗，图标保留；`second-instance` 能唤回窗口。「开机自动启动」只在正式安装版可用（开发版显示「安装正式版后可用」），重启验证待正式包。
- [ ] **V16-MAC-4：睡眠后补跑与系统通知**（前置阶段：P2 / P7）
  - **检查步骤**：结合 V10-MAC 睡眠唤醒补跑，确认同步完成后弹出 macOS 原生系统通知。
  - **预期结果**：通知内容简洁无技术术语，点击可打开对应视图。
  - **当前状态**：待真机睡眠验证（见 V10-MAC）。补同步完成后的通知标题为「chaosland · 自动补同步：<状态>」，正文为同步摘要。

---

## 2. 自动化脚本 `pnpm verify:mac`（P7-b2）

`apps/desktop/scripts/verify-mac-readiness.mjs`：先构建，再用一次性临时数据目录（退出时删除）跑真实 app。不打印任何环境变量的值。

| 编号 | 内容 | 2026-12-21 本机结果 |
|---|---|---|
| V7-MAC-1 | 合成金丝雀 + 白名单，经 `buildAdapterLaunchConfig` 拉起探针 | PASS |
| V15-MAC-1 | 非冒烟模式冷启动 ×5，p95 < 2000 ms | PASS（p95 1126 ms） |
| V12-MAC | `lsof -nP -i -a -p <mcpPid>`：只监听 127.0.0.1、零外联；附带 host 外联计数 | PASS（仅空闲状态） |
| V16-FDE | `fdesetup status` 只读 | PASS（可读取；本机未开启） |
| V16-MAC-1 | Gatekeeper、签名身份、是否已有正式包 | PENDING（无签名身份、未打包） |

汇总：`PASS 4 | FAIL 0 | OTHER 1`，退出码 0。
