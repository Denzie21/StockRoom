import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { startOrderServer } from "./order-server";
import { seedStock } from "../scripts/seed-stock";

test("BullMQ replaces a 15-minute job and releases cancellation and timeout once", { timeout: 25000 }, async t => {
  const { db, api, base, tokens, newKey } = await startOrderServer(t);
  const { releases, release, startWorker } = await import("../src/services/release.js");
  const sku = await seedStock(db);
  const request = async (path: string, body: object, status: number, method = "POST") => {
    const r = await fetch(base + api + path, { method, headers: {
      Authorization: "Bearer " + tokens[api], "Content-Type": "application/json",
    }, body: JSON.stringify(body) });
    assert.equal(r.status, status);
    return (await r.json()).order;
  };
  const stock = async () => (await db.query('SELECT reserved FROM "Stock" WHERE sku=$1', [sku])).rows[0].reserved;
  const key = newKey();
  const first = await request("", { orderKey: key, sku }, 201);
  const id = first.id;
  const old = await releases.getJob(id + "-v1");
  assert(old);
  assert.equal(await old.getState(), "delayed");
  assert(Math.abs(old.delay - 900000) < 5000);
  t.diagnostic("Queue confirmed delayed job " + old.id + " with delay " + old.delay + "ms");
  await request("", { orderKey: key, sku }, 200);
  assert.equal(await releases.getDelayedCount(), 1);
  await request("/" + id, { holdMinutes: 20 }, 200, "PATCH");
  assert.equal(await releases.getJob(old.id!), undefined);
  const changed = await releases.getJob(id + "-v2");
  assert(changed && Math.abs(changed.delay - 1200000) < 5000);
  assert.equal(await changed.getState(), "delayed");
  assert.equal(await releases.getDelayedCount(), 1);
  t.diagnostic("Old job removed, replacement confirmed " + changed.id);
  await release(old.data);
  assert.equal(await stock(), 1);
  const second = await request("", { orderKey: newKey(), sku }, 201);
  assert.equal(await stock(), 2);
  await request("/" + id + "/cancel", {}, 202);
  assert.equal(await releases.getJob(changed.id!), undefined);
  assert.equal((await releases.getJob(id + "-v3"))?.name, "cancel");
  // Simulate elapsed time for the second order without a 15-minute wait.
  await db.query('UPDATE "Order" SET "releaseAt"=now() WHERE id=$1', [second.id]);
  const due = await releases.getJob(second.id + "-v1");
  assert(due);
  await due.promote();
  const worker = startWorker();
  try {
    for (let i = 0; i < 100 && await stock() !== 0; i++) await wait(100);
    assert.equal(await stock(), 0);
    const state = async (id: string) => (await db.query('SELECT status FROM "Order" WHERE id=$1', [id])).rows[0].status;
    assert.equal(await state(id), "CANCELLED");
    assert.equal(await state(second.id), "EXPIRED");
    await release(due.data);
    await release({ id, version: 3 });
    assert.equal(await stock(), 0);
    await request("/" + id + "/cancel", {}, 409);
  } finally {
    await worker.close();
  }
});
