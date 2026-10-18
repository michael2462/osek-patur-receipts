------------------------------------------------------------------------------
-- 005: billing links are faithful snapshots, on app receipts only (I12)
------------------------------------------------------------------------------
-- receipt_work_entries is the permanent record of what was billed. Two rules the domain layer
-- already follows are now enforced by the database as well:
--   * the snapshot must agree with the work entry at link time (date, minutes, rate) and the
--     amount must be round-half-up(minutes × rate / 60), so a bug can never store a wrong line;
--   * hours can only be billed on receipts issued by this app. An imported receipt can never be
--     cancelled here, so a link to it could never be undone and the entry would stay locked forever.

CREATE TRIGGER receipt_work_entries_snapshot_matches BEFORE INSERT ON receipt_work_entries
WHEN NEW.hourly_rate_agorot <= 0
  OR NEW.amount_agorot IS NOT (NEW.minutes * NEW.hourly_rate_agorot + 30) / 60
  OR NOT EXISTS (
    SELECT 1 FROM work_entries w
    WHERE w.id = NEW.work_entry_id
      AND w.work_date = NEW.work_date
      AND w.minutes = NEW.minutes
      AND w.hourly_rate_agorot = NEW.hourly_rate_agorot
  )
BEGIN SELECT RAISE(ABORT, 'billing link does not match the work entry'); END;

CREATE TRIGGER receipt_work_entries_app_receipts_only BEFORE INSERT ON receipt_work_entries
WHEN (SELECT source_system FROM receipts WHERE id = NEW.receipt_id) IS NOT 'app'
BEGIN SELECT RAISE(ABORT, 'hours can only be billed on receipts issued by this app'); END;
