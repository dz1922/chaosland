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

export type CommitOptions = {
  /** Host writer connection (foreign_keys + recursive_triggers ON). */
  readonly db: DatabaseSync;
  /** When the screenshot data was true (the capture's asOf and sourceAsOf). */
  readonly asOf: Instant;
  readonly recordedAt?: Instant;
};

export type CommitResult = {
  readonly captureId: number;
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
  const blockers = [...view.commitBlockers, ...accountBlockers(options.db, state.accountId)];
  if (blockers.length > 0) throw new CommitBlockedError(blockers);

  const recordedAt = options.recordedAt ?? instantFromDate(new Date());
  const accountRef = String(state.accountId);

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
  db.exec("BEGIN IMMEDIATE;");
  try {
    const repo = createLedgerRepository(nestedTransactionView(db));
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
      accountId: state.accountId,
      asOf: options.asOf,
      recordedAt,
      slot: null,
      sourceAsOf: options.asOf,
      origin: { kind: "import", draftId },
      outcome: { status: "ok", lines, reportedTotal },
    });
    db.exec("COMMIT;");
    workspace.markCommitted(draftId, capture.id);
    return {
      captureId: capture.id,
      lineCount: capture.lineCount,
      waiverCount: capture.waiverCount,
      aliasIds,
      instrumentIds,
      bindingsWritten,
    };
  } catch (error) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // already rolled back
    }
    throw error;
  }
}
