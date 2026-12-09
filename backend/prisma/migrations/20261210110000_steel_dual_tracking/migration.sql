BEGIN;
ALTER TABLE "products" ADD COLUMN "tracks_pieces" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "stock_movements" ADD COLUMN "piece_delta" BIGINT;
ALTER TABLE "products" ADD CONSTRAINT "products_dual_tracking_kg" CHECK (NOT "tracks_pieces" OR "base_unit" = 'KG');
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_piece_direction" CHECK (
    "piece_delta" IS NULL OR
    (("quantity" > 0 AND "piece_delta" > 0) OR ("quantity" < 0 AND "piece_delta" < 0))
);
COMMIT;
