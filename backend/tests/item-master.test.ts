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

assert.equal(env.NODE_ENV, "test");
assert.equal(env.postgres.database, "stockroom_auth_ledger_test");
assert.equal(env.postgres.host, "127.0.0.1");
assert.equal(env.redis.host, "127.0.0.1");
assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());
assert.ok(!process.env.REDIS_URL?.trim());

test("authenticated product search matches name, size and code without exposing foreign or discontinued products", { timeout: 120_000 }, async () => {
  const run = randomUUID();
  const password = "StockRoom-Synthetic-Catalog-Test-Only!";
  let userId: string | undefined;
  let server: Server | undefined;
  try {
    const db = await prisma.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");
    const a = await prisma.company.create({ data: { name: `Catalog A ${run}` } });
    const b = await prisma.company.create({ data: { name: `Catalog B ${run}` } });
    const site = await prisma.site.create({ data: { companyId: a.id, code: `CAT-${run}`, name: "Synthetic site" } });
    const user = await prisma.teamUser.create({ data: { companyId: a.id, name: "Synthetic Viewer", email: `catalog-${run}@stockroom.example`, passwordHash: await hashPassword(password), role: "VIEWER" } });
    userId = user.id;
    await prisma.userSite.create({ data: { userId, siteId: site.id } });
    const data = { code: `SKU-${run}`, name: `Synthetic Cement ${run}`, category: "Synthetic materials", brand: "Test brand", grade: "Test grade", size: `50KG-${run}`, hsnCode: "001234", baseUnit: "KG" };
    const product = await prisma.product.create({ data: { ...data, companyId: a.id } });
    await prisma.product.create({ data: { ...data, companyId: b.id } });
    const discontinued = await prisma.product.create({ data: { ...data, code: `OLD-${run}`, companyId: a.id, isActive: false } });
    await prisma.productUnit.create({ data: { productId: product.id, unitCode: "BAG", numerator: BigInt(50), denominator: BigInt(1) } });
    const conversion = await prisma.productUnit.findUniqueOrThrow({ where: { productId_unitCode: { productId: product.id, unitCode: "BAG" } } });
    assert.equal(conversion.numerator, BigInt(50));
    assert.equal(conversion.denominator, BigInt(1));
    await assert.rejects(() => prisma.productUnit.create({ data: { productId: product.id, unitCode: "INVALID", numerator: BigInt(1), denominator: BigInt(0) } }));
    await connectRedis();
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: user.email, password }), signal: AbortSignal.timeout(15000) });
    assert.equal(login.status, 200);
    const session = await login.json();
    assert.equal(session.user.id, user.id);
    assert.match(session.token, /^[a-f0-9]{64}$/);
    for (const search of [data.name.toLowerCase(), data.size.toLowerCase(), data.code.toLowerCase()]) {
      const query = new URLSearchParams({ search, companyId: b.id });
      const res = await fetch(`${base}/api/v1/products?${query}`, { headers: { Authorization: `Bearer ${session.token}` }, signal: AbortSignal.timeout(15000) });
      assert.equal(res.status, 200, "Authenticated catalog search must exist and succeed");
      const body = await res.json();
      assert.ok(Array.isArray(body.products));
      assert.equal(body.products.length, 1);
      assert.equal(body.products[0].id, product.id);
      assert.deepEqual(body.products[0].units, [{ unitCode: "BAG", numerator: "50", denominator: "1" }]);
      assert.equal(body.page, 1);
      assert.equal(body.hasMore, false);
      for (const key of ["code", "name", "category", "brand", "grade", "size", "hsnCode", "baseUnit"] as const) assert.equal(body.products[0][key], data[key]);
    }
    const headers = { Authorization: `Bearer ${session.token}` };
    for (const search of ["", "Synthetic Cement", data.code.slice(0, 12)]) {
      const res = await fetch(`${base}/api/v1/products?${new URLSearchParams({ search })}`, { headers, signal: AbortSignal.timeout(15000) });
      assert.equal(res.status, 200);
      assert.deepEqual((await res.json()).products.map((p: { id: string }) => p.id), [product.id]);
    }
    for (const query of ["search=a&search=b", "page=0", "page=abc", `search=${"x".repeat(129)}`]) {
      const res = await fetch(`${base}/api/v1/products?${query}`, { headers, signal: AbortSignal.timeout(15000) });
      assert.equal(res.status, 400);
      await res.text();
    }
    const empty = await fetch(`${base}/api/v1/products?${new URLSearchParams({ search: `missing-${run}` })}`, { headers, signal: AbortSignal.timeout(15000) });
    assert.equal(empty.status, 200);
    assert.deepEqual((await empty.json()).products, []);
    const unauthenticated = await fetch(`${base}/api/v1/products?${new URLSearchParams({ search: data.code })}`, { signal: AbortSignal.timeout(15000) });
    assert.equal(unauthenticated.status, 401);
    await unauthenticated.text();
    assert.equal((await prisma.product.findUniqueOrThrow({ where: { id: discontinued.id } })).isActive, false);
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
