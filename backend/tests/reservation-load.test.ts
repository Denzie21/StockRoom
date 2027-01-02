import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { seedStock } from "../scripts/seed-stock";
import { startOrderServer } from "./order-server";

test("100 k6 users reserve exactly ten units", async (t) => {
  const { db, api, base, tokens } = await startOrderServer(t);
  const sku = await seedStock(db);
  const dir = path.join(homedir(), "StockRoom-Private", "v2-local", sku);
  await mkdir(dir, { recursive: true });
  t.diagnostic("Evidence: " + dir);
  const snapshot = async () => {
    const { rows } = await db.query(`
      SELECT sku, "onHand", reserved, "onHand" - reserved AS available,
        (SELECT count(*)::int FROM "Order" WHERE "orderKey" LIKE $1 || '-%') AS orders,
        (SELECT count(*)::int FROM "Order" WHERE sku = $1 AND status = 'RESERVED') AS confirmed
      FROM "Stock" WHERE sku = $1`, [sku]);
    return rows[0];
  };
  const before = await snapshot();
  assert.deepEqual(before, { sku, onHand: 10, reserved: 0, available: 10, orders: 0, confirmed: 0 });
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: homedir(),
    USERPROFILE: homedir(), TEMP: process.env.TEMP, TMP: process.env.TMP,
    TEST_URL: base + api, TEST_SKU: sku, TEST_TOKEN: tokens[api],
  };
  const run = promisify(execFile);
  const { stdout, stderr } = await run("k6", [
    "run", "--quiet", "--no-color", "--no-usage-report", "--address", "",
    "--summary-export", path.join(dir, "k6-summary.json"), "load/reserve.js",
  ], { env, timeout: 90000 });
  await writeFile(path.join(dir, "k6-output.txt"), stdout + stderr);
  const after = await snapshot();
  await writeFile(path.join(dir, "database.json"), JSON.stringify({
    checkedAt: new Date().toISOString(), before, after,
  }, null, 2));
  t.diagnostic(JSON.stringify(after));
  assert.deepEqual(after, { sku, onHand: 10, reserved: 10, available: 0, orders: 10, confirmed: 10 });

  // A successful order must still replay when the stock is exhausted.
  const { rows: [winner] } = await db.query(
    'SELECT id, "orderKey" FROM "Order" WHERE sku = $1 LIMIT 1', [sku]
  );
  const replay = await fetch(base + api, {
    method: "POST",
    headers: { Authorization: "Bearer " + tokens[api], "Content-Type": "application/json" },
    body: JSON.stringify({ orderKey: winner.orderKey, sku, quantity: 1 }),
  });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).order.id, winner.id);
  assert.deepEqual(await snapshot(), after);
  await assert.rejects(db.query('UPDATE "Stock" SET reserved = 11 WHERE sku = $1', [sku]),
    { code: "23514", constraint: "Stock_bounds" });
  t.diagnostic("Replay at zero availability and oversell constraint passed");
});
