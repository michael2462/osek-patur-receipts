------------------------------------------------------------------------------
-- Step 2: customer address, customer snapshot on receipts, guarded deletion
------------------------------------------------------------------------------

ALTER TABLE customers ADD COLUMN address TEXT;

-- I11: the customer as it was when the receipt was issued. Later edits to the
-- customer row never reach an issued receipt (receipts are immutable, I4).
-- Holds every identity field (name, taxId, address, email, phone), including
-- ones the current template doesn't print, so a later print option can only
-- ever use the issue-time values.
ALTER TABLE receipts ADD COLUMN customer_snapshot TEXT
  CHECK (customer_snapshot IS NULL OR json_valid(customer_snapshot));

CREATE TRIGGER receipts_customer_snapshot_required BEFORE INSERT ON receipts
WHEN NEW.customer_snapshot IS NULL
  OR json_type(NEW.customer_snapshot) IS NOT 'object'
  OR json_extract(NEW.customer_snapshot, '$.name') IS NOT NEW.customer_name
BEGIN SELECT RAISE(ABORT, 'receipt requires a customer snapshot matching customer_name'); END;

-- I13: ON DELETE RESTRICT already blocks this; the trigger gives a clear message.
CREATE TRIGGER customers_no_delete_referenced BEFORE DELETE ON customers
WHEN EXISTS (SELECT 1 FROM receipts WHERE customer_id = OLD.id)
  OR EXISTS (SELECT 1 FROM work_entries WHERE customer_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'customer is referenced by receipts or work entries; archive instead'); END;

CREATE TRIGGER customers_archived_at_format BEFORE UPDATE OF archived_at ON customers
WHEN NEW.archived_at IS NOT NULL
  AND NEW.archived_at NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*Z'
BEGIN SELECT RAISE(ABORT, 'archived_at must be a UTC timestamp'); END;
