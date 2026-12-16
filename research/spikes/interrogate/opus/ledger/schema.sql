-- Throwaway executable model of 04-domain-model.md (+ candidate-1 §3 tables).
-- Faithful to the design: what the doc names is here. Things the doc does NOT say
-- but a SQL schema must decide are marked  -- [ASSUMED].
-- Instants: fixed-width canonical UTC 'YYYY-MM-DDTHH:MM:SSZ' [ASSUMED: 04 only says "UTC ISO 8601"].
-- Decimals: TEXT.

CREATE TABLE instrument (
  id       INTEGER PRIMARY KEY,
  class    TEXT NOT NULL CHECK (class IN ('equity','etf','fund','crypto','cash','other')),
  symbol   TEXT NOT NULL,
  venue    TEXT,                                   -- MIC, NULL for crypto/cash
  market   TEXT NOT NULL CHECK (market IN ('US','HK','CN','CRYPTO','OTHER')),
  currency TEXT NOT NULL,
  name     TEXT NOT NULL,
  UNIQUE (class, symbol, venue)                    -- candidate-1 §3
);
-- 04 §1: "name 是唯一可变字段". No mechanism is stated; this trigger is [ASSUMED].
CREATE TRIGGER instrument_only_name_mutable BEFORE UPDATE ON instrument
WHEN NEW.id IS NOT OLD.id OR NEW.class IS NOT OLD.class OR NEW.symbol IS NOT OLD.symbol
  OR NEW.venue IS NOT OLD.venue OR NEW.market IS NOT OLD.market OR NEW.currency IS NOT OLD.currency
BEGIN SELECT RAISE(ABORT, 'instrument: only name is mutable'); END;
CREATE TRIGGER instrument_no_delete BEFORE DELETE ON instrument
BEGIN SELECT RAISE(ABORT, 'instrument: no delete'); END;

CREATE TABLE alias (
  id         INTEGER PRIMARY KEY,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('connector','account')),
  scope_ref  TEXT NOT NULL,                        -- connectorKind or accountId
  raw_key    TEXT NOT NULL,
  raw_name   TEXT,
  UNIQUE (scope_kind, scope_ref, raw_key)
);

CREATE TABLE alias_binding (
  alias_id     INTEGER NOT NULL REFERENCES alias(id),
  recorded_at  TEXT NOT NULL CHECK (recorded_at GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9]Z'),
  instrument_id INTEGER REFERENCES instrument(id), -- NULL = unbind
  by_kind      TEXT NOT NULL CHECK (by_kind IN ('user','connector')),
  by_connector_id INTEGER,
  PRIMARY KEY (alias_id, recorded_at)              -- candidate-1 §3
);

CREATE TABLE account (
  id          INTEGER PRIMARY KEY,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('connector','manual')),
  connector_id INTEGER,
  external_key TEXT,
  label       TEXT NOT NULL,
  institution TEXT,
  masked_number TEXT,
  hidden      INTEGER NOT NULL DEFAULT 0,          -- 04 [嫁接 C2]
  UNIQUE (connector_id, external_key),
  CHECK ((source_kind='manual' AND connector_id IS NULL) OR (source_kind='connector' AND connector_id IS NOT NULL AND external_key IS NOT NULL))
);

CREATE TABLE capture (
  id          INTEGER PRIMARY KEY,
  account_id  INTEGER NOT NULL REFERENCES account(id),
  as_of       TEXT NOT NULL CHECK (as_of GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9]Z'),
  recorded_at TEXT NOT NULL CHECK (recorded_at GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9]Z'),
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('run','import','correction')),
  run_id      INTEGER,
  draft_id    INTEGER,
  supersedes  INTEGER REFERENCES capture(id),
  status      TEXT NOT NULL CHECK (status IN ('ok','partial','failed')),
  reported_total_amount TEXT,
  reported_total_ccy    TEXT,
  missing_json TEXT,                               -- partial: SafeError[]
  error_json   TEXT,                               -- failed: SafeError
  CHECK ((origin_kind='run'        AND run_id IS NOT NULL AND draft_id IS NULL AND supersedes IS NULL)
      OR (origin_kind='import'     AND draft_id IS NOT NULL AND run_id IS NULL AND supersedes IS NULL)
      OR (origin_kind='correction' AND supersedes IS NOT NULL AND run_id IS NULL AND draft_id IS NULL)),
  CHECK ((status='failed') = (error_json IS NOT NULL)),
  CHECK ((status='partial') = (missing_json IS NOT NULL)),
  UNIQUE (supersedes),                             -- 04 §2 "supersedes 唯一"
  UNIQUE (run_id, account_id),                     -- candidate-1 §3
  UNIQUE (draft_id)
);
CREATE INDEX capture_by_account ON capture (account_id, as_of DESC, recorded_at DESC);

CREATE TABLE position_line (
  capture_id INTEGER NOT NULL REFERENCES capture(id),
  line_no    INTEGER NOT NULL,
  alias_id   INTEGER NOT NULL REFERENCES alias(id),
  bucket     TEXT NOT NULL,
  qty        TEXT NOT NULL,
  available_qty TEXT,
  cost_amount TEXT, cost_ccy TEXT,
  rep_price_amount TEXT, rep_price_ccy TEXT,
  rep_value_amount TEXT, rep_value_ccy TEXT,
  PRIMARY KEY (capture_id, line_no),
  UNIQUE (capture_id, alias_id, bucket)
) WITHOUT ROWID;

CREATE TABLE price_point (
  instrument_id INTEGER NOT NULL REFERENCES instrument(id),
  as_of       TEXT NOT NULL CHECK (as_of GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9]Z'),
  recorded_at TEXT NOT NULL CHECK (recorded_at GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9]Z'),
  price_amount TEXT NOT NULL,
  price_ccy    TEXT NOT NULL,
  connector_id INTEGER NOT NULL,
  PRIMARY KEY (instrument_id, as_of, connector_id) -- candidate-1 §3
) WITHOUT ROWID;

CREATE TABLE price_fetch (
  id           INTEGER PRIMARY KEY,
  run_id       INTEGER,
  connector_id INTEGER NOT NULL,
  at           TEXT NOT NULL CHECK (at GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9]Z'),
  status       TEXT NOT NULL CHECK (status IN ('ok','failed')),
  got          INTEGER,                            -- ok: how many quotes
  error_json   TEXT,                               -- failed: SafeError
  wanted_json  TEXT,                               -- failed: InstrumentId[]
  CHECK ((status='ok' AND got IS NOT NULL AND error_json IS NULL) OR (status='failed' AND error_json IS NOT NULL AND wanted_json IS NOT NULL))
);

CREATE TABLE run (
  id          INTEGER PRIMARY KEY,
  schedule_id INTEGER,
  slot        TEXT,
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('scheduled','catch-up','manual')),
  state       TEXT NOT NULL CHECK (state IN ('running','succeeded','failed','abandoned','missed')),
  started_at  TEXT,
  ended_at    TEXT,
  boot_id     TEXT,
  error       TEXT,
  UNIQUE (schedule_id, slot)                       -- 04 §2
);
-- candidate-1 §3: "`state` moves forward only". No mechanism stated; [ASSUMED] trigger.
CREATE TRIGGER run_forward_only BEFORE UPDATE ON run
WHEN NOT (OLD.state='running' AND NEW.state IN ('succeeded','failed','abandoned')
          AND NEW.id=OLD.id AND NEW.schedule_id IS OLD.schedule_id AND NEW.slot IS OLD.slot
          AND NEW.trigger_kind=OLD.trigger_kind)
BEGIN SELECT RAISE(ABORT, 'run: state moves forward only'); END;
CREATE TRIGGER run_no_delete BEFORE DELETE ON run
BEGIN SELECT RAISE(ABORT, 'run: no delete'); END;

CREATE TABLE capture_waiver (
  capture_id INTEGER NOT NULL,
  line_no    INTEGER NOT NULL,
  check_id   TEXT NOT NULL,
  PRIMARY KEY (capture_id, line_no, check_id),
  FOREIGN KEY (capture_id, line_no) REFERENCES position_line(capture_id, line_no)
) WITHOUT ROWID;

CREATE TABLE setting (key TEXT PRIMARY KEY, value TEXT NOT NULL);   -- mutable (candidate-1 §3)

-- 04 §2: "SQLite 触发器拦截所有只追加表上的 UPDATE 和 DELETE".
-- Append-only per 04 §3 / candidate-1 §3: alias, alias_binding, capture, position_line,
-- price_point, price_fetch, capture_waiver.
CREATE TRIGGER alias_ao_u BEFORE UPDATE ON alias BEGIN SELECT RAISE(ABORT,'append-only: alias'); END;
CREATE TRIGGER alias_ao_d BEFORE DELETE ON alias BEGIN SELECT RAISE(ABORT,'append-only: alias'); END;
CREATE TRIGGER alias_binding_ao_u BEFORE UPDATE ON alias_binding BEGIN SELECT RAISE(ABORT,'append-only: alias_binding'); END;
CREATE TRIGGER alias_binding_ao_d BEFORE DELETE ON alias_binding BEGIN SELECT RAISE(ABORT,'append-only: alias_binding'); END;
CREATE TRIGGER capture_ao_u BEFORE UPDATE ON capture BEGIN SELECT RAISE(ABORT,'append-only: capture'); END;
CREATE TRIGGER capture_ao_d BEFORE DELETE ON capture BEGIN SELECT RAISE(ABORT,'append-only: capture'); END;
CREATE TRIGGER position_line_ao_u BEFORE UPDATE ON position_line BEGIN SELECT RAISE(ABORT,'append-only: position_line'); END;
CREATE TRIGGER position_line_ao_d BEFORE DELETE ON position_line BEGIN SELECT RAISE(ABORT,'append-only: position_line'); END;
CREATE TRIGGER price_point_ao_u BEFORE UPDATE ON price_point BEGIN SELECT RAISE(ABORT,'append-only: price_point'); END;
CREATE TRIGGER price_point_ao_d BEFORE DELETE ON price_point BEGIN SELECT RAISE(ABORT,'append-only: price_point'); END;
CREATE TRIGGER price_fetch_ao_u BEFORE UPDATE ON price_fetch BEGIN SELECT RAISE(ABORT,'append-only: price_fetch'); END;
CREATE TRIGGER price_fetch_ao_d BEFORE DELETE ON price_fetch BEGIN SELECT RAISE(ABORT,'append-only: price_fetch'); END;
CREATE TRIGGER capture_waiver_ao_u BEFORE UPDATE ON capture_waiver BEGIN SELECT RAISE(ABORT,'append-only: capture_waiver'); END;
CREATE TRIGGER capture_waiver_ao_d BEFORE DELETE ON capture_waiver BEGIN SELECT RAISE(ABORT,'append-only: capture_waiver'); END;
