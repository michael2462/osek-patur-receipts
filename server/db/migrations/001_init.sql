-- 001_init: core schema and data-integrity rules.
-- Rule numbers (I1..I16) refer to IMPLEMENTATION_PLAN.md section 2.
-- Conventions: money = integer agorot; durations = integer minutes;
-- dates = 'YYYY-MM-DD'; timestamps = ISO-8601 UTC ('...Z').

------------------------------------------------------------------------------
-- Business settings (single row) and content-addressed assets
------------------------------------------------------------------------------

CREATE TABLE assets (
  sha256      TEXT PRIMARY KEY CHECK (length(sha256) = 64),
  kind        TEXT NOT NULL CHECK (kind IN ('logo', 'signature')),
  mime        TEXT NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/svg+xml')),
  path        TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL
) STRICT;

-- Issued receipts reference assets by hash, so assets are never changed or removed (I11).
CREATE TRIGGER assets_immutable BEFORE UPDATE ON assets
BEGIN SELECT RAISE(ABORT, 'assets are immutable'); END;
CREATE TRIGGER assets_no_delete BEFORE DELETE ON assets
BEGIN SELECT RAISE(ABORT, 'assets cannot be deleted'); END;

-- Business details start empty (no personal data in source control); the Settings page fills them
-- and the issue flow refuses to run until the required ones are set.
CREATE TABLE settings (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  business_name     TEXT NOT NULL,
  id_label          TEXT NOT NULL,
  business_id       TEXT NOT NULL,
  email             TEXT NOT NULL,
  phone             TEXT,
  logo_sha256       TEXT REFERENCES assets(sha256),
  signature_sha256  TEXT REFERENCES assets(sha256),
  customer_label    TEXT NOT NULL CHECK (customer_label IN ('עבור', 'לכבוד')),
  updated_at        TEXT NOT NULL
) STRICT;

CREATE TRIGGER settings_no_delete BEFORE DELETE ON settings
BEGIN SELECT RAISE(ABORT, 'settings cannot be deleted'); END;

INSERT INTO settings (id, business_name, id_label, business_id, email, phone, customer_label, updated_at)
VALUES (1, '', 'עוסק פטור', '', '', NULL, 'עבור', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

------------------------------------------------------------------------------
-- Customers (I13: never deleted once referenced; archive instead)
------------------------------------------------------------------------------

CREATE TABLE customers (
  id                  INTEGER PRIMARY KEY,
  name                TEXT NOT NULL CHECK (length(trim(name)) > 0),
  tax_id              TEXT,
  email               TEXT,
  phone               TEXT,
  notes               TEXT,
  hourly_rate_agorot  INTEGER CHECK (hourly_rate_agorot IS NULL OR hourly_rate_agorot >= 0),
  archived_at         TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
) STRICT;

------------------------------------------------------------------------------
-- Receipt numbering (I2, I3)
------------------------------------------------------------------------------

CREATE TABLE receipt_counters (
  series       TEXT PRIMARY KEY CHECK (series = 'main'),
  next_number  INTEGER NOT NULL CHECK (next_number > 0)
) STRICT;

-- D1: the app continues the ypay series at 800005.
INSERT INTO receipt_counters (series, next_number) VALUES ('main', 800005);

CREATE TRIGGER receipt_counters_no_delete BEFORE DELETE ON receipt_counters
BEGIN SELECT RAISE(ABORT, 'receipt counter cannot be deleted'); END;

CREATE TRIGGER receipt_counters_no_decrease BEFORE UPDATE ON receipt_counters
WHEN NEW.next_number < OLD.next_number OR NEW.series IS NOT OLD.series
BEGIN SELECT RAISE(ABORT, 'receipt counter can only move forward'); END;

------------------------------------------------------------------------------
-- Receipts: append-only (I1, I4, I5, I8, I11)
------------------------------------------------------------------------------

CREATE TABLE receipts (
  id                  INTEGER PRIMARY KEY,
  series              TEXT NOT NULL CHECK (series IN ('main', 'yeshinvoice', 'invoice4u')),
  number              INTEGER NOT NULL CHECK (number > 0),
  source_system       TEXT NOT NULL CHECK (source_system IN ('app', 'ypay', 'yeshinvoice', 'invoice4u')),
  issue_token         TEXT UNIQUE,
  template_version    INTEGER,
  issue_date          TEXT NOT NULL CHECK (date(issue_date) IS issue_date),
  issued_at           TEXT CHECK (issued_at IS NULL OR issued_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*Z'),

  customer_id         INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  customer_name       TEXT NOT NULL CHECK (length(trim(customer_name)) > 0),
  business_snapshot   TEXT NOT NULL CHECK (json_valid(business_snapshot)),
  description         TEXT,
  internal_note       TEXT,

  -- Payment record (D5): stored with the receipt, never on the customer.
  -- Which fields a method may use is defined in shared/payment-methods.ts and enforced below:
  --   bank_transfer: bank, branch, account, reference (אסמכתא)
  --   cheque:        bank, branch, account, reference = cheque number
  --   bit / paybox / credit_card: reference only
  --   other:         reference = free-text details
  --   cash:          nothing
  payment_method      TEXT NOT NULL CHECK (payment_method IN
                        ('bank_transfer', 'cash', 'cheque', 'credit_card', 'bit', 'paybox', 'other')),
  payment_date        TEXT NOT NULL CHECK (date(payment_date) IS payment_date),
  bank_code           TEXT,
  branch              TEXT,
  account_number      TEXT,
  payment_reference   TEXT,
  amount_agorot       INTEGER NOT NULL CHECK (amount_agorot > 0),
  withholding_agorot  INTEGER NOT NULL DEFAULT 0 CHECK (withholding_agorot >= 0),
  currency            TEXT NOT NULL DEFAULT 'ILS' CHECK (currency = 'ILS'),

  pdf_path            TEXT NOT NULL UNIQUE,
  pdf_sha256          TEXT NOT NULL CHECK (length(pdf_sha256) = 64),
  created_at          TEXT NOT NULL,

  UNIQUE (series, number),
  CHECK (payment_method IN ('bank_transfer', 'cheque')
         OR (bank_code IS NULL AND branch IS NULL AND account_number IS NULL)),
  CHECK (payment_method <> 'cash' OR payment_reference IS NULL),
  CHECK (
    (source_system IN ('app', 'ypay') AND series = 'main') OR
    (source_system = 'yeshinvoice' AND series = 'yeshinvoice') OR
    (source_system = 'invoice4u' AND series = 'invoice4u')
  ),
  CHECK (source_system <> 'app' OR
         (issue_token IS NOT NULL AND issued_at IS NOT NULL AND template_version IS NOT NULL))
) STRICT;

CREATE INDEX receipts_payment_date ON receipts (payment_date);
CREATE INDEX receipts_customer ON receipts (customer_id);

-- I2: an app receipt must take exactly the next number.
CREATE TRIGGER receipts_app_number_sequential BEFORE INSERT ON receipts
WHEN NEW.source_system = 'app'
 AND NEW.number IS NOT (SELECT next_number FROM receipt_counters WHERE series = NEW.series)
BEGIN SELECT RAISE(ABORT, 'receipt number must equal the next number in the series'); END;

-- Imported main-series numbers (ypay 800000-800004) must sit below the app counter.
CREATE TRIGGER receipts_import_below_counter BEFORE INSERT ON receipts
WHEN NEW.source_system <> 'app' AND NEW.series = 'main'
 AND NEW.number >= (SELECT next_number FROM receipt_counters WHERE series = 'main')
BEGIN SELECT RAISE(ABORT, 'imported main-series numbers must be below the app counter'); END;

-- I14: number order and issue-date order agree within the main series.
CREATE TRIGGER receipts_app_issue_date_order BEFORE INSERT ON receipts
WHEN NEW.source_system = 'app'
 AND NEW.issue_date < (SELECT MAX(issue_date) FROM receipts WHERE series = 'main')
BEGIN SELECT RAISE(ABORT, 'issue date cannot be earlier than the last issued receipt'); END;

-- I2: advancing the counter happens inside the same transaction as the insert.
CREATE TRIGGER receipts_advance_counter AFTER INSERT ON receipts
WHEN NEW.source_system = 'app'
BEGIN UPDATE receipt_counters SET next_number = NEW.number + 1 WHERE series = NEW.series; END;

-- I3: settings may move the counter forward, but never onto or below an existing number.
CREATE TRIGGER receipt_counters_above_existing BEFORE UPDATE ON receipt_counters
WHEN NEW.next_number <= (SELECT COALESCE(MAX(number), 0) FROM receipts WHERE series = NEW.series)
BEGIN SELECT RAISE(ABORT, 'receipt counter must be above every existing number'); END;

-- I4, I5
CREATE TRIGGER receipts_immutable BEFORE UPDATE ON receipts
BEGIN SELECT RAISE(ABORT, 'issued receipts are immutable'); END;
CREATE TRIGGER receipts_no_delete BEFORE DELETE ON receipts
BEGIN SELECT RAISE(ABORT, 'issued receipts cannot be deleted'); END;

------------------------------------------------------------------------------
-- Cancellations: a linked record; the original is untouched (I6)
------------------------------------------------------------------------------

CREATE TABLE cancellations (
  id            INTEGER PRIMARY KEY,
  receipt_id    INTEGER NOT NULL UNIQUE REFERENCES receipts(id) ON DELETE RESTRICT,
  cancel_token  TEXT NOT NULL UNIQUE,
  cancel_date   TEXT NOT NULL CHECK (date(cancel_date) IS cancel_date),
  cancelled_at  TEXT NOT NULL,
  reason        TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  pdf_path      TEXT NOT NULL UNIQUE,
  pdf_sha256    TEXT NOT NULL CHECK (length(pdf_sha256) = 64),
  created_at    TEXT NOT NULL
) STRICT;

-- Only receipts issued by this app can be cancelled here; imported ones belong to their own system.
CREATE TRIGGER cancellations_app_only BEFORE INSERT ON cancellations
WHEN (SELECT source_system FROM receipts WHERE id = NEW.receipt_id) IS NOT 'app'
BEGIN SELECT RAISE(ABORT, 'only receipts issued by this app can be cancelled'); END;

CREATE TRIGGER cancellations_immutable BEFORE UPDATE ON cancellations
BEGIN SELECT RAISE(ABORT, 'cancellations are immutable'); END;
CREATE TRIGGER cancellations_no_delete BEFORE DELETE ON cancellations
BEGIN SELECT RAISE(ABORT, 'cancellations cannot be deleted'); END;

------------------------------------------------------------------------------
-- Duplicate review (D4, I7): append-only; the latest row per receipt wins
------------------------------------------------------------------------------

CREATE TABLE duplicate_reviews (
  id               INTEGER PRIMARY KEY,
  receipt_id       INTEGER NOT NULL REFERENCES receipts(id) ON DELETE RESTRICT,
  duplicate_of_id  INTEGER REFERENCES receipts(id) ON DELETE RESTRICT,
  status           TEXT NOT NULL CHECK (status IN ('none', 'possible', 'confirmed_duplicate', 'confirmed_distinct')),
  note             TEXT,
  created_at       TEXT NOT NULL,
  CHECK (duplicate_of_id IS NULL OR duplicate_of_id <> receipt_id),
  CHECK (status <> 'confirmed_distinct' OR duplicate_of_id IS NULL)
) STRICT;

CREATE INDEX duplicate_reviews_receipt ON duplicate_reviews (receipt_id, id);

CREATE TRIGGER duplicate_reviews_immutable BEFORE UPDATE ON duplicate_reviews
BEGIN SELECT RAISE(ABORT, 'duplicate reviews are append-only'); END;
CREATE TRIGGER duplicate_reviews_no_delete BEFORE DELETE ON duplicate_reviews
BEGIN SELECT RAISE(ABORT, 'duplicate reviews are append-only'); END;

------------------------------------------------------------------------------
-- Work hours and billing links (I12)
------------------------------------------------------------------------------

CREATE TABLE work_entries (
  id                  INTEGER PRIMARY KEY,
  work_date           TEXT NOT NULL CHECK (date(work_date) IS work_date),
  customer_id         INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  minutes             INTEGER NOT NULL CHECK (minutes > 0 AND minutes <= 1440),
  description         TEXT,
  hourly_rate_agorot  INTEGER CHECK (hourly_rate_agorot IS NULL OR hourly_rate_agorot >= 0),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
) STRICT;

CREATE INDEX work_entries_date ON work_entries (work_date);
CREATE INDEX work_entries_customer ON work_entries (customer_id, work_date);

CREATE TABLE receipt_work_entries (
  receipt_id          INTEGER NOT NULL REFERENCES receipts(id) ON DELETE RESTRICT,
  work_entry_id       INTEGER NOT NULL REFERENCES work_entries(id) ON DELETE RESTRICT,
  -- Snapshot at billing time, so later edits (allowed only after cancellation) don't change the history.
  work_date           TEXT NOT NULL,
  minutes             INTEGER NOT NULL CHECK (minutes > 0),
  hourly_rate_agorot  INTEGER NOT NULL CHECK (hourly_rate_agorot >= 0),
  amount_agorot       INTEGER NOT NULL CHECK (amount_agorot >= 0),
  description         TEXT,
  PRIMARY KEY (receipt_id, work_entry_id)
) STRICT;

CREATE INDEX receipt_work_entries_entry ON receipt_work_entries (work_entry_id);

CREATE TRIGGER receipt_work_entries_not_double_billed BEFORE INSERT ON receipt_work_entries
WHEN EXISTS (
  SELECT 1 FROM receipt_work_entries l
  WHERE l.work_entry_id = NEW.work_entry_id
    AND NOT EXISTS (SELECT 1 FROM cancellations c WHERE c.receipt_id = l.receipt_id)
)
BEGIN SELECT RAISE(ABORT, 'work entry is already billed on an issued receipt'); END;

CREATE TRIGGER receipt_work_entries_same_customer BEFORE INSERT ON receipt_work_entries
WHEN (SELECT customer_id FROM work_entries WHERE id = NEW.work_entry_id)
     IS NOT (SELECT customer_id FROM receipts WHERE id = NEW.receipt_id)
BEGIN SELECT RAISE(ABORT, 'work entry belongs to a different customer'); END;

CREATE TRIGGER receipt_work_entries_not_cancelled BEFORE INSERT ON receipt_work_entries
WHEN EXISTS (SELECT 1 FROM cancellations c WHERE c.receipt_id = NEW.receipt_id)
BEGIN SELECT RAISE(ABORT, 'cannot bill hours on a cancelled receipt'); END;

CREATE TRIGGER receipt_work_entries_immutable BEFORE UPDATE ON receipt_work_entries
BEGIN SELECT RAISE(ABORT, 'billing links are immutable'); END;
CREATE TRIGGER receipt_work_entries_no_delete BEFORE DELETE ON receipt_work_entries
BEGIN SELECT RAISE(ABORT, 'billing links cannot be deleted'); END;

-- A billed entry is locked while its receipt stands; cancelling the receipt unlocks it.
CREATE TRIGGER work_entries_locked_update BEFORE UPDATE ON work_entries
WHEN EXISTS (
  SELECT 1 FROM receipt_work_entries l
  WHERE l.work_entry_id = OLD.id
    AND NOT EXISTS (SELECT 1 FROM cancellations c WHERE c.receipt_id = l.receipt_id)
)
BEGIN SELECT RAISE(ABORT, 'work entry is billed on an issued receipt and cannot be changed'); END;

CREATE TRIGGER work_entries_locked_delete BEFORE DELETE ON work_entries
WHEN EXISTS (SELECT 1 FROM receipt_work_entries l WHERE l.work_entry_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'work entry has been billed and cannot be deleted'); END;

------------------------------------------------------------------------------
-- Audit log (I15): append-only
------------------------------------------------------------------------------

CREATE TABLE audit_events (
  id         INTEGER PRIMARY KEY,
  at         TEXT NOT NULL,
  entity     TEXT NOT NULL,
  entity_id  INTEGER,
  action     TEXT NOT NULL,
  detail     TEXT CHECK (detail IS NULL OR json_valid(detail))
) STRICT;

CREATE INDEX audit_events_entity ON audit_events (entity, entity_id);

CREATE TRIGGER audit_events_immutable BEFORE UPDATE ON audit_events
BEGIN SELECT RAISE(ABORT, 'audit events are append-only'); END;
CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON audit_events
BEGIN SELECT RAISE(ABORT, 'audit events are append-only'); END;

------------------------------------------------------------------------------
-- Derived state (status is computed, never stored)
------------------------------------------------------------------------------

CREATE VIEW receipt_duplicate_state AS
SELECT dr.receipt_id, dr.status, dr.duplicate_of_id, dr.note, dr.created_at
FROM duplicate_reviews dr
WHERE dr.id = (SELECT MAX(x.id) FROM duplicate_reviews x WHERE x.receipt_id = dr.receipt_id);

CREATE VIEW receipts_view AS
SELECT
  r.*,
  CASE WHEN c.id IS NULL THEN 'issued' ELSE 'cancelled' END AS status,
  c.id            AS cancellation_id,
  c.cancelled_at  AS cancelled_at,
  c.reason        AS cancel_reason,
  COALESCE(d.status, 'none') AS duplicate_status,
  d.duplicate_of_id          AS duplicate_of_id,
  -- D4: the non-representative record of a possible/confirmed duplicate pair is not counted.
  CASE WHEN c.id IS NULL
        AND NOT (d.duplicate_of_id IS NOT NULL AND d.status IN ('possible', 'confirmed_duplicate'))
       THEN 1 ELSE 0 END AS counts_in_income
FROM receipts r
LEFT JOIN cancellations c ON c.receipt_id = r.id
LEFT JOIN receipt_duplicate_state d ON d.receipt_id = r.id;

CREATE VIEW work_entries_view AS
SELECT
  w.*,
  (SELECT l.receipt_id FROM receipt_work_entries l
    WHERE l.work_entry_id = w.id
      AND NOT EXISTS (SELECT 1 FROM cancellations c WHERE c.receipt_id = l.receipt_id)) AS billed_receipt_id
FROM work_entries w;
