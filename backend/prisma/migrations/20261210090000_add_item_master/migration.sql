BEGIN;
CREATE TABLE "products" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "company_id" UUID NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "brand" TEXT,
  "grade" TEXT,
  "size" TEXT,
  "hsn_code" TEXT,
  "base_unit" TEXT NOT NULL,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "products_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "products_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "products_company_id_code_key" ON "products"("company_id", "code");
CREATE INDEX "products_company_id_is_active_idx" ON "products"("company_id", "is_active");
CREATE TABLE "product_units" (
  "product_id" UUID NOT NULL,
  "unit_code" TEXT NOT NULL,
  "numerator" BIGINT NOT NULL,
  "denominator" BIGINT NOT NULL,
  CONSTRAINT "product_units_pkey" PRIMARY KEY ("product_id", "unit_code"),
  CONSTRAINT "product_units_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "product_units_positive_ratio" CHECK ("numerator" > 0 AND "denominator" > 0)
);
COMMIT;
