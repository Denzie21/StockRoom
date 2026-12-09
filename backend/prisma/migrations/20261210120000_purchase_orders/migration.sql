BEGIN;
CREATE TYPE "PurchaseOrderStatus" AS ENUM ('OPEN', 'PARTIALLY_RECEIVED', 'RECEIVED');
CREATE TABLE "purchase_orders" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "company_id" UUID NOT NULL,
    "created_by_id" UUID NOT NULL,
    "destination_site_id" UUID NOT NULL,
    "site_id" TEXT NOT NULL,
    "supplier_name" TEXT NOT NULL,
    "status" "PurchaseOrderStatus" NOT NULL DEFAULT 'OPEN',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "purchase_orders_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "purchase_orders_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "purchase_orders_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "team_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "purchase_orders_destination_site_id_fkey" FOREIGN KEY ("destination_site_id") REFERENCES "sites"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "purchase_orders_valid_text" CHECK (btrim("supplier_name") <> '' AND btrim("site_id") <> '')
);
CREATE TABLE "purchase_order_lines" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "purchase_order_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "unit_code" TEXT NOT NULL,
    "entered_quantity" TEXT NOT NULL,
    "base_unit" TEXT NOT NULL,
    "numerator" BIGINT NOT NULL,
    "denominator" BIGINT NOT NULL,
    "ordered_base_quantity" DECIMAL(18,3) NOT NULL,
    "received_base_quantity" DECIMAL(18,3) NOT NULL DEFAULT 0,
    CONSTRAINT "purchase_order_lines_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "purchase_order_lines_purchase_order_id_fkey" FOREIGN KEY ("purchase_order_id") REFERENCES "purchase_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "purchase_order_lines_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "purchase_order_lines_positive_ratio" CHECK ("numerator" > 0 AND "denominator" > 0),
    CONSTRAINT "purchase_order_lines_quantity_bounds" CHECK ("ordered_base_quantity" > 0 AND "received_base_quantity" >= 0 AND "received_base_quantity" <= "ordered_base_quantity"),
    CONSTRAINT "purchase_order_lines_valid_text" CHECK (btrim("unit_code") <> '' AND btrim("base_unit") <> '' AND btrim("entered_quantity") <> '')
);
CREATE INDEX "purchase_orders_company_id_status_idx" ON "purchase_orders"("company_id", "status");
CREATE INDEX "purchase_orders_destination_site_id_idx" ON "purchase_orders"("destination_site_id");
CREATE INDEX "purchase_orders_created_by_id_idx" ON "purchase_orders"("created_by_id");
CREATE UNIQUE INDEX "purchase_order_lines_purchase_order_id_product_id_key" ON "purchase_order_lines"("purchase_order_id", "product_id");
CREATE INDEX "purchase_order_lines_product_id_idx" ON "purchase_order_lines"("product_id");
COMMIT;
