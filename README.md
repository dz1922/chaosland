# chaosland

**chaosland** 是一款面向普通人的纯本机 macOS 投资组合与持仓分析应用。

- **纯本机运行，无服务器**：账本、快照、截图与持仓逻辑全部保存在用户自己的 Mac 上。
- **只读不交易**：任何模块均不提供下单、转账或修改外部账户的能力。
- **自带订阅与只读密钥**：使用用户本机已登录的 AI 订阅（Claude / Codex / Copilot）与数据源只读密钥（SnapTrade、OKX / Binance 只读、富途 OpenD、Twelve Data，FMP 可选）；密钥仅存于 macOS Keychain，不进数据库与日志。
- **为非技术用户设计**：界面隐藏 git、命令行、Markdown 等技术概念，所有数字均可追溯出处。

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

- **Node.js**：`>=22.13`（当前本机 macOS 实测 `v22.22.2`，Electron 45 内置 Node `v24.23.0`，CI 运行 Node 24；详见 [docs/decisions/0001-sqlite-library.md](docs/decisions/0001-sqlite-library.md)）。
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

# 5. 运行全部单元测试（核心类型、SQLite 7 项能力、检查框架）
pnpm test

# 6. 输出结构化检查报告表格（含 P0 检查项与 V1/V2 占位状态）
pnpm verify

# 7. 运行 Electron 桌面外壳冒烟测试
#    - macOS：原生运行，校验菜单栏 Tray、双 utilityProcess、socket health（WAL）、MCP 401/令牌鉴权
#    - Linux：自动通过 xvfb-run + dbus-run-session 运行
pnpm smoke

# 8. 本地启动桌面应用占位窗口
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
