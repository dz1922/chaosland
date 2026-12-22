# chaosland

**chaosland** 是一款面向普通人的纯本机 macOS 投资组合与持仓分析应用。所有账本、快照、截图、持仓逻辑和对话记录都只保存在用户自己的 Mac 本机，没有服务端，也不提供任何交易或转账功能。

## 当前交付状态（v1，P0–P7 已合入）

- **核心账本与双时态快照（`packages/ledger`）**：基于 `node:sqlite` 的单写多读 WAL 账本，支持双时态历史查询（`as_of` / `known_at`）、不可变账户标识与公司行动复权、基准币种 `USD` 与多显示币种换算。
- **只读连接器与每日定时同步（`packages/connectors`）**：支持 OKX、Binance、SnapTrade、富途 / moomoo 本机行情程序与 Twelve Data（FMP 可选）；接入前强制只读权限审计，检测到交易/转账权限即拒绝保存或停用；支持手工与每日快照同步。
- **截图识别与补录（`packages/screenshot`）**：支持上传券商持仓截图、人工逐行核对与单次整单覆盖入账，自动纳入持仓总览与净值曲线。
- **持仓逻辑与历史版本（`packages/cognition`）**：为每只标的保存买入理由、核心假设、证伪条件、卖出条件与复看提醒，支持全文检索、修订历史对比/恢复及 AI 修订建议（需用户确认）。
- **本机 AI 顾问与数字出处校验（`packages/ai`、`packages/mcp`）**：调用用户本机已登录的 Claude / Copilot 订阅，经只读 MCP 读取账本数据；提供林奇（Lynch）个股评估、定时分析任务与侧栏问答，并执行严格的数字出处校验（含阿拉伯数字、中文大小写数字、百分比与量词）。
- **macOS 桌面端工作台（`apps/desktop`、`packages/host`）**：Electron 45 菜单栏托盘常驻、正式/演示账本完全隔离、可折叠三栏 AI 协作工作台、密钥仅存 macOS Keychain、支持开机自启/托盘隐藏、离线备份与恢复。
- **非公开 v1 边界**：v1 仅用于本机与受控内测，不对外公开发布。

## 本机安全边界说明

- **应用级会话令牌授权**：`chaosland-mcp` 仅监听 `127.0.0.1:<随机端口>`，且仅接受由 Electron 主进程通过受控 `parentPort` 向 `chaosland-host` 申请签发的 Bearer 会话令牌（带默认 30 分钟 TTL 过期、常量时间摘要校验与即时撤销，公开 `host.sock` 不提供会话签发命令）。
- **密钥与只读边界**：数据源密钥仅保存在 macOS Keychain，不进数据库与日志；任何模块均不包含下单、撤单或资金划转接口。
- **操作系统级文件权限隔离**：数据目录与私有运行目录（`0700`，启动前校验非符号链接与当前用户所有）及 `host.sock`（`0600`）依赖 macOS 本机用户权限隔离其他系统用户。

---

## 仓库目录结构

```text
chaosland/
├── apps/
│   └── desktop/          # Electron 45 桌面主进程、preload、静态工作台界面、服务编排与打包脚本
├── packages/
│   ├── kernel/           # 不可变值类型（Decimal、Instant、Currency、Result）与通用工具
│   ├── ledger/           # 双时态 SQLite 账本、快照、汇率、公司行动、备份与恢复
│   ├── connectors/       # 只读券商/交易所/行情连接器、权限审计与定时同步引擎
│   ├── screenshot/       # 券商截图识别、草稿校验与入账转换
│   ├── cognition/        # 持仓逻辑文档存储、全文检索、版本历史与修订建议
│   ├── ai/               # 本机 AI 适配器、林奇专家引擎、数字出处校验与定时研究任务
│   ├── host/             # 账本宿主进程（utilityProcess，唯一可写 SQLite 连接与 Unix socket）
│   ├── mcp/              # 本机只读 MCP HTTP 服务（127.0.0.1 + 会话令牌鉴权）
│   └── testkit/          # 结构化检查报告器（V1–V17）、脱敏示例数据与只读模拟连接器
├── verify/               # 形式化属性检查脚本与验证台账（ledger.tsv）
├── docs/
│   ├── decisions/        # 架构与选型决策记录（ADR）
│   ├── handoff/          # 会话交接与当前进度
│   ├── product/          # v1 规格、领域模型、验证框架、开发计划与已批准架构图
│   ├── research/         # 前期研究与对抗审查复现记录
│   └── verification/     # 真 Mac 核查清单（mac-checklist.md）
├── research/             # 前期试验代码（已脱敏，仅作经验参考，非产品代码）
└── .github/workflows/    # GitHub Actions CI 配置
```

---

## 运行环境要求

- **操作系统**：macOS（桌面打包面向 Apple Silicon `arm64`；CI 同步在 Linux 下跑核心与 xvfb 桌面冒烟）。
- **Node.js**：`>=22.18`（内置 `node:sqlite` 及 `backup()`，Electron 45 内置 Node 24；详见 [docs/decisions/0001-sqlite-library.md](docs/decisions/0001-sqlite-library.md)）。
- **包管理器**：`pnpm`（`packageManager: pnpm@12.15.0`）。

---

## 本地开发、验证与打包命令

```bash
# 1. 安装依赖
pnpm install

# 2. 编译全部工作区包
pnpm build

# 3. 代码格式与静态检查（Biome）
pnpm lint

# 4. 严格类型检查
pnpm typecheck

# 5. 运行全部单元测试（kernel / ledger / connectors / screenshot / cognition / ai / host / mcp / desktop）
pnpm test

# 6. 输出结构化检查报告（V1–V17）
pnpm verify

# 7. 运行真实 Electron 桌面端冒烟测试（含界面交互、账本隔离与安全边界）
pnpm smoke

# 8. 复跑 Electron 45 双 utilityProcess SQLite 选型探针
pnpm probe:sqlite

# 9. 本地启动桌面应用
pnpm start

# 10. 真 Mac 专项检查（冷启动 p95、子进程环境变量隔离、MCP 回环与打包签名核验）
pnpm verify:mac

# 11. 本地打包 macOS Apple Silicon 安装包（输出至 release/：.app、.zip、.dmg、latest-mac.json）
pnpm release:mac

# 12. 仅生成 .app 与更新 .zip（跳过 .dmg）
pnpm package:mac
```

### 私有 GitHub Actions 打包（macOS arm64）

仓库提供 [.github/workflows/release-mac.yml](.github/workflows/release-mac.yml)，在 Apple Silicon runner（`macos-15`）上先跑完整校验（`lint`、`typecheck`、`test`、`verify`、`smoke`），再构建 `.dmg`、`.zip`、`latest-mac.json` 与 `SHA256SUMS.txt`：

- **手动触发（`workflow_dispatch`）**：在 Actions 页面手动运行，默认上传为 30 天保留的 Workflow Artifact；勾选 `create_release` 时额外写入私有 **Draft** GitHub Release。
- **标签触发（`vX.Y.Z`）**：推送 `v1.0.0` 等语义化标签时自动构建并写入私有 **Draft** GitHub Release（不会自动公开发布）。
- **签名**：默认使用本地 `ad-hoc` 签名并做 `codesign --verify --deep --strict` 校验；如配置 `APPLE_CERT_P12_BASE64`、`APPLE_CERT_PASSWORD`、`APPLE_SIGNING_IDENTITY` 三个私有 Secrets，则自动切换为 Developer ID 签名。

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
