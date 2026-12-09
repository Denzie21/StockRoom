BEGIN;
ALTER TABLE transfer_lines ADD COLUMN dispatched_piece_count BIGINT;
ALTER TABLE transfer_receipt_lines ADD COLUMN received_piece_count BIGINT, ADD COLUMN shortfall_piece_count BIGINT, ADD COLUMN weight_variance_flag BOOLEAN, ADD COLUMN supervisor_note TEXT;
ALTER TABLE transfer_lines ADD CONSTRAINT transfer_dispatch_pieces_valid CHECK (dispatched_piece_count IS NULL OR (dispatched_piece_count > 0 AND base_unit = 'KG' AND unit_code <> 'PCS'));
ALTER TABLE transfer_receipt_lines DROP CONSTRAINT transfer_receipt_shortfall_valid;
ALTER TABLE transfer_receipt_lines ADD CONSTRAINT transfer_receipt_shortfall_valid CHECK (
  shortfall_base_quantity <> 'NaN'::numeric AND shortfall_base_quantity >= 0 AND
  ((shortfall_base_quantity = 0 AND COALESCE(shortfall_piece_count,0) = 0 AND shortfall_reason IS NULL) OR
   ((shortfall_base_quantity > 0 OR COALESCE(shortfall_piece_count,0) > 0) AND shortfall_reason IS NOT NULL AND length(btrim(shortfall_reason)) BETWEEN 1 AND 500)));
ALTER TABLE transfer_receipt_lines ADD CONSTRAINT transfer_receipt_pieces_valid CHECK (
  (received_piece_count IS NULL AND shortfall_piece_count IS NULL AND weight_variance_flag IS NULL AND supervisor_note IS NULL) OR
  (received_piece_count IS NOT NULL AND received_piece_count > 0 AND shortfall_piece_count IS NOT NULL AND shortfall_piece_count >= 0 AND weight_variance_flag IS NOT NULL AND
    (supervisor_note IS NULL OR length(btrim(supervisor_note)) BETWEEN 1 AND 500) AND (NOT weight_variance_flag OR supervisor_note IS NOT NULL)));
-- Preserve the existing INSERT trigger and strengthen its function. No audit triggers disabled.
CREATE OR REPLACE FUNCTION validate_transfer_shortfall_line() RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM transfer_lines dl JOIN transfer_receipts r ON r.transfer_id = dl.transfer_id
    JOIN stock_movements sm ON sm.id = NEW.movement_id
    JOIN transfers t ON t.id = dl.transfer_id
    WHERE dl.id = NEW.transfer_line_id AND r.id = NEW.transfer_receipt_id
      AND NEW.received_base_quantity + NEW.shortfall_base_quantity = dl.dispatched_base_quantity
      AND sm.company_id = t.company_id AND sm.item_id = dl.item_code AND sm.site_id = t.destination_code AND sm.actor_id = r.received_by_id::text AND sm.quantity = NEW.received_base_quantity
      AND sm.piece_delta IS NOT DISTINCT FROM NEW.received_piece_count
      AND ((dl.dispatched_piece_count IS NULL AND NEW.received_piece_count IS NULL) OR
           (dl.dispatched_piece_count IS NOT NULL AND NEW.received_piece_count IS NOT NULL
            AND NEW.received_piece_count::numeric + NEW.shortfall_piece_count::numeric = dl.dispatched_piece_count::numeric
            AND NEW.weight_variance_flag = (NEW.shortfall_base_quantity * 200 > dl.dispatched_base_quantity)))
  ) THEN RAISE EXCEPTION 'Transfer receipt quantities do not reconcile with dispatch and ledger'; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE OR REPLACE FUNCTION validate_transfer_shortfall_closure() RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM transfer_receipts r JOIN transfer_receipt_lines rl ON rl.transfer_receipt_id = r.id
    WHERE r.transfer_id = NEW.transfer_id AND (rl.shortfall_base_quantity > 0 OR COALESCE(rl.shortfall_piece_count,0) > 0)
  ) THEN RAISE EXCEPTION 'No recorded shortage to close'; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE FUNCTION validate_transfer_dispatch_pieces() RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM stock_movements sm JOIN transfers t ON t.id = NEW.transfer_id
    JOIN products p ON p.id = NEW.product_id AND p.company_id = t.company_id
    WHERE sm.id = NEW.dispatch_movement_id AND sm.company_id = t.company_id AND sm.item_id = NEW.item_code
      AND sm.site_id = t.source_code AND sm.actor_id = t.dispatched_by_id::text AND sm.quantity = -NEW.dispatched_base_quantity
      AND sm.piece_delta IS NOT DISTINCT FROM -NEW.dispatched_piece_count
      AND p.tracks_pieces = (NEW.dispatched_piece_count IS NOT NULL))
  THEN RAISE EXCEPTION 'Transfer dispatch does not reconcile with ledger'; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER transfer_dispatch_pieces_validate BEFORE INSERT ON transfer_lines FOR EACH ROW EXECUTE FUNCTION validate_transfer_dispatch_pieces();
COMMIT;
