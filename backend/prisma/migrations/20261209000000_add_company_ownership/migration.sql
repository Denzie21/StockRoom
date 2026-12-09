BEGIN;

CREATE TABLE "companies" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" TEXT NOT NULL,
    CONSTRAINT "companies_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "team_users"
ADD COLUMN "company_id" UUID;

ALTER TABLE "stock_movements"
ADD COLUMN "company_id" UUID;

CREATE INDEX "team_users_company_id_idx"
ON "team_users"("company_id");

CREATE INDEX "stock_movements_company_id_item_id_site_id_idx"
ON "stock_movements"("company_id", "item_id", "site_id");

ALTER TABLE "team_users"
ADD CONSTRAINT "team_users_company_id_fkey"
FOREIGN KEY ("company_id")
REFERENCES "companies"("id")
ON DELETE RESTRICT
ON UPDATE CASCADE;

ALTER TABLE "stock_movements"
ADD CONSTRAINT "stock_movements_company_id_fkey"
FOREIGN KEY ("company_id")
REFERENCES "companies"("id")
ON DELETE RESTRICT
ON UPDATE CASCADE;

COMMIT;