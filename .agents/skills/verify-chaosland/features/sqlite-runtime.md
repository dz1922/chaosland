# SQLite runtime

SQLite runtime verifies that chaosland's built-in `node:sqlite` database engine inside Electron 45 dual `utilityProcess` workers supports WAL concurrency, two-layer read-only protection for AI/MCP readers, append-only trigger safety, `secure_delete` byte scrubbing, CJK/Latin FTS5 trigram search, and online backups without native addons.

## Sub-features

- `sqlite-wal-dual-process` runs distinct writer and reader Electron 45 `utilityProcess` workers concurrently over a WAL-mode database.
- `sqlite-two-layer-readonly` blocks reader writes both under `PRAGMA query_only = ON` (layer 1, `SQLITE_READONLY` errcode `8`) and after `PRAGMA query_only = OFF` via `mode=ro` + `readOnly: true` (layer 2, errcode `8`).
- `sqlite-triggers-and-secure-delete` enables `recursive_triggers = ON` (blocking `INSERT OR REPLACE` via `BEFORE DELETE` trigger) and `secure_delete = ON` (zeroing deleted canary bytes in the main `.db` file after `wal_checkpoint(TRUNCATE)`).
- `sqlite-fts5-trigram` matches both Chinese (`"现金流"` -> `半导体观察`) and English (`"arg"` -> `Apple`) substrings via FTS5 `tokenize='trigram'`.
- `sqlite-online-backup` produces consistent readable copies via both `VACUUM INTO` and `node:sqlite` `backup()`, loaded as a built-in module with zero native compilation.

## How to get to it (user POV)

- Run `pnpm probe:sqlite` from the repository root to execute the reproducible Electron 45 dual-`utilityProcess` 7-item SQLite verification probe.

## Driving it with drive-chaosland

Preconditions:

- `pnpm install --frozen-lockfile && pnpm build && pnpm exec install-electron` succeeded in the repository root.
- `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs doctor` exits `0` with `"ok": true`.
- A fresh, non-existent per-run output directory outside the repository is chosen, e.g. `OUT_DIR="/tmp/chaosland-verify-$(date +%Y%m%d-%H%M%S)-$$-sqlite"` (existing directories or symlinks are rejected).

- **Preflight check.** Confirm Node `>=22.18` and Electron 45 binary are installed. Run `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs doctor`. Exit code `0` and stdout JSON show `"ok": true`.
- **Run dual-utilityProcess SQLite probe.** Execute `pnpm probe:sqlite` in its own detached process group via `drive-chaosland.mjs`, capture stdout/stderr, parse the JSON probe report, verify clean process-group teardown, and assert all ADR 0001 runtime invariants.
  - macOS: run `OUT_DIR="/tmp/chaosland-verify-$(date +%Y%m%d-%H%M%S)-$$-sqlite" && node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify --feature sqlite-runtime --out "$OUT_DIR"`.
  - Linux (headless): run `OUT_DIR="/tmp/chaosland-verify-$(date +%Y%m%d-%H%M%S)-$$-sqlite" && CHAOSLAND_ELECTRON_NO_SANDBOX=1 node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify --feature sqlite-runtime --out "$OUT_DIR"` (`run-sqlite-probe.mjs` automatically wraps Electron in `xvfb-run -a`; wrapping with `xvfb-run -a dbus-run-session --config-file apps/desktop/test/dbus-session.conf --` is not required here).
  - Observable result: exit code `0` and stdout JSON show `"ok": true`, `assertions.walEnabled: true`, `assertions.readerLayer1Blocked: true`, `assertions.readerLayer2Blocked: true`, `assertions.recursiveTriggersAndSecureDelete: true`, `assertions.fts5TrigramCjkAndLatin: true`, `assertions.onlineBackupsVerified: true`, `assertions.distinctUtilityProcesses: true`, `assertions.builtinNodeSqlite: true`, `assertions.processGroupClean: true`, `assertions.stderrLogExists: true`, `cleanup.processGroupStatus: "clean"`, `cleanup.aliveAfterTeardown: []`, `cleanup.teardownUnknown: []`, `cleanup.closeError: null`, and `observed.checksPassed: 7` on macOS arm64 (`6` on non-arm64/non-macOS hosts).
- **Confirm surviving probe artifacts.** Inspect the output directory. Run `ls -la "$OUT_DIR"`. Non-empty `evidence.json`, `sqlite-probe.stdout.txt`, and `sqlite-probe.report.json` exist on disk, and `sqlite-probe.stderr.txt` exists (may be empty on success).

## Gotchas

- `pnpm probe:sqlite` invokes `pnpm build` before running Electron, so stdout contains pnpm/tsc header lines before the JSON report; parse from the JSON block rather than calling `JSON.parse` on raw stdout.
- On non-macOS or non-arm64 hosts (such as Linux x86_64 CI), `macosArm64Verified` is `false` and `checksPassed` is `6` instead of `7`; the 7th item (Apple Silicon verification) requires running on an Apple Silicon Mac.
- On headless Linux, `apps/desktop/test/run-sqlite-probe.mjs` automatically wraps Electron in `xvfb-run -a` and passes `--no-sandbox` when `CI` or `CHAOSLAND_ELECTRON_NO_SANDBOX=1` is set; missing `xvfb-run` or `xauth` causes spawn failure.
- The probe creates and removes its own temporary database directory (`chaosland-sqlite-probe-*` in `os.tmpdir()`); verify `evidence.json` reports exit code `0`, `cleanup.processGroupStatus: "clean"`, `cleanup.aliveAfterTeardown: []`, and `cleanup.teardownUnknown: []`.
- Do not reuse an existing `--out` directory; `drive-chaosland.mjs` fails closed if `--out` already exists or follows a symlink.
