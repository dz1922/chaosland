import type { DatabaseSync } from "node:sqlite";
import { asUntrusted, type Instant, instantFromDate, type Money, parseInstant } from "@chaosland/kernel";
import { createLedgerRepository, type NewPositionLine } from "@chaosland/ledger";
import { type ScreenshotDraftWorkspace, viewDraft } from "./draft.js";
import type { CheckId, InstrumentKey } from "./types.js";
import { normalizeName, pageCurrency } from "./validate.js";

export class CommitBlockedError extends Error {
  readonly blockers: readonly string[];
  constructor(blockers: readonly string[]) {
    super(`还不能入账：${blockers.join("；")}`);
    this.name = "CommitBlockedError";
    this.blockers = blockers;
  }
}

/** The draft is already in the ledger (same `draft_id`); nothing was written again. */
export class DraftAlreadyCommittedError extends CommitBlockedError {
  readonly captureId: number;
  constructor(captureId: number) {
    super([`这份草稿已经入账过了（快照编号 ${captureId}），不会重复入账`]);
    this.name = "DraftAlreadyCommittedError";
    this.captureId = captureId;
  }
}

/** The write failed AND undoing it failed too: the connection's state is unknown. */
export class CommitRollbackError extends Error {
  readonly originalError: unknown;
  readonly rollbackError: unknown;
  constructor(originalError: unknown, rollbackError: unknown) {
    const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
    super(
      `入账没有完成，撤销时也出了错（入账失败原因：${why(originalError)}；撤销失败原因：${why(rollbackError)}）。请关闭并重新打开应用，再核对这个账户的记录`,
    );
    this.name = "CommitRollbackError";
    this.originalError = originalError;
    this.rollbackError = rollbackError;
  }
}

export type CommitOptions = {
  /** Host writer connection (foreign_keys + recursive_triggers ON). */
  readonly db: DatabaseSync;
  /** When the screenshot data was true (the capture's asOf and sourceAsOf). */
  readonly asOf: Instant;
  readonly recordedAt?: Instant;
  /**
   * When committing a draft targeted at a brand-new manual account, create (or reuse by normalized label) the
   * manual account atomically inside the same write lock so discarded drafts never leave empty orphan accounts.
   */
  readonly createManualAccount?: { readonly label: string; readonly institution?: string };
};

export type CommitResult = {
  readonly captureId: number;
  readonly accountId: number;
  /** The capture's `recorded_at`, fixed before the transaction began. */
  readonly committedAt: Instant;
  /**
   * Whether the in-memory draft was marked committed. The ledger write is final either way; when
   * this is false, call {@link syncCommittedDraft} to bring the draft in line (by `draft_id`).
   */
  readonly draftSynced: boolean;
  readonly syncError?: string;
  readonly lineCount: number;
  readonly waiverCount: number;
  readonly aliasIds: readonly number[];
  readonly instrumentIds: readonly number[];
  readonly bindingsWritten: number;
};

/** Prefix for draft-level waivers persisted on line 1 (capture_waiver rows are per line). */
export const DRAFT_WAIVER_PREFIX = "draft:";

const SAVEPOINT = "sp_screenshot_commit_capture";

/**
 * The ledger repository opens its own `BEGIN IMMEDIATE` inside `insertCapture`. To write instrument,
 * alias, alias_binding, capture, position_line and capture_waiver in ONE transaction we run the
 * repository on a view of the same connection whose top-level transaction statements become a
 * savepoint inside our outer transaction. Every write still goes through the repository's validation
 * and the schema's append-only triggers.
 */
function nestedTransactionView(db: DatabaseSync): DatabaseSync {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "exec") {
        return (sql: string) => {
          const t = sql.trim().replace(/;$/, "").trim().toUpperCase();
          if (t === "BEGIN" || t === "BEGIN IMMEDIATE" || t === "BEGIN DEFERRED") return target.exec(`SAVEPOINT ${SAVEPOINT};`);
          if (t === "COMMIT" || t === "END") return target.exec(`RELEASE SAVEPOINT ${SAVEPOINT};`);
          if (t === "ROLLBACK") return target.exec(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}; RELEASE SAVEPOINT ${SAVEPOINT};`);
          return target.exec(sql);
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

export type CommittedDraftRecord = {
  readonly captureId: number;
  readonly accountId: number;
  readonly draftId: string;
  readonly asOf: Instant;
  readonly recordedAt: Instant;
  readonly lineCount: number;
  readonly waiverCount: number;
};

/** Finds the import capture written for `draftId`, if any (the ledger keeps `draft_id` unique). */
export function lookupCommittedDraft(db: DatabaseSync, draftId: string): CommittedDraftRecord | null {
  if (typeof draftId !== "string" || draftId.length === 0) return null;
  const row = db
    .prepare(
      "SELECT id, account_id, as_of, recorded_at, line_count, waiver_count FROM capture WHERE draft_id = ? AND origin_kind = 'import'",
    )
    .get(draftId) as
    | { id: number; account_id: number; as_of: Instant; recorded_at: Instant; line_count: number; waiver_count: number }
    | undefined;
  if (!row) return null;
  return {
    captureId: row.id,
    accountId: row.account_id,
    draftId,
    asOf: row.as_of,
    recordedAt: row.recorded_at,
    lineCount: row.line_count,
    waiverCount: row.waiver_count,
  };
}

/**
 * Recovery after a crash or a failed in-memory sync: if the ledger already holds this draft's
 * capture, marks the in-memory draft committed with that capture id (idempotent) and returns it.
 */
export function syncCommittedDraft(
  workspace: ScreenshotDraftWorkspace,
  db: DatabaseSync,
  draftId: string,
): CommittedDraftRecord | null {
  const found = lookupCommittedDraft(db, draftId);
  if (!found) return null;
  const state = workspace.getState(draftId);
  if (state && state.accountId !== found.accountId) {
    if (state.accountId === Number.MAX_SAFE_INTEGER) {
      workspace.setAccount(draftId, found.accountId);
    } else {
      throw new CommitBlockedError(["本机记录里这份草稿入账到的账户和草稿上的账户不一致，请核对"]);
    }
  }
  if (state) workspace.markCommitted(draftId, found.captureId);
  return found;
}

function draftIdBlockers(db: DatabaseSync, draftId: string): DraftAlreadyCommittedError | null {
  const existing = lookupCommittedDraft(db, draftId);
  return existing ? new DraftAlreadyCommittedError(existing.captureId) : null;
}

function accountBlockers(db: DatabaseSync, accountId: number): string[] {
  const row = db.prepare("SELECT source_kind FROM account WHERE id = ?").get(accountId) as { source_kind: string } | undefined;
  if (!row) return ["目标账户不存在"];
  if (row.source_kind !== "manual") return ["目标账户不是手动补录账户，截图只能补录到手动账户"];
  const purging = db.prepare("SELECT 1 AS x FROM purge_grant WHERE account_id = ?").get(accountId);
  if (purging) return ["目标账户正在被清除"];
  return [];
}

/**
 * Commits a fully reviewed draft as ONE `capture` (origin import, draft_id) for its account, in a
 * single transaction. Requires: every row confirmed by the user, every code confirmed by the user,
 * no non-waivable error, every warning / waivable error explicitly accepted, and a valid manual
 * account. Re-committing for the same account later creates a new capture; old ones stay immutable.
 */
export function commitScreenshotDraft(
  workspace: ScreenshotDraftWorkspace,
  draftId: string,
  options: CommitOptions,
): CommitResult {
  const state = workspace.getState(draftId);
  if (!state) throw new CommitBlockedError(["找不到这份草稿"]);
  if (!parseInstant(options.asOf).ok) throw new CommitBlockedError(["截图时间格式不对"]);
  const view = viewDraft(state);
  if (view.commitBlockers.length > 0) throw new CommitBlockedError(view.commitBlockers);

  // Every piece of metadata is fixed before the transaction starts; nothing is computed after COMMIT.
  const recordedAt = options.recordedAt ?? instantFromDate(new Date());
  if (!parseInstant(recordedAt).ok) throw new CommitBlockedError(["入账时间格式不对"]);

  // Draft-level waivers still relevant now.
  const openDraftChecks = new Set(
    view.findings.filter((f) => f.scope.kind !== "row" && f.severity !== "info" && f.waivable).map((f) => f.checkId),
  );
  const draftWaivers = state.draftAcceptedChecks.filter((c) => openDraftChecks.has(c)).map((c) => `${DRAFT_WAIVER_PREFIX}${c}`);

  type Planned = {
    readonly key: InstrumentKey;
    readonly rawKey: string;
    readonly rawName: string;
    readonly line: Omit<NewPositionLine, "aliasId" | "bucket">;
  };
  const planned: Planned[] = view.rows.map((row, index) => {
    if (row.instrument.status !== "confirmed" || row.currency === null || row.effective.qty?.parsed == null) {
      throw new CommitBlockedError([`第 ${row.lineNo} 行数据不完整`]);
    }
    const ccy = row.currency;
    const money = (v: string | null | undefined): Money | null =>
      v == null ? null : { amount: v as Money["amount"], currency: ccy };
    const rowOpen = new Set(
      view.findings.filter((f) => f.scope.kind === "row" && f.scope.lineNo === row.lineNo).map((f) => f.checkId),
    );
    const accepted: CheckId[] = row.review.status === "confirmed" ? row.review.acceptedChecks.filter((c) => rowOpen.has(c)) : [];
    const priceCell = row.effective.price;
    return {
      key: row.instrument.confirmed,
      rawKey: `screenshot:${row.market}:${normalizeName(row.nameShown ?? "")}`,
      rawName: row.nameShown ?? "",
      line: {
        qty: row.effective.qty.parsed,
        availableQty: row.effective.available?.parsed ?? null,
        costBasis: money(row.effective.cost?.parsed),
        reportedPrice: priceCell && priceCell.source !== "inferred" ? money(priceCell.parsed) : null,
        reportedValue: money(row.effective.marketValue?.parsed),
        acceptedWarnings: index === 0 ? [...accepted, ...draftWaivers] : accepted,
      },
    };
  });

  let reportedTotal: Money | null = null;
  for (const page of state.pages) {
    const cell = page.summary.totalMarketValue;
    const ccy = pageCurrency(page) ?? (new Set(view.rows.map((r) => r.currency)).size === 1 ? view.rows[0]?.currency : null);
    if (cell?.parsed != null && ccy) {
      reportedTotal = { amount: cell.parsed, currency: ccy };
      break;
    }
  }

  const { db } = options;
  if (db.isTransaction) throw new CommitBlockedError(["本机记录正在处理别的操作，请稍后再试"]);
  db.exec("BEGIN IMMEDIATE;");
  let committed = false;
  let result: Omit<CommitResult, "draftSynced" | "syncError">;
  let effectiveAccountId = state.accountId;
  try {
    // Account and draft_id checks run INSIDE the write lock: nothing can change between check and write.
    const already = draftIdBlockers(db, draftId);
    if (already) throw already;

    const repo = createLedgerRepository(nestedTransactionView(db));
    if (options.createManualAccount) {
      const label = options.createManualAccount.label.trim();
      if (!label) throw new CommitBlockedError(["目标账户名称不能为空"]);
      const norm = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
      const existingManual = (
        db
          .prepare(
            "SELECT id, label FROM account WHERE source_kind = 'manual' AND id NOT IN (SELECT account_id FROM purge_grant) ORDER BY id",
          )
          .all() as { id: number; label: string }[]
      ).find((a) => norm(a.label) === norm(label));
      effectiveAccountId =
        existingManual?.id ??
        repo.insertAccount({
          source: { kind: "manual" },
          label,
          institution: options.createManualAccount.institution?.trim() || label,
          createdAt: recordedAt,
        }).id;
    }
    const dbBlockers = accountBlockers(db, effectiveAccountId);
    if (dbBlockers.length > 0) throw new CommitBlockedError(dbBlockers);
    const accountRef = String(effectiveAccountId);

    const findInstrument = db.prepare("SELECT id FROM instrument WHERE class = ? AND symbol = ? AND venue = ?");
    const findAlias = db.prepare("SELECT id FROM alias WHERE scope_kind = 'account' AND scope_ref = ? AND raw_key = ?");
    const latestBinding = db.prepare(
      "SELECT instrument_id FROM alias_binding WHERE alias_id = ? AND recorded_at <= ? ORDER BY recorded_at DESC LIMIT 1",
    );

    const aliasByKey = new Map<string, { aliasId: number; instrumentId: number }>();
    const bucketUse = new Map<number, number>();
    const instrumentIds: number[] = [];
    const aliasIds: number[] = [];
    let bindingsWritten = 0;
    const lines: NewPositionLine[] = [];

    for (const p of planned) {
      const existingInst = findInstrument.get(p.key.class, p.key.symbol, p.key.venue) as { id: number } | undefined;
      const instrumentId =
        existingInst?.id ??
        repo.insertInstrument(
          {
            class: p.key.class,
            symbol: p.key.symbol,
            venue: p.key.venue,
            market: p.key.market,
            currency: p.key.currency,
            name: p.key.name,
          },
          recordedAt,
        ).id;
      instrumentIds.push(instrumentId);

      let alias = aliasByKey.get(p.rawKey);
      if (alias && alias.instrumentId !== instrumentId) {
        throw new CommitBlockedError([`同名的两行「${p.rawName}」被确认成了不同的代码，请先改名或合并`]);
      }
      if (!alias) {
        const existing = findAlias.get(accountRef, p.rawKey) as { id: number } | undefined;
        const aliasId =
          existing?.id ??
          repo.insertAlias({ scope: { kind: "account", ref: accountRef }, rawKey: p.rawKey, rawName: asUntrusted(p.rawName) }).id;
        const bound = latestBinding.get(aliasId, recordedAt) as { instrument_id: number | null } | undefined;
        if (!bound || bound.instrument_id !== instrumentId) {
          repo.insertAliasBinding({ aliasId, recordedAt, instrumentId, by: { kind: "user" } });
          bindingsWritten += 1;
        }
        alias = { aliasId, instrumentId };
        aliasByKey.set(p.rawKey, alias);
        aliasIds.push(aliasId);
      }
      const use = (bucketUse.get(alias.aliasId) ?? 0) + 1;
      bucketUse.set(alias.aliasId, use);
      lines.push({ ...p.line, aliasId: alias.aliasId, bucket: use === 1 ? "screenshot" : `screenshot-${use}` });
    }

    const capture = repo.insertCapture({
      accountId: effectiveAccountId,
      asOf: options.asOf,
      recordedAt,
      slot: null,
      sourceAsOf: options.asOf,
      origin: { kind: "import", draftId },
      outcome: { status: "ok", lines, reportedTotal },
    });
    result = {
      captureId: capture.id,
      accountId: effectiveAccountId,
      committedAt: recordedAt,
      lineCount: capture.lineCount,
      waiverCount: capture.waiverCount,
      aliasIds,
      instrumentIds,
      bindingsWritten,
    };
    db.exec("COMMIT;");
    committed = true;
  } catch (error) {
    if (!committed) {
      try {
        if (db.isTransaction) db.exec("ROLLBACK;");
      } catch (rollbackError) {
        throw new CommitRollbackError(error, rollbackError);
      }
    }
    throw error;
  }

  // The ledger write is final from here on. A failure to update the in-memory draft is reported, not
  // turned into a false "commit failed"; syncCommittedDraft() repairs it from the ledger by draft_id.
  try {
    if (state.accountId !== effectiveAccountId) workspace.setAccount(draftId, effectiveAccountId);
    workspace.markCommitted(draftId, result.captureId);
    return { ...result, draftSynced: true };
  } catch (error) {
    return { ...result, draftSynced: false, syncError: error instanceof Error ? error.message : String(error) };
  }
}
