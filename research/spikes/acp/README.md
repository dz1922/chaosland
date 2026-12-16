# ACP spike (throwaway, 2026-12-16)

Throwaway code for bootstrap-plan phase 2a. Not for reuse.

- `stub-mcp.mjs` stdio MCP server, tools get_holdings / get_daily_change (fixed fake data, readOnlyHint).
- `client.mjs <variant> <normal|provoke>` ACP client on @agentclientprotocol/sdk 2.15.0. Logs every JSON-RPC message to `transcripts/<variant>.<prompt>.jsonl`, writes `*.summary.json`, allows only stub-MCP permission requests.
- `check.mjs <summary.json>` checks every number in the answer against the stub data.
- Variants: claude, claude-locked (`_meta.claudeCode.options.tools: []`), claude-manual (`session/set_mode default`), claude-bogus-key, claude-hide-sub (`--hide-claude-auth`), codex, copilot, copilot-notoken.
