/*
  Warnings:

  - A unique constraint covering the columns `[source_movement_ref]` on the table `stock_movements` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "stock_movements" ADD COLUMN     "source_movement_ref" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "stock_movements_source_movement_ref_key" ON "stock_movements"("source_movement_ref");
