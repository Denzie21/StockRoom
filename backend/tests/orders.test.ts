import assert from "node:assert/strict";
import { startOrderServer } from "./order-server";
import test from "node:test";

test("API and storefront share one database-enforced order key", async (t) => {
  const { api, hook, tokens, post, db, newKey } = await startOrderServer(t);
  const keys = [newKey(), newKey()];
  for (const route of [api, hook]) {
    assert.equal((await post(route, keys[0], tokens[route === api ? hook : api])).status, 401);
    for (const bad of [undefined, 5, " ", "x".repeat(129)]) {
      assert.equal((await post(route, bad)).status, 400);
    }
  }
  const first = await post(api, keys[0]);
  assert.equal(first.status, 201);
  const { order } = await first.json();
  assert.equal(order.status, "PENDING");
  await db.query('UPDATE "Order" SET status = $1 WHERE id = $2', ["PAID", order.id]);
  const replay = await post(hook, " " + keys[0] + " ");
  assert.equal(replay.status, 200);
  assert.deepEqual((await replay.json()).order, { ...order, status: "PAID" });
  await assert.rejects(db.query('INSERT INTO "Order" ("orderKey") VALUES ($1)', [keys[0]]),
    { code: "23505", constraint: "Order_orderKey_key" });
  const responses = await Promise.all(Array.from({ length: 20 }, (_, i) =>
    post(i % 2 ? api : hook, keys[1])));
  assert.equal(responses.filter(r => r.status === 201).length, 1);
  assert.equal(responses.filter(r => r.status === 200).length, 19);
  const ids = await Promise.all(responses.map(async r => (await r.json()).order.id));
  assert.equal(new Set(ids).size, 1);
  assert.equal((await db.query('SELECT id FROM "Order" WHERE "orderKey" = $1', [keys[1]])).rowCount, 1);
});
