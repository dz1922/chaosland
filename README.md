# chaosland

**chaosland** 是一款面向普通人的纯本机 macOS 投资组合与持仓分析应用。

## 当前交付状态（P0）与 v1 目标区分

- **当前 P0 已交付（本分支）**：
  - 纯本机 Electron 45 桌面外壳占位界面（菜单栏常驻托盘、最小状态窗口）、`chaosland-host` 与 `chaosland-mcp` 双 `utilityProcess` 进程骨架；
  - `node:sqlite` 双层只读 / WAL / 触发器 / FTS5 / 备份能力核验与选型 ADR；
  - 核心不可变值类型（`Decimal`、`Instant`、`Currency`、`Result`）、结构化检查报告器（`pnpm verify`）、脱敏示例数据与只读模拟连接器、以及跨平台 Electron 冒烟测试（`pnpm smoke`）。
  - 尚未包含真实账本表结构、数据源连接器、持仓视图界面、截图补录或 AI 顾问对话。
- **v1 目标能力（按 P1–P7 推进）**：
  - **纯本机运行，无服务器**：账本、快照、截图与持仓逻辑全部保存在用户自己的 Mac 上。
  - **只读不交易**：任何模块均不提供下单、转账或修改外部账户的能力。
  - **自带订阅与只读密钥**：使用用户本机已登录的 AI 订阅（Claude / Codex / Copilot）与数据源只读密钥（SnapTrade、OKX / Binance 只读、富途 OpenD、Twelve Data，FMP 可选）；密钥仅存于 macOS Keychain，不进数据库与日志。
  - **为非技术用户设计**：界面隐藏 git、命令行、Markdown 等技术概念，所有数字均可追溯出处。

## 本机安全边界说明

- **应用级会话令牌授权**：`chaosland-mcp` 仅监听 `127.0.0.1:<随机端口>`，且仅接受由 Electron 主进程通过受控 `parentPort` 向 `chaosland-host` 申请签发的 Bearer 会话令牌（带默认 30 分钟 TTL 过期、常量时间摘要校验与即时撤销，公开 `host.sock` 不提供会话签发命令）。该机制用于约束各 AI 会话的最小调用范围与生命周期。
- **操作系统级文件权限隔离**：数据目录与私有运行目录（`0700`，启动前校验非符号链接与当前用户所有）及 `host.sock`（`0600`）依赖 macOS 本机用户权限隔离其他系统用户；它不能防御已获得同一 macOS 登录用户完整权限的恶意进程。数据源密钥与敏感凭证须存于受系统授权保护的 macOS Keychain，正式打包阶段（P7）再辅以 Hardened Runtime 签名与公证。

---

## 仓库目录结构

```text
chaosland/
├── apps/
│   └── desktop/          # Electron 45 主进程（菜单栏 Tray、窗口、preload 与跨平台冒烟测试）
├── packages/
│   ├── host/             # 账本宿主进程（utilityProcess，唯一可写 SQLite 连接与 Unix socket 服务）
│   ├── mcp/              # 本机只读 MCP 服务（utilityProcess，127.0.0.1 HTTP + 会话令牌鉴权）
│   ├── kernel/           # 核心不可变值类型（Decimal、Instant、Currency、Result）
│   └── testkit/          # 检查报告器（pnpm verify）、脱敏示例数据、只读模拟连接器与 V1/V2 空壳
├── docs/
│   ├── decisions/        # 架构与选型决策记录（如 0001-sqlite-library.md）
│   ├── handoff/          # 会话交接与当前进度
│   ├── product/          # v1 规格、领域模型、验证框架、开发计划与已批准架构图
│   ├── research/         # 前期研究与对抗审查复现记录
│   └── verification/     # 真 Mac 核查清单（mac-checklist.md）
├── research/             # 前期试验代码（已脱敏，仅作经验参考，非产品代码）
└── .github/workflows/    # GitHub Actions CI 配置
```

---

## 运行环境要求

- **Node.js**：`>=22.18`（Node 22.18 起默认开启 `.ts` 类型剥离且内置 `node:sqlite` 的 `backup()`；当前本机 macOS 实测 `v22.22.2`，Electron 45 内置 Node `v24.23.0`，CI 运行 Node 24；详见 [docs/decisions/0001-sqlite-library.md](docs/decisions/0001-sqlite-library.md)）。
- **包管理器**：`pnpm`（`packageManager: pnpm@12.15.0`）。

---

## 本地开发与验证命令

```bash
# 1. 安装依赖
pnpm install

# 2. 编译 TypeScript 项目引用
pnpm build

# 3. 代码格式与静态检查（Biome）
pnpm lint

# 4. 严格类型检查
pnpm typecheck

# 5. 运行全部单元测试（核心类型、SQLite 能力、Host 协议、MCP 会话、检查框架）
pnpm test

# 6. 输出结构化检查报告表格（含 P0 检查项与 V1/V2 占位状态；缺跑或跳过非空壳用例会判 FAIL）
pnpm verify

# 7. 运行 Electron 桌面外壳冒烟测试
#    - macOS：原生运行，校验菜单栏 Tray、双 utilityProcess、socket health（WAL）、host.sock 拒绝 session.open 与 MCP 令牌隔离/撤销/TTL
#    - Linux：自动通过 xvfb-run + dbus-run-session（使用文件系统 socket 配置 apps/desktop/test/dbus-session.conf）运行
pnpm smoke

# 8. 一键复跑 Electron 45 双 utilityProcess SQLite 7 项选型探针（ADR 0001 证据复现）
pnpm probe:sqlite

# 9. 本地启动桌面应用占位窗口
pnpm start
```

---

## 核心设计文档入口

- 当前进度与交接：[docs/handoff/README.md](docs/handoff/README.md)
- v1 产品规格（用户故事 C1–C12）：[docs/product/03-spec-v1.md](docs/product/03-spec-v1.md)
- 领域模型与对抗审查条目 A–T：[docs/product/04-domain-model.md](docs/product/04-domain-model.md)
- 持仓逻辑与认知存储：[docs/product/04b-cognition.md](docs/product/04b-cognition.md)
- 检查框架（V1–V17）：[docs/product/05-verification.md](docs/product/05-verification.md)
- 分阶段开发计划（P0–P7）：[docs/product/06-plan-v1.md](docs/product/06-plan-v1.md)
- 已批准的 v1 架构图：[docs/product/architecture/](docs/product/architecture/)
- SQLite 库选型与实测证据：[docs/decisions/0001-sqlite-library.md](docs/decisions/0001-sqlite-library.md)
- 真 Mac 核查清单：[docs/verification/mac-checklist.md](docs/verification/mac-checklist.md)
