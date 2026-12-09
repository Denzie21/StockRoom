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

// Synthetic fixtures only. Never execute against hosted or development data.
assert.equal(env.NODE_ENV, "test");
assert.equal(env.postgres.database, "stockroom_auth_ledger_test");
assert.equal(env.postgres.host, "127.0.0.1");
assert.equal(env.redis.host, "127.0.0.1");
assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());
assert.ok(!process.env.REDIS_URL?.trim());

test("purchase orders persist exact ordered quantities and enforce company, role and site access", { timeout: 120_000 }, async () => {
  const run = randomUUID();
  const password = "Synthetic-Purchase-Order-Test-Only!";
  const supplierName = `Synthetic Supplier ${run}`;
  const userIds: string[] = [];
  let server: Server | undefined;
  try {
    const db = await prisma.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");
    const company = await prisma.company.create({ data: { name: `Synthetic PO company ${run}` } });
    const foreign = await prisma.company.create({ data: { name: `Synthetic foreign PO company ${run}` } });
    const site = await prisma.site.create({ data: { companyId: company.id, code: `PO-SITE-${run}`, name: "Synthetic assigned yard" } });
    const other = await prisma.site.create({ data: { companyId: company.id, code: `PO-OTHER-${run}`, name: "Synthetic unassigned yard" } });
    const foreignSite = await prisma.site.create({ data: { companyId: foreign.id, code: `PO-FOREIGN-${run}`, name: "Synthetic foreign yard" } });
    const cement = await prisma.product.create({ data: { companyId: company.id, code: `PO-CEMENT-${run}`, name: "Synthetic cement", category: "Synthetic test", baseUnit: "KG" } });
    const steel = await prisma.product.create({ data: { companyId: company.id, code: `PO-STEEL-${run}`, name: "Synthetic steel", category: "Synthetic test", baseUnit: "KG", tracksPieces: true } });
    const foreignProduct = await prisma.product.create({ data: { companyId: foreign.id, code: cement.code, name: "Synthetic foreign product", category: "Synthetic test", baseUnit: "KG" } });
    const inactive = await prisma.product.create({ data: { companyId: company.id, code: `PO-INACTIVE-${run}`, name: "Synthetic inactive product", category: "Synthetic test", baseUnit: "KG", isActive: false } });
    await prisma.productUnit.createMany({
      data: [
        { productId: cement.id, unitCode: "BAG", numerator: 50n, denominator: 1n },
        { productId: steel.id, unitCode: "TONNE", numerator: 1000n, denominator: 1n },
      ]
    });
    const passwordHash = await hashPassword(password);
    const buyer = await prisma.teamUser.create({ data: { companyId: company.id, name: "Synthetic Buyer", email: `po-buyer-${run}@stockroom.example`, passwordHash, role: "PURCHASE" } });
    userIds.push(buyer.id);
    const viewer = await prisma.teamUser.create({ data: { companyId: company.id, name: "Synthetic Viewer", email: `po-viewer-${run}@stockroom.example`, passwordHash, role: "VIEWER" } });
    userIds.push(viewer.id);
    const foreignBuyer = await prisma.teamUser.create({ data: { companyId: foreign.id, name: "Synthetic Foreign Buyer", email: `po-foreign-${run}@stockroom.example`, passwordHash, role: "PURCHASE" } });
    userIds.push(foreignBuyer.id);
    await prisma.userSite.createMany({
      data: [
        { userId: buyer.id, siteId: site.id },
        { userId: viewer.id, siteId: other.id },
        { userId: foreignBuyer.id, siteId: foreignSite.id },
      ]
    });
    await connectRedis();
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    async function login(email: string, userId: string): Promise<string> {
      const response = await fetch(`${base}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(15000) });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.user.id, userId);
      assert.match(body.token, /^[a-f0-9]{64}$/);
      return body.token;
    }
    const token = await login(buyer.email, buyer.id);
    const viewerToken = await login(viewer.email, viewer.id);
    const foreignToken = await login(foreignBuyer.email, foreignBuyer.id);
    const lines = [
      { productId: cement.id, quantity: "20", unitCode: "BAG" },
      { productId: steel.id, quantity: "2", unitCode: "TONNE" },
    ];
    const payload = { supplierName, siteId: site.code, lines };
    async function request(method: "GET" | "POST", suffix: string, auth: string | null, data?: Record<string, unknown>) {
      const response = await fetch(`${base}/v1/purchase-orders${suffix}`, {
        method, headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(data ? { "Content-Type": "application/json" } : {}) },
        ...(data ? { body: JSON.stringify(data) } : {}), signal: AbortSignal.timeout(30000),
      });
      const raw = await response.text();
      return { status: response.status, body: response.headers.get("content-type")?.includes("application/json") ? JSON.parse(raw) : null };
    }
    const post = (data: Record<string, unknown>, auth: string | null = token) => request("POST", "", auth, data);
    // Red phase: the endpoint must exist before exercising its business rules.
    const created = await post({ ...payload, companyId: foreign.id, actorId: foreignBuyer.id, status: "RECEIVED" });
    assert.equal(created.status, 201, "Authorized purchase order creation must exist and succeed");
    const order = created.body.purchaseOrder;
    assert.match(order.id, /^[0-9a-f-]{36}$/i);
    assert.equal(order.companyId, company.id);
    assert.equal(order.createdById, buyer.id);
    assert.equal(order.supplierName, supplierName);
    assert.equal(order.siteId, site.code);
    assert.equal(order.status, "OPEN");
    assert.equal(order.lines.length, 2);
    for (const [productId, quantity] of [[cement.id, "1000.000"], [steel.id, "2000.000"]]) {
      const line = order.lines.find((entry: { productId: string }) => entry.productId === productId);
      assert.ok(line);
      assert.equal(line.orderedBaseQuantity, quantity);
      assert.equal(line.receivedBaseQuantity, "0.000");
    }
    const lookup = await request("GET", `/${order.id}`, token);
    assert.equal(lookup.status, 200);
    assert.deepEqual(lookup.body.purchaseOrder, order, "Order must be persisted and readable");
    assert.equal((await request("GET", `/${order.id}`, viewerToken)).status, 200, "Company-wide authorized read, even from another assigned site");
    const cross = await request("GET", `/${order.id}`, foreignToken);
    assert.equal(cross.status, 404);
    assert.equal(cross.body?.purchaseOrder, undefined);
    assert.equal((await post(payload, null)).status, 401);
    assert.equal((await request("GET", `/${order.id}`, null)).status, 401);
    assert.equal((await post({ ...payload, siteId: other.code }, viewerToken)).status, 403, "Viewer cannot order even at their assigned site");
    assert.equal((await post({ ...payload, siteId: other.code })).status, 403);
    assert.equal((await post({ ...payload, siteId: foreignSite.code })).status, 404);
    assert.equal((await post({ ...payload, lines: [lines[0], { ...lines[1], productId: foreignProduct.id }] })).status, 404);
    assert.equal((await post({ ...payload, lines: [{ ...lines[0], productId: inactive.id }] })).status, 404);
    for (const invalid of [
      { ...payload, supplierName: " " }, { ...payload, lines: [] },
      { ...payload, lines: [lines[0], lines[0]] },
      ...["0", "-1", "0.00001", 20].map(quantity => ({ ...payload, lines: [{ ...lines[0], quantity }] })),
      { ...payload, lines: [{ ...lines[0], unitCode: "UNKNOWN" }] },
    ]) assert.equal((await post(invalid)).status, 400);
    // Failed creations must not leave a partial order. Creating an order never increases stock.
    const counts = await prisma.$queryRaw<Array<{ count: number }>>`SELECT COUNT(*)::integer AS count FROM public.purchase_orders WHERE company_id = ${company.id}::uuid`;
    assert.equal(counts[0]?.count, 1);
    const foreignCounts = await prisma.$queryRaw<Array<{ count: number }>>`SELECT COUNT(*)::integer AS count FROM public.purchase_orders WHERE company_id = ${foreign.id}::uuid`;
    assert.equal(foreignCounts[0]?.count, 0);
    assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id } }), 0);
    assert.equal(await prisma.stockMovement.count({ where: { companyId: foreign.id } }), 0);
    console.log("Purchase order persisted: 1000.000 KG + 2000.000 KG ordered; no stock received; tenant and role checks passed");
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
