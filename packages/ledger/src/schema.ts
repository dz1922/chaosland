export type Migration = {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
};

const INSTANT_GLOB = "[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z";
const DATE_GLOB = "[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]";

const INITIAL_LEDGER_SQL = `
-- 1. instrument: only name is mutable; no delete; venue defaults to '' so UNIQUE works on cash instruments
CREATE TABLE instrument (
  id INTEGER PRIMARY KEY,
  class TEXT NOT NULL CHECK (class IN ('equity', 'etf', 'fund', 'crypto', 'cash', 'other')),
  symbol TEXT NOT NULL CHECK (length(symbol) > 0),
  venue TEXT NOT NULL DEFAULT '',
  market TEXT NOT NULL CHECK (market IN ('US', 'HK', 'CN', 'CRYPTO', 'OTHER')),
  currency TEXT NOT NULL CHECK (length(currency) >= 2 AND length(currency) <= 10),
  name TEXT NOT NULL CHECK (length(name) > 0),
  UNIQUE (class, symbol, venue)
);

CREATE TRIGGER instrument_only_name_mutable
  BEFORE UPDATE ON instrument
  WHEN OLD.id != NEW.id
    OR OLD.class != NEW.class
    OR OLD.symbol != NEW.symbol
    OR OLD.venue != NEW.venue
    OR OLD.market != NEW.market
    OR OLD.currency != NEW.currency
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

-- 2. alias: 3-layer append-only
CREATE TABLE alias (
  id INTEGER PRIMARY KEY,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('connector', 'account')),
  scope_ref TEXT NOT NULL CHECK (length(scope_ref) > 0),
  raw_key TEXT NOT NULL CHECK (length(raw_key) > 0),
  raw_name TEXT,
  UNIQUE (scope_kind, scope_ref, raw_key)
);

CREATE TRIGGER alias_no_update
  BEFORE UPDATE ON alias
BEGIN
  SELECT RAISE(ABORT, 'alias: append-only, update forbidden');
END;

CREATE TRIGGER alias_no_delete
  BEFORE DELETE ON alias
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

-- 3. alias_binding: 3-layer append-only; no 'ai' actor
CREATE TABLE alias_binding (
  alias_id INTEGER NOT NULL REFERENCES alias(id),
  recorded_at TEXT NOT NULL CHECK (recorded_at GLOB '${INSTANT_GLOB}'),
  instrument_id INTEGER REFERENCES instrument(id),
  by_kind TEXT NOT NULL CHECK (by_kind IN ('user', 'connector')),
  by_connector_id INTEGER,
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

-- 4. account: display metadata mutable, identity immutable, delete gated by purge_grant
CREATE TABLE account (
  id INTEGER PRIMARY KEY,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('connector', 'manual')),
  connector_id INTEGER,
  external_key TEXT,
  label TEXT NOT NULL CHECK (length(label) > 0),
  institution TEXT,
  masked_number TEXT,
  created_at TEXT NOT NULL CHECK (created_at GLOB '${INSTANT_GLOB}'),
  UNIQUE (connector_id, external_key),
  CHECK (
    (source_kind = 'connector' AND connector_id IS NOT NULL AND external_key IS NOT NULL AND length(external_key) > 0)
    OR (source_kind = 'manual' AND connector_id IS NULL AND external_key IS NULL)
  )
);

-- 15. purge_grant (defined before triggers referencing it for clarity)
CREATE TABLE purge_grant (
  account_id INTEGER PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
  granted_at TEXT NOT NULL CHECK (granted_at GLOB '${INSTANT_GLOB}')
);

CREATE TRIGGER account_identity_immutable
  BEFORE UPDATE ON account
  WHEN OLD.id != NEW.id
    OR OLD.source_kind != NEW.source_kind
    OR OLD.connector_id IS NOT NEW.connector_id
    OR OLD.external_key IS NOT NEW.external_key
    OR OLD.created_at != NEW.created_at
BEGIN
  SELECT RAISE(ABORT, 'account: identity columns are immutable');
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

-- 5. account_flag: 3-layer append-only, delete gated by purge_grant
CREATE TABLE account_flag (
  account_id INTEGER NOT NULL REFERENCES account(id),
  recorded_at TEXT NOT NULL CHECK (recorded_at GLOB '${INSTANT_GLOB}'),
  hidden INTEGER NOT NULL CHECK (hidden IN (0, 1)),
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

-- 6. run: forward-only state transitions; identity immutable; no delete
CREATE TABLE run (
  id INTEGER PRIMARY KEY,
  schedule_id TEXT,
  slot TEXT,
  attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('scheduled', 'catch-up', 'manual')),
  state TEXT NOT NULL CHECK (state IN ('running', 'succeeded', 'failed', 'abandoned', 'missed')),
  started_at TEXT NOT NULL CHECK (started_at GLOB '${INSTANT_GLOB}'),
  ended_at TEXT CHECK (ended_at IS NULL OR ended_at GLOB '${INSTANT_GLOB}'),
  boot_id TEXT,
  error_json TEXT,
  UNIQUE (schedule_id, slot, attempt),
  CHECK (trigger_kind != 'manual' OR slot IS NULL),
  CHECK (
    (state = 'running' AND ended_at IS NULL AND error_json IS NULL)
    OR (state = 'succeeded' AND ended_at IS NOT NULL AND error_json IS NULL)
    OR (state IN ('failed', 'abandoned') AND ended_at IS NOT NULL)
    OR (state = 'missed' AND error_json IS NULL)
  )
);

CREATE TRIGGER run_forward_only_update
  BEFORE UPDATE ON run
  WHEN OLD.id != NEW.id
    OR OLD.schedule_id IS NOT NEW.schedule_id
    OR OLD.slot IS NOT NEW.slot
    OR OLD.attempt != NEW.attempt
    OR OLD.trigger_kind != NEW.trigger_kind
    OR OLD.started_at != NEW.started_at
    OR OLD.boot_id IS NOT NEW.boot_id
    OR OLD.state != 'running'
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

-- 7. capture: 3-layer append-only covering PK and all UNIQUE keys; same-account supersedes; purge_grant gated delete
CREATE TABLE capture (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES account(id),
  as_of TEXT NOT NULL CHECK (as_of GLOB '${INSTANT_GLOB}'),
  recorded_at TEXT NOT NULL CHECK (recorded_at GLOB '${INSTANT_GLOB}'),
  slot TEXT,
  source_as_of TEXT CHECK (source_as_of IS NULL OR source_as_of GLOB '${INSTANT_GLOB}'),
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('run', 'import', 'correction')),
  run_id INTEGER REFERENCES run(id),
  draft_id TEXT,
  supersedes INTEGER REFERENCES capture(id),
  status TEXT NOT NULL CHECK (status IN ('ok', 'partial', 'failed')),
  line_count INTEGER NOT NULL CHECK (line_count >= 0),
  reported_total_amount TEXT,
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
    (status = 'failed' AND line_count = 0 AND error_json IS NOT NULL AND missing_json IS NULL AND reported_total_amount IS NULL AND reported_total_ccy IS NULL)
    OR (status = 'partial' AND missing_json IS NOT NULL AND error_json IS NULL)
    OR (status = 'ok' AND error_json IS NULL AND missing_json IS NULL)
  ),
  CHECK (
    (reported_total_amount IS NULL AND reported_total_ccy IS NULL)
    OR (reported_total_amount IS NOT NULL AND reported_total_ccy IS NOT NULL AND length(reported_total_ccy) >= 2 AND length(reported_total_ccy) <= 10)
  )
);

CREATE TRIGGER capture_supersedes_same_account
  BEFORE INSERT ON capture
  WHEN NEW.supersedes IS NOT NULL
    AND (
      (NEW.id IS NOT NULL AND NEW.supersedes = NEW.id)
      OR (SELECT account_id FROM capture WHERE id = NEW.supersedes) != NEW.account_id
    )
BEGIN
  SELECT RAISE(ABORT, 'capture: supersedes must reference a capture of the same account');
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

-- 8. position_line (WITHOUT ROWID): sealed at capture.line_count; 3-layer append-only; purge_grant gated delete
CREATE TABLE position_line (
  capture_id INTEGER NOT NULL REFERENCES capture(id),
  line_no INTEGER NOT NULL CHECK (line_no >= 1),
  alias_id INTEGER NOT NULL REFERENCES alias(id),
  bucket TEXT NOT NULL CHECK (length(bucket) > 0),
  qty TEXT NOT NULL,
  available_qty TEXT,
  cost_amount TEXT,
  cost_ccy TEXT,
  rep_price_amount TEXT,
  rep_price_ccy TEXT,
  rep_value_amount TEXT,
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

CREATE TRIGGER position_line_seal
  BEFORE INSERT ON position_line
  WHEN (SELECT COUNT(*) FROM position_line WHERE capture_id = NEW.capture_id)
       >= (SELECT line_count FROM capture WHERE id = NEW.capture_id)
    OR NEW.line_no > (SELECT line_count FROM capture WHERE id = NEW.capture_id)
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

-- 9. capture_waiver (WITHOUT ROWID): 3-layer append-only; purge_grant gated delete
CREATE TABLE capture_waiver (
  capture_id INTEGER NOT NULL,
  line_no INTEGER NOT NULL,
  check_id TEXT NOT NULL CHECK (length(check_id) > 0),
  PRIMARY KEY (capture_id, line_no, check_id),
  FOREIGN KEY (capture_id, line_no) REFERENCES position_line(capture_id, line_no)
) WITHOUT ROWID;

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
  instrument_id INTEGER NOT NULL REFERENCES instrument(id),
  as_of TEXT NOT NULL CHECK (as_of GLOB '${INSTANT_GLOB}'),
  connector_id INTEGER NOT NULL,
  recorded_at TEXT NOT NULL CHECK (recorded_at GLOB '${INSTANT_GLOB}'),
  price_amount TEXT NOT NULL,
  price_ccy TEXT NOT NULL CHECK (length(price_ccy) >= 2 AND length(price_ccy) <= 10),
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
  run_id INTEGER REFERENCES run(id),
  connector_id INTEGER NOT NULL,
  at TEXT NOT NULL CHECK (at GLOB '${INSTANT_GLOB}'),
  status TEXT NOT NULL CHECK (status IN ('ok', 'failed')),
  got INTEGER CHECK (got IS NULL OR got >= 0),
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
  instrument_id INTEGER NOT NULL REFERENCES instrument(id),
  effective_date TEXT NOT NULL CHECK (effective_date GLOB '${DATE_GLOB}'),
  recorded_at TEXT NOT NULL CHECK (recorded_at GLOB '${INSTANT_GLOB}'),
  kind TEXT NOT NULL CHECK (kind IN ('split', 'reverse-split', 'stock-dividend')),
  ratio_num TEXT NOT NULL,
  ratio_den TEXT NOT NULL,
  connector_id INTEGER NOT NULL,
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
  instrument_id INTEGER NOT NULL REFERENCES instrument(id),
  metric TEXT NOT NULL CHECK (length(metric) > 0),
  period TEXT NOT NULL CHECK (length(period) > 0),
  period_end TEXT NOT NULL CHECK (period_end GLOB '${INSTANT_GLOB}'),
  as_of TEXT NOT NULL CHECK (as_of GLOB '${INSTANT_GLOB}'),
  connector_id INTEGER NOT NULL,
  recorded_at TEXT NOT NULL CHECK (recorded_at GLOB '${INSTANT_GLOB}'),
  value TEXT NOT NULL,
  unit TEXT NOT NULL CHECK (length(unit) > 0),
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
  key TEXT PRIMARY KEY CHECK (length(key) > 0),
  value TEXT NOT NULL
) WITHOUT ROWID;

-- 16. purge_log: 3-layer append-only (no sensitive account data)
CREATE TABLE purge_log (
  id INTEGER PRIMARY KEY,
  purged_at TEXT NOT NULL CHECK (purged_at GLOB '${INSTANT_GLOB}'),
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

export const LEDGER_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "0001_initial_ledger",
    sql: INITIAL_LEDGER_SQL,
  },
];
