import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";

test("API and storefront share one database-enforced order key", async (t) => {
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/stockroom_v2_orders_test");
  const api = "/api/orders";
  const hook = "/api/webhooks/storefront";
  const tokens: Record<string, string> = { [api]: randomUUID(), [hook]: randomUUID() };
  Object.assign(process.env, {
    NODE_ENV: "test", POSTGRES_HOST: url.hostname, POSTGRES_PORT: url.port || "5432",
    POSTGRES_DB: url.pathname.slice(1), POSTGRES_USER: decodeURIComponent(url.username),
    POSTGRES_PASSWORD: decodeURIComponent(url.password),
    ORDER_API_TOKEN: tokens[api], STOREFRONT_WEBHOOK_TOKEN: tokens[hook],
  });
  const { default: app } = require("../src/app") as typeof import("../src/app");
  const { postgresPool: db } = await import("../src/config/postgres.js");
  const server = app.listen(0, "127.0.0.1");
  const keys = [randomUUID(), randomUUID()];
  t.after(async () => {
    server.close();
    try {
      await db.query('DELETE FROM "Order" WHERE "orderKey" = ANY($1::text[])', [keys]);
    } finally {
      await db.end();
    }
  });
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const post = (route: string, orderKey: unknown, token = tokens[route]) =>
    fetch(`http://127.0.0.1:${address.port}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ orderKey }),
    });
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
