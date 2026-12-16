# chaosland reframe：用行业术语重述产品想法

日期 2026-12-16。输入是用户提出的 10 点产品想法（Mac app、connector、本机订阅、截图识别持仓、每日变化、行情 connector、财经前列线、专家 agent、历史和性能、定时任务、对话开发功能）。每个链接都由调研 agent 打开核实过，核实不了的已删掉。

## 先判断：这段描述可能指三种不同的产品

| 可能的问题 | 一个词概括 | 怎么分辨 |
|---|---|---|
| 1. 投资领域的 agent host | agent control plane | 核心价值在「对话 + 运行时 + 扩展」，金融只是领域插件。参照 T3 Code、Paseo。 |
| 2. 个人资产聚合与追踪 | account aggregation / portfolio tracker | 核心价值在「多来源持仓合并成一本准确的账」。参照 Portfolio Performance、Ghostfolio。 |
| 3. AI 投资委员会 | multi-agent advisory | 核心价值在「专家给出观点和建议」。参照 ai-hedge-fund、TradingAgents。 |

我判断最可能是第 1 种，并且以第 2 种作为它的核心数据。理由是第 1、2、10 点描述的都是宿主形态（像 T3 一样的 app、本机订阅、可挂载功能），第 1、3、4、5 点都在讲持仓数据。第 7 点的专家 agent 依赖准确的持仓数据，所以排在后面。

## 12 个术语，按对「做什么」的影响排序

### 1. Agent Client Protocol（ACP）

宿主 app 用同一套 JSON-RPC 协议驱动不同的 coding agent，agent 作为子进程跑在 stdio 上。它对应第 2 点：一个 ACP 客户端就能接上三家 agent。

- 协议本身：[agentclientprotocol.com](https://agentclientprotocol.com)，由 Zed 发起（[zed.dev/acp](https://zed.dev/acp)），[registry](https://agentclientprotocol.com/overview/agents) 列了 57 个 agent。
- GitHub Copilot CLI 原生支持 `copilot --acp`，目前是公开预览（[GitHub 文档](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server)）。
- Codex 通过适配器 [codex-acp](https://github.com/agentclientprotocol/codex-acp) 接入，支持 ChatGPT 登录或 API key。
- Claude 通过适配器 [claude-agent-acp](https://github.com/zed-industries/claude-agent-acp) 接入，底层是 Claude Agent SDK。
- T3 Code 也支持「任何兼容 ACP 的 agent」（[t3code](https://github.com/pingdotgg/t3code)）。

可以这样要求 agent：「chaosland 的 AI 层只实现一个 ACP 客户端，Claude、Codex、Copilot 都当作 ACP agent 来接。」

### 2. BYO subscription 与 BYOK

BYO subscription 指用用户已登录的订阅额度，BYOK（bring your own key）指用户自己填 API key。第 2 点两种都要，但三家对前者的态度不一样。

- Claude：[Agent SDK 文档](https://code.claude.com/docs/en/agent-sdk/overview) 原文是 "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK."，也就是第三方产品应该用 API key。
- Codex：[app-server](https://learn.chatgpt.com/docs/app-server) 的 `account/login/start` 支持 `apiKey`、`chatgpt` 和 `chatgptDeviceCode` 三种方式，另有一个实验性的 `chatgptAuthTokens` 模式，专门给已经管理用户 ChatGPT 登录的宿主 app 用。
- Copilot：[Copilot SDK](https://github.com/github/copilot-sdk)（正在更名为 Microsoft Copilot SDK）需要 Copilot 订阅，也支持 BYOK。

可以这样要求 agent：「把订阅登录和 API key 做成同一个 provider 抽象里的两种认证方式。默认走 API key，订阅登录只在自用模式下打开。」

### 3. 能力型 provider（capability-based connector）

一个 connector 声明自己提供哪些数据能力，而不是按「持仓类」「行情类」分类型。这正是第 5 点问题的答案。

- OpenBB 的 [provider extension](https://docs.openbb.co/odp/python/concepts/extensions) 原文是 "A provider extension supplies data for one or more models"，也就是一个 provider（如 fmp、fred）同时服务多个数据模型。凭证按 provider 存，调用时自动选「第一个凭证齐全的 provider」（[settings](https://docs.openbb.co/odp/python/settings)）。
- 富途 OpenD 一个网关同时提供行情和交易接口，持仓来自 `position_list_query()`（[文档](https://openapi.futunn.com/futu-api-doc/en/trade/get-position-list.html)）。moomoo 是同一套接口（[moomoo 文档](https://openapi.moomoo.com/moomoo-api-doc/en/)）。

可以这样要求 agent：「connector 声明 capabilities: holdings、quotes、macro、content。同一能力有多个来源时，按用户设定的优先级选，失败就降级到下一个。」

### 4. Account aggregation（账户聚合）

通过聚合商一次接入很多券商的只读持仓。对应第 1 点的 SnapTrade。

- [SnapTrade](https://docs.snaptrade.com/docs/terminology) 主要面向 app 开发者：开发者持有 `clientId` 和 `consumerKey`，给每个终端用户注册后保存 `userId` 和 `userSecret`，用户在 Connection Portal 里连接券商。默认的 `read` 连接只能读数据。
- SnapTrade 也有 [Personal API Key](https://docs.snaptrade.com/docs/commercial-api-key)，用来从脚本里读自己的账户。这最接近「用户自己填一个 key」。

可以这样要求 agent：「SnapTrade connector 先支持 Personal API Key 模式。如果以后要分发给别人，再评估商业 key 和 Connection Portal。」

### 5. 交易流水账本与持仓快照（event sourcing）

持仓可以从交易流水推出来，也可以直接记录每次拉到的快照。第 4 点的「每日持仓变化」取决于选哪种。

- Portfolio Performance 定义交易是 "an operation that alters the state of a portfolio"，有 15 种交易类型（[文档](https://help.portfolio-performance.info/en/reference/transaction/)）。
- Martin Fowler 对 event sourcing 的定义：「把应用状态的每次变化记成事件序列」（[原文](https://martinfowler.com/eaaDev/EventSourcing.html)）。

大多数 API 只给当前持仓，不给完整流水，截图更是只有快照。所以 chaosland 更可能是「快照为主、能拿到流水时补上」，每日变化通过对比两个快照算出来。

可以这样要求 agent：「持仓存成按来源、按时间的不可变快照。每日变化是相邻快照的 diff，再标注是价格变动、数量变动还是来源缺失。」

### 6. 双时态（bitemporal）与时点数据（point-in-time）

把「事情发生的时间」和「我们知道这件事的时间」分开存。对应第 8 点的历史记录，也决定专家 agent 回看历史时会不会用到「未来数据」。

- Fowler 的 [bitemporal history](https://martinfowler.com/articles/bitemporal-history.html)：区分 actual time 和 record time，事后更正不会覆盖之前的认知。
- [ALFRED](https://alfred.stlouisfed.org/) 原文是 "retrieve each economic data release (vintage) that was available on a specific date in history"。FRED 宏观数据本身就有修订版本。

可以这样要求 agent：「所有时间序列和快照都带 observed_at 和 recorded_at，查询一律按 as_of 取。」

### 7. Security master（证券主数据）与标的识别

同一只股票在富途、SnapTrade、币安、截图里写法都不一样，需要统一成一个标的身份，才能合并持仓。

- [OpenFIGI](https://www.openfigi.com/api) 把各种代码映射到 FIGI，免费 key 没有日、周、月调用上限。

可以这样要求 agent：「每条持仓先解析成 instrument_id，原始代码保留为 alias。解析不了的进入待确认队列，不能静默合并。」

### 8. 结构化抽取 + 人工确认

第 3 点用截图、文字、文件补持仓。模型按 JSON schema 输出，用户确认后才写进账本。

- Anthropic [structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs) 用 `output_config.format` 约束输出为 JSON schema，文档把「从图片或文本抽取数据」列为用途之一。

可以这样要求 agent：「截图抽取的结果是一份草稿快照，来源标记为 manual。用户逐行确认后才入账。」

### 9. 投资人 persona agent 与多 agent 辩论

第 7 点的专家 agent。GitHub 上已经有现成的做法可以借鉴。

- [virattt/ai-hedge-fund](https://github.com/virattt/ai-hedge-fund)（MIT）：tag v2026.5.9 里有 13 个投资人 persona（Buffett、Munger、Lynch、Graham、Fisher、Druckenmiller、Burry、Ackman、Cathie Wood、Damodaran、Pabrai、Taleb、Jhunjhunwala），当前 main 只剩 Buffett、Munger、Graham、Lynch、Druckenmiller 5 个。所有版本里都没有 Dalio。
- [TauricResearch/TradingAgents](https://github.com/TauricResearch/TradingAgents)（Apache-2.0）：Python 版（v0.2.5）有分析师、多空研究员辩论、交易员、风险辩论和组合经理；当前 TS 版改成了一个规划 agent 加 4 个专家，并且不下单。
- Dalio：[questflowai/investorskills 的 dalio-principles-allweather](https://github.com/questflowai/investorskills/blob/main/skills/dalio-principles-allweather/SKILL.md)（MIT）。步骤是判断增长和通胀所处的象限、判断债务周期阶段、按风险贡献配置、再平衡，输出格式固定为结论、论点、证据、风险、行动、证伪条件、缺失数据。

引用这两个仓库时要钉住 tag，因为它们的主分支都已经改了结构。

可以这样要求 agent：「每个专家是一个 skill 文件：投资框架、必须调用的数据工具、固定的输出格式（含证伪条件和缺失数据）。专家只能通过工具读持仓和行情，不能自己编数字。」

### 10. Model Context Protocol（MCP）

agent 读写 chaosland 数据的内部接口。服务器提供 Tools（可执行函数）、Resources（上下文数据）、Prompts（模板），见 [规范](https://modelcontextprotocol.io/specification)。当前版本 2026-07-28 还有可选扩展 Tasks、Skills over MCP 和 MCP Apps（内嵌 UI），后者和第 10 点直接相关。

可以这样要求 agent：「chaosland 的数据层对 agent 只暴露一个 MCP server：持仓、行情、宏观、内容都是 tools 或 resources，全部只读。」

### 11. Malleable software（可塑软件）

用户自己改造手里的工具，对应第 10 点「对话开发功能并挂载」。

- Ink & Switch 的 [Malleable Software](https://www.inkandswitch.com/essay/malleable-software/)（2025-06）认为大模型带来了新路径，但光靠 AI 生成代码并不能让软件变得可塑，宿主还需要提供可组合的结构。
- 最接近的先例是 Claude Artifacts：用户描述需求，Claude 写出应用（[2025-07](https://claude.com/blog/claude-powered-artifacts)），之后 Artifacts 支持了 MCP 和持久存储（[2025-10](https://claude.com/blog/build-artifacts)）。Google AI Studio 的 Build mode 只能生成独立 app，不能挂进宿主（[介绍](https://blog.google/technology/developers/introducing-vibe-coding-in-google-ai-studio/)）。

可以这样要求 agent：「用户造的功能是一个小页面，只能通过 chaosland 的 MCP 读数据，在沙箱里渲染，带版本，可以一键卸载。」

### 12. Local-first software（本地优先）

数据存在用户自己的机器上，网络是可选的。对应第 8 点的历史和性能，也决定密钥怎么存。

- Ink & Switch 的 [Local-first software](https://www.inkandswitch.com/essay/local-first/)（2019）提出 7 条理想，第一条是 "No spinners"，还有「安全和隐私是默认」「你拥有最终控制权」。

可以这样要求 agent：「所有持仓、快照、对话、报告都存在本机。界面读本地数据，网络请求只在后台更新数据时发生。API key 存 macOS Keychain。」

## 三个相邻领域

### Coding agent 宿主：T3 Code、Paseo、Zed

- **能照搬的**：Paseo 用一个本地 daemon 管理 agent，桌面、手机、网页、CLI 都连到这个 daemon（[paseo](https://github.com/getpaseo/paseo)）。T3 用「provider instance」管理多家 agent。ACP 是现成的多 agent 接入层。
- **不适用的地方**：写代码有 git 作为唯一真相、有测试作为验证。投资研究没有测试，数字的正确性只能靠「所有数字都来自工具调用」来保证。另外，写代码的操作可以撤销，交易不能撤销，所以 chaosland 全程只读。
- **带回来的词**：control plane、daemon、provider instance、ACP。

### 个人资产追踪：Portfolio Performance、Ghostfolio

- **能照搬的**：交易类型的定义、多币种、成本价、收益率计算（TWR、IRR）。[Ghostfolio](https://github.com/ghostfolio/ghostfolio)（AGPLv3）支持导入 BUY、SELL、DIVIDEND、FEE 等活动。
- **不适用的地方**：这两个产品都假设用户自己录入流水，而 chaosland 的数据大多是 API 拉来的快照和截图，流水不完整。
- **带回来的词**：transaction ledger、cost basis、corporate actions、TWR。

### 投研数据终端：OpenBB

- **能照搬的**：provider 抽象、按 provider 存凭证、自动选可用的 provider、跨 provider 统一的数据模型。
- **不适用的地方**：OpenBB 面向分析师查数据，不追踪个人账本，也没有 persona。
- **带回来的词**：provider extension、standardized data model、provider fallback。

## 你没提到但应该关心的

1. **Claude 订阅登录的条款**：上面的原文意味着，如果分发给别人用，就不能让 chaosland 提供 claude.ai 登录。自用和分发需要两套默认值。
2. **标的身份和汇率**：不统一标的、不统一换算成一个基准货币，多来源持仓就合并不起来，每日变化也算不准。
3. **公司行动**：拆股、合股、分红会让快照 diff 误判成「数量变化」。
4. **数字出处**：专家建议里的每个数字都必须来自工具调用。旧项目出现过 GOOG 市盈率被编成 17x、实际是 33x 的情况。
5. **注入风险**：新闻、专家内容、财经前列线文章都是外部文本，可能夹带指令。agent 拿到的工具必须全部只读，并且没有下单能力。
6. **行情数据的再分发条款**：自用没问题；如果以后分发给别人，Twelve Data 等数据源的授权条款需要逐一核实（本文没有核实）。
7. **专家 agent 的评测**：没有一组固定的评测用例，就无法判断「蒸馏出来的巴菲特」是否靠谱，也无法比较两个版本哪个更好。

## 用这些术语重写你的描述

chaosland 是一个 local-first 的 Mac 投资研究工作台，形态是一个 agent control plane。

1. **数据层**：用户添加能力型 connector，每个 connector 声明自己提供的能力（holdings、quotes、macro、content），凭证存在 Keychain。富途 OpenD 同时提供持仓和行情，SnapTrade 用 Personal API Key 聚合券商持仓，OKX、币安提供加密资产持仓，Twelve Data 提供行情，FRED 提供宏观数据，财经前列线是 chaosland 自有的 content connector。
2. **账本**：所有持仓按来源存成不可变、双时态的快照，先经过 security master 统一标的身份。API 拿不到的持仓，由模型从截图、文字、文件做结构化抽取，用户确认后入账。每日变化是相邻快照的 diff，并区分价格、数量和数据缺失三种原因。
3. **AI 层**：通过 ACP 驱动用户本机的 Claude、Codex、Copilot，也支持 BYOK。agent 只通过 chaosland 的只读 MCP server 读数据。
4. **专家 agent**：每个专家是一个 persona skill，参照 ai-hedge-fund、TradingAgents 和 investorskills 的做法，输出格式固定，带证伪条件和缺失数据。用户可以选一个专家单独对话，也可以让多个专家辩论。
5. **定时任务**：由本地 daemon 运行。
6. **加分项**：malleable software。用户在对话里生成的小功能是一个沙箱页面，只能通过 MCP 读数据，带版本，可以随时卸载。
