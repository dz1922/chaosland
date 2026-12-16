-- PROPOSED fixes (not in 04-domain-model.md). Applied on top of schema.sql in tests only.

-- 1. INSERT OR REPLACE / REPLACE-on-UNIQUE silently deletes a row without firing DELETE triggers
--    (SQLite default: recursive_triggers=OFF). A BEFORE INSERT guard fires first.
CREATE TRIGGER price_point_no_replace BEFORE INSERT ON price_point
WHEN EXISTS (SELECT 1 FROM price_point WHERE instrument_id=NEW.instrument_id AND as_of=NEW.as_of AND connector_id=NEW.connector_id)
BEGIN SELECT RAISE(ABORT,'append-only: no replace (price_point)'); END;
CREATE TRIGGER alias_binding_no_replace BEFORE INSERT ON alias_binding
WHEN EXISTS (SELECT 1 FROM alias_binding WHERE alias_id=NEW.alias_id AND recorded_at=NEW.recorded_at)
BEGIN SELECT RAISE(ABORT,'append-only: no replace (alias_binding)'); END;
CREATE TRIGGER position_line_no_replace BEFORE INSERT ON position_line
WHEN EXISTS (SELECT 1 FROM position_line WHERE capture_id=NEW.capture_id AND line_no=NEW.line_no)
BEGIN SELECT RAISE(ABORT,'append-only: no replace (position_line)'); END;

-- 2. Seal a capture: lines can only be inserted while count(lines) < declared line_count.
--    (UPDATE/DELETE triggers alone do not stop "append another line to an old capture".)
ALTER TABLE capture ADD COLUMN line_count INTEGER NOT NULL DEFAULT 0;
CREATE TRIGGER position_line_sealed BEFORE INSERT ON position_line
WHEN (SELECT COUNT(*) FROM position_line WHERE capture_id=NEW.capture_id)
     >= (SELECT line_count FROM capture WHERE id=NEW.capture_id)
BEGIN SELECT RAISE(ABORT,'capture is sealed'); END;
