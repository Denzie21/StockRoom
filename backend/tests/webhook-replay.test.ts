import assert from "node:assert/strict";
import test from "node:test";
import { startOrderServer } from "./order-server";

test("replaying the identical storefront webhook returns the same ID and stores one order", async (t) => {
  const { hook, post, db, newKey } = await startOrderServer(t);
  const orderKey = newKey();
  const deliver = () => post(hook, orderKey);

  const first = await deliver();
  assert.equal(first.status, 201);
  const { order } = await first.json();
  const firstId = order.id;
  assert.ok(typeof firstId === "string" && firstId.length > 0);
  assert.equal(order.orderKey, orderKey);

  const replay = await deliver();
  assert.equal(replay.status, 200);
  const { order: existing } = await replay.json();
  assert.equal(existing.id, firstId);
  assert.equal(existing.orderKey, orderKey);

  const result = await db.query('SELECT id FROM "Order" WHERE "orderKey" = $1', [orderKey]);
  assert.equal(result.rowCount, 1);
  assert.equal(result.rows[0].id, firstId);
  t.diagnostic("HTTP 201 then 200, matching order IDs, exactly one PostgreSQL row");
});
