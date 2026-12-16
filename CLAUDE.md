# chaosland：给接手会话的项目约定

先读 `docs/handoff/README.md`，它记录当前进度和下一步该做什么。

## 和用户沟通

- 一律用简体中文回复，代码、标识符、路径保持原样。
- 遇到模糊的开局，先查资料（本仓库的 docs、相关仓库），再提问。
- 有些事改起来麻烦或会对外可见：提交和推送代码、合并 PR、发布内容。做之前先问用户，用户已经明确授权的除外。

## 产品前提（已经和用户定下的）

- chaosland 是完全重写。旧项目 houseview、chaosland-kb、chaosland-research 只当经验参考，不迁移它们的代码。
- 产品形态和 T3 Code 一样，是一个纯 macOS 客户端。用户自带 AI 订阅（Claude、Codex、Copilot）和数据源密钥（SnapTrade、OKX/Binance 只读、富途 OpenD、Twelve Data，FMP 可选）。数据只留在用户本机，chaosland 没有服务器。
- 这个 app 要让任何普通人都能用，不是给开发者的工具。git、GitHub、Markdown、命令行这类东西都要藏起来，或者做成默认关闭的选项；界面文字里不出现技术术语。
- v1 不对外公开。v1 可以像 T3 那样，直接用用户本机已登录的 Claude 订阅，但必须守住这些：
  - 只用未经改动的 Claude Code 程序，走 Anthropic 自己的登录流程；
  - chaosland 不碰 Claude 的凭证；
  - 不用 `--hide-claude-auth`。
  对外公开之前，必须先找 Anthropic 销售拿到书面确认，同时核对 Codex 和 Copilot 的条款。
- 硬性关卡：每个大版本（v2、v3）开发前，先给用户看完整的架构图，用户批准后才能开工。v1 已经批准（`docs/product/architecture/`）。
- 基准货币是 USD，显示币种由用户选。第一个专家是 Lynch。快照时间可以设置，默认值按用户持有的市场来选。

## 安全和隐私红线

- 真实的持仓截图和数字只放在 gitignore 掉的 `.private/` 里，永远不提交。文档和测试只用脱敏或虚构的数据，只引用统计结果。
- 密钥只存 macOS Keychain，不进数据库，不进日志。
- 任何地方都不做交易功能。
- 不要打印环境变量（`env`、`printenv`、`/proc/*/environ`）。要确认某个变量在不在，只查它一个。委派任务的说明里不放密钥。
- 配对码、密码这类东西不在聊天里要。需要时用私密输入框（`request_secret`）。

## 工作方式

- 按 lead-split 模式：主会话只负责计划、写任务说明、跟进和决策。实现工作交给 `delegate_task`，并设 `isolation:"worktree"`；只有用户要求时才开顶层线程。
- 只有 Claude 模型可用。需要“另一家模型”的位置（arena、交叉评审、对抗审查）用 `claude-sonnet-5-5` 顶上，并注明这是同一家族，独立性弱一些。
- 每个 PR 只做一件能验证的事。PR 描述用中文，写明新增了哪些检查、跑了哪些、结果如何。合并前至少让一个与作者不同的模型审一遍；涉及账本、AI 锁定、出处校验的 PR，再加一次对抗审查。
- 私有仓库的 PR 用 T3 的 `pull_request_*` 工具操作（`gh` 看不到私有仓库，会返回 404）。相关私有仓库用 SSH 克隆。
- 提交身份：`dz1922 <171011290+dz1922@users.noreply.github.com>`。
- 决策记录在 `docs/product/decisions.tsv`，用 pstack show-me-your-work 的 `log.sh` 追加。

## 文档地图

- `docs/product/03-spec-v1.md`：v1 用户故事 C1–C12，以及决策 1–7。
- `docs/product/04-domain-model.md`：领域模型。第 8 节 A–T 是对抗审查后必须落实的设计条目。
- `docs/product/04b-cognition.md`：用户认知（持仓逻辑）怎么存。
- `docs/product/05-verification.md`：检查项 V1–V17，各自在哪里跑。
- `docs/product/06-plan-v1.md`：P0–P7 开发计划。
- `docs/product/architecture/`：已批准的 v1 架构图（HTML）。
- `docs/product/spikes/`：各次试验的结论。
- `docs/research/audit/`：arena 打分、对抗审查的复现记录、bootstrap 进度。
- `research/spikes/`：可以直接跑的试验代码（已脱敏，只作参考，不是产品代码）。
