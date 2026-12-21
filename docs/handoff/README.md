# 交接：v1 开发已完成（2026-12-21）

`chaosland` v1（P0–P7）的全部工程开发已完成并合并至 `main`（最新提交 `29321ee`，PR #16）。

## 已完成（PR #1 – PR #16）

| 阶段 | PR | 核心交付与检查项 |
|---|---|---|
| 设计与骨架 | #1, #2, #3 | 规格、领域模型、架构图 v1.0、P0 骨架、SQLite ADR（`node:sqlite`）、CI 与 `verify-chaosland` |
| P1 账本核心 | #4, #5, #6, #7 | 只追加 SQLite WAL 账本（V1）、双时态估值与交易日历（V3/V4）、每日变化守恒（V2）、在线备份/清除（V14）与热读性能基准（V15） |
| P4 AI 运行时 | #8 | 隔离 ACP 进程锁定（V7）、14 只读 MCP 工具与数字出处校验（V8） |
| P3 桌面主界面 | #9 | 四维分组、多币种显示、缺口提示、出处抽屉与零术语扫描（V17） |
| P2 连接器与同步 | #10 | 5 个只读数据源回放对账（V5）、持久化时段调度器（V10）、Keychain 密钥隔离（V11）与出站白名单（V12） |
| P5 截图补录 | #11 | 截图文件库（SHA-256）、确定性转写与跨页合并入账（V6） |
| P6 认知与 Lynch | #12, #13 | 持仓逻辑笔记与崩溃安全历史（V13）、彼得·林奇规则打分与离线回归集（V9） |
| P7 桌面整合与打磨 | #14, #15, #16 | 全功能接入与跨模型加固（P7-a）、AI 优先三栏深浅双主题工作台（P7-b1）、macOS 原生生命周期/睡眠持久化补跑/全量文案去 AI 味与 `pnpm verify:mac`（P7-b2） |

## 当前实测基线（`main` @ `29321ee`）

- `pnpm format` / `pnpm build` / `pnpm lint` / `pnpm typecheck`：全部通过
- `pnpm test`：34 个测试文件，**401/401 通过**
- `pnpm verify`：**PASS 22 | FAIL 0 | STUB 0**
- `pnpm smoke`：**8/8 通过**
- `pnpm verify:mac`：**PASS 4 | FAIL 0 | PENDING 1**（冷启动 p95 = **786 ms** < 2000 ms，V7-MAC-1 / V12-MAC / V16-FDE 通过）

## 发版前剩余人工验证项（见 `docs/verification/mac-checklist.md`）

1. **V16-MAC-1（正式打包、Developer ID 签名与公证）**：本机尚未配置 Developer ID 签名身份，也未打出正式 `.app`/`.dmg` 包。
2. **V16-MAC-3（开机自动启动重启复核）**：开发版已验证程序坞隐藏/恢复；开机自启需在正式安装版中重启 macOS 复核。
3. **V10-MAC / V16-MAC-4（真实合盖睡眠补跑与通知）**：持久化时段补跑与并发门闩已由单测与真实 SQLite 覆验，需在本机真实合盖跨过快照时间实测一次。
4. **V12-MAC（真实同步与 AI 对话期间网络审计）**：空闲状态 `lsof` 已通过；接入真实数据源与 AI 会话后需在抓包/网络监视下复核一次。
5. **真实外部联调**：
   - 在本机用真实富途 OpenD 验证 A 股财报与历史深度；
   - 登录 Codex / Copilot 后补测真实 ACP 端到端；
   - 接入 Claude Vision 实图转写后补跑 V6 真图评测。
6. **对外公开前合规门禁**（CLAUDE.md 既定红线）：v1 目前不对外公开；对外公开前必须取得 Anthropic 销售书面确认，并核对 Codex / Copilot 条款。

## 下一步（v2 硬性关卡）

- 每次开启下一个大版本（v2）开发前，必须先产出完整架构图交用户批准，未批准前不动代码。
- 此前遗留的安全提醒：如尚未完成，请轮换曾泄露过的旧凭据（`GH_TOKEN`、`GH_TOKEN_TRLAB`、`CLOUDFLARE_API_TOKEN`、`CURSOR_ADMIN_KEY`、`SPENDING_API_TOKEN`）。

## 常用启动命令

```bash
pnpm start          # 本地交互启动桌面端
pnpm verify         # 22 项离线核心验收（PASS 22 | FAIL 0 | STUB 0）
pnpm smoke          # 8 项 Electron 冒烟测试
pnpm verify:mac     # Mac 真机发版前自检（自动创建并清理临时数据目录）
```
