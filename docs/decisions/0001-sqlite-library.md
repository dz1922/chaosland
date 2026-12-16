# ADR 0001：SQLite 库选型（`node:sqlite` vs `better-sqlite3`）

- 状态：已决定
- 日期：2026-12-16
- 结论：选用 Node 内置模块 **`node:sqlite`**，由 `packages/host/src/db.ts` 统一封装 `openWriter` / `openReader`。

---

## 1. 背景与约束

chaosland 是纯本机 macOS 桌面应用（Electron 45），采用多进程隔离架构：

- 只有 `chaosland-host`（Electron `utilityProcess`）以可写方式打开账本数据库 `chaosland.db`；
- `chaosland-mcp`（Electron `utilityProcess`）及其他辅助读取者只能以只读方式并发访问；
- 账本依赖三层只追加守卫（触发器拦截 `UPDATE`/`DELETE`/`INSERT OR REPLACE`）、清除账户时抹除磁盘残留（`secure_delete`）、持仓逻辑全文检索（FTS5 `trigram`）、以及迁移前后的在线备份与回滚（见 `docs/product/04-domain-model.md` 第 8 节与 `docs/product/05-verification.md` V1、V14）。

候选方案有两个：

1. **`node:sqlite`**：Node.js 内置同步 SQLite 模块（`DatabaseSync`、`backup()`）。
2. **`better-sqlite3`**：社区成熟的原生 C++ 插件（需针对 Node / Electron 的 ABI 编译或拉取预编译二进制）。

按 `docs/handoff/README.md` 要求，选型必须在本机 **macOS arm64 + Electron 45 `utilityProcess`** 环境下逐条实测以下 7 项需求。

---

## 2. 实测环境

| 维度 | Electron 运行时环境（产品运行态） | 本机 CLI / 测试运行态 |
|---|---|---|
| 平台与架构 | `darwin` / `arm64`（Apple Silicon Mac） | `darwin` / `arm64`（Apple Silicon Mac） |
| 运行时 | Electron `45.7.0`（Chrome `156.0.8078.129`） | 本机 Node `v22.22.2`（CI 使用 Node 24） |
| 内置 Node 版本 | `v24.23.0` | `v22.22.2` |
| 内置 SQLite 版本 | `3.54.1` | `3.51.3` |
| 进程隔离方式 | 两个独立 `utilityProcess`（writer + reader） | 主测试进程 + 独立 `child_process`（reader） |

---

## 3. 七项要求逐条实测证据

### 3.1 核验总表

| # | 要求 | `node:sqlite` 实测结果（macOS arm64 + Electron 45） | `better-sqlite3` 对比 |
|---|---|---|---|
| 1 | WAL 模式（`PRAGMA journal_mode = WAL`） | **通过**：`PRAGMA journal_mode` 返回 `"wal"` | 支持 |
| 2 | 第二进程只读打开（`mode=ro` + `PRAGMA query_only = ON`） | **通过**：第二个 `utilityProcess` 并发可读；尝试 `INSERT` 抛 `ERR_SQLITE_ERROR`（`errcode: 8`, `attempt to write a readonly database`） | 支持（`{ readonly: true }` + `PRAGMA query_only = ON`） |
| 3 | `PRAGMA recursive_triggers = ON` 与 `PRAGMA secure_delete = ON` | **通过**：两项均返回 `1`；`INSERT OR REPLACE` 被 `BEFORE DELETE` 触发器拦截；删除后金丝雀字节从 `.db` 清零 | 支持 |
| 4 | FTS5 的 `trigram` 分词 | **通过**：建表成功，中文子串 `"现金流"` 与英文子串 `"arg"` 均准确命中 | 支持 |
| 5 | 在线备份（`backup()` 与 `VACUUM INTO`） | **通过**：`VACUUM INTO` 与 `node:sqlite` 原生 `backup()`（实测拷贝 9 页）均成功，备份库逐行一致 | 支持（`db.backup()` 与 `VACUUM INTO`） |
| 6 | Electron 45 `utilityProcess` 内运行 | **通过**：双 `utilityProcess`（writer pid 24221 / reader pid 24222）零配置直接运行 | 需确保与 Electron 45 对应的 `NODE_MODULE_VERSION` 预编译或重编 |
| 7 | macOS arm64 构建与打包成本 | **零原生编译**：无 `node-gyp`、无 Python/Xcode 工具链依赖、无 Electron ABI 漂移、无额外 `.node` 二进制签名负担 | 每次升级 Electron 大版本都面临预编译滞后或本地 `electron-rebuild`、且需额外对 `.node` 签名公证 |

### 3.2 关键实测原始数据

#### (A) Electron 45.7.0 双 `utilityProcess` 实测摘要（macOS arm64）

主进程通过 `utilityProcess.fork` 先后拉起 `probe-writer` 与 `probe-reader`，实测输出如下：

```json
{
  "electron": "45.7.0",
  "chrome": "156.0.8078.129",
  "node": "24.23.0",
  "arch": "arm64",
  "platform": "darwin",
  "writer": {
    "pid": 24221,
    "node": "v24.23.0",
    "sqliteVersion": "3.54.1",
    "journalMode": "wal",
    "recursiveTriggers": 1,
    "replaceBlocked": "no-delete",
    "secureDelete": 1,
    "canaryCleared": true,
    "ftsZh": ["半导体观察"],
    "ftsEn": ["Apple"],
    "vacuumRows": [{ "id": 1, "name": "alpha" }],
    "backupPages": 9,
    "backupRows": [{ "id": 1, "name": "alpha" }]
  },
  "reader": {
    "pid": 24222,
    "node": "v24.23.0",
    "queryOnly": 1,
    "rows": [{ "id": 1, "name": "alpha" }],
    "writeErr": {
      "code": "ERR_SQLITE_ERROR",
      "errcode": 8,
      "message": "attempt to write a readonly database"
    }
  }
}
```

#### (B) 本机 Node `v22.22.2`（`darwin/arm64`）实测摘要

- `sqlite_version()`: `3.51.3`
- `PRAGMA journal_mode` = `"wal"`，`PRAGMA recursive_triggers` = `1`，`PRAGMA secure_delete` = `1`，`PRAGMA foreign_keys` = `1`
- `INSERT OR REPLACE` 在开启 `recursive_triggers = ON` 后被 `BEFORE DELETE` 触发器阻断
- `secure_delete = ON` + `PRAGMA wal_checkpoint(TRUNCATE)` 后，磁盘 `.db` 文件中的金丝雀字节检测结果由 `true` 变为 `false`
- FTS5 `tokenize='trigram'` 对中文 `"现金流"`、英文 `"arg"`（匹配 `"margin"`）均精准命中
- 独立子进程以 `file://...?mode=ro` + `{ readOnly: true }` + `PRAGMA query_only = ON` 打开，写入立即抛出 `ERR_SQLITE_ERROR`（`errcode: 8`, `attempt to write a readonly database`）
- `VACUUM INTO` 与 `backup()`（拷贝 10 页）均生成完整可读的备份库

上述 6 项核心能力均已固化为自动化单元测试，位于 `packages/host/test/db.test.ts`，随 `pnpm test` 与 `pnpm verify`（检查项 `P0-DB`）在每次提交和 CI 中自动执行。

---

## 4. 为什么不选 `better-sqlite3`

`better-sqlite3` 在纯 Node 服务场景非常优秀，但在 chaosland 的 macOS Electron 桌面场景下存在明显额外成本：

1. **Electron ABI 同步滞后**：Electron 45 使用定制 V8 与较新的 `NODE_MODULE_VERSION`。每次升级 Electron 主版本，若 `better-sqlite3` 尚未发布对应 prebuild，就需要开发者和 CI 现场用 Xcode Command Line Tools + Python + `node-gyp` 编译 `better_sqlite3.node`。
2. **双 ABI 冲突**：本地 `vitest` 运行在系统 Node（如 Node 22 / Node 24），而桌面应用运行在 Electron 内置 Node 24，原生 `.node` 模块在同一 `node_modules` 下无法同时匹配两个不同 ABI，往往被迫引入复杂的双构建或重建脚本。
3. **macOS 签名与公证额外开销**：`better_sqlite3.node` 是原生 Mach-O 动态库，P7 阶段做 macOS Hardened Runtime 签名与公证时需单独处理签名和解压打包（`asarUnpack`）。

相比之下，`node:sqlite` 直接随 Node 和 Electron 内置，零原生依赖、零构建时间、无 ABI 冲突、无额外 Mach-O 签名负担，且经实测 7 项核心能力全部满足。

---

## 5. 运行环境约定与风险缓解

1. **`engines.node` 约定**：根目录 `package.json` 设为 `"node": ">=22.13"`。原因：`node:sqlite` 的 `DatabaseSync` 与 `backup()` 在 Node 22.13+ 可用，当前本机开发环境为 Node `v22.22.2`，而 Electron 45 内置 Node `v24.23.0`、GitHub Actions CI 运行在 Node 24，三者均能无障碍运行全部测试与验证。
2. **关于 `ExperimentalWarning`**：在 Node 22 CLI 中导入 `node:sqlite` 会输出一次 `ExperimentalWarning`（仅提示，不影响退出码和稳定性）；在产品运行态 Electron 45（Node 24）中 `node:sqlite` 已显著成熟且随 Electron 固定版本交付。
3. **可替换性边界**：所有数据库连接创建均收敛在 `packages/host/src/db.ts`（`openWriter` / `openReader`）。如果未来某项 SQLite 编译特性（如自定义扩展或 SQLCipher）迫使更换底层库，只需替换该封装层而不影响账本与业务代码。
