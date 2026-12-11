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

// Synthetic fixtures only. Never use development or hosted data.
assert.equal(env.NODE_ENV, "test");
assert.equal(env.postgres.database, "stockroom_auth_ledger_test");
assert.equal(env.postgres.host, "127.0.0.1");
assert.equal(env.redis.host, "127.0.0.1");
assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());
assert.ok(!process.env.REDIS_URL?.trim());

test("product movements convert permitted units exactly and enforce company, site and balance protections", { timeout: 120_000 }, async () => {
  const run = randomUUID();
  const password = "StockRoom-Synthetic-Product-Test-Only!";
  const code = `PRODUCT-${run}`;
  const siteCode = `SITE-${run}`;
  const userIds: string[] = [];
  let server: Server | undefined;
  try {
    const db = await prisma.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");
    const a = await prisma.company.create({ data: { name: `Synthetic Product A ${run}` } });
    const b = await prisma.company.create({ data: { name: `Synthetic Product B ${run}` } });
    const site = await prisma.site.create({ data: { companyId: a.id, code: siteCode, name: "Synthetic assigned site" } });
    const otherSite = await prisma.site.create({ data: { companyId: a.id, code: `OTHER-${run}`, name: "Synthetic unassigned site" } });
    const foreignSite = await prisma.site.create({ data: { companyId: b.id, code: `FOREIGN-${run}`, name: "Synthetic foreign site" } });
    const passwordHash = await hashPassword(password);
    const supervisor = await prisma.teamUser.create({ data: { companyId: a.id, name: "Synthetic Supervisor", email: `product-supervisor-${run}@stockroom.example`, passwordHash, role: "YARD_SUPERVISOR" } });
    userIds.push(supervisor.id);
    const viewer = await prisma.teamUser.create({ data: { companyId: a.id, name: "Synthetic Viewer", email: `product-viewer-${run}@stockroom.example`, passwordHash, role: "VIEWER" } });
    userIds.push(viewer.id);
    await prisma.userSite.createMany({ data: userIds.map(userId => ({ userId, siteId: site.id })) });
    const metadata = { code, name: "Synthetic material", category: "Synthetic test", baseUnit: "KG" };
    const product = await prisma.product.create({ data: { ...metadata, companyId: a.id } });
    const foreignProduct = await prisma.product.create({ data: { ...metadata, companyId: b.id } });
    const inactiveProduct = await prisma.product.create({ data: { ...metadata, code: `OLD-${run}`, companyId: a.id, isActive: false } });
    await prisma.productUnit.createMany({
      data: [
        { productId: product.id, unitCode: "BAG", numerator: 50n, denominator: 1n },
        { productId: product.id, unitCode: "TONNE", numerator: 1000n, denominator: 1n },
        { productId: product.id, unitCode: "THIRD", numerator: 1n, denominator: 3n },
      ]
    });
    await connectRedis();
    assert.equal(redisClient.isReady, true);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    async function login(email: string, expectedId: string): Promise<string> {
      const res = await fetch(`${base}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(15000) });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.user.id, expectedId);
      assert.match(body.token, /^[a-f0-9]{64}$/);
      return body.token;
    }
    const token = await login(supervisor.email, supervisor.id);
    const viewerToken = await login(viewer.email, viewer.id);
    function headers(token?: string) {
      return { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    }
    const payload = { productId: product.id, siteId: siteCode, quantity: "2.5", unitCode: "BAG" };
    async function post(data: Record<string, unknown>, auth: string | undefined = token, path = "/v1/movements") {
      // R10: Explicit audit reasons for synthetic movement fixtures.
      if (path === "/v1/movements") {
        data = {
          reasonCode:
            typeof data.quantity === "string" &&
            data.quantity.startsWith("-")
              ? "STOCK_ISSUED"
              : "STOCK_RECEIVED",
          ...data
        };
      }
      const res = await fetch(`${base}${path}`, { method: "POST", headers: headers(auth), body: JSON.stringify(data), signal: AbortSignal.timeout(30000) });
      // The absent endpoint can respond with HTML during the TDD red phase.
      const raw = await res.text();
      return { status: res.status, body: res.headers.get("content-type")?.includes("application/json") ? JSON.parse(raw) : null };
    }
    async function balance(): Promise<string> {
      const rows = await prisma.$queryRaw<Array<{ quantity: string }>>`
        SELECT COALESCE(SUM(quantity), 0)::numeric(18,3)::text AS quantity
        FROM public.stock_movements
        WHERE company_id = ${a.id}::uuid AND item_id = ${code} AND site_id = ${siteCode}
      `;
      return rows[0].quantity;
    }
    const first = await post({ ...payload, companyId: b.id, actorId: viewer.id, numerator: "999", denominator: "1" });
    assert.equal(first.status, 201, "Product-aware movement endpoint must exist and accept an authorized conversion");
    assert.equal(first.body.movement.quantity, "125.000");
    assert.equal(await balance(), "125.000");
    const stored = await prisma.stockMovement.findUniqueOrThrow({ where: { id: first.body.movement.id } });
    assert.equal(stored.companyId, a.id);
    assert.equal(stored.actorId, supervisor.id);
    assert.equal(stored.itemId, code);
    assert.equal(stored.quantity.toFixed(3), "125.000");

    const second = await post({ ...payload, quantity: "-0.025", unitCode: "TONNE" });
    assert.equal(second.status, 201);
    assert.equal(second.body.movement.quantity, "-25.000");
    const third = await post({ ...payload, quantity: "-0.125", unitCode: "KG" });
    assert.equal(third.status, 201);
    assert.equal(third.body.movement.quantity, "-0.125");
    assert.equal(await balance(), "99.875");

    for (const invalid of [
      { quantity: "1", unitCode: "THIRD" }, // cannot represent 1/3 kg exactly
      { quantity: "1", unitCode: "UNKNOWN" },
      { quantity: "0" }, { quantity: "1e3" }, { quantity: 2.5 },
    ]) assert.equal((await post({ ...payload, ...invalid })).status, 400);
    assert.equal((await post({ ...payload, quantity: "-100", unitCode: "KG" })).status, 409);
    assert.equal((await post({ ...payload, productId: foreignProduct.id })).status, 404);
    assert.equal((await post({ ...payload, productId: inactiveProduct.id })).status, 404);
    assert.equal((await post({ ...payload, siteId: foreignSite.code })).status, 404);
    assert.equal((await post({ ...payload, siteId: otherSite.code })).status, 403);
    assert.equal((await post({ ...payload, role: "ADMINISTRATOR" }, viewerToken)).status, 403);
    const unauth = await fetch(`${base}/v1/movements`, { method: "POST", headers: headers(), body: JSON.stringify(payload), signal: AbortSignal.timeout(15000) });
    assert.equal(unauth.status, 401);
    await unauth.text();
    // The old whole-unit API may continue for synthetic uncatalogued items,
    // but must not bypass the unit-aware path for a catalogued product.
    assert.equal((await post({ itemId: code, siteId: siteCode, quantity: 1 }, token, "/movements")).status, 409);
    assert.equal((await post({ itemId: product.id, siteId: siteCode, quantity: 1 }, token, "/movements")).status, 409);
    assert.equal((await post({ itemId: inactiveProduct.code, siteId: siteCode, quantity: 1 }, token, "/movements")).status, 409);
    assert.equal((await post({ ...payload, productId: randomUUID() })).status, 404);
    assert.equal((await post({ ...payload, productId: "not-a-uuid" })).status, 400);
    assert.equal(await prisma.stockMovement.count({ where: { companyId: a.id, itemId: product.id } }), 0);
    assert.equal(await balance(), "99.875");
    assert.equal(await prisma.stockMovement.count({ where: { companyId: a.id, itemId: code, siteId: siteCode } }), 3);
    assert.equal(await prisma.stockMovement.count({ where: { companyId: b.id, itemId: code } }), 0);
    assert.equal(await prisma.stockMovement.count({ where: { companyId: a.id, siteId: { in: [otherSite.code, foreignSite.code] } } }), 0);
    assert.equal(await prisma.stockMovement.count({ where: { companyId: a.id, itemId: inactiveProduct.code } }), 0);

    // Both requests compete for the same canonical product/site lock.
    const outcomes = await Promise.all([1, 2].map(() => post({ ...payload, quantity: "-60", unitCode: "KG" })));
    assert.deepEqual(outcomes.map(x => x.status).sort((x, y) => x - y), [201, 409]);
    assert.equal(await balance(), "39.875");
    assert.equal(await prisma.stockMovement.count({ where: { companyId: a.id, itemId: code, siteId: siteCode } }), 4);
    console.log("Exact conversions verified; one competing dispatch refused; final balance: 39.875 KG");
  } finally {
    try {
      if (userIds.length) await prisma.authSession.updateMany({ where: { userId: { in: userIds }, revokedAt: null }, data: { revokedAt: new Date() } });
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
