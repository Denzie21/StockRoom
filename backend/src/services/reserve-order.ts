import { postgresPool } from "../config/postgres";

export async function reserveOrder(orderKey: string, sku: string | null) {
  const client = await postgresPool.connect();
  try {
    await client.query("BEGIN");
    // Claim the key before locking inventory. A concurrent replay waits here.
    const created = await client.query(
      'INSERT INTO "Order" ("orderKey", "releaseAt") VALUES ($1, now() + make_interval(mins => 15)) ON CONFLICT ("orderKey") DO NOTHING RETURNING *',
      [orderKey]
    );
    if (!created.rowCount) {
      const { rows: [order] } = await client.query(
        'SELECT * FROM "Order" WHERE "orderKey" = $1', [orderKey]
      );
      await client.query("COMMIT");
      return order && order.sku === sku
        ? { status: 200, body: { order } }
        : { status: 409, body: { error: "ORDER_KEY_CONFLICT" } };
    }

    let order = created.rows[0];
    if (sku !== null) {
      const { rows: [stock] } = await client.query(
        'SELECT "onHand", reserved FROM "Stock" WHERE sku = $1 FOR UPDATE', [sku]
      );
      if (!stock || stock.reserved >= stock.onHand) {
        await client.query("ROLLBACK");
        return stock
          ? { status: 409, body: { error: "OUT_OF_STOCK" } }
          : { status: 404, body: { error: "UNKNOWN_SKU" } };
      }
      await client.query('UPDATE "Stock" SET reserved = reserved + 1 WHERE sku = $1', [sku]);
      const updated = await client.query(
        'UPDATE "Order" SET sku = $1, status = $2 WHERE id = $3 RETURNING *',
        [sku, "RESERVED", order.id]
      );
      order = updated.rows[0];
    }
    await client.query("COMMIT");
    return { status: 201, body: { order } };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
