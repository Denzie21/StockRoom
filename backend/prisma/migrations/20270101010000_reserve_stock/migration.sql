CREATE TABLE "Stock" (
    "sku" VARCHAR(128) PRIMARY KEY,
    "onHand" INTEGER NOT NULL,
    "reserved" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "Stock_bounds" CHECK ("reserved" >= 0 AND "reserved" <= "onHand")
);
ALTER TABLE "Order" ADD COLUMN "sku" VARCHAR(128);
CREATE INDEX "Order_sku_idx" ON "Order" ("sku");
ALTER TABLE "Order" ADD CONSTRAINT "Order_sku_fkey"
    FOREIGN KEY ("sku") REFERENCES "Stock" ("sku") ON DELETE RESTRICT ON UPDATE CASCADE;
