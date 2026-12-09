BEGIN;
CREATE TABLE "transfers" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "company_id" UUID NOT NULL REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "source_site_id" UUID NOT NULL REFERENCES "sites"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "destination_site_id" UUID NOT NULL REFERENCES "sites"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "source_code" TEXT NOT NULL,
  "destination_code" TEXT NOT NULL,
  "dispatched_by_id" UUID NOT NULL REFERENCES "team_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK ("source_site_id" <> "destination_site_id" AND "source_code" <> "destination_code")
);
CREATE INDEX "transfers_company_id_idx" ON "transfers"("company_id");
CREATE INDEX "transfers_source_site_id_idx" ON "transfers"("source_site_id");
CREATE INDEX "transfers_destination_site_id_idx" ON "transfers"("destination_site_id");
CREATE INDEX "transfers_dispatched_by_id_idx" ON "transfers"("dispatched_by_id");
CREATE TABLE "transfer_lines" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "transfer_id" UUID NOT NULL REFERENCES "transfers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "product_id" UUID NOT NULL REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "item_code" TEXT NOT NULL,
  "dispatch_movement_id" UUID NOT NULL REFERENCES "stock_movements"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "unit_code" TEXT NOT NULL,
  "entered_quantity" TEXT NOT NULL,
  "base_unit" TEXT NOT NULL,
  "numerator" BIGINT NOT NULL CHECK ("numerator" > 0),
  "denominator" BIGINT NOT NULL CHECK ("denominator" > 0),
  "dispatched_base_quantity" DECIMAL(18,3) NOT NULL CHECK ("dispatched_base_quantity" > 0 AND "dispatched_base_quantity" <> 'NaN'::numeric)
);
CREATE UNIQUE INDEX "transfer_lines_dispatch_movement_id_key" ON "transfer_lines"("dispatch_movement_id");
CREATE UNIQUE INDEX "transfer_lines_transfer_id_product_id_key" ON "transfer_lines"("transfer_id", "product_id");
CREATE INDEX "transfer_lines_product_id_idx" ON "transfer_lines"("product_id");
CREATE TABLE "transfer_receipts" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "transfer_id" UUID NOT NULL REFERENCES "transfers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "received_by_id" UUID NOT NULL REFERENCES "team_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "transfer_receipts_transfer_id_key" ON "transfer_receipts"("transfer_id");
CREATE INDEX "transfer_receipts_received_by_id_idx" ON "transfer_receipts"("received_by_id");
CREATE TABLE "transfer_receipt_lines" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "transfer_receipt_id" UUID NOT NULL REFERENCES "transfer_receipts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "transfer_line_id" UUID NOT NULL REFERENCES "transfer_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "movement_id" UUID NOT NULL REFERENCES "stock_movements"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "unit_code" TEXT NOT NULL,
  "entered_quantity" TEXT NOT NULL,
  "received_base_quantity" DECIMAL(18,3) NOT NULL CHECK ("received_base_quantity" > 0 AND "received_base_quantity" <> 'NaN'::numeric)
);
CREATE UNIQUE INDEX "transfer_receipt_lines_transfer_line_id_key" ON "transfer_receipt_lines"("transfer_line_id");
CREATE UNIQUE INDEX "transfer_receipt_lines_movement_id_key" ON "transfer_receipt_lines"("movement_id");
CREATE INDEX "transfer_receipt_lines_transfer_receipt_id_idx" ON "transfer_receipt_lines"("transfer_receipt_id");
CREATE FUNCTION prevent_transfer_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Transfer audit records are append-only.';
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER transfers_append_only BEFORE UPDATE OR DELETE ON "transfers" FOR EACH ROW EXECUTE FUNCTION prevent_transfer_mutation();
CREATE TRIGGER transfers_no_truncate BEFORE TRUNCATE ON "transfers" FOR EACH STATEMENT EXECUTE FUNCTION prevent_transfer_mutation();
CREATE TRIGGER transfer_lines_append_only BEFORE UPDATE OR DELETE ON "transfer_lines" FOR EACH ROW EXECUTE FUNCTION prevent_transfer_mutation();
CREATE TRIGGER transfer_lines_no_truncate BEFORE TRUNCATE ON "transfer_lines" FOR EACH STATEMENT EXECUTE FUNCTION prevent_transfer_mutation();
CREATE TRIGGER transfer_receipts_append_only BEFORE UPDATE OR DELETE ON "transfer_receipts" FOR EACH ROW EXECUTE FUNCTION prevent_transfer_mutation();
CREATE TRIGGER transfer_receipts_no_truncate BEFORE TRUNCATE ON "transfer_receipts" FOR EACH STATEMENT EXECUTE FUNCTION prevent_transfer_mutation();
CREATE TRIGGER transfer_receipt_lines_append_only BEFORE UPDATE OR DELETE ON "transfer_receipt_lines" FOR EACH ROW EXECUTE FUNCTION prevent_transfer_mutation();
CREATE TRIGGER transfer_receipt_lines_no_truncate BEFORE TRUNCATE ON "transfer_receipt_lines" FOR EACH STATEMENT EXECUTE FUNCTION prevent_transfer_mutation();
COMMIT;
