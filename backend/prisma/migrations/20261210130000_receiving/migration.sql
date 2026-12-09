BEGIN;
CREATE TABLE "receipts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "purchase_order_id" UUID NOT NULL,
    "received_by_id" UUID NOT NULL,
    "delivery_reference" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "receipts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "receipts_purchase_order_id_fkey" FOREIGN KEY ("purchase_order_id") REFERENCES "purchase_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "receipts_received_by_id_fkey" FOREIGN KEY ("received_by_id") REFERENCES "team_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "receipts_reference_valid" CHECK (btrim("delivery_reference") <> '' AND char_length("delivery_reference") <= 200)
);
CREATE UNIQUE INDEX "receipts_purchase_order_id_delivery_reference_key" ON "receipts"("purchase_order_id", "delivery_reference");
CREATE INDEX "receipts_received_by_id_idx" ON "receipts"("received_by_id");
CREATE TABLE "receipt_lines" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "receipt_id" UUID NOT NULL,
    "purchase_order_line_id" UUID NOT NULL,
    "movement_id" UUID NOT NULL,
    "unit_code" TEXT NOT NULL,
    "entered_quantity" TEXT NOT NULL,
    "base_unit" TEXT NOT NULL,
    "numerator" BIGINT NOT NULL,
    "denominator" BIGINT NOT NULL,
    "received_base_quantity" DECIMAL(18,3) NOT NULL,
    CONSTRAINT "receipt_lines_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "receipt_lines_receipt_id_fkey" FOREIGN KEY ("receipt_id") REFERENCES "receipts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "receipt_lines_purchase_order_line_id_fkey" FOREIGN KEY ("purchase_order_line_id") REFERENCES "purchase_order_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "receipt_lines_movement_id_fkey" FOREIGN KEY ("movement_id") REFERENCES "stock_movements"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "receipt_lines_positive_ratio" CHECK ("numerator" > 0 AND "denominator" > 0),
    CONSTRAINT "receipt_lines_positive_quantity" CHECK ("received_base_quantity" > 0),
    CONSTRAINT "receipt_lines_valid_text" CHECK (btrim("unit_code") <> '' AND btrim("base_unit") <> '' AND btrim("entered_quantity") <> '')
);
CREATE UNIQUE INDEX "receipt_lines_movement_id_key" ON "receipt_lines"("movement_id");
CREATE UNIQUE INDEX "receipt_lines_receipt_id_purchase_order_line_id_key" ON "receipt_lines"("receipt_id", "purchase_order_line_id");
CREATE INDEX "receipt_lines_purchase_order_line_id_idx" ON "receipt_lines"("purchase_order_line_id");
-- Immutable audit records. Corrections require a future reversing workflow.
CREATE FUNCTION prevent_receipt_mutation() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Receipt audit records are append-only.';
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER receipts_append_only BEFORE UPDATE OR DELETE ON "receipts" FOR EACH ROW EXECUTE FUNCTION prevent_receipt_mutation();
CREATE TRIGGER receipts_no_truncate BEFORE TRUNCATE ON "receipts" FOR EACH STATEMENT EXECUTE FUNCTION prevent_receipt_mutation();
CREATE TRIGGER receipt_lines_append_only BEFORE UPDATE OR DELETE ON "receipt_lines" FOR EACH ROW EXECUTE FUNCTION prevent_receipt_mutation();
CREATE TRIGGER receipt_lines_no_truncate BEFORE TRUNCATE ON "receipt_lines" FOR EACH STATEMENT EXECUTE FUNCTION prevent_receipt_mutation();
COMMIT;
