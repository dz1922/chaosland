export type CheckLocation = "CI" | "Mac" | "Human";

export type CheckStatus = "PASS" | "FAIL" | "STUB";

export type CheckDefinition = {
  readonly id: string;
  readonly description: string;
  readonly location: CheckLocation;
  readonly stub?: boolean;
  readonly stubTestName?: string;
  readonly expectedModules: readonly string[];
  readonly requiredTests?: readonly string[];
  readonly matchModule: (relativeModuleId: string) => boolean;
  readonly matchTestName?: (fullName: string) => boolean;
};

export type CheckRow = {
  readonly id: string;
  readonly description: string;
  readonly status: CheckStatus;
  readonly location: CheckLocation;
  readonly note?: string;
};

export const REGISTERED_CHECKS: readonly CheckDefinition[] = [
  {
    id: "P0-KERNEL",
    description: "核心值类型、BigInt Decimal 精确算术与 SafeError 脱敏",
    location: "CI",
    expectedModules: [
      "packages/kernel/test/currency.test.ts",
      "packages/kernel/test/decimal.test.ts",
      "packages/kernel/test/decimal-math.test.ts",
      "packages/kernel/test/domain.test.ts",
      "packages/kernel/test/instant.test.ts",
    ],
    matchModule: (id) => id.startsWith("packages/kernel/test/"),
  },
  {
    id: "P0-DB",
    description: "SQLite 能力核验（WAL / 双层只读 / 触发器 / FTS5 / 备份）",
    location: "CI",
    expectedModules: ["packages/host/test/db.test.ts"],
    matchModule: (id) => id === "packages/host/test/db.test.ts",
  },
  {
    id: "P0-HOST",
    description: "Host socket 协议校验、私有目录边界与会话超时回收",
    location: "CI",
    expectedModules: ["packages/host/test/server.test.ts"],
    matchModule: (id) => id === "packages/host/test/server.test.ts",
  },
  {
    id: "P0-MCP",
    description: "MCP 会话令牌鉴权、并发隔离、异步撤销重验与 TTL 过期",
    location: "CI",
    expectedModules: ["packages/mcp/test/server.test.ts"],
    requiredTests: [
      "MCP HTTP session authorization, revocation, and TTL expiry > re-verifies session instance identity across async tool completion and rejects replaced or revoked sessions",
      "MCP HTTP session authorization, revocation, and TTL expiry > [Important 1 / Important 5] re-verifies session instance in async catch path without leaking exception text and audits unknown/unauthorized tool calls",
    ],
    matchModule: (id) => id === "packages/mcp/test/server.test.ts",
  },
  {
    id: "P0-TESTKIT",
    description: "检查框架、模拟连接器与脱敏示例数据",
    location: "CI",
    expectedModules: ["packages/testkit/test/testkit.test.ts"],
    matchModule: (id) => id === "packages/testkit/test/testkit.test.ts",
  },
  {
    id: "P1-MIGRATE",
    description: "账本迁移在线备份/回滚与类型化只追加仓储",
    location: "CI",
    expectedModules: ["packages/ledger/test/migrate-and-repo.test.ts"],
    matchModule: (id) => id === "packages/ledger/test/migrate-and-repo.test.ts",
  },
  {
    id: "V1",
    description: "只追加真的不可改（三层触发器、全唯一约束、封口、跨账户更正与 purge_grant）",
    location: "CI",
    expectedModules: ["packages/ledger/test/v1-append-only.test.ts"],
    matchModule: (id) => id === "packages/ledger/test/v1-append-only.test.ts",
  },
  {
    id: "V2",
    description: "每日变化的各项之和精确等于总额变化（1000 轮随机 Decimal Inexact 性质测试与 §8-D/E/F）",
    location: "CI",
    expectedModules: ["packages/ledger/test/v2-daily-change.test.ts"],
    requiredTests: [
      "[V2] daily change decomposition, §8-D/E/F & 1,000-round Decimal Inexact property tests > conserves USD, display-fx (§8-E), and largest-remainder display rounding (§8-F) with zero error across 1,000 randomized rounds",
    ],
    matchModule: (id) => id === "packages/ledger/test/v2-daily-change.test.ts",
  },
  {
    id: "V3",
    description: "失败不当 0、过期要显示（交易日历、D 日槽位/补跑、partial 沿用、sourceAsOf、拆股与各类缺口）",
    location: "CI",
    expectedModules: ["packages/ledger/test/calendar.test.ts", "packages/ledger/test/v3-gaps-and-staleness.test.ts"],
    matchModule: (id) =>
      id === "packages/ledger/test/calendar.test.ts" || id === "packages/ledger/test/v3-gaps-and-staleness.test.ts",
  },
  {
    id: "V4",
    description: "双时态可复现（固定 ViewKey + ViewPolicy 重算结果逐字节一致）",
    location: "CI",
    expectedModules: ["packages/ledger/test/v4-bitemporal-reproducibility.test.ts"],
    matchModule: (id) => id === "packages/ledger/test/v4-bitemporal-reproducibility.test.ts",
  },
  {
    id: "V5",
    description: "连接器对账（5 数据源回放落账后数量与原始币种市值零误差、partial/sourceAsOf 与行情降级）",
    location: "CI",
    expectedModules: ["packages/connectors/test/v5-reconciliation.test.ts"],
    requiredTests: [
      "[V5] 5-source replay reconciliation, partial buckets, sourceAsOf & price router failover > syncs all 5 replay sources into SQLite ledger and reconciles every position quantity and native value with zero error",
      "[V5] 5-source replay reconciliation, partial buckets, sourceAsOf & price router failover > handles partial bucket failure (OKX earn), stale SnapTrade sourceAsOf (§8-L), and PriceSourceRouter failover (C3)",
    ],
    matchModule: (id) => id === "packages/connectors/test/v5-reconciliation.test.ts",
  },
  {
    id: "V6",
    description:
      "截图抄写不会悄悄读错。离线自动验收覆盖：真实合成 PNG 图片（清晰/模糊/有损压缩/裁掉最后一行/缩到 40% 与 28%/整图重度模糊）→ 截图文件库（SHA-256 校验）→ 确定性 B2 图像转写 → 解析/校验/跨页合并/带行号锚点的补丁/入账全链路，静默错读为 0；另含符号级退化模拟、变异测试、对抗审查 9 项回归与文件库加固。不含真实外部多模态大模型（Claude Vision）的实图转写，那部分在接入桌面端视觉调用后由手工/夜间评测补跑",
    location: "CI",
    expectedModules: [
      "packages/screenshot/test/v6-screenshot-import.test.ts",
      "packages/screenshot/test/screenshot-units.test.ts",
      "packages/screenshot/test/v6-review-regressions.test.ts",
      "packages/screenshot/test/blob-store-hardening.test.ts",
    ],
    requiredTests: [
      "[V6] screenshot import: B2 transcription, deterministic checks, §8-P multi-page drafts & guarded patches > synthetic degradation eval (clear, blur, compress, crop, 40%/28% small fonts, unreadable) has zero silent misreads and flags every illegible cell as pending",
      "[V6] screenshot import: B2 transcription, deterministic checks, §8-P multi-page drafts & guarded patches > real PNG degradation eval: PNG bytes → BlobStore → B2 image transcription → parse/validate/merge keeps silent misreads at 0, flags every blurred/small cell pending, catches the cropped row and asks to re-upload an unreadable image",
      "[V6] adversarial review regressions (P5-a) > #1 digits split by spaces never merge, currency markers are extracted, a stated row currency never falls back to the header, and conflicts block the row",
      "[V6] adversarial review regressions (P5-a) > #2 cross-page duplicates need the same currency, and removing a page rebuilds every row from the remaining pages' own rows",
      "[V6] adversarial review regressions (P5-a) > #3 JSON patches are anchored to the stable lineNo: a stale patch on a same-name same-qty row never lands on its twin",
      "[V6] adversarial review regressions (P5-a) > #4 every read hands out an independent, deeply frozen snapshot that cannot touch the workspace",
      "[V6] adversarial review regressions (P5-a) > #5 an unreadable 'other' column blocks its row, and the weight sum states which basis it uses and never calls 120% ≈ 100%",
      "[V6] adversarial review regressions (P5-a) > #6 ledger price checks match the full instrument identity as known at knownAt and never compare an unknown row currency",
      "[V6] adversarial review regressions (P5-a) > #7 commit checks the account and draft_id inside the write lock, fixes its metadata before COMMIT, reports rollback failures and recovers a committed draft by draft_id",
      "[V6] screenshot blob store hardening (review #8) > keeps writing through short writes until every byte is stored, then reads it back verified",
      "[V6] screenshot blob store hardening (review #8) > removes the temp file and stores nothing when a write or the fsync fails",
      "[V6] screenshot blob store hardening (review #8) > validates the directory chain: no linked root or blobs/, private permissions, fixed name",
      "[V6] screenshot blob store hardening (review #8) > never follows a link planted at the blob's name and rejects damaged or non-regular files",
      "[V6] screenshot import: B2 transcription, deterministic checks, §8-P multi-page drafts & guarded patches > mutation test: deterministic checks catch single-figure tampering across every row and field",
      "[V6] screenshot import: B2 transcription, deterministic checks, §8-P multi-page drafts & guarded patches > §8-P multi-page draft merges cross-page duplicates, checks totals from any page and commits one import capture",
      "[V6] screenshot import: B2 transcription, deterministic checks, §8-P multi-page drafts & guarded patches > guarded chat patches reject row-order drift and ambiguous targets, reset rows to pending, re-run checks and interoperate with packages/ai MCP draft tools",
      "[V6] screenshot import: B2 transcription, deterministic checks, §8-P multi-page drafts & guarded patches > re-upload for the same account creates a new capture, keeps the old snapshot immutable and persists waivers in capture_waiver",
    ],
    matchModule: (id) => id.startsWith("packages/screenshot/test/"),
  },
  {
    id: "V7",
    description:
      "AI 锁得死（P4-a 隔离 ACP 进程：内置工具禁用即杀、标准 session/new 绑定、正常流放行、违规 deny+SIGKILL、环境变量清洗、版本锁定与决定 7；真实提供方端到端在 P6/P7 补齐）",
    location: "CI",
    expectedModules: ["packages/ai/test/v7-ai-lockdown.test.ts"],
    requiredTests: [
      "[V7] AI lockdown, ACP adapter guard, env allowlist & Decision 7 redlines > enforces builtInTools=[] before launch and immediately SIGKILLs a live child process advertising forbidden tools",
      "[V7] AI lockdown, ACP adapter guard, env allowlist & Decision 7 redlines > denies all unauthorized command, file read/write, and web fetch requests via runtime fallback gate",
      "[V7] AI lockdown, ACP adapter guard, env allowlist & Decision 7 redlines > strips all secrets and non-allowlisted keys in a real child process environment",
      "[V7] AI lockdown, ACP adapter guard, env allowlist & Decision 7 redlines > pins exact adapter versions, enforces Decision 7 & §8-R redlines, detects C1 providers, and enforces MCP session auth",
      "[V7] AI lockdown, ACP adapter guard, env allowlist & Decision 7 redlines > enforces strict own-property env sanitization, PATH fallback, read-only tool intersection, and C1 probe_error classification",
      "[V7] AI lockdown, ACP adapter guard, env allowlist & Decision 7 redlines > runs LockedAcpSession over real JSON-RPC stdin/stdout: verifies full normal ACP chain (initialize -> session/new -> session/prompt -> session/update), env isolation, and flushed ACP deny before SIGKILL",
    ],
    matchModule: (id) => id === "packages/ai/test/v7-ai-lockdown.test.ts",
  },
  {
    id: "V8",
    description:
      "数字都有出处（P4-a 14 只读 MCP 工具、metrics_get/calc、按轮 knownAt 与离线数字出处语料逐违规项评测；每夜 Lynch 真对话在 P6/P7 补齐）",
    location: "CI",
    expectedModules: ["packages/ai/test/v8-numeric-provenance.test.ts"],
    requiredTests: [
      "[V8] read-only MCP toolset, metrics_get/calc, per-turn knownAt & numeric provenance verifier > exposes all 14 read-only MCP tools over local HTTP with SQLite query_only=ON and produces traceable factIds",
      "[V8] read-only MCP toolset, metrics_get/calc, per-turn knownAt & numeric provenance verifier > advances session.knownAt per user turn (§8-B), locks tool calls within a turn, emits Chinese update notice and footer",
      "[V8] read-only MCP toolset, metrics_get/calc, per-turn knownAt & numeric provenance verifier > achieves 100% true-error detection and 0% false-positive rate across a 24-case V8 numeric provenance suite",
      "[V8] read-only MCP toolset, metrics_get/calc, per-turn knownAt & numeric provenance verifier > [Round 2 Blocker 1 / Important 3 / Important 6] never silently skips standalone (N), scientific overflow, distinguishes % vs ‰, and scores exact normalized tokens",
      "[V8] read-only MCP toolset, metrics_get/calc, per-turn knownAt & numeric provenance verifier > [Round 2 Blocker 2 / Important 5] binds cutoff strictly to active turn (all 14 tools reject addSession-only knownAt), rejects cross-turn future_fact in V8 verifier, and audits unknown tools",
      "[V8] read-only MCP toolset, metrics_get/calc, per-turn knownAt & numeric provenance verifier > [Round 2 Blocker 3 / Important 2 / Important 4] plugs zero-leakage knownAt gaps (default insertInstrument, sentinel history, null pre-history name, report knownAt/ingestedAt), metrics periodType/per-share checks, and calc dimensional algebra",
    ],
    matchModule: (id) => id === "packages/ai/test/v8-numeric-provenance.test.ts",
  },
  {
    id: "V9",
    description:
      "Lynch 打分正确（P6-b 公式逐条单测与 MRVL=5.3/POOL=6.6 基准、清单方法常量、价格变动动态重算、美/港/A 股代码规范化、10 家示例公司离线确定性回归集六段建议与证伪条件引用、出处校验 0 违规；对抗回归：方法常量防洗白、持仓逻辑与标的/版本/原文/轮次绑定、每股单位与财报期间对齐、精确比较单次舍入、百分号与中文数字、北交所号段）",
    location: "CI",
    expectedModules: ["packages/lynch/test/v9-lynch-scoring.test.ts"],
    requiredTests: [
      "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > implements every Block A/B/C/K formula and all six valuation rulers exactly per lynch-source.md, reproducing MRVL=5.3 and POOL=6.6",
      "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > declares every method constant in the extension manifest and converts them to verifier MethodConstantDeclarations",
      "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > normalizes US/HK/A-share symbols without misclassifying HK or A-shares as US",
      "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > recomputes valuation inputs and composite score from live ledger prices instead of freezing them",
      "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > parses and compares thesis falsifiers into triggered/clear/missing_data/qualitative_review with note line citations",
      "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > evaluates 10 sample companies from a SQLite ledger into six-section advice with cited falsifiers, explicit missing data, and zero provenance violations",
      "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > rejects method-constant laundering, hollow or smuggled sections, foreign or altered thesis quotes, thesis numbers used as evidence, and facts outside the report's own evaluation",
      "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > refuses asOf after knownAt, requires per-share EPS/BVPS/DPS, degrades negative dividends, aligns financial periods, and labels the Fast Grower trailing fallback",
      "[V9] Lynch scoring engine, dynamic revaluation, symbol normalization & 10-company six-section advice eval > compares thresholds on exact rationals, rounds once for display, and keeps ambiguous percents and Chinese-numeral quantities out of automatic judgments",
    ],
    matchModule: (id) => id === "packages/lynch/test/v9-lynch-scoring.test.ts",
  },
  {
    id: "V10",
    description: "调度器与同步引擎（假时钟补跑/missed、崩溃重启、并发去重、手动同步不占槽位与默认快照时间）",
    location: "CI",
    expectedModules: ["packages/connectors/test/v10-scheduler-sync.test.ts"],
    requiredTests: [
      "[V10] scheduler deduplication, 3-day sleep catch-up, crash recovery, manual sync (C12) & snapshot time (§8-J) > runs on-time slot once, handles 3-day sleep wake-up catch-up with missed slot records, recovers after crash, and deduplicates concurrent triggers",
      "[V10] scheduler deduplication, 3-day sleep catch-up, crash recovery, manual sync (C12) & snapshot time (§8-J) > supports manual sync deduplication without occupying scheduled slots, isolates single-source failure, and emits progress & summary notification (C12 / §8-N)",
      "[V10] scheduler deduplication, 3-day sleep catch-up, crash recovery, manual sync (C12) & snapshot time (§8-J) > recommends default snapshot time per held markets & timezone (§8-J), including 07:00 for Asia/Shanghai US+HK+CN and intraday fallback labels",
    ],
    matchModule: (id) => id === "packages/connectors/test/v10-scheduler-sync.test.ts",
  },
  {
    id: "V11",
    description: "密钥不出 Keychain（金丝雀密钥在 DB/WAL/SHM/日志/事件零残留与危险权限中文警告）",
    location: "CI",
    expectedModules: ["packages/connectors/test/v11-secret-safety.test.ts"],
    requiredTests: [
      "[V11] canary secret leak prevention, Keychain boundary & dangerous key permission warnings > leaves zero canary secret remnants across SQLite DB, WAL, SHM, outbound logs, progress events, and error objects",
      "[V11] canary secret leak prevention, Keychain boundary & dangerous key permission warnings > raises DANGEROUS_KEY_PERMISSIONS Chinese security warnings when OKX, Binance, or SnapTrade keys carry trade/withdraw permissions",
      "[V11] canary secret leak prevention, Keychain boundary & dangerous key permission warnings > enforces MacKeychainSecretStore darwin-only guard and feeds secrets over stdin (never argv)",
    ],
    matchModule: (id) => id === "packages/connectors/test/v11-secret-safety.test.ts",
  },
  {
    id: "V12",
    description: "零写能力与出站域名白名单（5 连接器静态与运行时只读审计及未配置域名拦截）",
    location: "CI",
    expectedModules: ["packages/connectors/test/v12-readonly-network.test.ts"],
    requiredTests: [
      "[V12] strict read-only connector audit & outbound network domain whitelist > audits all 5 adapters statically and at runtime to confirm zero trading/write methods",
      "[V12] strict read-only connector audit & outbound network domain whitelist > blocks unconfigured domains, unconfigured loopback/localhost ports, and non-GET methods while keeping sanitized outbound audit logs",
    ],
    matchModule: (id) => id === "packages/connectors/test/v12-readonly-network.test.ts",
  },
  {
    id: "V13",
    description:
      "AI 不能直接改持仓逻辑（只读工具 + note_propose 只出建议且守本轮 knownAt、拒绝零变化/确认恰好 1 个版本、建议过期与外部编辑不被覆盖、保存与归档真实 SIGKILL 强杀历史零丢失、外部编辑/清空/大小写改名自检、同毫秒双时态还原、只读零写盘全文搜索）",
    location: "CI",
    expectedModules: ["packages/cognition/test/v13-cognition-notes.test.ts"],
    requiredTests: [
      "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > exposes only read-only tools; note_propose writes nothing, rejection changes nothing, confirmation appends exactly one revision, and stale baseRevision is refused",
      "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > survives repeated real SIGKILLs mid-save: integrity_check ok, zero lost revisions, startup check recovers, and later saves succeed",
      "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > records outside edits on startup as external_edit, restores any revision by number or knownAt, and diffs any two revisions line by line",
      "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > searches Chinese and English with FTS5 trigram, falls back to a line scan for 1–2 character queries, and rebuilds the index after deletion",
      "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > reminds about due review_by dates for holding theses only, in plain language, and keeps exited/archived theses out",
      "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > rejects path traversal, absolute/hidden paths and symlink escapes at every entry point",
      "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > archives as one recoverable move: real SIGKILLs at every archive step converge to exactly one archived file and complete history",
      "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > expires suggestions after their lifetime and never silently overwrites an outside edit made before or during confirmation",
      "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > note_propose only sees what was saved up to the turn's knownAt, and such a suggestion is refused once newer content exists",
      "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > notes_search never writes: read-only folders, a missing, stale, damaged or redirected index and a writer holding the index lock all fall back to a line scan",
      "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > matches note files by their exact name on case-insensitive disks: a case-only outside rename is put back and recorded the same way for reading, the startup check and search",
      "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > records an emptied (0-byte) file as an empty version, never as a deletion, and only a missing file as a removal",
      "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > keeps two saves within the same millisecond at the real time and makes the second one visible immediately",
      "[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search > parses inline lists with '#' inside quotes, explains format problems in plain language, and refuses to write an unreadable header",
    ],
    matchModule: (id) => id === "packages/cognition/test/v13-cognition-notes.test.ts",
  },
  {
    id: "V14",
    description: "在线备份、恢复、迁移失败自动回滚与账户彻底清除（§8-G 原始字节零残留）",
    location: "CI",
    expectedModules: ["packages/ledger/test/v14-backup-restore-purge.test.ts"],
    requiredTests: [
      "[V14] online backup, restore, migration rollback & §8-G account purge > backs up online, deletes DB and WAL/SHM, restores atomically, and preserves every table, trigger, index, and query result",
      "[V14] online backup, restore, migration rollback & §8-G account purge > automatically rolls back database file from pre-migration backup on migration failure with 100% table parity",
      "[V14] online backup, restore, migration rollback & §8-G account purge > purges an account completely per §8-G and leaves zero raw-byte canary remnants across DB, WAL, backups, and screenshots",
    ],
    matchModule: (id) => id === "packages/ledger/test/v14-backup-restore-purge.test.ts",
  },
  {
    id: "V15",
    description: "热读性能基准与预热（10 账户 × 60+ 标的 × 365 天日期切换 p95 < 100ms）",
    location: "CI",
    expectedModules: ["packages/ledger/test/v15-hot-read-perf.test.ts"],
    requiredTests: [
      "[V15] hot-read performance & reader warmup > meets hot-read p95 < 100ms across 60+ date switches on a 10-account x 64-instrument x 365-day read-only ledger",
    ],
    matchModule: (id) => id === "packages/ledger/test/v15-hot-read-perf.test.ts",
  },
  {
    id: "P3-UI",
    description: "桌面主界面视图层（四维分组、多币种 V2 最大余数法守恒、中文缺口、设置与同步、零技术术语）",
    location: "CI",
    expectedModules: ["apps/desktop/test/p3-ui-view.test.ts"],
    matchModule: (id) => id === "apps/desktop/test/p3-ui-view.test.ts",
  },
];

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isWide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6);
    width += isWide ? 2 : 1;
  }
  return width;
}

function padEndDisplay(text: string, targetWidth: number): string {
  const gap = Math.max(0, targetWidth - displayWidth(text));
  return `${text}${" ".repeat(gap)}`;
}

export function formatCheckTable(rows: readonly CheckRow[]): string {
  const headers = ["检查编号", "检查项说明", "状态", "运行地点"] as const;
  const cells = rows.map((row) => [row.id, row.description, row.status, row.location] as const);
  const widths = headers.map((header, columnIndex) =>
    Math.max(displayWidth(header), ...cells.map((row) => displayWidth(row[columnIndex] ?? ""))),
  );

  const renderRow = (values: readonly string[]) =>
    `| ${values.map((value, i) => padEndDisplay(value, widths[i] ?? 0)).join(" | ")} |`;
  const separator = `|-${widths.map((w) => "-".repeat(w)).join("-|-")}-|`;

  const counts = { PASS: 0, FAIL: 0, STUB: 0 };
  for (const row of rows) counts[row.status] += 1;

  const lines = [
    "",
    "chaosland 检查报告 (pnpm verify)",
    renderRow(headers),
    separator,
    ...cells.map((row) => renderRow(row)),
    `汇总：PASS ${counts.PASS} | FAIL ${counts.FAIL} | STUB ${counts.STUB}`,
    "",
  ];
  return lines.join("\n");
}
