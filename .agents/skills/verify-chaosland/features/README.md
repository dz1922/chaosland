# chaosland verification map

This directory is the maintained source for verifying the user-facing behavior and runtime guarantees of the chaosland Electron desktop app. Read this index before driving the app, then follow the matching feature file as the recipe.

## Baseline preconditions

- Run `pnpm install --frozen-lockfile && pnpm build && pnpm exec install-electron` so `apps/desktop/dist/`, `packages/host/dist/`, `packages/mcp/dist/`, and the lazily downloaded Electron 45 binary are present for the current checkout.
- Run `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs doctor` and require exit code `0` with `"ok": true`.
- Let each `verify` run allocate its own fresh disposable `CHAOSLAND_DATA_DIR` under the OS temp directory so concurrent runs never share `userData`, `SingletonLock`, `chaosland.db`, or `run/host.sock`.
- Write proof artifacts (`--out`) to a **fresh, non-existent** per-run directory outside the repository (for example `/tmp/chaosland-verify-$(date +%Y%m%d-%H%M%S)-$$-<feature>`), or omit `--out` to let `drive-chaosland.mjs` create an exclusive `0700` temp directory. Reusing an existing directory or passing a symlink fails closed.
- Never run user-visible verification with `CHAOSLAND_SMOKE_TEST=1`, and never drive a user's personal chaosland instance.

## Driving conventions

- Start every recipe from a fresh empty disposable `CHAOSLAND_DATA_DIR` unless the feature specifies a standalone probe.
- Prefer stable user-facing handles (`title: "chaosland"`, role `heading` named `chaosland`, `#health[data-status="ok"]` with text `已就绪`) over coordinates or pixel positions.
- Treat every command in a feature file as literal. Keep quoted names and flags unchanged.
- Drive all mapped features through `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs`.
- On macOS, run the `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify ...` commands directly. On headless Linux without `DISPLAY`, prefix Electron UI feature runs with `CHAOSLAND_ELECTRON_NO_SANDBOX=1 xvfb-run -a dbus-run-session --config-file apps/desktop/test/dbus-session.conf --` (for `sqlite-runtime`, set `CHAOSLAND_ELECTRON_NO_SANDBOX=1` since `run-sqlite-probe.mjs` already wraps Electron in `xvfb-run -a`).
- Never remove `--out` proof artifacts during cleanup; remove only the disposable `CHAOSLAND_DATA_DIR` and spawned processes.

## Proof and skip reporting

- Capture the user action and the resulting state, not only the final screen.
- UI proof includes an ARIA snapshot (`*.aria.txt`), a screenshot (`*.png`) showing the `chaosland` window identity, and `evidence.json`.
- Probe/CLI proof includes the command, stdout, stderr, parsed JSON report, and exit code.
- Side-effect proof verifies files, directory/socket modes (`0700`/`0600`), live utilityProcess PIDs, and `run/host.sock` protocol responses alongside visible UI state.
- Record the feature ID and exact command with every artifact.
- Report an unreachable path with the attempted command and unmet precondition. Do not claim a skipped entry point was verified through another path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order:

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with drive-chaosland` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep internal implementation details out of the map. Name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [Startup and health](./startup-health.md) covers cold launch from an empty data dir, live background services, WAL ledger initialization, and the ready UI state.
- [Window and tray lifecycle](./window-tray-lifecycle.md) covers automated proof of hiding on window close, staying alive in the background, restoring the existing window on relaunch, and clean exit, plus manual macOS verification of OS-native tray menu clicks.
- [Host socket boundary](./host-socket-boundary.md) covers private data/runtime permissions, allowed health queries, rejection of unauthorized socket commands, and preload API / no-Node-globals checks.
- [SQLite runtime](./sqlite-runtime.md) covers Electron 45 dual-process WAL, two-layer read-only enforcement, triggers, `secure_delete`, FTS5 trigram search, and online backups.
