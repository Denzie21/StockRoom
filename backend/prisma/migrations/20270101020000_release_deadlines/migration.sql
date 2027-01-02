ALTER TABLE "Order"
  ADD COLUMN "releaseVersion" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "releaseAt" TIMESTAMPTZ(3);
-- Give existing open holds a full grace period starting at migration time.
UPDATE "Order" SET "releaseAt" = CURRENT_TIMESTAMP + interval '15 minutes'
WHERE status IN ('PENDING', 'RESERVED');
CREATE INDEX "Order_releaseAt_idx" ON "Order" ("releaseAt");
