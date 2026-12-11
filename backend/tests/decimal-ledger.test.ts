/// <reference types="node" />
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import app from "../src/app";
import { env } from "../src/config/env";
import { prisma } from "../src/config/prisma";
import { connectRedis, redisClient } from "../src/config/redis";
import { hashPassword } from "../src/services/password.service";

// Synthetic fixtures only; do not run against development or hosted data.
assert.equal(env.NODE_ENV, "test");
assert.equal(env.postgres.database, "stockroom_auth_ledger_test");
assert.equal(env.postgres.host, "127.0.0.1");
assert.equal(env.redis.host, "127.0.0.1");
assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());
assert.ok(!process.env.REDIS_URL?.trim());

test("decimal ledger stores exact thousandths and preserves legacy movement behavior", { timeout: 120_000 }, async () => {
  const runId = randomUUID();
  const itemId = `DECIMAL-${runId}`;
  const siteId = `SITE-${runId}`;
  const email = `decimal-${runId}@stockroom.example`;
  const password = "StockRoom-Synthetic-Decimal-Test-Only!";
  let userId: string | undefined;
  let server: Server | undefined;
  try {
    const db = await prisma.$queryRaw<Array<{ database: string }>>`
      SELECT current_database() AS database
    `;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");

    // Fail before creating fixtures if the old integer schema is still active.
    const columns = await prisma.$queryRaw<Array<{
      data_type: string; numeric_precision: number; numeric_scale: number;
    }>>`
      SELECT data_type, numeric_precision, numeric_scale
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'stock_movements'
        AND column_name = 'quantity'
    `;
    assert.equal(columns.length, 1);
    assert.equal(columns[0].data_type, "numeric", "Ledger quantity must be PostgreSQL numeric, not integer");
    assert.equal(columns[0].numeric_precision, 18);
    assert.equal(columns[0].numeric_scale, 3);

    const company = await prisma.company.create({ data: { name: `Synthetic decimal test ${runId}` } });
    const site = await prisma.site.create({ data: { companyId: company.id, code: siteId, name: "Synthetic test site" } });
    const user = await prisma.teamUser.create({
      data: {
        companyId: company.id, name: "Synthetic Decimal User", email,
        passwordHash: await hashPassword(password), role: "YARD_SUPERVISOR",
      }
    });
    userId = user.id;
    await prisma.userSite.create({ data: { userId: user.id, siteId: site.id } });

    // Seed exact fractions directly only after confirming the new storage type.
    // The later product-aware write endpoint will have separate API tests.
    await prisma.$executeRaw`
      INSERT INTO public.stock_movements (company_id, item_id, site_id, quantity, actor_id)
      VALUES (${company.id}::uuid, ${itemId}, ${siteId}, 0.100::numeric, ${user.id}),
             (${company.id}::uuid, ${itemId}, ${siteId}, 0.200::numeric, ${user.id})
    `;
    async function storedBalance(): Promise<string> {
      const rows = await prisma.$queryRaw<Array<{ quantity: string }>>`
        SELECT COALESCE(SUM(quantity), 0)::numeric(18,3)::text AS quantity
        FROM public.stock_movements
        WHERE company_id = ${company.id}::uuid AND item_id = ${itemId} AND site_id = ${siteId}
      `;
      return rows[0].quantity;
    }
    assert.equal(await storedBalance(), "0.300", "Database must sum exact decimal quantities");

    await connectRedis();
    assert.equal(redisClient.isReady, true);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const login = await fetch(`${base}/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(15000),
    });
    assert.equal(login.status, 200);
    const auth = await login.json();
    assert.equal(auth.user.id, user.id);
    assert.match(auth.token, /^[a-f0-9]{64}$/);
    const headers = { Authorization: `Bearer ${auth.token}`, "Content-Type": "application/json" };
    const query = new URLSearchParams({ itemId, siteId });
    async function stock() {
      const res = await fetch(`${base}/stock-on-hand?${query}`, { headers, signal: AbortSignal.timeout(15000) });
      assert.equal(res.status, 200);
      return (await res.json()).quantity;
    }
    async function move(quantity: number) {
      const res = await fetch(`${base}/movements`, {
        method: "POST", headers, body: JSON.stringify({ itemId, siteId, quantity, reasonCode: quantity < 0 ? "STOCK_ISSUED" : "STOCK_RECEIVED" }),
        signal: AbortSignal.timeout(30000),
      });
      return { status: res.status, body: await res.json() };
    }
    // Existing frontend expects JSON numbers for representable balances.
    assert.equal(await stock(), 0.3);
    const history = await fetch(`${base}/movements?${query}`, { headers, signal: AbortSignal.timeout(15000) });
    assert.equal(history.status, 200);
    const movements = (await history.json()).movements;
    assert.deepEqual(movements.map((m: { quantity: number }) => m.quantity).sort((a: number, b: number) => a - b), [0.1, 0.2]);
    const directory = await fetch(`${base}/inventory/scopes?${new URLSearchParams({ q: itemId })}`, { headers, signal: AbortSignal.timeout(15000) });
    assert.equal(directory.status, 200);
    const items = (await directory.json()).items;
    assert.equal(items.length, 1);
    assert.equal(items[0].quantity, 0.3);

    // Keep existing whole-unit writes compatible without rounding fractions.
    assert.equal((await move(-1)).status, 409);
    const incoming = await move(2);
    assert.equal(incoming.status, 201);
    assert.equal(incoming.body.movement.quantity, 2);
    assert.equal(await storedBalance(), "2.300");
    assert.equal((await move(-2)).status, 201);
    assert.equal(await stock(), 0.3);
    assert.equal(await storedBalance(), "0.300");
    assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id, itemId, siteId } }), 4);
    console.log("Exact decimal balance: 0.300; legacy whole-unit writes preserved");
  } finally {
    try {
      if (userId) await prisma.authSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
    } finally {
      try {
        if (server?.listening) {
          const running = server;
          await new Promise<void>((resolve, reject) => running.close(error => error ? reject(error) : resolve()));
        }
      } finally {
        try { if (redisClient.isOpen) redisClient.destroy(); }
        finally { await prisma.$disconnect(); }
      }
    }
  }
});
