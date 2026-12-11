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

// Only synthetic fixtures in the isolated local test database.
assert.equal(env.NODE_ENV, "test");
assert.equal(env.postgres.database, "stockroom_auth_ledger_test");
assert.equal(env.postgres.host, "127.0.0.1");
assert.equal(env.redis.host, "127.0.0.1");
assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());
assert.ok(!process.env.REDIS_URL?.trim());

interface SiteStock {
  siteId: string;
  siteCode: string;
  siteName: string;
  baseQuantity: string;
  quantity: string;
}
interface StockResponse {
  productId: string;
  baseUnit: string;
  unitCode: string;
  sites: SiteStock[];
  totalBaseQuantity: string;
  totalQuantity: string;
  // Deliberately unavailable until the transfer ledger is implemented.
  inTransit: { baseQuantity: string; quantity: string };
}

test("stock lookup returns exact company-wide balances in selected units", { timeout: 120_000 }, async () => {
  const run = randomUUID();
  const password = "StockRoom-Synthetic-Stock-Display-Only!";
  const code = `DISPLAY-${run}`;
  const userIds: string[] = [];
  let server: Server | undefined;
  try {
    const db = await prisma.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");
    const company = await prisma.company.create({ data: { name: `Synthetic stock display ${run}` } });
    const foreignCompany = await prisma.company.create({ data: { name: `Synthetic foreign display ${run}` } });
    const a = await prisma.site.create({ data: { companyId: company.id, code: `A-${run}`, name: "Synthetic Site A" } });
    const b = await prisma.site.create({ data: { companyId: company.id, code: `B-${run}`, name: "Synthetic Site B" } });
    const c = await prisma.site.create({ data: { companyId: company.id, code: `C-${run}`, name: "Synthetic empty site" } });
    const foreignSite = await prisma.site.create({ data: { companyId: foreignCompany.id, code: a.code, name: "Foreign same-code site" } });
    await prisma.site.create({ data: { companyId: foreignCompany.id, code: `FOREIGN-${run}`, name: "Foreign-only site" } });
    const metadata = { code, name: "Synthetic display material", category: "Synthetic test", baseUnit: "KG" };
    const product = await prisma.product.create({ data: { ...metadata, companyId: company.id } });
    const foreignProduct = await prisma.product.create({ data: { ...metadata, companyId: foreignCompany.id } });
    await prisma.productUnit.createMany({
      data: [
        { productId: product.id, unitCode: "BAG", numerator: 50n, denominator: 1n },
        { productId: product.id, unitCode: "TONNE", numerator: 1000n, denominator: 1n },
      ]
    });
    const passwordHash = await hashPassword(password);
    const supervisor = await prisma.teamUser.create({ data: { companyId: company.id, name: "Synthetic Supervisor", email: `display-supervisor-${run}@stockroom.example`, passwordHash, role: "YARD_SUPERVISOR" } });
    userIds.push(supervisor.id);
    const viewer = await prisma.teamUser.create({ data: { companyId: company.id, name: "Synthetic Viewer", email: `display-viewer-${run}@stockroom.example`, passwordHash, role: "VIEWER" } });
    userIds.push(viewer.id);
    const foreignUser = await prisma.teamUser.create({ data: { companyId: foreignCompany.id, name: "Synthetic Foreign User", email: `display-foreign-${run}@stockroom.example`, passwordHash, role: "YARD_SUPERVISOR" } });
    userIds.push(foreignUser.id);
    await prisma.userSite.createMany({
      data: [
        { userId: supervisor.id, siteId: a.id }, { userId: supervisor.id, siteId: b.id },
        { userId: viewer.id, siteId: a.id }, { userId: foreignUser.id, siteId: foreignSite.id },
      ]
    });
    await connectRedis();
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    for (const path of ["/health", "/v1/health"]) {
      const health = await fetch(`${base}${path}`, {
        signal: AbortSignal.timeout(15000),
      });
      assert.equal(health.status, 200);
      await health.json();
    }
    console.log("PASS: Legacy and versioned health endpoints");

    async function login(email: string, expectedId: string): Promise<string> {
      const response = await fetch(`${base}/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(15000) });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.user.id, expectedId);
      assert.match(body.token, /^[a-f0-9]{64}$/);
      return body.token;
    }
    const token = await login(supervisor.email, supervisor.id);
    const viewerToken = await login(viewer.email, viewer.id);
    const foreignToken = await login(foreignUser.email, foreignUser.id);
    async function move(auth: string, productId: string, siteId: string, quantity: string) {
      const response = await fetch(`${base}/v1/movements`, { method: "POST", headers: { Authorization: `Bearer ${auth}`, "Content-Type": "application/json" }, body: JSON.stringify({ productId, siteId, quantity, reasonCode: quantity.startsWith("-") ? "STOCK_ISSUED" : "STOCK_RECEIVED", unitCode: "KG" }), signal: AbortSignal.timeout(30000) });
      assert.equal(response.status, 201, await response.text());
    }
    // Use the verified movement API rather than bypassing authorization.
    await move(token, product.id, a.code, "39.875");
    await move(token, product.id, b.code, "60.125");
    await move(foreignToken, foreignProduct.id, foreignSite.code, "999");
    function lookup(productId: string, unitCode?: string, auth: string | null = viewerToken) {
      const query = new URLSearchParams({ productId });
      if (unitCode !== undefined) query.set("unitCode", unitCode);
      // An untrusted tenant override must have no effect.
      query.set("companyId", foreignCompany.id);
      return fetch(`${base}/v1/stock?${query}`, { headers: auth ? { Authorization: `Bearer ${auth}` } : {}, signal: AbortSignal.timeout(15000) });
    }
    const first = await lookup(product.id);
    assert.equal(first.status, 200, "Authenticated versioned stock lookup must exist and succeed");
    const kg: StockResponse = await first.json();
    assert.equal(kg.productId, product.id);
    assert.equal(kg.baseUnit, "KG");
    assert.equal(kg.unitCode, "KG");
    assert.equal(kg.totalBaseQuantity, "100.000");
    assert.equal(kg.totalQuantity, "100.000");
    assert.deepEqual(kg.inTransit, { baseQuantity: "0.000", quantity: "0.000" }, "No dispatched transfers for this product");
    assert.deepEqual(kg.sites.map(s => s.siteId).sort(), [a.id, b.id, c.id].sort());
    for (const [site, expected] of [[a, "39.875"], [b, "60.125"], [c, "0.000"]] as const) {
      const row = kg.sites.find(s => s.siteId === site.id);
      assert.ok(row);
      assert.equal(row.siteCode, site.code);
      assert.equal(row.siteName, site.name);
      assert.equal(row.baseQuantity, expected);
      assert.equal(row.quantity, expected);
    }
    const converted = await lookup(product.id, "BAG");
    assert.equal(converted.status, 200);
    const bags: StockResponse = await converted.json();
    assert.equal(bags.unitCode, "BAG");
    assert.equal(bags.totalBaseQuantity, "100.000");
    assert.equal(bags.totalQuantity, "2.000");
    assert.equal(bags.sites.find(s => s.siteId === a.id)?.quantity, "0.798");
    assert.equal(bags.sites.find(s => s.siteId === b.id)?.quantity, "1.203");
    // The total is converted from exact base stock, not summed rounded rows.
    const tonnes = await lookup(product.id, "TONNE");
    assert.equal(tonnes.status, 200);
    assert.equal((await tonnes.json()).totalQuantity, "0.100");
    for (const [id, unit, auth, expected] of [
      [foreignProduct.id, undefined, viewerToken, 404],
      [randomUUID(), undefined, viewerToken, 404],
      [product.id, undefined, foreignToken, 404],
      [product.id, "INVALID", viewerToken, 400],
      ["not-a-uuid", undefined, viewerToken, 400],
      [product.id, undefined, null, 401],
    ] as const) {
      const response = await lookup(id, unit, auth);
      assert.equal(response.status, expected);
      await response.text();
    }
    const ownForeign = await lookup(foreignProduct.id, undefined, foreignToken);
    assert.equal(ownForeign.status, 200);
    assert.equal((await ownForeign.json()).totalBaseQuantity, "999.000");
    const after = await lookup(product.id);
    assert.equal(after.status, 200);
    assert.equal((await after.json()).totalBaseQuantity, "100.000");
    assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id, itemId: code } }), 2);
    console.log("Company-wide stock: 100.000 KG / 2.000 BAG; foreign stock excluded; no ledger mutation");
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
