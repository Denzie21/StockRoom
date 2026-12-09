BEGIN;
CREATE TYPE "UserRole" AS ENUM ('ADMINISTRATOR', 'YARD_SUPERVISOR', 'PURCHASE', 'SHOWROOM_MANAGER', 'SHOWROOM_STAFF', 'VIEWER');
ALTER TABLE "team_users" ADD COLUMN "role" "UserRole";
CREATE TABLE "sites" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "company_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "sites_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "sites_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "sites_company_id_code_key" ON "sites"("company_id", "code");
CREATE TABLE "user_sites" (
    "user_id" UUID NOT NULL,
    "site_id" UUID NOT NULL,
    CONSTRAINT "user_sites_pkey" PRIMARY KEY ("user_id", "site_id"),
    CONSTRAINT "user_sites_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "team_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "user_sites_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "sites"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "user_sites_site_id_idx" ON "user_sites"("site_id");
COMMIT;
