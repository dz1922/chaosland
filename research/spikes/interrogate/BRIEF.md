# Interrogate brief: chaosland v1 design

## Scope (design, no product code exists yet)
Read in full, in ~/chaosland/docs/product/:
- 03-spec-v1.md (stories C1–C11, N1–N4, non-goals, decided product decisions)
- 04-domain-model.md (ledger, invariants, storage, processes; section 7 = post-verification revisions)
- 04b-cognition.md (user theses stored as files + local git history)
- spikes/2a-acp-runtime.md, spikes/2b-screenshot-extraction.md, spikes/3-shell.md
- architecture/v1-*.html (the architecture diagram draft the user will approve; Chinese)
- experts/lynch-source.md (Lynch method and its data needs)
Background (read only if needed): 02-bootstrap-plan.md, decisions.tsv.
Existing throwaway prototypes you may run or extend (copy, do not edit in place):
- ~/chaosland-spikes/arena-domain/verify/ (python executable model of the ledger, tests, bench)
- ~/chaosland-spikes/acp/ (ACP client against claude-agent-acp, stub MCP)
- ~/chaosland-spikes/shell-electron/ (Electron spike; needs Xvfb, see README)

## Intent (restated)
chaosland is a local-first macOS app for ANY ordinary investor (not developers). Like T3 Code it is a pure
client: users bring their own AI subscriptions (Claude/Codex/Copilot via ACP) or API keys, and their own
data keys (SnapTrade, OKX/Binance read-only, Futu OpenD, Twelve Data, optional FMP). No chaosland server;
data never leaves the Mac except to services the user configured. v1 must:
- merge holdings across accounts into a USD ledger (display currency selectable), including accounts
  only available as screenshots (AI transcribes, code validates, user confirms; chat corrections),
- take a 07:00 local snapshot daily and explain the daily change exactly (effects sum to total change),
  never treating a failed fetch as zero and never silently using stale prices,
- show any past day's holdings,
- let the user chat with an AI that is locked to read-only chaosland MCP tools, every number cited,
- run a Lynch expert that reads the user's own per-holding thesis plus financial data and writes
  conclusion/thesis/evidence/risks/falsifiers with cited numbers,
- run user scheduled tasks from a menu-bar resident process, catching up after sleep,
- never trade, keep secrets only in Keychain, and be usable by a non-technical person
  (target: first merged view within 30 minutes of install).

## Brief
Break this design. Prove each finding with a run: a prototype, a probe of the existing spikes, a
failing test against the executable model, or a documented command against a real library/API.
For claims about third-party behavior (ACP adapters, Electron, SQLite, Futu OpenD, SnapTrade,
isomorphic-git, macOS), show the command and output or the exact doc quote with URL you fetched.
Report each finding with: a title, the exact command, the output it printed, and the outcome the
intent requires. Leave out anything you did not run, including style, naming, and risks that need a
future change to matter. No findings is a valid result. Reply in 简体中文.

## Hard rules
- Never print environment variables or secrets (no `env`, `printenv`, `set`, `/proc/*/environ` dumps).
  If you need to check one variable, test for its presence only.
- Do not edit anything under ~/chaosland. Put your work in
  ~/chaosland-spikes/interrogate/<your-label>/.
- Never touch ~/chaosland/.private/ (real user holdings).
- No network calls that need credentials. Public docs fetches are fine.
