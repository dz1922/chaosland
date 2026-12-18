export type Migration = {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
};

const INSTANT_GLOB = "[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z";
const DATE_GLOB = "[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]";

export function instantCheck(col: string): string {
  return [
    `typeof(${col}) = 'text'`,
    `length(${col}) = 24`,
    `instr(${col}, char(0)) = 0`,
    `${col} GLOB '${INSTANT_GLOB}'`,
    `substr(${col}, 6, 2) BETWEEN '01' AND '12'`,
    `substr(${col}, 9, 2) BETWEEN '01' AND '31'`,
    `substr(${col}, 12, 2) BETWEEN '00' AND '23'`,
    `substr(${col}, 15, 2) BETWEEN '00' AND '59'`,
    `substr(${col}, 18, 2) BETWEEN '00' AND '59'`,
    `datetime(substr(${col}, 1, 19)) = replace(substr(${col}, 1, 19), 'T', ' ')`,
  ].join(" AND ");
}

function dateCheck(col: string): string {
  return [
    `typeof(${col}) = 'text'`,
    `length(${col}) = 10`,
    `instr(${col}, char(0)) = 0`,
    `${col} GLOB '${DATE_GLOB}'`,
    `substr(${col}, 6, 2) BETWEEN '01' AND '12'`,
    `substr(${col}, 9, 2) BETWEEN '01' AND '31'`,
    `date(${col}) = ${col}`,
  ].join(" AND ");
}

function decimalCheck(col: string): string {
  return [
    `typeof(${col}) = 'text'`,
    `length(${col}) > 0`,
    `instr(${col}, char(0)) = 0`,
    `${col} != '-0'`,
    `${col} != '-'`,
    `${col} NOT GLOB '*[^0-9.-]*'`,
    `substr(${col}, 2) NOT GLOB '*-*'`,
    `substr(${col}, 1, 1) != '.'`,
    `substr(${col}, -1, 1) != '.'`,
    `${col} NOT GLOB '-.*'`,
    `${col} NOT GLOB '*.*.*'`,
    `${col} NOT GLOB '0[0-9]*'`,
    `${col} NOT GLOB '-0[0-9]*'`,
    `(instr(${col}, '.') = 0 OR substr(${col}, -1, 1) != '0')`,
  ].join(" AND ");
}

function maskedNumberCheck(col: string): string {
  const prefix = `substr(${col}, 1, length(${col}) - 4)`;
  return [
    `typeof(${col}) = 'text'`,
    `instr(${col}, char(0)) = 0`,
    `${col} = trim(${col})`,
    `length(${col}) BETWEEN 4 AND 32`,
    `substr(${col}, -4) GLOB '[0-9][0-9][0-9][0-9]'`,
    `(length(${col}) = 4 OR (${[
      `${prefix} NOT GLOB '*[0-9]*'`,
      `${prefix} NOT GLOB '*[^A-Za-z*•· -]*'`,
      `${prefix} GLOB '*[*•·][*•·]*'`,
      `${prefix} NOT GLOB '[A-Za-z][A-Za-z][A-Za-z][A-Za-z][A-Za-z]*'`,
      `${prefix} NOT GLOB '*[*•· -]*[A-Za-z]*'`,
      `${prefix} NOT GLOB '[ -]*'`,
      `${prefix} NOT GLOB '*[ -][ -]*'`,
      `${prefix} NOT GLOB '*[A-Za-z][ -]*'`,
      `${prefix} NOT GLOB '*[ -][*•·][ -]*'`,
      `${prefix} NOT GLOB '*[ -][*•·]'`,
    ].join(" AND ")}))`,
  ].join(" AND ");
}

/**
 * Canonical relative note path under `notes/` (04b §1). Mirrors `isCanonicalNotePath` in `note-revisions.ts` exactly:
 * - 4..512 characters, only ASCII letters, digits, '.', '_', '-' and '/' (so no NUL, backslash, control characters,
 *   spaces or other look-alike characters);
 * - no leading or trailing '/', no empty segment, every segment starts with a letter or digit (no '.'/'..'/hidden);
 * - ends with '.md', and the character right before '.md' is a letter or digit (rejects `x .md`, `x-.md`, `.md`);
 * - thesis names (`theses/<KEY>.md`, `archive/theses/<KEY>.md`) are exactly one level deep and upper-case only, so the
 *   same thesis can never be stored under two spellings that a case-insensitive disk treats as one file.
 */
export function notePathCheck(col: string): string {
  return [
    `typeof(${col}) = 'text'`,
    `length(${col}) BETWEEN 4 AND 512`,
    `instr(${col}, char(0)) = 0`,
    `${col} NOT GLOB '*[^-A-Za-z0-9._/]*'`,
    `${col} NOT GLOB '[^A-Za-z0-9]*'`,
    `${col} NOT GLOB '*/[^A-Za-z0-9]*'`,
    `${col} NOT GLOB '*/'`,
    `${col} GLOB '*[A-Za-z0-9].md'`,
    `(${col} IN ('principles.md', 'profile.md') OR ${col} GLOB 'theses/*' OR ${col} GLOB 'archive/*' OR ${col} GLOB 'journal/*' OR ${col} GLOB 'reviews/*')`,
    `(${col} NOT GLOB 'theses/*' OR (${col} NOT GLOB 'theses/*/*' AND length(${col}) BETWEEN 11 AND 42 AND substr(${col}, 8, length(${col}) - 10) NOT GLOB '*[a-z]*'))`,
    `(${col} NOT GLOB 'archive/theses/*' OR (${col} NOT GLOB 'archive/theses/*/*' AND length(${col}) BETWEEN 19 AND 50 AND substr(${col}, 16, length(${col}) - 18) NOT GLOB '*[a-z]*'))`,
  ].join(" AND ");
}

function positiveDecimalCheck(col: string): string {
  return `${decimalCheck(col)} AND substr(${col}, 1, 1) != '-' AND ${col} != '0'`;
}

const INITIAL_LEDGER_SQL = `
-- 1. instrument: only name is mutable; no delete; cash must have empty venue so UNIQUE works on cash instruments
CREATE TABLE instrument (
  id INTEGER PRIMARY KEY,
  class TEXT NOT NULL CHECK (class IN ('equity', 'etf', 'fund', 'crypto', 'cash', 'other')),
  symbol TEXT NOT NULL CHECK (typeof(symbol) = 'text' AND length(symbol) > 0),
  venue TEXT NOT NULL DEFAULT '' CHECK (typeof(venue) = 'text'),
  market TEXT NOT NULL CHECK (market IN ('US', 'HK', 'CN', 'CRYPTO', 'OTHER')),
  currency TEXT NOT NULL CHECK (typeof(currency) = 'text' AND length(currency) >= 2 AND length(currency) <= 10),
  name TEXT NOT NULL CHECK (typeof(name) = 'text' AND length(name) > 0),
  UNIQUE (class, symbol, venue),
  CHECK (class != 'cash' OR venue = '')
);

CREATE TRIGGER instrument_only_name_mutable
  BEFORE UPDATE ON instrument
  WHEN OLD.id IS NOT NEW.id
    OR OLD.class IS NOT NEW.class
    OR OLD.symbol IS NOT NEW.symbol
    OR OLD.venue IS NOT NEW.venue
    OR OLD.market IS NOT NEW.market
    OR OLD.currency IS NOT NEW.currency
BEGIN
  SELECT RAISE(ABORT, 'instrument: only name is mutable');
END;

CREATE TRIGGER instrument_no_delete
  BEFORE DELETE ON instrument
BEGIN
  SELECT RAISE(ABORT, 'instrument: delete forbidden');
END;

CREATE TRIGGER instrument_no_replace_pk
  BEFORE INSERT ON instrument
  WHEN NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM instrument WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'instrument: primary key already exists');
END;

CREATE TRIGGER instrument_no_replace_unique
  BEFORE INSERT ON instrument
  WHEN EXISTS (
    SELECT 1 FROM instrument
    WHERE class = NEW.class AND symbol = NEW.symbol AND venue = NEW.venue
  )
BEGIN
  SELECT RAISE(ABORT, 'instrument: duplicate (class, symbol, venue)');
END;

-- 2. account: display metadata mutable, identity immutable, delete gated by purge_grant
CREATE TABLE account (
  id INTEGER PRIMARY KEY,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('connector', 'manual')),
  connector_id INTEGER CHECK (connector_id IS NULL OR typeof(connector_id) = 'integer'),
  external_key TEXT,
  label TEXT NOT NULL CHECK (typeof(label) = 'text' AND length(label) > 0),
  institution TEXT,
  masked_number TEXT CHECK (
    masked_number IS NULL OR (${maskedNumberCheck("masked_number")})
  ),
  created_at TEXT NOT NULL CHECK (${instantCheck("created_at")}),
  UNIQUE (connector_id, external_key),
  CHECK (
    (source_kind = 'connector' AND connector_id IS NOT NULL AND external_key IS NOT NULL AND length(external_key) > 0)
    OR (source_kind = 'manual' AND connector_id IS NULL AND external_key IS NULL)
  )
);

-- 15. purge_grant (defined before triggers referencing it)
CREATE TABLE purge_grant (
  account_id INTEGER PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
  granted_at TEXT NOT NULL CHECK (${instantCheck("granted_at")})
);

CREATE TRIGGER account_identity_immutable
  BEFORE UPDATE ON account
  WHEN OLD.id IS NOT NEW.id
    OR OLD.source_kind IS NOT NEW.source_kind
    OR OLD.connector_id IS NOT NEW.connector_id
    OR OLD.external_key IS NOT NEW.external_key
    OR OLD.created_at IS NOT NEW.created_at
BEGIN
  SELECT RAISE(ABORT, 'account: identity columns are immutable');
END;

CREATE TRIGGER account_no_delete_with_aliases
  BEFORE DELETE ON account
  WHEN EXISTS (
    SELECT 1 FROM alias
    WHERE scope_kind = 'account' AND scope_ref = CAST(OLD.id AS TEXT)
  )
BEGIN
  SELECT RAISE(ABORT, 'account cannot be deleted while account-scoped aliases exist');
END;

CREATE TRIGGER account_no_delete
  BEFORE DELETE ON account
  WHEN NOT EXISTS (SELECT 1 FROM purge_grant WHERE account_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'account: delete forbidden without purge_grant');
END;

CREATE TRIGGER account_no_replace_pk
  BEFORE INSERT ON account
  WHEN NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM account WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'account: primary key already exists');
END;

CREATE TRIGGER account_no_replace_unique
  BEFORE INSERT ON account
  WHEN NEW.connector_id IS NOT NULL
    AND NEW.external_key IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM account
      WHERE connector_id = NEW.connector_id AND external_key = NEW.external_key
    )
BEGIN
  SELECT RAISE(ABORT, 'account: duplicate (connector_id, external_key)');
END;

-- 3. alias: 3-layer append-only; account-scoped aliases reference an existing account and are purgeable via purge_grant
CREATE TABLE alias (
  id INTEGER PRIMARY KEY,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('connector', 'account')),
  scope_ref TEXT NOT NULL CHECK (typeof(scope_ref) = 'text' AND length(scope_ref) > 0),
  raw_key TEXT NOT NULL CHECK (typeof(raw_key) = 'text' AND length(raw_key) > 0),
  raw_name TEXT,
  UNIQUE (scope_kind, scope_ref, raw_key)
);

CREATE TRIGGER alias_account_scope_exists
  BEFORE INSERT ON alias
  WHEN NEW.scope_kind = 'account'
    AND NOT EXISTS (
      SELECT 1 FROM account
      WHERE id = CAST(NEW.scope_ref AS INTEGER)
        AND CAST(id AS TEXT) = NEW.scope_ref
    )
BEGIN
  SELECT RAISE(ABORT, 'alias: account scope_ref must reference an existing account');
END;

CREATE TRIGGER alias_no_update
  BEFORE UPDATE ON alias
BEGIN
  SELECT RAISE(ABORT, 'alias: append-only, update forbidden');
END;

CREATE TRIGGER alias_no_delete_while_referenced
  BEFORE DELETE ON alias
  WHEN EXISTS (SELECT 1 FROM position_line WHERE alias_id = OLD.id)
    OR EXISTS (SELECT 1 FROM alias_binding WHERE alias_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'alias cannot be deleted while referenced by position_line or alias_binding');
END;

CREATE TRIGGER alias_no_delete
  BEFORE DELETE ON alias
  WHEN OLD.scope_kind != 'account'
    OR NOT EXISTS (
      SELECT 1 FROM purge_grant
      WHERE account_id = CAST(OLD.scope_ref AS INTEGER)
        AND CAST(account_id AS TEXT) = OLD.scope_ref
    )
BEGIN
  SELECT RAISE(ABORT, 'alias: append-only, delete forbidden');
END;

CREATE TRIGGER alias_no_replace_pk
  BEFORE INSERT ON alias
  WHEN NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM alias WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'alias: primary key already exists');
END;

CREATE TRIGGER alias_no_replace_unique
  BEFORE INSERT ON alias
  WHEN EXISTS (
    SELECT 1 FROM alias
    WHERE scope_kind = NEW.scope_kind AND scope_ref = NEW.scope_ref AND raw_key = NEW.raw_key
  )
BEGIN
  SELECT RAISE(ABORT, 'alias: duplicate (scope_kind, scope_ref, raw_key)');
END;

-- 4. alias_binding: 3-layer append-only; no 'ai' actor; account-scoped bindings purgeable via purge_grant
CREATE TABLE alias_binding (
  alias_id INTEGER NOT NULL REFERENCES alias(id) CHECK (typeof(alias_id) = 'integer'),
  recorded_at TEXT NOT NULL CHECK (${instantCheck("recorded_at")}),
  instrument_id INTEGER REFERENCES instrument(id) CHECK (instrument_id IS NULL OR typeof(instrument_id) = 'integer'),
  by_kind TEXT NOT NULL CHECK (by_kind IN ('user', 'connector')),
  by_connector_id INTEGER CHECK (by_connector_id IS NULL OR typeof(by_connector_id) = 'integer'),
  PRIMARY KEY (alias_id, recorded_at),
  CHECK (
    (by_kind = 'connector' AND by_connector_id IS NOT NULL)
    OR (by_kind = 'user' AND by_connector_id IS NULL)
  )
) WITHOUT ROWID;

CREATE TRIGGER alias_binding_no_update
  BEFORE UPDATE ON alias_binding
BEGIN
  SELECT RAISE(ABORT, 'alias_binding: append-only, update forbidden');
END;

CREATE TRIGGER alias_binding_no_delete
  BEFORE DELETE ON alias_binding
  WHEN NOT EXISTS (
    SELECT 1
    FROM alias a
    JOIN purge_grant pg
      ON pg.account_id = CAST(a.scope_ref AS INTEGER)
      AND CAST(pg.account_id AS TEXT) = a.scope_ref
    WHERE a.id = OLD.alias_id
      AND a.scope_kind = 'account'
  )
BEGIN
  SELECT RAISE(ABORT, 'alias_binding: append-only, delete forbidden');
END;

CREATE TRIGGER alias_binding_no_replace_pk
  BEFORE INSERT ON alias_binding
  WHEN EXISTS (
    SELECT 1 FROM alias_binding
    WHERE alias_id = NEW.alias_id AND recorded_at = NEW.recorded_at
  )
BEGIN
  SELECT RAISE(ABORT, 'alias_binding: primary key already exists');
END;

-- 5. account_flag: 3-layer append-only, delete gated by purge_grant
CREATE TABLE account_flag (
  account_id INTEGER NOT NULL REFERENCES account(id) CHECK (typeof(account_id) = 'integer'),
  recorded_at TEXT NOT NULL CHECK (${instantCheck("recorded_at")}),
  hidden INTEGER NOT NULL CHECK (typeof(hidden) = 'integer' AND hidden IN (0, 1)),
  PRIMARY KEY (account_id, recorded_at)
) WITHOUT ROWID;

CREATE TRIGGER account_flag_no_update
  BEFORE UPDATE ON account_flag
BEGIN
  SELECT RAISE(ABORT, 'account_flag: append-only, update forbidden');
END;

CREATE TRIGGER account_flag_no_delete
  BEFORE DELETE ON account_flag
  WHEN NOT EXISTS (SELECT 1 FROM purge_grant WHERE account_id = OLD.account_id)
BEGIN
  SELECT RAISE(ABORT, 'account_flag: append-only, delete forbidden without purge_grant');
END;

CREATE TRIGGER account_flag_no_replace_pk
  BEFORE INSERT ON account_flag
  WHEN EXISTS (
    SELECT 1 FROM account_flag
    WHERE account_id = NEW.account_id AND recorded_at = NEW.recorded_at
  )
BEGIN
  SELECT RAISE(ABORT, 'account_flag: primary key already exists');
END;

-- 6. run: forward-only state transitions; identity immutable; slot/schedule_id strictly bound to trigger_kind; no delete
CREATE TABLE run (
  id INTEGER PRIMARY KEY,
  schedule_id TEXT,
  slot TEXT,
  attempt INTEGER NOT NULL DEFAULT 1 CHECK (typeof(attempt) = 'integer' AND attempt >= 1),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('scheduled', 'catch-up', 'manual')),
  state TEXT NOT NULL CHECK (state IN ('running', 'succeeded', 'failed', 'abandoned', 'missed')),
  started_at TEXT NOT NULL CHECK (${instantCheck("started_at")}),
  ended_at TEXT CHECK (ended_at IS NULL OR (${instantCheck("ended_at")})),
  boot_id TEXT,
  error_json TEXT,
  UNIQUE (schedule_id, slot, attempt),
  CHECK (
    (
      trigger_kind IN ('scheduled', 'catch-up')
      AND schedule_id IS NOT NULL AND length(schedule_id) > 0
      AND slot IS NOT NULL AND length(slot) > 0
    )
    OR (trigger_kind = 'manual' AND schedule_id IS NULL AND slot IS NULL)
  ),
  CHECK (
    (state = 'running' AND ended_at IS NULL AND error_json IS NULL)
    OR (state = 'succeeded' AND ended_at IS NOT NULL AND error_json IS NULL)
    OR (state IN ('failed', 'abandoned') AND ended_at IS NOT NULL)
    OR (state = 'missed' AND error_json IS NULL)
  )
);

CREATE TRIGGER run_forward_only_update
  BEFORE UPDATE ON run
  WHEN OLD.id IS NOT NEW.id
    OR OLD.schedule_id IS NOT NEW.schedule_id
    OR OLD.slot IS NOT NEW.slot
    OR OLD.attempt IS NOT NEW.attempt
    OR OLD.trigger_kind IS NOT NEW.trigger_kind
    OR OLD.started_at IS NOT NEW.started_at
    OR OLD.boot_id IS NOT NEW.boot_id
    OR OLD.state IS NOT 'running'
    OR NEW.state IS NULL
    OR NEW.state NOT IN ('succeeded', 'failed', 'abandoned')
BEGIN
  SELECT RAISE(ABORT, 'run: only running -> succeeded|failed|abandoned allowed and identity is immutable');
END;

CREATE TRIGGER run_no_delete
  BEFORE DELETE ON run
BEGIN
  SELECT RAISE(ABORT, 'run: delete forbidden');
END;

CREATE TRIGGER run_no_replace_pk
  BEFORE INSERT ON run
  WHEN NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM run WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'run: primary key already exists');
END;

CREATE TRIGGER run_no_replace_unique
  BEFORE INSERT ON run
  WHEN NEW.schedule_id IS NOT NULL
    AND NEW.slot IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM run
      WHERE schedule_id = NEW.schedule_id AND slot = NEW.slot AND attempt = NEW.attempt
    )
BEGIN
  SELECT RAISE(ABORT, 'run: duplicate (schedule_id, slot, attempt)');
END;

-- 7. capture: 3-layer append-only covering PK and all UNIQUE keys; same-account acyclic supersedes; slot consistency; purge_grant gated delete
CREATE TABLE capture (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES account(id) CHECK (typeof(account_id) = 'integer'),
  as_of TEXT NOT NULL CHECK (${instantCheck("as_of")}),
  recorded_at TEXT NOT NULL CHECK (${instantCheck("recorded_at")}),
  slot TEXT,
  source_as_of TEXT CHECK (source_as_of IS NULL OR (${instantCheck("source_as_of")})),
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('run', 'import', 'correction')),
  run_id INTEGER REFERENCES run(id) CHECK (run_id IS NULL OR typeof(run_id) = 'integer'),
  draft_id TEXT,
  supersedes INTEGER REFERENCES capture(id) CHECK (supersedes IS NULL OR typeof(supersedes) = 'integer'),
  status TEXT NOT NULL CHECK (status IN ('ok', 'partial', 'failed')),
  -- SQLite 触发器限制上限并封口，父子表同事务填满由仓储事务保证
  line_count INTEGER NOT NULL CHECK (typeof(line_count) = 'integer' AND line_count >= 0),
  waiver_count INTEGER NOT NULL DEFAULT 0 CHECK (typeof(waiver_count) = 'integer' AND waiver_count >= 0),
  reported_total_amount TEXT CHECK (reported_total_amount IS NULL OR (${decimalCheck("reported_total_amount")})),
  reported_total_ccy TEXT,
  missing_json TEXT,
  error_json TEXT,
  UNIQUE (supersedes),
  UNIQUE (run_id, account_id),
  UNIQUE (draft_id),
  CHECK (
    (origin_kind = 'run' AND run_id IS NOT NULL AND draft_id IS NULL AND supersedes IS NULL)
    OR (origin_kind = 'import' AND run_id IS NULL AND draft_id IS NOT NULL AND length(draft_id) > 0 AND supersedes IS NULL)
    OR (origin_kind = 'correction' AND run_id IS NULL AND draft_id IS NULL AND supersedes IS NOT NULL)
  ),
  CHECK (
    (
      status = 'failed'
      AND line_count = 0
      AND waiver_count = 0
      AND error_json IS NOT NULL
      AND missing_json IS NULL
      AND reported_total_amount IS NULL
      AND reported_total_ccy IS NULL
    )
    OR (status = 'partial' AND missing_json IS NOT NULL AND error_json IS NULL)
    OR (status = 'ok' AND error_json IS NULL AND missing_json IS NULL)
  ),
  CHECK (
    (reported_total_amount IS NULL AND reported_total_ccy IS NULL)
    OR (
      reported_total_amount IS NOT NULL
      AND reported_total_ccy IS NOT NULL
      AND length(reported_total_ccy) >= 2
      AND length(reported_total_ccy) <= 10
    )
  )
);

CREATE TRIGGER capture_supersedes_same_account
  BEFORE INSERT ON capture
  WHEN NEW.supersedes IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM capture
      WHERE id = NEW.supersedes AND account_id = NEW.account_id
    )
BEGIN
  SELECT RAISE(ABORT, 'capture.supersedes must reference an existing capture in the same account');
END;

CREATE TRIGGER capture_slot_consistency
  BEFORE INSERT ON capture
  WHEN (
    NEW.run_id IS NOT NULL
    AND (
      NOT EXISTS (SELECT 1 FROM run WHERE id = NEW.run_id)
      OR NEW.slot IS NOT (SELECT slot FROM run WHERE id = NEW.run_id)
    )
  ) OR (
    NEW.run_id IS NULL
    AND NEW.slot IS NOT NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'capture.slot must match run.slot when run_id is set and be NULL otherwise');
END;

CREATE TRIGGER capture_no_update
  BEFORE UPDATE ON capture
BEGIN
  SELECT RAISE(ABORT, 'capture: append-only, update forbidden');
END;

CREATE TRIGGER capture_no_delete
  BEFORE DELETE ON capture
  WHEN NOT EXISTS (SELECT 1 FROM purge_grant WHERE account_id = OLD.account_id)
BEGIN
  SELECT RAISE(ABORT, 'capture: append-only, delete forbidden without purge_grant');
END;

CREATE TRIGGER capture_no_replace_pk
  BEFORE INSERT ON capture
  WHEN NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM capture WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'capture: primary key already exists');
END;

CREATE TRIGGER capture_no_replace_supersedes
  BEFORE INSERT ON capture
  WHEN NEW.supersedes IS NOT NULL AND EXISTS (SELECT 1 FROM capture WHERE supersedes = NEW.supersedes)
BEGIN
  SELECT RAISE(ABORT, 'capture: target capture already superseded');
END;

CREATE TRIGGER capture_no_replace_run_account
  BEFORE INSERT ON capture
  WHEN NEW.run_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM capture WHERE run_id = NEW.run_id AND account_id = NEW.account_id
  )
BEGIN
  SELECT RAISE(ABORT, 'capture: duplicate (run_id, account_id)');
END;

CREATE TRIGGER capture_no_replace_draft
  BEFORE INSERT ON capture
  WHEN NEW.draft_id IS NOT NULL AND EXISTS (SELECT 1 FROM capture WHERE draft_id = NEW.draft_id)
BEGIN
  SELECT RAISE(ABORT, 'capture: duplicate draft_id');
END;

-- 8. position_line (WITHOUT ROWID): sealed at capture.line_count; account-alias isolated; 3-layer append-only; purge_grant gated delete
CREATE TABLE position_line (
  capture_id INTEGER NOT NULL REFERENCES capture(id) CHECK (typeof(capture_id) = 'integer'),
  line_no INTEGER NOT NULL CHECK (typeof(line_no) = 'integer' AND line_no >= 1),
  alias_id INTEGER NOT NULL REFERENCES alias(id) CHECK (typeof(alias_id) = 'integer'),
  bucket TEXT NOT NULL CHECK (typeof(bucket) = 'text' AND length(bucket) > 0),
  qty TEXT NOT NULL CHECK (${decimalCheck("qty")}),
  available_qty TEXT CHECK (available_qty IS NULL OR (${decimalCheck("available_qty")})),
  cost_amount TEXT CHECK (cost_amount IS NULL OR (${decimalCheck("cost_amount")})),
  cost_ccy TEXT,
  rep_price_amount TEXT CHECK (rep_price_amount IS NULL OR (${decimalCheck("rep_price_amount")})),
  rep_price_ccy TEXT,
  rep_value_amount TEXT CHECK (rep_value_amount IS NULL OR (${decimalCheck("rep_value_amount")})),
  rep_value_ccy TEXT,
  PRIMARY KEY (capture_id, line_no),
  UNIQUE (capture_id, alias_id, bucket),
  CHECK (
    (cost_amount IS NULL AND cost_ccy IS NULL)
    OR (cost_amount IS NOT NULL AND cost_ccy IS NOT NULL AND length(cost_ccy) >= 2 AND length(cost_ccy) <= 10)
  ),
  CHECK (
    (rep_price_amount IS NULL AND rep_price_ccy IS NULL)
    OR (rep_price_amount IS NOT NULL AND rep_price_ccy IS NOT NULL AND length(rep_price_ccy) >= 2 AND length(rep_price_ccy) <= 10)
  ),
  CHECK (
    (rep_value_amount IS NULL AND rep_value_ccy IS NULL)
    OR (rep_value_amount IS NOT NULL AND rep_value_ccy IS NOT NULL AND length(rep_value_ccy) >= 2 AND length(rep_value_ccy) <= 10)
  )
) WITHOUT ROWID;

CREATE TRIGGER position_line_alias_account_scope
  BEFORE INSERT ON position_line
  WHEN NOT EXISTS (
    SELECT 1 FROM alias
    WHERE id = NEW.alias_id
      AND (
        scope_kind != 'account'
        OR scope_ref = CAST((SELECT account_id FROM capture WHERE id = NEW.capture_id) AS TEXT)
      )
  )
BEGIN
  SELECT RAISE(ABORT, 'position_line: account-scoped alias cannot be used by another account');
END;

CREATE TRIGGER position_line_seal
  BEFORE INSERT ON position_line
  WHEN NOT EXISTS (
    SELECT 1 FROM position_line
    WHERE capture_id = NEW.capture_id AND line_no = NEW.line_no
  )
  AND NOT EXISTS (
    SELECT 1 FROM position_line
    WHERE capture_id = NEW.capture_id AND alias_id = NEW.alias_id AND bucket = NEW.bucket
  )
  AND (
    (SELECT COUNT(*) FROM position_line WHERE capture_id = NEW.capture_id)
      >= (SELECT line_count FROM capture WHERE id = NEW.capture_id)
    OR (
      typeof(NEW.line_no) = 'integer'
      AND NEW.line_no > (SELECT line_count FROM capture WHERE id = NEW.capture_id)
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'position_line: capture is sealed or failed');
END;

CREATE TRIGGER position_line_no_update
  BEFORE UPDATE ON position_line
BEGIN
  SELECT RAISE(ABORT, 'position_line: append-only, update forbidden');
END;

CREATE TRIGGER position_line_no_delete
  BEFORE DELETE ON position_line
  WHEN NOT EXISTS (
    SELECT 1 FROM purge_grant pg
    JOIN capture c ON c.account_id = pg.account_id
    WHERE c.id = OLD.capture_id
  )
BEGIN
  SELECT RAISE(ABORT, 'position_line: append-only, delete forbidden without purge_grant');
END;

CREATE TRIGGER position_line_no_replace_pk
  BEFORE INSERT ON position_line
  WHEN EXISTS (
    SELECT 1 FROM position_line
    WHERE capture_id = NEW.capture_id AND line_no = NEW.line_no
  )
BEGIN
  SELECT RAISE(ABORT, 'position_line: primary key already exists');
END;

CREATE TRIGGER position_line_no_replace_unique
  BEFORE INSERT ON position_line
  WHEN EXISTS (
    SELECT 1 FROM position_line
    WHERE capture_id = NEW.capture_id AND alias_id = NEW.alias_id AND bucket = NEW.bucket
  )
BEGIN
  SELECT RAISE(ABORT, 'position_line: duplicate (capture_id, alias_id, bucket)');
END;

-- 9. capture_waiver (WITHOUT ROWID): sealed by capture.waiver_count; 3-layer append-only; purge_grant gated delete
CREATE TABLE capture_waiver (
  capture_id INTEGER NOT NULL CHECK (typeof(capture_id) = 'integer'),
  line_no INTEGER NOT NULL CHECK (typeof(line_no) = 'integer' AND line_no >= 1),
  check_id TEXT NOT NULL CHECK (typeof(check_id) = 'text' AND length(check_id) > 0),
  PRIMARY KEY (capture_id, line_no, check_id),
  FOREIGN KEY (capture_id, line_no) REFERENCES position_line(capture_id, line_no)
) WITHOUT ROWID;

CREATE TRIGGER capture_waiver_seal
  BEFORE INSERT ON capture_waiver
  WHEN NOT EXISTS (
    SELECT 1 FROM capture_waiver
    WHERE capture_id = NEW.capture_id AND line_no = NEW.line_no AND check_id = NEW.check_id
  )
  AND (SELECT COUNT(*) FROM capture_waiver WHERE capture_id = NEW.capture_id)
      >= (SELECT waiver_count FROM capture WHERE id = NEW.capture_id)
BEGIN
  SELECT RAISE(ABORT, 'capture_waiver is sealed by capture.waiver_count');
END;

CREATE TRIGGER capture_waiver_no_update
  BEFORE UPDATE ON capture_waiver
BEGIN
  SELECT RAISE(ABORT, 'capture_waiver: append-only, update forbidden');
END;

CREATE TRIGGER capture_waiver_no_delete
  BEFORE DELETE ON capture_waiver
  WHEN NOT EXISTS (
    SELECT 1 FROM purge_grant pg
    JOIN capture c ON c.account_id = pg.account_id
    WHERE c.id = OLD.capture_id
  )
BEGIN
  SELECT RAISE(ABORT, 'capture_waiver: append-only, delete forbidden without purge_grant');
END;

CREATE TRIGGER capture_waiver_no_replace_pk
  BEFORE INSERT ON capture_waiver
  WHEN EXISTS (
    SELECT 1 FROM capture_waiver
    WHERE capture_id = NEW.capture_id AND line_no = NEW.line_no AND check_id = NEW.check_id
  )
BEGIN
  SELECT RAISE(ABORT, 'capture_waiver: primary key already exists');
END;

-- 10. price_point (WITHOUT ROWID): currency guard + 3-layer append-only
CREATE TABLE price_point (
  instrument_id INTEGER NOT NULL REFERENCES instrument(id) CHECK (typeof(instrument_id) = 'integer'),
  as_of TEXT NOT NULL CHECK (${instantCheck("as_of")}),
  connector_id INTEGER NOT NULL CHECK (typeof(connector_id) = 'integer'),
  recorded_at TEXT NOT NULL CHECK (${instantCheck("recorded_at")}),
  price_amount TEXT NOT NULL CHECK (${decimalCheck("price_amount")}),
  price_ccy TEXT NOT NULL CHECK (typeof(price_ccy) = 'text' AND length(price_ccy) >= 2 AND length(price_ccy) <= 10),
  PRIMARY KEY (instrument_id, as_of, connector_id, recorded_at)
) WITHOUT ROWID;

CREATE TRIGGER price_point_currency_guard
  BEFORE INSERT ON price_point
  WHEN (
    (SELECT class FROM instrument WHERE id = NEW.instrument_id) = 'cash'
    AND NEW.price_ccy != 'USD'
  ) OR (
    (SELECT class FROM instrument WHERE id = NEW.instrument_id) != 'cash'
    AND NEW.price_ccy != (SELECT currency FROM instrument WHERE id = NEW.instrument_id)
  )
BEGIN
  SELECT RAISE(ABORT, 'price_point: currency mismatch with instrument');
END;

CREATE TRIGGER price_point_no_update
  BEFORE UPDATE ON price_point
BEGIN
  SELECT RAISE(ABORT, 'price_point: append-only, update forbidden');
END;

CREATE TRIGGER price_point_no_delete
  BEFORE DELETE ON price_point
BEGIN
  SELECT RAISE(ABORT, 'price_point: append-only, delete forbidden');
END;

CREATE TRIGGER price_point_no_replace_pk
  BEFORE INSERT ON price_point
  WHEN EXISTS (
    SELECT 1 FROM price_point
    WHERE instrument_id = NEW.instrument_id
      AND as_of = NEW.as_of
      AND connector_id = NEW.connector_id
      AND recorded_at = NEW.recorded_at
  )
BEGIN
  SELECT RAISE(ABORT, 'price_point: primary key already exists');
END;

-- 11. price_fetch: 3-layer append-only
CREATE TABLE price_fetch (
  id INTEGER PRIMARY KEY,
  run_id INTEGER REFERENCES run(id) CHECK (run_id IS NULL OR typeof(run_id) = 'integer'),
  connector_id INTEGER NOT NULL CHECK (typeof(connector_id) = 'integer'),
  at TEXT NOT NULL CHECK (${instantCheck("at")}),
  status TEXT NOT NULL CHECK (status IN ('ok', 'failed')),
  got INTEGER CHECK (got IS NULL OR (typeof(got) = 'integer' AND got >= 0)),
  error_json TEXT,
  wanted_json TEXT,
  CHECK (
    (status = 'ok' AND got IS NOT NULL AND error_json IS NULL AND wanted_json IS NULL)
    OR (status = 'failed' AND got IS NULL AND error_json IS NOT NULL AND wanted_json IS NOT NULL)
  )
);

CREATE TRIGGER price_fetch_no_update
  BEFORE UPDATE ON price_fetch
BEGIN
  SELECT RAISE(ABORT, 'price_fetch: append-only, update forbidden');
END;

CREATE TRIGGER price_fetch_no_delete
  BEFORE DELETE ON price_fetch
BEGIN
  SELECT RAISE(ABORT, 'price_fetch: append-only, delete forbidden');
END;

CREATE TRIGGER price_fetch_no_replace_pk
  BEFORE INSERT ON price_fetch
  WHEN NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM price_fetch WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'price_fetch: primary key already exists');
END;

-- 12. corporate_action (04 §8-O): 3-layer append-only covering PK and UNIQUE
CREATE TABLE corporate_action (
  id INTEGER PRIMARY KEY,
  instrument_id INTEGER NOT NULL REFERENCES instrument(id) CHECK (typeof(instrument_id) = 'integer'),
  effective_date TEXT NOT NULL CHECK (${dateCheck("effective_date")}),
  recorded_at TEXT NOT NULL CHECK (${instantCheck("recorded_at")}),
  kind TEXT NOT NULL CHECK (kind IN ('split', 'reverse-split', 'stock-dividend')),
  ratio_num TEXT NOT NULL CHECK (${positiveDecimalCheck("ratio_num")}),
  ratio_den TEXT NOT NULL CHECK (${positiveDecimalCheck("ratio_den")}),
  connector_id INTEGER NOT NULL CHECK (typeof(connector_id) = 'integer'),
  note TEXT,
  UNIQUE (instrument_id, effective_date, kind, connector_id, recorded_at)
);

CREATE TRIGGER corporate_action_no_update
  BEFORE UPDATE ON corporate_action
BEGIN
  SELECT RAISE(ABORT, 'corporate_action: append-only, update forbidden');
END;

CREATE TRIGGER corporate_action_no_delete
  BEFORE DELETE ON corporate_action
BEGIN
  SELECT RAISE(ABORT, 'corporate_action: append-only, delete forbidden');
END;

CREATE TRIGGER corporate_action_no_replace_pk
  BEFORE INSERT ON corporate_action
  WHEN NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM corporate_action WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'corporate_action: primary key already exists');
END;

CREATE TRIGGER corporate_action_no_replace_unique
  BEFORE INSERT ON corporate_action
  WHEN EXISTS (
    SELECT 1 FROM corporate_action
    WHERE instrument_id = NEW.instrument_id
      AND effective_date = NEW.effective_date
      AND kind = NEW.kind
      AND connector_id = NEW.connector_id
      AND recorded_at = NEW.recorded_at
  )
BEGIN
  SELECT RAISE(ABORT, 'corporate_action: duplicate (instrument_id, effective_date, kind, connector_id, recorded_at)');
END;

-- 13. fundamental_point (WITHOUT ROWID): 3-layer append-only
CREATE TABLE fundamental_point (
  instrument_id INTEGER NOT NULL REFERENCES instrument(id) CHECK (typeof(instrument_id) = 'integer'),
  metric TEXT NOT NULL CHECK (typeof(metric) = 'text' AND length(metric) > 0),
  period TEXT NOT NULL CHECK (typeof(period) = 'text' AND length(period) > 0),
  period_end TEXT NOT NULL CHECK (${instantCheck("period_end")}),
  as_of TEXT NOT NULL CHECK (${instantCheck("as_of")}),
  connector_id INTEGER NOT NULL CHECK (typeof(connector_id) = 'integer'),
  recorded_at TEXT NOT NULL CHECK (${instantCheck("recorded_at")}),
  value TEXT NOT NULL CHECK (${decimalCheck("value")}),
  unit TEXT NOT NULL CHECK (typeof(unit) = 'text' AND length(unit) > 0),
  PRIMARY KEY (instrument_id, metric, period, as_of, connector_id, recorded_at)
) WITHOUT ROWID;

CREATE TRIGGER fundamental_point_no_update
  BEFORE UPDATE ON fundamental_point
BEGIN
  SELECT RAISE(ABORT, 'fundamental_point: append-only, update forbidden');
END;

CREATE TRIGGER fundamental_point_no_delete
  BEFORE DELETE ON fundamental_point
BEGIN
  SELECT RAISE(ABORT, 'fundamental_point: append-only, delete forbidden');
END;

CREATE TRIGGER fundamental_point_no_replace_pk
  BEFORE INSERT ON fundamental_point
  WHEN EXISTS (
    SELECT 1 FROM fundamental_point
    WHERE instrument_id = NEW.instrument_id
      AND metric = NEW.metric
      AND period = NEW.period
      AND as_of = NEW.as_of
      AND connector_id = NEW.connector_id
      AND recorded_at = NEW.recorded_at
  )
BEGIN
  SELECT RAISE(ABORT, 'fundamental_point: primary key already exists');
END;

-- 14. setting
CREATE TABLE setting (
  key TEXT PRIMARY KEY CHECK (typeof(key) = 'text' AND length(key) > 0),
  value TEXT NOT NULL
) WITHOUT ROWID;

-- 16. purge_log: 3-layer append-only (no sensitive account data)
CREATE TABLE purge_log (
  id INTEGER PRIMARY KEY,
  purged_at TEXT NOT NULL CHECK (${instantCheck("purged_at")}),
  note TEXT
);

CREATE TRIGGER purge_log_no_update
  BEFORE UPDATE ON purge_log
BEGIN
  SELECT RAISE(ABORT, 'purge_log: append-only, update forbidden');
END;

CREATE TRIGGER purge_log_no_delete
  BEFORE DELETE ON purge_log
BEGIN
  SELECT RAISE(ABORT, 'purge_log: append-only, delete forbidden');
END;

CREATE TRIGGER purge_log_no_replace_pk
  BEFORE INSERT ON purge_log
  WHEN NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM purge_log WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'purge_log: primary key already exists');
END;

-- Query indexes
CREATE INDEX idx_capture_account_asof_rec ON capture (account_id, as_of DESC, recorded_at DESC);
CREATE INDEX idx_capture_account_slot ON capture (account_id, slot) WHERE slot IS NOT NULL;
CREATE INDEX idx_alias_binding_alias_rec ON alias_binding (alias_id, recorded_at DESC);
CREATE INDEX idx_price_point_inst_asof_rec ON price_point (instrument_id, as_of DESC, recorded_at DESC);
CREATE INDEX idx_corporate_action_inst_date ON corporate_action (instrument_id, effective_date);
`;

const MIGRATION_V2_BITEMPORAL_METADATA_SQL = `
-- v2: bitemporal price_fetch metadata + append-only account_label_history & instrument_name_history

-- 1. Extend price_fetch with recorded_at and got_instruments_json, backfilling existing rows
ALTER TABLE price_fetch ADD COLUMN recorded_at TEXT;
ALTER TABLE price_fetch ADD COLUMN got_instruments_json TEXT;

DROP TRIGGER price_fetch_no_update;
UPDATE price_fetch SET recorded_at = at WHERE recorded_at IS NULL;

CREATE TRIGGER price_fetch_no_update
  BEFORE UPDATE ON price_fetch
BEGIN
  SELECT RAISE(ABORT, 'price_fetch: append-only, update forbidden');
END;

CREATE TRIGGER price_fetch_recorded_at_check
  BEFORE INSERT ON price_fetch
  WHEN NEW.recorded_at IS NULL OR NOT (${instantCheck("NEW.recorded_at")})
BEGIN
  SELECT RAISE(ABORT, 'price_fetch.recorded_at must be a non-null valid Instant');
END;

CREATE TRIGGER price_fetch_got_instruments_check
  BEFORE INSERT ON price_fetch
  WHEN NEW.got_instruments_json IS NOT NULL
    AND (
      NEW.status != 'ok'
      OR NOT json_valid(NEW.got_instruments_json)
      OR json_type(NEW.got_instruments_json) != 'array'
    )
BEGIN
  SELECT RAISE(ABORT, 'price_fetch.got_instruments_json must be a JSON array only when status = ok');
END;

-- 2. account_label_history (rowid table for immutable insertion order): 3-layer append-only, purgeable with purge_grant
CREATE TABLE account_label_history (
  account_id INTEGER NOT NULL REFERENCES account(id) CHECK (typeof(account_id) = 'integer'),
  recorded_at TEXT NOT NULL CHECK (${instantCheck("recorded_at")}),
  label TEXT NOT NULL CHECK (typeof(label) = 'text' AND length(label) > 0),
  PRIMARY KEY (account_id, recorded_at)
);

CREATE TRIGGER account_label_history_no_update
  BEFORE UPDATE ON account_label_history
BEGIN
  SELECT RAISE(ABORT, 'account_label_history: append-only, update forbidden');
END;

CREATE TRIGGER account_label_history_no_delete
  BEFORE DELETE ON account_label_history
  WHEN NOT EXISTS (SELECT 1 FROM purge_grant WHERE account_id = OLD.account_id)
BEGIN
  SELECT RAISE(ABORT, 'account_label_history: append-only, delete forbidden without purge_grant');
END;

CREATE TRIGGER account_label_history_no_replace_pk
  BEFORE INSERT ON account_label_history
  WHEN EXISTS (
    SELECT 1 FROM account_label_history
    WHERE account_id = NEW.account_id AND recorded_at = NEW.recorded_at
  )
BEGIN
  SELECT RAISE(ABORT, 'account_label_history: primary key already exists');
END;

-- Backfill existing account labels using created_at
INSERT INTO account_label_history (account_id, recorded_at, label)
SELECT id, created_at, label FROM account;

-- 3. instrument_name_history (rowid table for immutable insertion order): 3-layer append-only
CREATE TABLE instrument_name_history (
  instrument_id INTEGER NOT NULL REFERENCES instrument(id) CHECK (typeof(instrument_id) = 'integer'),
  recorded_at TEXT NOT NULL CHECK (${instantCheck("recorded_at")}),
  name TEXT NOT NULL CHECK (typeof(name) = 'text' AND length(name) > 0),
  PRIMARY KEY (instrument_id, recorded_at)
);

CREATE TRIGGER instrument_name_history_no_update
  BEFORE UPDATE ON instrument_name_history
BEGIN
  SELECT RAISE(ABORT, 'instrument_name_history: append-only, update forbidden');
END;

CREATE TRIGGER instrument_name_history_no_delete
  BEFORE DELETE ON instrument_name_history
BEGIN
  SELECT RAISE(ABORT, 'instrument_name_history: append-only, delete forbidden');
END;

CREATE TRIGGER instrument_name_history_no_replace_pk
  BEFORE INSERT ON instrument_name_history
  WHEN EXISTS (
    SELECT 1 FROM instrument_name_history
    WHERE instrument_id = NEW.instrument_id AND recorded_at = NEW.recorded_at
  )
BEGIN
  SELECT RAISE(ABORT, 'instrument_name_history: primary key already exists');
END;

-- Backfill existing instrument names with epoch-0 sentinel
INSERT INTO instrument_name_history (instrument_id, recorded_at, name)
SELECT id, '0000-01-01T00:00:00.000Z', name FROM instrument;

CREATE INDEX idx_account_label_history_acc_rec ON account_label_history (account_id, recorded_at DESC);
CREATE INDEX idx_instrument_name_history_inst_rec ON instrument_name_history (instrument_id, recorded_at DESC);
CREATE INDEX idx_price_fetch_at ON price_fetch (at DESC);
`;

const MIGRATION_V3_NOTE_REVISIONS_SQL = `
-- v3: note_revision (04b §3 / 04 §8-Q): history of the user's own notes ("持仓逻辑" 的历史版本), 3-layer append-only.
-- event_kind says what happened at that path: 'upsert' = the file exists with exactly this content (an empty file is an
-- 'upsert' with content ''), 'deleted' / 'archived' = the file no longer exists there (tombstone, content must be '').
CREATE TABLE note_revision (
  id INTEGER PRIMARY KEY,
  note_path TEXT NOT NULL CHECK (${notePathCheck("note_path")}),
  revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision >= 1),
  recorded_at TEXT NOT NULL CHECK (${instantCheck("recorded_at")}),
  source TEXT NOT NULL CHECK (source IN ('user', 'proposal_accepted', 'external_edit', 'migration')),
  content_sha256 TEXT NOT NULL CHECK (
    typeof(content_sha256) = 'text' AND length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^0-9a-f]*'
  ),
  content TEXT NOT NULL CHECK (typeof(content) = 'text'),
  summary TEXT CHECK (summary IS NULL OR (typeof(summary) = 'text' AND instr(summary, char(0)) = 0)),
  event_kind TEXT NOT NULL DEFAULT 'upsert' CHECK (event_kind IN ('upsert', 'deleted', 'archived')),
  UNIQUE (note_path, revision),
  CHECK (event_kind = 'upsert' OR content = '')
);

CREATE TRIGGER note_revision_no_update
  BEFORE UPDATE ON note_revision
BEGIN
  SELECT RAISE(ABORT, 'note_revision: append-only, update forbidden');
END;

CREATE TRIGGER note_revision_no_delete
  BEFORE DELETE ON note_revision
BEGIN
  SELECT RAISE(ABORT, 'note_revision: append-only, delete forbidden');
END;

CREATE TRIGGER note_revision_no_replace_pk
  BEFORE INSERT ON note_revision
  WHEN NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM note_revision WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'note_revision: primary key already exists');
END;

CREATE TRIGGER note_revision_no_replace_unique
  BEFORE INSERT ON note_revision
  WHEN EXISTS (
    SELECT 1 FROM note_revision WHERE note_path = NEW.note_path AND revision = NEW.revision
  )
BEGIN
  SELECT RAISE(ABORT, 'note_revision: duplicate (note_path, revision)');
END;

CREATE TRIGGER note_revision_monotonic_revision
  BEFORE INSERT ON note_revision
  WHEN NOT EXISTS (
      SELECT 1 FROM note_revision WHERE note_path = NEW.note_path AND revision = NEW.revision
    )
    AND NEW.revision IS NOT (
      SELECT COALESCE(MAX(revision), 0) + 1 FROM note_revision WHERE note_path = NEW.note_path
    )
BEGIN
  SELECT RAISE(ABORT, 'note_revision: revision must be exactly previous max + 1 for this note_path');
END;

-- Same-millisecond revisions are allowed (equal recorded_at); their order is fixed by revision = previous + 1.
CREATE TRIGGER note_revision_monotonic_recorded_at
  BEFORE INSERT ON note_revision
  WHEN NEW.recorded_at < (
    SELECT recorded_at FROM note_revision WHERE note_path = NEW.note_path ORDER BY revision DESC LIMIT 1
  )
BEGIN
  SELECT RAISE(ABORT, 'note_revision: recorded_at must not go backwards for this note_path');
END;

CREATE INDEX idx_note_revision_path_rev ON note_revision (note_path, revision DESC);
CREATE INDEX idx_note_revision_path_rec ON note_revision (note_path, recorded_at DESC);
`;

export const LEDGER_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "0001_initial_ledger",
    sql: INITIAL_LEDGER_SQL,
  },
  {
    version: 2,
    name: "0002_bitemporal_metadata",
    sql: MIGRATION_V2_BITEMPORAL_METADATA_SQL,
  },
  {
    version: 3,
    name: "0003_note_revisions",
    sql: MIGRATION_V3_NOTE_REVISIONS_SQL,
  },
];
