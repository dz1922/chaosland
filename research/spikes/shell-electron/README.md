# Electron shell spike (throwaway, 2026-12-16)

Throwaway code. Not for reuse. Electron 45.7.0, Amazon Linux 2023, Xvfb, no --no-sandbox anywhere.
Reuses ../acp/node_modules (ACP SDK, claude-agent-acp 0.118.0) and ../acp/stub-mcp.mjs read-only.

Run any scenario: `DISPLAY=:99 MODE=<mode> dbus-run-session -- ./run.sh`

| mode | what | evidence |
|---|---|---|
| chat | locked ACP chat, streams "我最大的持仓是什么？" into the window | evidence/chat.chat.* |
| chat-broken | drops `tools: []`; the tool gate must refuse | evidence/chat.chat-broken.* |
| chat-backstop | gate bypassed + provoking prompt; non-MCP permission requests must be denied | evidence/chat.chat-backstop.* |
| sandbox | untrusted page, self-check inside the page (`SPIKE_NO_CSP=1` = session-filter-only control) | evidence/sandbox*.{json,png}, feature.*.jsonl |
| secrets | safeStorage round trip; `./secrets-test.sh keyring|basic` | evidence/secrets.*.json |
| tray | `./tray-test.sh`: close to tray, 60 s job, click via StatusNotifierItem.Activate | evidence/tray*, job.log |

Measurements: `./measure.sh coldstart|rss` on `dist/linux-unpacked` (from `npx electron-builder --dir --linux`).
System packages added: installed-packages.txt (requested: gtk3 libXScrnSaver ImageMagick libsecret gnome-keyring dbus-x11 xwininfo; the rest are their dependencies).
