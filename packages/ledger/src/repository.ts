import type { DatabaseSync } from "node:sqlite";
import { openReader, openWriter, pragma } from "@chaosland/host/db";
import {
  type Currency,
  compareDecimal,
  type Decimal,
  type Instant,
  instantFromDate,
  isDecimal,
  type Money,
  parseCurrency,
  parseInstant,
  type SafeError,
  sanitizeError,
} from "@chaosland/kernel";
import { LedgerValidationError } from "./errors.js";
import { migrateLedgerWithRollback, registerActiveLedgerConnection } from "./maintenance.js";
import { type MigrateOptions, type MigrateResult, type MigrationBackupMeta, migrateLedger } from "./migrate.js";
import {
  assertNotePath,
  NOTE_REVISION_EVENT_KINDS,
  NOTE_REVISION_SOURCES,
  readLatestNoteRevision,
  readNoteRevision,
  readNoteRevisionAt,
  readNoteRevisionList,
  readNoteRevisionPaths,
  sha256Hex,
} from "./note-revisions.js";
import type {
  AccountFlagRecord,
  AccountId,
  AccountMetadataPatch,
  AccountRecord,
  AliasBindingRecord,
  AliasRecord,
  CaptureRecord,
  CorporateActionRecord,
  FinishRunInput,
  FundamentalPointRecord,
  InstrumentClass,
  InstrumentId,
  InstrumentRecord,
  NewAccount,
  NewAccountFlag,
  NewAlias,
  NewAliasBinding,
  NewCapture,
  NewCorporateAction,
  NewFundamentalPoint,
  NewInstrument,
  NewNoteRevision,
  NewPriceFetch,
  NewPricePoint,
  NewPurgeLog,
  NewRun,
  NoteRevisionMeta,
  NoteRevisionRecord,
  PriceFetchRecord,
  PricePointRecord,
  PurgeLogRecord,
  RunRecord,
} from "./types.js";

const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MASKED_NUMBER_PATTERN = /^(?:[A-Za-z]{0,4}[*•·]{2,}(?:[ -]?[*•·]{2,})*[ -]?)?\d{4}$/;
const CANONICAL_POSITIVE_INT = /^[1-9]\d*$/;
const ZERO_DECIMAL = "0" as Decimal;

export { LedgerValidationError };

function assertNonEmpty(value: string, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new LedgerValidationError(`${field} must be a non-empty string`, "INVALID_STRING", field);
  }
  return value;
}

function assertMaskedNumber(value: string, field: string): string {
  if (typeof value !== "string") {
    throw new LedgerValidationError(`${field} must be a masked account number string`, "INVALID_MASKED_NUMBER", field);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 32 || !MASKED_NUMBER_PATTERN.test(trimmed)) {
    throw new LedgerValidationError(
      `${field} must be a masked account number (last 4 digits or '*'/'•' mask ending in 4 digits), got unsafe format`,
      "INVALID_MASKED_NUMBER",
      field,
    );
  }
  return trimmed;
}

function assertInstant(value: string, field: string): Instant {
  if (typeof value !== "string") {
    throw new LedgerValidationError(`${field} must be a valid Instant string`, "INVALID_INSTANT", field);
  }
  const parsed = parseInstant(value);
  if (!parsed.ok) {
    throw new LedgerValidationError(
      `${field} must be a valid Instant (${parsed.error.expected}), got '${value}'`,
      "INVALID_INSTANT",
      field,
    );
  }
  return parsed.value;
}

function assertCurrency(value: string, field: string): Currency {
  if (typeof value !== "string") {
    throw new LedgerValidationError(`${field} must be a valid Currency string`, "INVALID_CURRENCY", field);
  }
  const parsed = parseCurrency(value);
  if (!parsed.ok) {
    throw new LedgerValidationError(
      `${field} must be a valid Currency (${parsed.error.expected}), got '${value}'`,
      "INVALID_CURRENCY",
      field,
    );
  }
  return parsed.value;
}

function assertDecimal(value: string, field: string): Decimal {
  if (typeof value !== "string" || !isDecimal(value)) {
    throw new LedgerValidationError(
      `${field} must be a canonical Decimal string, got '${String(value)}'`,
      "INVALID_DECIMAL",
      field,
    );
  }
  return value;
}

function assertPositiveDecimal(value: string, field: string): Decimal {
  const dec = assertDecimal(value, field);
  if (compareDecimal(dec, ZERO_DECIMAL) <= 0) {
    throw new LedgerValidationError(`${field} must be a positive Decimal, got '${dec}'`, "INVALID_DECIMAL", field);
  }
  return dec;
}

function assertCalendarDate(value: string, field: string): string {
  if (typeof value !== "string") {
    throw new LedgerValidationError(`${field} must match YYYY-MM-DD`, "INVALID_DATE", field);
  }
  const match = CALENDAR_DATE.exec(value);
  if (!match) {
    throw new LedgerValidationError(`${field} must match YYYY-MM-DD, got '${value}'`, "INVALID_DATE", field);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(0, 0, 0, 0);
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() + 1 !== month || probe.getUTCDate() !== day) {
    throw new LedgerValidationError(`${field} must be a real calendar date, got '${value}'`, "INVALID_DATE", field);
  }
  return value;
}

function assertPositiveSafeIntegerArray(values: readonly number[], field: string): number[] {
  if (!Array.isArray(values)) {
    throw new LedgerValidationError(`${field} must be an array`, "INVALID_ARRAY", field);
  }
  const result: number[] = [];
  for (let i = 0; i < values.length; i += 1) {
    if (!Object.hasOwn(values, i)) {
      throw new LedgerValidationError(`${field}[${i}] must not be a sparse hole`, "INVALID_ARRAY", `${field}[${i}]`);
    }
    const v = values[i];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) {
      throw new LedgerValidationError(`${field}[${i}] must be a positive safe integer`, "INVALID_ID", `${field}[${i}]`);
    }
    result.push(v);
  }
  return result;
}

function nextMonotonicInstant(latestExisting: string | null): Instant {
  const nowMs = Date.now();
  if (latestExisting !== null) {
    const existingMs = Date.parse(latestExisting);
    if (Number.isFinite(existingMs) && existingMs >= nowMs) {
      return new Date(existingMs + 1).toISOString() as Instant;
    }
  }
  return new Date(nowMs).toISOString() as Instant;
}

/**
 * "Now", but never earlier than the latest existing instant. Unlike `nextMonotonicInstant` it never adds a millisecond:
 * equal instants are allowed where the table orders same-millisecond rows by another key (note_revision.revision).
 */
function nowNotBefore(latestExisting: string | null): Instant {
  const now = new Date(Date.now()).toISOString() as Instant;
  if (latestExisting !== null && latestExisting > now) return latestExisting as Instant;
  return now;
}

function withSavepoint<T>(db: DatabaseSync, name: string, fn: () => T): T {
  db.exec(`SAVEPOINT ${name};`);
  try {
    const out = fn();
    db.exec(`RELEASE SAVEPOINT ${name};`);
    return out;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name};`);
    } catch {
      // ignore rollback failure
    }
    throw error;
  }
}

function assertMoney(money: Money, field: string): Money {
  return {
    amount: assertDecimal(money.amount, `${field}.amount`),
    currency: assertCurrency(money.currency, `${field}.currency`),
  };
}

function normalizeSafeError(error: SafeError, field: string): SafeError {
  assertNonEmpty(error.code, `${field}.code`);
  if (typeof error.message !== "string") {
    throw new LedgerValidationError(`${field}.message must be a string`);
  }
  return sanitizeError(error.code, error.message, error.cause);
}

function toRowId(value: number | bigint): number {
  return typeof value === "bigint" ? Number(value) : value;
}

/**
 * Typed append-only write repository for the SQLite ledger.
 * Intentionally exposes NO update or delete methods for append-only tables.
 */
export interface LedgerRepository {
  insertInstrument(input: NewInstrument, recordedAt?: Instant): InstrumentRecord;
  updateInstrumentName(id: InstrumentId, name: string, recordedAt?: Instant): void;
  insertAlias(input: NewAlias): AliasRecord;
  insertAliasBinding(input: NewAliasBinding): AliasBindingRecord;
  insertAccount(input: NewAccount, recordedAt?: Instant): AccountRecord;
  updateAccountMetadata(id: AccountId, patch: AccountMetadataPatch, recordedAt?: Instant): void;
  insertAccountFlag(input: NewAccountFlag): AccountFlagRecord;
  insertRun(input: NewRun): RunRecord;
  finishRun(input: FinishRunInput): void;
  insertCapture(input: NewCapture): CaptureRecord;
  insertPricePoint(input: NewPricePoint): PricePointRecord;
  insertPriceFetch(input: NewPriceFetch): PriceFetchRecord;
  insertCorporateAction(input: NewCorporateAction): CorporateActionRecord;
  insertFundamentalPoint(input: NewFundamentalPoint): FundamentalPointRecord;
  setSetting(key: string, value: string): void;
  getSetting(key: string): string | null;
  insertPurgeLog(input: NewPurgeLog): PurgeLogRecord;
  /** Appends the next revision (max + 1) of a note; never updates or deletes earlier revisions (04 §8-Q). */
  insertNoteRevision(input: NewNoteRevision): NoteRevisionRecord;
  getLatestNoteRevision(notePath: string): NoteRevisionRecord | null;
  getNoteRevision(notePath: string, revision: number): NoteRevisionRecord | null;
  /** Bitemporal read: newest revision with `recorded_at <= knownAt`. */
  getNoteRevisionAt(notePath: string, knownAt: Instant): NoteRevisionRecord | null;
  listNoteRevisions(notePath: string): NoteRevisionMeta[];
  listNoteRevisionPaths(): string[];
}

export type OpenedLedgerWriter = {
  readonly db: DatabaseSync;
  readonly repo: LedgerRepository;
  readonly migration: MigrateResult;
  close(): void;
};

export function createLedgerRepository(db: DatabaseSync): LedgerRepository {
  if (pragma(db, "foreign_keys") !== 1) {
    throw new Error("Ledger database must have PRAGMA foreign_keys = ON (open via openWriter)");
  }
  if (pragma(db, "recursive_triggers") !== 1) {
    throw new Error("Ledger database must have PRAGMA recursive_triggers = ON (open via openWriter)");
  }

  const stmtInsertInstrument = db.prepare(
    "INSERT INTO instrument (class, symbol, venue, market, currency, name) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const stmtUpdateInstrumentName = db.prepare("UPDATE instrument SET name = ? WHERE id = ?");
  const stmtInsertInstrumentNameHistory = db.prepare(
    "INSERT INTO instrument_name_history (instrument_id, recorded_at, name) VALUES (?, ?, ?)",
  );
  const stmtGetMaxInstrumentNameHistory = db.prepare(
    "SELECT MAX(recorded_at) AS max_rec FROM instrument_name_history WHERE instrument_id = ?",
  );
  const stmtGetInstrumentForPrice = db.prepare("SELECT class, currency FROM instrument WHERE id = ?");

  const stmtInsertAlias = db.prepare("INSERT INTO alias (scope_kind, scope_ref, raw_key, raw_name) VALUES (?, ?, ?, ?)");
  const stmtHasAccount = db.prepare("SELECT 1 AS ok FROM account WHERE id = ?");
  const stmtInsertAliasBinding = db.prepare(
    "INSERT INTO alias_binding (alias_id, recorded_at, instrument_id, by_kind, by_connector_id) VALUES (?, ?, ?, ?, ?)",
  );

  const stmtInsertAccount = db.prepare(
    "INSERT INTO account (source_kind, connector_id, external_key, label, institution, masked_number, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const stmtGetAccountMeta = db.prepare("SELECT label, institution, masked_number FROM account WHERE id = ?");
  const stmtUpdateAccountMeta = db.prepare("UPDATE account SET label = ?, institution = ?, masked_number = ? WHERE id = ?");
  const stmtInsertAccountLabelHistory = db.prepare(
    "INSERT INTO account_label_history (account_id, recorded_at, label) VALUES (?, ?, ?)",
  );
  const stmtGetMaxAccountLabelHistory = db.prepare(
    "SELECT MAX(recorded_at) AS max_rec FROM account_label_history WHERE account_id = ?",
  );

  const stmtInsertAccountFlag = db.prepare("INSERT INTO account_flag (account_id, recorded_at, hidden) VALUES (?, ?, ?)");

  const stmtInsertRun = db.prepare(
    "INSERT INTO run (schedule_id, slot, attempt, trigger_kind, state, started_at, ended_at, boot_id, error_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const stmtGetRunSlot = db.prepare("SELECT slot FROM run WHERE id = ?");
  const stmtFinishRun = db.prepare("UPDATE run SET state = ?, ended_at = ?, error_json = ? WHERE id = ?");

  const stmtInsertCapture = db.prepare(
    `INSERT INTO capture (
      account_id, as_of, recorded_at, slot, source_as_of,
      origin_kind, run_id, draft_id, supersedes,
      status, line_count, waiver_count, reported_total_amount, reported_total_ccy, missing_json, error_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const stmtInsertPositionLine = db.prepare(
    `INSERT INTO position_line (
      capture_id, line_no, alias_id, bucket, qty, available_qty,
      cost_amount, cost_ccy, rep_price_amount, rep_price_ccy, rep_value_amount, rep_value_ccy
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const stmtInsertCaptureWaiver = db.prepare("INSERT INTO capture_waiver (capture_id, line_no, check_id) VALUES (?, ?, ?)");

  const stmtInsertPricePoint = db.prepare(
    "INSERT INTO price_point (instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const stmtInsertPriceFetch = db.prepare(
    "INSERT INTO price_fetch (run_id, connector_id, at, recorded_at, status, got, got_instruments_json, error_json, wanted_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const stmtInsertCorporateAction = db.prepare(
    "INSERT INTO corporate_action (instrument_id, effective_date, recorded_at, kind, ratio_num, ratio_den, connector_id, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const stmtInsertFundamentalPoint = db.prepare(
    "INSERT INTO fundamental_point (instrument_id, metric, period, period_end, as_of, connector_id, recorded_at, value, unit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );

  const stmtSetSetting = db.prepare(
    "INSERT INTO setting (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  const stmtGetSetting = db.prepare("SELECT value FROM setting WHERE key = ?");
  const stmtInsertPurgeLog = db.prepare("INSERT INTO purge_log (purged_at, note) VALUES (?, ?)");
  const stmtNoteRevisionHead = db.prepare(
    "SELECT COALESCE(MAX(revision), 0) AS max_rev, MAX(recorded_at) AS max_rec FROM note_revision WHERE note_path = ?",
  );
  const stmtInsertNoteRevision = db.prepare(
    "INSERT INTO note_revision (note_path, revision, recorded_at, source, content_sha256, content, summary, event_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );

  return {
    insertInstrument(input, recordedAt) {
      const symbol = assertNonEmpty(input.symbol, "instrument.symbol");
      const name = assertNonEmpty(input.name, "instrument.name");
      const currency = assertCurrency(input.currency, "instrument.currency");
      const venue = input.venue ?? "";
      if (input.class === "cash" && venue !== "") {
        throw new LedgerValidationError(
          `instrument.venue must be empty for cash instruments, got '${venue}'`,
          "INVALID_VENUE",
          "instrument.venue",
        );
      }
      const historyAt =
        recordedAt !== undefined ? assertInstant(recordedAt, "instrument.recordedAt") : instantFromDate(new Date());
      return withSavepoint(db, "sp_insert_instrument", () => {
        const result = stmtInsertInstrument.run(input.class, symbol, venue, input.market, currency, name);
        const id = toRowId(result.lastInsertRowid);
        stmtInsertInstrumentNameHistory.run(id, historyAt, name);
        return {
          id,
          class: input.class,
          symbol,
          venue,
          market: input.market,
          currency,
          name,
        };
      });
    },

    updateInstrumentName(id, name, recordedAt) {
      const validName = assertNonEmpty(name, "instrument.name");
      const explicitAt = recordedAt !== undefined ? assertInstant(recordedAt, "instrument.recordedAt") : null;
      withSavepoint(db, "sp_update_instrument_name", () => {
        const result = stmtUpdateInstrumentName.run(validName, id);
        if (result.changes === 0) {
          throw new LedgerValidationError(`instrument ${id} not found`, "NOT_FOUND", "instrument.id");
        }
        const historyAt =
          explicitAt ??
          nextMonotonicInstant(
            (stmtGetMaxInstrumentNameHistory.get(id) as { max_rec: string | null } | undefined)?.max_rec ?? null,
          );
        stmtInsertInstrumentNameHistory.run(id, historyAt, validName);
      });
    },

    insertAlias(input) {
      const ref = assertNonEmpty(input.scope.ref, "alias.scope.ref");
      if (input.scope.kind === "account") {
        if (!CANONICAL_POSITIVE_INT.test(ref)) {
          throw new LedgerValidationError(`alias.scope.ref must be a canonical account id for account scope, got '${ref}'`);
        }
        const accountExists = stmtHasAccount.get(Number(ref));
        if (!accountExists) {
          throw new LedgerValidationError(`alias.scope.ref references non-existent account ${ref}`);
        }
      }
      const rawKey = assertNonEmpty(input.rawKey, "alias.rawKey");
      const rawName = input.rawName ?? null;
      const result = stmtInsertAlias.run(input.scope.kind, ref, rawKey, rawName);
      return {
        id: toRowId(result.lastInsertRowid),
        scope: { kind: input.scope.kind, ref },
        rawKey,
        rawName,
      };
    },

    insertAliasBinding(input) {
      const recordedAt = assertInstant(input.recordedAt, "alias_binding.recordedAt");
      const byConnectorId = input.by.kind === "connector" ? input.by.connectorId : null;
      stmtInsertAliasBinding.run(input.aliasId, recordedAt, input.instrumentId, input.by.kind, byConnectorId);
      return {
        aliasId: input.aliasId,
        recordedAt,
        instrumentId: input.instrumentId,
        by: input.by,
      };
    },

    insertAccount(input, recordedAt) {
      const label = assertNonEmpty(input.label, "account.label");
      const createdAt = assertInstant(input.createdAt, "account.createdAt");
      const historyAt = recordedAt !== undefined ? assertInstant(recordedAt, "account.recordedAt") : createdAt;
      const connectorId = input.source.kind === "connector" ? input.source.connectorId : null;
      const externalKey =
        input.source.kind === "connector" ? assertNonEmpty(input.source.externalKey, "account.source.externalKey") : null;
      const institution = input.institution ?? null;
      const maskedNumber = input.maskedNumber != null ? assertMaskedNumber(input.maskedNumber, "account.maskedNumber") : null;

      return withSavepoint(db, "sp_insert_account", () => {
        const result = stmtInsertAccount.run(
          input.source.kind,
          connectorId,
          externalKey,
          label,
          institution,
          maskedNumber,
          createdAt,
        );
        const id = toRowId(result.lastInsertRowid);
        stmtInsertAccountLabelHistory.run(id, historyAt, label);
        return {
          id,
          source: input.source,
          label,
          institution,
          maskedNumber,
          createdAt,
        };
      });
    },

    updateAccountMetadata(id, patch, recordedAt) {
      const explicitAt = recordedAt !== undefined ? assertInstant(recordedAt, "account.recordedAt") : null;
      withSavepoint(db, "sp_update_account_meta", () => {
        const existing = stmtGetAccountMeta.get(id) as
          | { label: string; institution: string | null; masked_number: string | null }
          | undefined;
        if (!existing) {
          throw new LedgerValidationError(`account ${id} not found`, "NOT_FOUND", "account.id");
        }
        const nextLabel = patch.label !== undefined ? assertNonEmpty(patch.label, "account.label") : existing.label;
        const nextInstitution = patch.institution !== undefined ? patch.institution : existing.institution;
        const nextMasked =
          patch.maskedNumber !== undefined
            ? patch.maskedNumber === null
              ? null
              : assertMaskedNumber(patch.maskedNumber, "account.maskedNumber")
            : existing.masked_number;
        stmtUpdateAccountMeta.run(nextLabel, nextInstitution, nextMasked, id);
        if (patch.label !== undefined) {
          const historyAt =
            explicitAt ??
            nextMonotonicInstant(
              (stmtGetMaxAccountLabelHistory.get(id) as { max_rec: string | null } | undefined)?.max_rec ?? null,
            );
          stmtInsertAccountLabelHistory.run(id, historyAt, nextLabel);
        }
      });
    },

    insertAccountFlag(input) {
      const recordedAt = assertInstant(input.recordedAt, "account_flag.recordedAt");
      stmtInsertAccountFlag.run(input.accountId, recordedAt, input.hidden ? 1 : 0);
      return { accountId: input.accountId, recordedAt, hidden: input.hidden };
    },

    /**
     * `run` is a shared, immutable schedule table guarded by `run_no_delete` / `run_forward_only_update`.
     * Callers must NEVER persist account-level PII (`accountId`, `externalKey`, `label`, `maskedNumber`)
     * in `run.error_json`; account-specific failure details belong in `capture.error_json` so §8-G purge removes them.
     */
    insertRun(input) {
      const startedAt = assertInstant(input.startedAt, "run.startedAt");
      const endedAt = input.endedAt != null ? assertInstant(input.endedAt, "run.endedAt") : null;
      const attempt = input.attempt ?? 1;
      if (!Number.isInteger(attempt) || attempt < 1) {
        throw new LedgerValidationError(`run.attempt must be an integer >= 1, got ${String(attempt)}`);
      }
      const safeErr = input.error != null ? normalizeSafeError(input.error, "run.error") : null;
      const scheduleId = input.scheduleId ?? null;
      const slot = input.slot ?? null;
      const bootId = input.bootId ?? null;

      if (input.triggerKind === "manual") {
        if (scheduleId !== null || slot !== null) {
          throw new LedgerValidationError("manual run must have scheduleId = null and slot = null");
        }
      } else {
        if (scheduleId === null || scheduleId.trim().length === 0 || slot === null || slot.trim().length === 0) {
          throw new LedgerValidationError(`${input.triggerKind} run must provide non-empty scheduleId and slot`);
        }
      }

      const result = stmtInsertRun.run(
        scheduleId,
        slot,
        attempt,
        input.triggerKind,
        input.state,
        startedAt,
        endedAt,
        bootId,
        safeErr ? JSON.stringify(safeErr) : null,
      );
      return {
        id: toRowId(result.lastInsertRowid),
        scheduleId,
        slot,
        attempt,
        triggerKind: input.triggerKind,
        state: input.state,
        startedAt,
        endedAt,
        bootId,
        error: safeErr,
      };
    },

    finishRun(input) {
      const endedAt = assertInstant(input.endedAt, "run.endedAt");
      const safeErr = input.error != null ? normalizeSafeError(input.error, "run.error") : null;
      const result = stmtFinishRun.run(input.state, endedAt, safeErr ? JSON.stringify(safeErr) : null, input.id);
      if (result.changes === 0) {
        throw new LedgerValidationError(`run ${input.id} not found`);
      }
    },

    insertCapture(input) {
      const asOf = assertInstant(input.asOf, "capture.asOf");
      const recordedAt = assertInstant(input.recordedAt, "capture.recordedAt");
      const sourceAsOf = input.sourceAsOf != null ? assertInstant(input.sourceAsOf, "capture.sourceAsOf") : null;
      const slot = input.slot ?? null;

      const runId = input.origin.kind === "run" ? input.origin.runId : null;
      const draftId = input.origin.kind === "import" ? assertNonEmpty(input.origin.draftId, "capture.origin.draftId") : null;
      const supersedes = input.origin.kind === "correction" ? input.origin.supersedes : null;

      if (runId !== null) {
        const runRow = stmtGetRunSlot.get(runId) as { slot: string | null } | undefined;
        if (!runRow) {
          throw new LedgerValidationError(`capture.origin.runId ${runId} not found`);
        }
        if (slot !== runRow.slot) {
          throw new LedgerValidationError(`capture.slot (${String(slot)}) must match run ${runId} slot (${String(runRow.slot)})`);
        }
      } else if (slot !== null) {
        throw new LedgerValidationError(`capture.slot must be null when origin is '${input.origin.kind}', got '${slot}'`);
      }

      let lineCount = 0;
      let waiverCount = 0;
      let reportedTotal: Money | null = null;
      let missingJson: string | null = null;
      let errorJson: string | null = null;

      type PreparedLine = {
        readonly lineNo: number;
        readonly aliasId: number;
        readonly bucket: string;
        readonly qty: Decimal;
        readonly availableQty: Decimal | null;
        readonly costBasis: Money | null;
        readonly reportedPrice: Money | null;
        readonly reportedValue: Money | null;
        readonly acceptedWarnings: readonly string[];
      };

      const preparedLines: PreparedLine[] = [];

      if (input.outcome.status === "failed") {
        const safeErr = normalizeSafeError(input.outcome.error, "capture.outcome.error");
        errorJson = JSON.stringify(safeErr);
      } else {
        if (input.outcome.reportedTotal != null) {
          reportedTotal = assertMoney(input.outcome.reportedTotal, "capture.outcome.reportedTotal");
        }
        if (input.outcome.status === "partial") {
          if (!Array.isArray(input.outcome.missing) || input.outcome.missing.length === 0) {
            throw new LedgerValidationError("capture.outcome.missing must be a non-empty array for partial captures");
          }
          const sanitizedMissing: Array<{ bucket: string; error: SafeError }> = [];
          for (let idx = 0; idx < input.outcome.missing.length; idx += 1) {
            if (!Object.hasOwn(input.outcome.missing, idx)) {
              throw new LedgerValidationError(`capture.outcome.missing[${idx}] must not be a sparse hole`);
            }
            const entry = input.outcome.missing[idx];
            if (entry == null || typeof entry !== "object") {
              throw new LedgerValidationError(`capture.outcome.missing[${idx}] must be an object`);
            }
            sanitizedMissing.push({
              bucket: assertNonEmpty(entry.bucket, `capture.outcome.missing[${idx}].bucket`),
              error: normalizeSafeError(entry.error, `capture.outcome.missing[${idx}].error`),
            });
          }
          missingJson = JSON.stringify(sanitizedMissing);
        }

        if (!Array.isArray(input.outcome.lines)) {
          throw new LedgerValidationError("capture.outcome.lines must be an array");
        }

        lineCount = input.outcome.lines.length;
        for (let i = 0; i < input.outcome.lines.length; i += 1) {
          if (!Object.hasOwn(input.outcome.lines, i)) {
            throw new LedgerValidationError(`capture.outcome.lines[${i}] must not be a sparse hole`);
          }
          const line = input.outcome.lines[i];
          if (line == null || typeof line !== "object") {
            throw new LedgerValidationError(`capture.outcome.lines[${i}] must be a position line object`);
          }
          const prefix = `capture.outcome.lines[${i}]`;
          const bucket = assertNonEmpty(line.bucket, `${prefix}.bucket`);
          const qty = assertDecimal(line.qty, `${prefix}.qty`);
          const availableQty = line.availableQty != null ? assertDecimal(line.availableQty, `${prefix}.availableQty`) : null;
          const costBasis = line.costBasis != null ? assertMoney(line.costBasis, `${prefix}.costBasis`) : null;
          const reportedPrice = line.reportedPrice != null ? assertMoney(line.reportedPrice, `${prefix}.reportedPrice`) : null;
          const reportedValue = line.reportedValue != null ? assertMoney(line.reportedValue, `${prefix}.reportedValue`) : null;

          const rawWarnings = line.acceptedWarnings ?? [];
          if (!Array.isArray(rawWarnings)) {
            throw new LedgerValidationError(`${prefix}.acceptedWarnings must be an array`);
          }
          const acceptedWarnings: string[] = [];
          const seenWarnings = new Set<string>();
          for (let wIdx = 0; wIdx < rawWarnings.length; wIdx += 1) {
            if (!Object.hasOwn(rawWarnings, wIdx)) {
              throw new LedgerValidationError(`${prefix}.acceptedWarnings[${wIdx}] must not be a sparse hole`);
            }
            const rawCheckId = rawWarnings[wIdx];
            if (typeof rawCheckId !== "string") {
              throw new LedgerValidationError(`${prefix}.acceptedWarnings[${wIdx}] must be a non-empty string`);
            }
            const checkId = assertNonEmpty(rawCheckId, `${prefix}.acceptedWarnings[${wIdx}]`);
            if (seenWarnings.has(checkId)) {
              throw new LedgerValidationError(`${prefix}.acceptedWarnings contains duplicate checkId '${checkId}'`);
            }
            seenWarnings.add(checkId);
            acceptedWarnings.push(checkId);
          }

          waiverCount += acceptedWarnings.length;
          preparedLines.push({
            lineNo: i + 1,
            aliasId: line.aliasId,
            bucket,
            qty,
            availableQty,
            costBasis,
            reportedPrice,
            reportedValue,
            acceptedWarnings,
          });
        }
      }

      db.exec("BEGIN IMMEDIATE;");
      try {
        const capResult = stmtInsertCapture.run(
          input.accountId,
          asOf,
          recordedAt,
          slot,
          sourceAsOf,
          input.origin.kind,
          runId,
          draftId,
          supersedes,
          input.outcome.status,
          lineCount,
          waiverCount,
          reportedTotal?.amount ?? null,
          reportedTotal?.currency ?? null,
          missingJson,
          errorJson,
        );
        const captureId = toRowId(capResult.lastInsertRowid);

        for (const line of preparedLines) {
          stmtInsertPositionLine.run(
            captureId,
            line.lineNo,
            line.aliasId,
            line.bucket,
            line.qty,
            line.availableQty,
            line.costBasis?.amount ?? null,
            line.costBasis?.currency ?? null,
            line.reportedPrice?.amount ?? null,
            line.reportedPrice?.currency ?? null,
            line.reportedValue?.amount ?? null,
            line.reportedValue?.currency ?? null,
          );
          for (const checkId of line.acceptedWarnings) {
            stmtInsertCaptureWaiver.run(captureId, line.lineNo, checkId);
          }
        }

        db.exec("COMMIT;");
        return {
          id: captureId,
          accountId: input.accountId,
          asOf,
          recordedAt,
          slot,
          sourceAsOf,
          origin: input.origin,
          status: input.outcome.status,
          lineCount,
          waiverCount,
        };
      } catch (error) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          // ignore if already rolled back
        }
        throw error;
      }
    },

    insertPricePoint(input) {
      const asOf = assertInstant(input.asOf, "price_point.asOf");
      const recordedAt = assertInstant(input.recordedAt, "price_point.recordedAt");
      const price = assertMoney(input.price, "price_point.price");

      const inst = stmtGetInstrumentForPrice.get(input.instrumentId) as
        | { class: InstrumentClass; currency: Currency }
        | undefined;
      if (!inst) {
        throw new LedgerValidationError(`instrument ${input.instrumentId} not found`);
      }
      if (inst.class === "cash" && price.currency !== "USD") {
        throw new LedgerValidationError(
          `price_point: cash instrument ${input.instrumentId} must be priced in USD, got '${price.currency}'`,
        );
      }
      if (inst.class !== "cash" && price.currency !== inst.currency) {
        throw new LedgerValidationError(
          `price_point: instrument ${input.instrumentId} requires currency '${inst.currency}', got '${price.currency}'`,
        );
      }

      stmtInsertPricePoint.run(input.instrumentId, asOf, input.connectorId, recordedAt, price.amount, price.currency);
      return {
        instrumentId: input.instrumentId,
        asOf,
        connectorId: input.connectorId,
        recordedAt,
        price,
      };
    },

    insertPriceFetch(input) {
      const at = assertInstant(input.at, "price_fetch.at");
      const recordedAt =
        input.recordedAt !== undefined
          ? assertInstant(input.recordedAt, "price_fetch.recordedAt")
          : (new Date().toISOString() as Instant);
      const runId = input.runId ?? null;
      if (input.outcome.status === "ok") {
        if (!Number.isSafeInteger(input.outcome.got) || input.outcome.got < 0) {
          throw new LedgerValidationError(
            `price_fetch.got must be a non-negative integer, got ${String(input.outcome.got)}`,
            "INVALID_NUMBER",
            "price_fetch.outcome.got",
          );
        }
        const gotInstruments =
          input.outcome.gotInstruments !== undefined
            ? assertPositiveSafeIntegerArray(input.outcome.gotInstruments, "price_fetch.outcome.gotInstruments")
            : undefined;
        const gotInstrumentsJson = gotInstruments !== undefined ? JSON.stringify(gotInstruments) : null;
        const res = stmtInsertPriceFetch.run(
          runId,
          input.connectorId,
          at,
          recordedAt,
          "ok",
          input.outcome.got,
          gotInstrumentsJson,
          null,
          null,
        );
        return {
          id: toRowId(res.lastInsertRowid),
          runId,
          connectorId: input.connectorId,
          at,
          recordedAt,
          outcome:
            gotInstruments !== undefined
              ? { status: "ok", got: input.outcome.got, gotInstruments }
              : { status: "ok", got: input.outcome.got },
        };
      }

      const safeErr = normalizeSafeError(input.outcome.error, "price_fetch.outcome.error");
      const wanted = assertPositiveSafeIntegerArray(input.outcome.wanted, "price_fetch.outcome.wanted");
      const res = stmtInsertPriceFetch.run(
        runId,
        input.connectorId,
        at,
        recordedAt,
        "failed",
        null,
        null,
        JSON.stringify(safeErr),
        JSON.stringify(wanted),
      );
      return {
        id: toRowId(res.lastInsertRowid),
        runId,
        connectorId: input.connectorId,
        at,
        recordedAt,
        outcome: { status: "failed", error: safeErr, wanted },
      };
    },

    insertCorporateAction(input) {
      const effectiveDate = assertCalendarDate(input.effectiveDate, "corporate_action.effectiveDate");
      const recordedAt = assertInstant(input.recordedAt, "corporate_action.recordedAt");
      const ratioNum = assertPositiveDecimal(input.ratioNum, "corporate_action.ratioNum");
      const ratioDen = assertPositiveDecimal(input.ratioDen, "corporate_action.ratioDen");
      const note = input.note ?? null;

      const res = stmtInsertCorporateAction.run(
        input.instrumentId,
        effectiveDate,
        recordedAt,
        input.kind,
        ratioNum,
        ratioDen,
        input.connectorId,
        note,
      );
      return {
        id: toRowId(res.lastInsertRowid),
        instrumentId: input.instrumentId,
        effectiveDate,
        recordedAt,
        kind: input.kind,
        ratioNum,
        ratioDen,
        connectorId: input.connectorId,
        note,
      };
    },

    insertFundamentalPoint(input) {
      const metric = assertNonEmpty(input.metric, "fundamental_point.metric");
      const period = assertNonEmpty(input.period, "fundamental_point.period");
      const periodEnd = assertInstant(input.periodEnd, "fundamental_point.periodEnd");
      const asOf = assertInstant(input.asOf, "fundamental_point.asOf");
      const recordedAt = assertInstant(input.recordedAt, "fundamental_point.recordedAt");
      const value = assertDecimal(input.value, "fundamental_point.value");
      const unit = assertNonEmpty(input.unit, "fundamental_point.unit");

      stmtInsertFundamentalPoint.run(
        input.instrumentId,
        metric,
        period,
        periodEnd,
        asOf,
        input.connectorId,
        recordedAt,
        value,
        unit,
      );
      return {
        instrumentId: input.instrumentId,
        metric,
        period,
        periodEnd,
        asOf,
        connectorId: input.connectorId,
        recordedAt,
        value,
        unit,
      };
    },

    setSetting(key, value) {
      const validKey = assertNonEmpty(key, "setting.key");
      stmtSetSetting.run(validKey, value);
    },

    getSetting(key) {
      const row = stmtGetSetting.get(key) as { value: string } | undefined;
      return row ? row.value : null;
    },

    insertPurgeLog(input) {
      const purgedAt = assertInstant(input.purgedAt, "purge_log.purgedAt");
      const note = input.note ?? null;
      const res = stmtInsertPurgeLog.run(purgedAt, note);
      return {
        id: toRowId(res.lastInsertRowid),
        purgedAt,
        note,
      };
    },

    insertNoteRevision(input) {
      const notePath = assertNotePath(input.notePath, "note_revision.notePath");
      if (typeof input.content !== "string" || input.content.includes("\u0000")) {
        throw new LedgerValidationError(
          "note_revision.content must be a string without NUL",
          "INVALID_STRING",
          "note_revision.content",
        );
      }
      if (!NOTE_REVISION_SOURCES.includes(input.source)) {
        throw new LedgerValidationError(
          `note_revision.source must be one of ${NOTE_REVISION_SOURCES.join(", ")}`,
          "INVALID_STRING",
          "note_revision.source",
        );
      }
      const summary = input.summary ?? null;
      if (summary !== null && (typeof summary !== "string" || summary.includes("\u0000"))) {
        throw new LedgerValidationError(
          "note_revision.summary must be a string without NUL",
          "INVALID_STRING",
          "note_revision.summary",
        );
      }
      const eventKind = input.eventKind ?? "upsert";
      if (!NOTE_REVISION_EVENT_KINDS.includes(eventKind)) {
        throw new LedgerValidationError(
          `note_revision.eventKind must be one of ${NOTE_REVISION_EVENT_KINDS.join(", ")}`,
          "INVALID_STRING",
          "note_revision.eventKind",
        );
      }
      if (eventKind !== "upsert" && input.content !== "") {
        throw new LedgerValidationError(
          "note_revision.content must be empty for a deleted/archived tombstone",
          "INVALID_STRING",
          "note_revision.content",
        );
      }
      const content = input.content;
      const contentSha256 = sha256Hex(content);
      return withSavepoint(db, "note_revision_insert", () => {
        const head = stmtNoteRevisionHead.get(notePath) as { max_rev: number; max_rec: string | null };
        const revision = Number(head.max_rev) + 1;
        const recordedAt =
          input.recordedAt !== undefined
            ? assertInstant(input.recordedAt, "note_revision.recordedAt")
            : nowNotBefore(head.max_rec);
        const res = stmtInsertNoteRevision.run(
          notePath,
          revision,
          recordedAt,
          input.source,
          contentSha256,
          content,
          summary,
          eventKind,
        );
        return {
          id: toRowId(res.lastInsertRowid),
          notePath,
          revision,
          recordedAt,
          source: input.source,
          contentSha256,
          content,
          summary,
          eventKind,
        };
      });
    },

    getLatestNoteRevision(notePath) {
      return readLatestNoteRevision(db, notePath);
    },

    getNoteRevision(notePath, revision) {
      return readNoteRevision(db, notePath, revision);
    },

    getNoteRevisionAt(notePath, knownAt) {
      return readNoteRevisionAt(db, notePath, knownAt);
    },

    listNoteRevisions(notePath) {
      return readNoteRevisionList(db, notePath);
    },

    listNoteRevisionPaths() {
      return readNoteRevisionPaths(db);
    },
  };
}

export async function openLedgerWriter(dbPath: string, options?: Omit<MigrateOptions, "dbPath">): Promise<OpenedLedgerWriter> {
  if (dbPath !== ":memory:" && !dbPath.startsWith("file:")) {
    const rollbackRes = await migrateLedgerWithRollback(dbPath, options);
    const backupMeta: MigrationBackupMeta | null =
      rollbackRes.backupMeta !== null
        ? {
            fromVersion: rollbackRes.fromVersion,
            toVersion: rollbackRes.currentVersion,
            pendingVersions: rollbackRes.pendingVersions,
            createdAt: rollbackRes.backupMeta.createdAt,
            dbPath: rollbackRes.backupMeta.dbPath,
            backupPath: rollbackRes.backupMeta.backupPath,
            pagesCopied: rollbackRes.backupMeta.pagesCopied,
          }
        : null;
    const migration: MigrateResult = {
      appliedVersions: rollbackRes.appliedVersions,
      currentVersion: rollbackRes.currentVersion,
      backupPath: rollbackRes.backupPath,
      backupMeta,
    };

    const db = openWriter(dbPath);
    registerActiveLedgerConnection(dbPath, db);
    try {
      const repo = createLedgerRepository(db);
      return {
        db,
        repo,
        migration,
        close() {
          db.close();
        },
      };
    } catch (error) {
      db.close();
      throw error;
    }
  }

  const db = openWriter(dbPath);
  try {
    const migration = await migrateLedger(db, { ...options, dbPath });
    const repo = createLedgerRepository(db);
    return {
      db,
      repo,
      migration,
      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openLedgerReader(dbPath: string): DatabaseSync {
  const db = openReader(dbPath);
  registerActiveLedgerConnection(dbPath, db);
  return db;
}
