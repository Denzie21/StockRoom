BEGIN;
ALTER TABLE "receipt_lines"
  ADD COLUMN "piece_count" BIGINT,
  ADD COLUMN "slip_number" TEXT,
  ADD COLUMN "gross_kg" DECIMAL(18,3),
  ADD COLUMN "tare_kg" DECIMAL(18,3),
  ADD COLUMN "net_kg" DECIMAL(18,3),
  ADD COLUMN "invoice_weight_kg" DECIMAL(18,3),
  ADD COLUMN "variance_flag" BOOLEAN;
-- Historical ordinary receipts retain NULL measurements; never invent weights.
ALTER TABLE "receipt_lines" ADD CONSTRAINT "receipt_lines_weighbridge_consistency" CHECK (
  ("slip_number" IS NULL AND "gross_kg" IS NULL AND "tare_kg" IS NULL AND "net_kg" IS NULL
    AND "invoice_weight_kg" IS NULL AND "variance_flag" IS NULL AND "piece_count" IS NULL)
  OR
  ("slip_number" IS NOT NULL AND btrim("slip_number") <> '' AND char_length("slip_number") <= 200
    AND "gross_kg" IS NOT NULL AND "tare_kg" IS NOT NULL AND "net_kg" IS NOT NULL
    AND "invoice_weight_kg" IS NOT NULL AND "variance_flag" IS NOT NULL
    AND "gross_kg" <> 'NaN'::numeric AND "tare_kg" <> 'NaN'::numeric
    AND "net_kg" <> 'NaN'::numeric AND "invoice_weight_kg" <> 'NaN'::numeric
    AND "tare_kg" >= 0 AND "gross_kg" > "tare_kg" AND "invoice_weight_kg" > 0
    AND "net_kg" = "gross_kg" - "tare_kg" AND "base_unit" = 'KG'
    AND "received_base_quantity" = "net_kg"
    AND "variance_flag" = (abs("net_kg" - "invoice_weight_kg") * 200 > "invoice_weight_kg")
    AND ("piece_count" IS NULL OR "piece_count" > 0))
);
COMMIT;
