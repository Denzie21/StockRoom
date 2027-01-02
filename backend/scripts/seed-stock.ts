import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

export async function seedStock(db: Pool) {
  const sku = "K6-" + randomUUID();
  await db.query('INSERT INTO "Stock" (sku, "onHand") VALUES ($1, 10)', [sku]);
  return sku;
}
