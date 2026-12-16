# 原型 2a：ACP 运行时

日期 2026-12-16。结论：chaosland 的 AI 层只用一条 ACP 路径，不给 Claude 单独做原生接入。原型代码是一次性的，放在 `~/chaosland-spikes/acp`，用的是官方 SDK `@agentclientprotocol/sdk` 2.15.0。

## 结果

| | Claude（claude-agent-acp 0.118.0） | Codex（codex-acp 2.16.0） | Copilot CLI 1.0.127 |
|---|---|---|---|
| 握手 | 成功 | 成功 | 成功 |
| 认证方式 | `claude-ai-login`、`console-login` | `api-key`、`chat-gpt` | `copilot-login` |
| 挂只读 MCP 并调用 | 成功 | 未测（本机没登录） | 未测（本机没登录） |
| 答案数字 | 6 份记录里 3 份不通过（更正）：回答里的「今天是 12-16」这类日期没有工具出处，校验器没有定义哪些记号算数字。见 04 §8 T | 未测 | 未测 |
| 结论 | VERIFIED | INCONCLUSIVE | INCONCLUSIVE |

没登录时，Codex 和 Copilot 的 `session/new` 都会干净地返回 -32000，提示需要认证。

## Claude 的认证

- adapter 和本机 Claude Code 共用登录凭证，所以能直接用用户的订阅。
- 环境里只要有 `ANTHROPIC_API_KEY`，它就会优先于订阅，而且不会回退到订阅。
- 加上 `--hide-claude-auth` 参数，adapter 就不再提供订阅登录，只能用 API key。**正式版不用这个参数**：Anthropic 条款不允许限制 Claude Code 自带的登录方式，见 03-spec-v1.md「已定的产品决定」第 7 条。

## 工具锁定：默认配置拦不住

1. adapter 默认用 `auto` 模式，由 Claude 自己的分类器批准工具调用。测试中 Bash 和网页搜索都直接执行了，客户端一次权限请求都没收到。
2. 只把内置工具清空也不够。会话里还会剩下 110 个外部工具，来源有用户在 claude.ai 上连的服务、本机插件和 MCP 配置，其中有写操作。
3. 下面三项一起设，会话的工具列表就只剩 chaosland 的两个只读 MCP 工具，整个过程零权限请求：
   - `tools: []`
   - `strictMcpConfig: true`
   - `settingSources: []`
4. 客户端不声明文件和终端能力也没用，agent 会在本地自己执行命令。

Codex 和 Copilot 也有对应的开关，只是本机没登录，没能测试：Codex 用 `read-only` 模式加 `CODEX_CONFIG`，Copilot 用 `--available-tools` 加 `--disable-builtin-mcps`。

## 设计结论

ACP 协议本身没有「只允许这些工具」的标准字段，所以 chaosland 对每家 agent 都要准备一份锁定配置。在这之外再加 4 层保护：

1. **会话前自检。** 每次会话开始时，检查初始化列出的工具清单。只要出现 chaosland 以外的工具，就拒绝运行。
2. **兜底拒绝。** 客户端对所有非 chaosland 工具的权限请求一律拒绝。对 Claude 还要额外切到 `default` 模式，让请求真正发到客户端。
3. **环境变量白名单。** 启动 agent 子进程时只传白名单里的环境变量，否则 `GH_TOKEN`、`ANTHROPIC_API_KEY` 会被悄悄继承并使用。
4. **锁定 adapter 版本。** adapter 的默认行为会随版本变化，所以版本要锁死，并靠第 1 条在每次启动时自检。

## 待解决

1. Codex 和 Copilot 登录后各跑一次，补完 MCP 和工具锁定的验证。可以在 Mac mini 上做。
2. 在严格配置下，Claude 的本机插件仍会加载，比如 slash 命令和 skills。它们从哪里加载、怎么关闭，还没查明。
3. 即使没有工具，Claude Code 的系统提示里仍带着本机信息，测试中出现过内核版本号。
4. 耗时：单独运行 2 次，从启动到回答完成是 11 到 18.6 秒。样本太少，需要在验证框架阶段测出基线。
