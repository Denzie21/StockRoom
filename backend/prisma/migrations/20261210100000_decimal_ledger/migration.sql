BEGIN;
-- Widen the existing quantity column without updating ledger rows via DML.
-- All previous integer values are represented exactly. Preserve existing triggers.
ALTER TABLE "stock_movements"
  ALTER COLUMN "quantity" TYPE NUMERIC(18,3)
  USING "quantity"::NUMERIC(18,3);
ALTER TABLE "stock_movements"
  ADD CONSTRAINT "stock_movements_quantity_finite" CHECK ("quantity" <> 'NaN'::numeric);
COMMIT;
