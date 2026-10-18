------------------------------------------------------------------------------
-- Step 3: archived customers can't receive new hours
------------------------------------------------------------------------------

-- Archived customers keep their historical entries, but new entries (or moving an
-- entry to another customer) must use an active customer.
CREATE TRIGGER work_entries_active_customer_insert BEFORE INSERT ON work_entries
WHEN (SELECT archived_at FROM customers WHERE id = NEW.customer_id) IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'customer is archived; restore it before logging hours'); END;

CREATE TRIGGER work_entries_active_customer_update BEFORE UPDATE OF customer_id ON work_entries
WHEN NEW.customer_id IS NOT OLD.customer_id
  AND (SELECT archived_at FROM customers WHERE id = NEW.customer_id) IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'customer is archived; restore it before logging hours'); END;
