# 交接：当前进度和下一步（2026-12-16）

开发从 Linux 服务器（ly-koru）搬到用户的 Mac mini。这份文档让 Mac mini 上的新会话能直接接上。

## 已完成

- 产品设计全部完成，已合并到 main（PR #1）：规格、领域模型、认知存储、检查框架设计、开发计划，以及正式架构图 v1.0。
- 用户已批准架构 v1.0，要求“按顺序逐步都做完”P0–P7。
- 富途 OpenD 装在 Mac mini 上。

## 进行中：P0 骨架和检查框架

- 分支：`t3/v1-p0-skeleton-verification`，提交 `ef46194`，标记为 WIP。原任务做到一半被中断，还没开 PR。
- 已有：
  - pnpm 单仓：`apps/desktop`（Electron 主进程、菜单栏、preload、占位窗口）、`packages/host`（utilityProcess，socket 服务，`db.ts`）、`packages/mcp`（本机 http，带会话令牌）、`packages/kernel`（Decimal、Instant、Currency、Result 及单元测试）、`packages/testkit`。
  - 冒烟测试 `apps/desktop/test/smoke.test.ts`：中断前在 Linux 的 Xvfb 下报告 4 项全过。还没做反向验证（故意弄坏，看它会不会失败）。
- 还缺（对照 `docs/product/06-plan-v1.md` 的 P0 那一行）：
  1. 反向验证冒烟测试。
  2. SQLite 库选型文档 `docs/decisions/0001-sqlite-library.md`，要带实测证据。候选是 `node:sqlite` 和 `better-sqlite3`，要求：
     - 支持 WAL 模式；
     - 第二个进程能只读打开（`mode=ro` 加 `query_only`）；
     - 支持 `recursive_triggers`、`secure_delete`；
     - 支持 FTS5 的 trigram 分词；
     - 能在线备份，或用 `VACUUM INTO`；
     - 在 Electron 45 的 utilityProcess 里能用；
     - 能在 macOS arm64 上构建。
     Mac mini 上可以直接验证最后一项。
  3. 检查框架：`pnpm verify` 输出一张表，每行是检查编号、状态和运行地点；先放 V1、V2 的空壳；另写 `docs/verification/mac-checklist.md`。
  4. CI：`.github/workflows/ci.yml`，依次跑 lint、typecheck、单元测试，以及在 Xvfb 下的 Electron 冒烟测试。
  5. 中文 README。
  6. 开 PR，让 Sonnet 审一遍，再合并。

## 接下来的顺序

P0 → P1 账本核心（用户检查点 1）→ P2 连接器和同步、P3 主界面、P4 AI 运行时并行推进 → P5 截图补录 → P6 持仓逻辑 + Lynch → P7 Mac 打磨。详情见 `docs/product/06-plan-v1.md`。

## 在 Mac mini 上接手

1. 用 SSH 克隆：`git clone git@github.com:dz1922/chaosland.git`，在 T3 里把它加成项目。
2. 新会话会先读 `CLAUDE.md`，再读这份文档。
3. 检出 `t3/v1-p0-skeleton-verification`，执行 `pnpm install`，补完上面 P0 还缺的项。在 Mac 上可以顺带验证：菜单栏图标、utilityProcess、better-sqlite3 或 node:sqlite 的 arm64 构建。
4. 用户的个人偏好（用中文沟通、只有 Claude 模型可用）都已写进 `CLAUDE.md`。服务器上的 Claude 记忆不会自动同步到 Mac mini。
5. 截图样本在服务器的 `.private/` 里，没有上传。P1 检查点需要用户在 Mac 上自己放一份。

## 未决事项

- 用户需要轮换一次之前泄露过的密钥：`GH_TOKEN`、`GH_TOKEN_TRLAB`、`CLOUDFLARE_API_TOKEN`、`CURSOR_ADMIN_KEY`、`SPENDING_API_TOKEN`，以及相关密码。
- 在 Mac mini 上确认富途 OpenD 能拿到 A 股财报，以及历史数据有多深（P2、P6）。
- 在 Mac mini 上用 Codex、Copilot 登录后，补测 ACP（spike 2a 只测了 Claude）。
- 收尾阶段 D：审计决策记录，做一次跨模型的审查回顾。

## 研究资料

- `docs/research/audit/`：arena 打分、对抗审查的逐条复现结果（19 个根因，全部已修进 04 第 8 节）、bootstrap 进度。
- `research/spikes/`：试验代码。已经删掉依赖、构建产物、对话记录、截图和抽取结果，真实证券名称替换成了“示例股票”。
  - `arena-domain/`：三份候选领域模型，以及可执行的验证模型（`verify/test_domain.py`，64 个测试）。
  - `interrogate/`：Sonnet、Opus、Fable 三轮对抗审查的复现脚本。
  - `acp/`：ACP 客户端和桩 MCP。
  - `shell-electron/`：Electron 外壳试验。
  - `screenshot/`：截图抽取（B2）的代码。
  - `lynch/`：Lynch 方法提炼。
