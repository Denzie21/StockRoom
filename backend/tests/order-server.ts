import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { TestContext } from "node:test";

export async function startOrderServer(t: TestContext) {
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/stockroom_v2_orders_test");
  const api = "/api/orders";
  const hook = "/api/webhooks/storefront";
  const tokens: Record<string, string> = { [api]: randomUUID(), [hook]: randomUUID() };
  Object.assign(process.env, {
    RENDER_SERVICE_NAME: "", REDIS_URL: "", REDIS_HOST: "127.0.0.1", REDIS_PORT: "16379", RENDER_SERVICE_ID: "test-" + randomUUID(),
    NODE_ENV: "test", POSTGRES_HOST: url.hostname, POSTGRES_PORT: url.port || "5432",
    POSTGRES_DB: url.pathname.slice(1), POSTGRES_USER: decodeURIComponent(url.username),
    POSTGRES_PASSWORD: decodeURIComponent(url.password),
    ORDER_API_TOKEN: tokens[api], STOREFRONT_WEBHOOK_TOKEN: tokens[hook],
  });
  const { default: app } = require("../src/app") as typeof import("../src/app");
  const { postgresPool: db } = await import("../src/config/postgres.js");
  const { releases } = await import("../src/services/release.js");
  const server = app.listen(0, "127.0.0.1");
  const keys: string[] = [];
  function newKey() {
    const key = randomUUID();
    keys.push(key);
    return key;
  }
  t.after(async () => {
    server.close();
    if (!releases.name.startsWith("stockroom-v2-release-test-")) throw new Error("Expected test queue");
    await releases.obliterate({ force: true });
    await releases.close();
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
  return { api, hook, tokens, post, db, newKey, base: `http://127.0.0.1:${address.port}` };
}
