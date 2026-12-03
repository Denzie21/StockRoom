-- CreateTable
CREATE TABLE "stock_movements" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "item_id" TEXT NOT NULL,
    "site_id" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "actor_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "stock_movements_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE INDEX "stock_movements_item_id_site_id_idx" ON "stock_movements"("item_id", "site_id");
-- CreateIndex
CREATE INDEX "stock_movements_actor_id_idx" ON "stock_movements"("actor_id");
-- CreateIndex
CREATE INDEX "stock_movements_created_at_idx" ON "stock_movements"("created_at");
-- Reject zero-quantity movements
ALTER TABLE "stock_movements"
ADD CONSTRAINT "stock_movements_quantity_nonzero" CHECK ("quantity" <> 0);
-- Require meaningful identifiers
ALTER TABLE "stock_movements"
ADD CONSTRAINT "stock_movements_valid_identifiers" CHECK (
        btrim("item_id") <> ''
        AND btrim("site_id") <> ''
        AND btrim("actor_id") <> ''
    );
-- Protect the append-only stock movement ledger
CREATE OR REPLACE FUNCTION prevent_stock_movement_mutation() RETURNS TRIGGER AS $$ BEGIN RAISE EXCEPTION 'Stock movements are append-only. Updates and deletions are prohibited.';
RETURN NULL;
END;
$$ LANGUAGE plpgsql;
-- Block updates and deletions
CREATE TRIGGER stock_movements_append_only BEFORE
UPDATE
    OR DELETE ON "stock_movements" FOR EACH ROW EXECUTE FUNCTION prevent_stock_movement_mutation();
-- Block table truncation
CREATE TRIGGER stock_movements_no_truncate BEFORE TRUNCATE ON "stock_movements" FOR EACH STATEMENT EXECUTE FUNCTION prevent_stock_movement_mutation();