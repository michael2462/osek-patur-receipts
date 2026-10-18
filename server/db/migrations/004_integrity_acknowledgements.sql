------------------------------------------------------------------------------
-- 004: explicit acknowledgement of data inconsistencies (RECOVERY.md)
------------------------------------------------------------------------------
-- The startup check (server/domain/issue-recovery.ts) can find the data directory inconsistent:
-- receipt files in archive/ with no row (the database is older than the archive), numbers with
-- neither a row nor a file, or committed receipts whose original is missing or changed. While any
-- of these stands, issuing is blocked. The fix is to restore the matching data. When that is
-- impossible, the owner acknowledges the exact set of problems, with a reason, and the counter is
-- moved past every number that has a file. Both are recorded here, append-only, so a missing
-- historical record is never silently accepted: it stays visible as "acknowledged".

CREATE TABLE integrity_acknowledgements (
  id               INTEGER PRIMARY KEY,
  batch            TEXT NOT NULL UNIQUE,
  acknowledged_at  TEXT NOT NULL,
  reason           TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  -- The receipt counter before and after, when the acknowledgement moved it; both NULL otherwise.
  counter_from     INTEGER CHECK (counter_from IS NULL OR counter_from > 0),
  counter_to       INTEGER CHECK (counter_to IS NULL OR counter_to > 0),
  CHECK ((counter_from IS NULL) = (counter_to IS NULL)),
  CHECK (counter_to IS NULL OR counter_to > counter_from)
) STRICT;

CREATE TABLE integrity_acknowledged_items (
  id                  INTEGER PRIMARY KEY,
  acknowledgement_id  INTEGER NOT NULL REFERENCES integrity_acknowledgements(id) ON DELETE RESTRICT,
  -- unrecorded_file:   a receipt file in archive/ with no row (path + its sha256 at the time)
  -- missing_number:    a number below the moved counter with neither a row nor a file
  -- missing_original:  a committed receipt whose stored original does not exist
  -- changed_original:  a committed receipt whose stored original no longer matches its hash
  kind                TEXT NOT NULL CHECK (kind IN ('unrecorded_file', 'missing_number', 'missing_original', 'changed_original')),
  number              INTEGER NOT NULL CHECK (number > 0),
  receipt_id          INTEGER REFERENCES receipts(id) ON DELETE RESTRICT,
  path                TEXT,
  sha256              TEXT CHECK (sha256 IS NULL OR length(sha256) = 64),
  CHECK (kind <> 'unrecorded_file' OR (path IS NOT NULL AND sha256 IS NOT NULL AND receipt_id IS NULL)),
  CHECK (kind <> 'missing_number' OR (path IS NULL AND sha256 IS NULL AND receipt_id IS NULL)),
  CHECK (kind NOT IN ('missing_original', 'changed_original') OR (receipt_id IS NOT NULL AND path IS NOT NULL)),
  CHECK (kind <> 'changed_original' OR sha256 IS NOT NULL)
) STRICT;

CREATE INDEX integrity_acknowledged_items_kind ON integrity_acknowledged_items (kind, number);
CREATE INDEX integrity_acknowledged_items_ack ON integrity_acknowledged_items (acknowledgement_id);

CREATE TRIGGER integrity_acknowledgements_immutable BEFORE UPDATE ON integrity_acknowledgements
BEGIN SELECT RAISE(ABORT, 'integrity acknowledgements are append-only'); END;
CREATE TRIGGER integrity_acknowledgements_no_delete BEFORE DELETE ON integrity_acknowledgements
BEGIN SELECT RAISE(ABORT, 'integrity acknowledgements are append-only'); END;
CREATE TRIGGER integrity_acknowledged_items_immutable BEFORE UPDATE ON integrity_acknowledged_items
BEGIN SELECT RAISE(ABORT, 'integrity acknowledgements are append-only'); END;
CREATE TRIGGER integrity_acknowledged_items_no_delete BEFORE DELETE ON integrity_acknowledged_items
BEGIN SELECT RAISE(ABORT, 'integrity acknowledgements are append-only'); END;
