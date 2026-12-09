BEGIN;
ALTER TABLE "transfer_receipt_lines"
  ADD COLUMN "shortfall_base_quantity" DECIMAL(18,3) NOT NULL DEFAULT 0,
  ADD COLUMN "shortfall_reason" TEXT;
-- Existing exact-match receipts must really reconcile before adopting a zero default.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM transfer_receipt_lines rl
    JOIN transfer_lines dl ON dl.id = rl.transfer_line_id
    JOIN transfer_receipts r ON r.id = rl.transfer_receipt_id
    WHERE rl.received_base_quantity <> dl.dispatched_base_quantity OR r.transfer_id <> dl.transfer_id
  ) THEN RAISE EXCEPTION 'Historical transfer receipt mismatch; reconcile before migrating'; END IF;
END $$;
ALTER TABLE "transfer_receipt_lines" ADD CONSTRAINT "transfer_receipt_shortfall_valid" CHECK (
  shortfall_base_quantity <> 'NaN'::numeric AND shortfall_base_quantity >= 0 AND
  ((shortfall_base_quantity = 0 AND shortfall_reason IS NULL) OR
   (shortfall_base_quantity > 0 AND shortfall_reason IS NOT NULL AND length(btrim(shortfall_reason)) BETWEEN 1 AND 500))
);
CREATE TABLE "transfer_shortfall_closures" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "transfer_id" UUID NOT NULL REFERENCES "transfers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "closed_by_id" UUID NOT NULL REFERENCES "team_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "reason" TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "transfer_shortfall_closures_transfer_id_key" ON "transfer_shortfall_closures"("transfer_id");
CREATE INDEX "transfer_shortfall_closures_closed_by_id_idx" ON "transfer_shortfall_closures"("closed_by_id");
CREATE TRIGGER transfer_shortfall_closures_append_only BEFORE UPDATE OR DELETE ON "transfer_shortfall_closures" FOR EACH ROW EXECUTE FUNCTION prevent_transfer_mutation();
CREATE TRIGGER transfer_shortfall_closures_no_truncate BEFORE TRUNCATE ON "transfer_shortfall_closures" FOR EACH STATEMENT EXECUTE FUNCTION prevent_transfer_mutation();
CREATE FUNCTION validate_transfer_shortfall_line() RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM transfer_lines dl JOIN transfer_receipts r ON r.transfer_id = dl.transfer_id
    WHERE dl.id = NEW.transfer_line_id AND r.id = NEW.transfer_receipt_id
      AND NEW.received_base_quantity + NEW.shortfall_base_quantity = dl.dispatched_base_quantity
  ) THEN RAISE EXCEPTION 'Transfer receipt quantities do not reconcile with dispatch'; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER transfer_shortfall_line_validate BEFORE INSERT ON "transfer_receipt_lines" FOR EACH ROW EXECUTE FUNCTION validate_transfer_shortfall_line();
CREATE FUNCTION validate_transfer_shortfall_closure() RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM transfer_receipts r JOIN transfer_receipt_lines rl ON rl.transfer_receipt_id = r.id
    WHERE r.transfer_id = NEW.transfer_id AND rl.shortfall_base_quantity > 0
  ) THEN RAISE EXCEPTION 'No recorded shortage to close'; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER transfer_shortfall_closure_validate BEFORE INSERT ON "transfer_shortfall_closures" FOR EACH ROW EXECUTE FUNCTION validate_transfer_shortfall_closure();
COMMIT;
