# Host socket boundary

Host socket boundary protects the user's local ledger by locking down the data and runtime directories to the current OS user, allowing only public health checks on `run/host.sock`, rejecting session-issuance or malformed commands, and keeping the renderer preload surface minimal (checking via `Reflect.ownKeys(window.chaosland)` that only `health` is exposed — including non-enumerable and Symbol keys — and that `require`, `process`, `module`, `__dirname`, and `__filename` are all `undefined`).

## Sub-features

- `boundary-private-dirs` enforces `0700`, non-symlink, current-user ownership on `CHAOSLAND_DATA_DIR` and `CHAOSLAND_DATA_DIR/run`, and `0600` on `run/host.sock`.
- `boundary-health-allowed` accepts `{ id, cmd: "health" }` on `run/host.sock` and returns `status: "ok"`, `db.journalMode: "wal"`, and `mcp: "attached"`.
- `boundary-session-rejected` rejects `{ id: 1, cmd: "session.open" }` and `{ id: 2, cmd: "session.close" }` on `run/host.sock` with `error.code: "unknown-command"`, and rejects non-JSON payloads with `error.code: "bad-request"`.
- `boundary-preload-surface` checks via `Reflect.ownKeys(window.chaosland)` that all own keys (including non-enumerable and Symbol keys) are strictly `["health"]` (with `typeof window.chaosland.health === "function"`) and that `require`, `process`, `module`, `__dirname`, and `__filename` are all `undefined` (asserted as `preloadApiAndNoNodeGlobals`; this checks the JS global surface and does not independently prove Chromium OS-level sandboxing).

## How to get to it (user POV)

- Start chaosland normally so `chaosland-host` initializes its private data directory and `run/host.sock`.
- Inspect the runtime directory permissions and send commands to `<CHAOSLAND_DATA_DIR>/run/host.sock` (as any local process running under the user account would) while inspecting the `chaosland` window preload surface.

## Driving it with drive-chaosland

Preconditions:

- `pnpm install --frozen-lockfile && pnpm build && pnpm exec install-electron` succeeded on the current checkout.
- `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs doctor` exits `0` with `"ok": true`.
- A fresh, non-existent per-run output directory outside the repository is chosen, e.g. `OUT_DIR="/tmp/chaosland-verify-$(date +%Y%m%d-%H%M%S)-$$-boundary"` (existing directories or symlinks are rejected).

- **Preflight check.** Confirm built protocol and runtime binaries exist. Run `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs doctor`. Exit code `0` and stdout JSON show `"ok": true`.
- **Inspect permissions, socket rejections, and preload global surface.** Launch an isolated instance, inspect `lstat` modes on `dataDir`, `run/`, and `run/host.sock`, query `health`, send unauthorized `session.open`, `session.close`, and malformed JSON frames to `run/host.sock`, verify `Reflect.ownKeys(window.chaosland)` is strictly `["health"]` and `require`/`process`/`module`/`__dirname`/`__filename` are all `undefined`, capture ARIA + screenshot, and clean up.
  - macOS: run `OUT_DIR="/tmp/chaosland-verify-$(date +%Y%m%d-%H%M%S)-$$-boundary" && node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify --feature host-socket-boundary --out "$OUT_DIR"`.
  - Linux (headless): run `OUT_DIR="/tmp/chaosland-verify-$(date +%Y%m%d-%H%M%S)-$$-boundary" && CHAOSLAND_ELECTRON_NO_SANDBOX=1 xvfb-run -a dbus-run-session --config-file apps/desktop/test/dbus-session.conf -- node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify --feature host-socket-boundary --out "$OUT_DIR"`.
  - Observable result: exit code `0` and stdout JSON show `"ok": true`, `assertions.dataDirMode0700: true`, `assertions.runDirMode0700: true`, `assertions.socketMode0600: true`, `assertions.healthAuthorizedAndWal: true`, `assertions.sessionOpenRejected: true`, `assertions.sessionCloseRejected: true`, `assertions.malformedJsonRejected: true`, `assertions.preloadApiAndNoNodeGlobals: true`, `assertions.evidenceNonEmpty: true`, `cleanup.aliveAfterTeardown: []`, `cleanup.teardownUnknown: []`, `cleanup.closeError: null`, and `cleanup.dataDirRemoved: true`.
- **Confirm surviving proof.** Inspect the output directory after cleanup. Run `ls -la "$OUT_DIR"`. Non-empty `evidence.json`, `host-socket-boundary.aria.txt`, and `host-socket-boundary.png` remain on disk.

## Gotchas

- `run/host.sock` uses newline-delimited JSON and handles one request per connection; omitting the trailing `\n` stalls until the server's read timeout fires (`code: "timeout"`).
- On macOS, Unix socket paths cannot exceed ~104 bytes (`sun_path`). Keep temporary `CHAOSLAND_DATA_DIR` paths short (`drive-chaosland.mjs` uses `chaosland-v-XXXXXX` in `os.tmpdir()`).
- Testing full MCP Bearer-token issuance, revocation, and TTL expiry requires the main-to-host `parentPort` control path (`CHAOSLAND_SMOKE_TEST=1`), which is covered by `pnpm smoke` rather than the public `host.sock` boundary.
- `preloadApiAndNoNodeGlobals` measures only the renderer JavaScript global surface (`Reflect.ownKeys(window.chaosland)` and absence of `require`/`process`/`module`/`__dirname`/`__filename`); it does not prove Chromium OS-level sandboxing on its own (especially on headless Linux where `--no-sandbox` may be passed).
- File mode checks (`0700` / `0600`) inspect the real path via `lstatSync`; symlinks fail even if their target has `0700`. Do not reuse an existing `--out` directory.
