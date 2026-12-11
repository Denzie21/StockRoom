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

// Synthetic fixtures only; do not run against hosted or development data.
assert.equal(env.NODE_ENV, "test");
assert.equal(env.postgres.database, "stockroom_auth_ledger_test");
assert.equal(env.postgres.host, "127.0.0.1");
assert.equal(env.redis.host, "127.0.0.1");
assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());
assert.ok(!process.env.REDIS_URL?.trim());

test("showroom requests do not reserve stock and can be dispatched exactly once by an authorized yard", { timeout: 180_000 }, async () => {
  const run = randomUUID();
  const password = "Synthetic-Request-Test-Only!";
  const userIds: string[] = [];
  let server: Server | undefined;
  try {
    const db = await prisma.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");
    const company = await prisma.company.create({ data: { name: `Synthetic request company ${run}` } });
    const foreign = await prisma.company.create({ data: { name: `Synthetic foreign request company ${run}` } });
    const a = await prisma.site.create({ data: { companyId: company.id, code: `A-${run}`, name: "Synthetic source yard" } });
    const b = await prisma.site.create({ data: { companyId: company.id, code: `B-${run}`, name: "Synthetic destination" } });
    const c = await prisma.site.create({ data: { companyId: company.id, code: `C-${run}`, name: "Synthetic other site" } });
    const f = await prisma.site.create({ data: { companyId: foreign.id, code: `F-${run}`, name: "Synthetic foreign site" } });
    const metadata = { code: `REQUEST-${run}`, name: "Synthetic packaged material", category: "Synthetic test", baseUnit: "KG" };
    const product = await prisma.product.create({ data: { ...metadata, companyId: company.id } });
    const foreignProduct = await prisma.product.create({ data: { ...metadata, companyId: foreign.id } });
    await prisma.productUnit.create({ data: { productId: product.id, unitCode: "BAG", numerator: 50n, denominator: 1n } });
    const passwordHash = await hashPassword(password);
    async function staff(label: string, companyId: string, siteId: string, role: "YARD_SUPERVISOR" | "VIEWER" | "SHOWROOM_MANAGER" | "SHOWROOM_STAFF") {
      const user = await prisma.teamUser.create({ data: { companyId, name: `Synthetic ${label}`, email: `request-${label}-${run}@stockroom.example`, passwordHash, role } });
      userIds.push(user.id);
      await prisma.userSite.create({ data: { userId: user.id, siteId } });
      return user;
    }
    const sender = await staff("sender", company.id, a.id, "YARD_SUPERVISOR");
    const receiver = await staff("receiver", company.id, b.id, "YARD_SUPERVISOR");
    const other = await staff("other", company.id, c.id, "YARD_SUPERVISOR");
    const manager = await staff("manager", company.id, b.id, "SHOWROOM_MANAGER");
    const showroomStaff = await staff("showroom-staff", company.id, b.id, "SHOWROOM_STAFF");
    const wrongManager = await staff("wrong-manager", company.id, c.id, "SHOWROOM_MANAGER");
    const foreignManager = await staff("foreign-manager", foreign.id, f.id, "SHOWROOM_MANAGER");
    const viewer = await staff("viewer", company.id, a.id, "VIEWER");
    const outsider = await staff("foreign", foreign.id, f.id, "YARD_SUPERVISOR");
    await connectRedis();
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    async function request(path: string, token: string | null, data?: Record<string, unknown>) {
      const response = await fetch(`${base}${path}`, {
        method: data ? "POST" : "GET",
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { "Content-Type": "application/json" } : {}) },
        ...(data ? { body: JSON.stringify(data) } : {}), signal: AbortSignal.timeout(30000),
      });
      const raw = await response.text();
      return { status: response.status, body: response.headers.get("content-type")?.includes("application/json") ? JSON.parse(raw) : null };
    }
    async function login(user: { id: string; email: string }) {
      const result = await request("/auth/login", null, { email: user.email, password });
      assert.equal(result.status, 200);
      assert.equal(result.body.user.id, user.id);
      assert.match(result.body.token, /^[a-f0-9]{64}$/);
      return result.body.token as string;
    }
    const st = await login(sender), rt = await login(receiver), ot = await login(other), vt = await login(viewer), ft = await login(outsider);
    const mt = await login(manager), sst = await login(showroomStaff), wmt = await login(wrongManager), fmt = await login(foreignManager);
    async function seed(token: string, productId: string, siteId: string, quantity: string) {
      const result = await request("/v1/movements", token, { productId, siteId, quantity, reasonCode: quantity.startsWith("-") ? "STOCK_ISSUED" : "STOCK_RECEIVED", unitCode: "KG" });
      assert.equal(result.status, 201, "Opening stock prerequisite must succeed");
    }
    await seed(st, product.id, a.code, "100");
    await seed(rt, product.id, b.code, "10");
    await seed(ft, foreignProduct.id, f.code, "999");
    const input = (quantity: string, unitCode = "KG") => ({
      sourceSiteId: a.code, destinationSiteId: b.code,
      lines: [{ productId: product.id, quantity, unitCode }],
    });
    const create = (quantity: string, unitCode = "KG", token: string | null = mt) => request("/v1/transfer-requests", token, input(quantity, unitCode));
    const get = (id: string, token: string | null = mt) => request(`/v1/transfer-requests/${id}`, token);
    const fulfill = (id: string, token: string | null = st) => request(`/v1/transfer-requests/${id}/dispatch`, token, {});
    async function verify(source: string, destination: string, transit: string, count: number) {
      const stock = await request(`/v1/stock?${new URLSearchParams({ productId: product.id })}`, vt);
      assert.equal(stock.status, 200);
      assert.equal(stock.body.sites.find((s: { siteCode: string }) => s.siteCode === a.code)?.baseQuantity, source);
      assert.equal(stock.body.sites.find((s: { siteCode: string }) => s.siteCode === b.code)?.baseQuantity, destination);
      assert.equal(stock.body.inTransit.baseQuantity, transit);
      assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id, itemId: product.code } }), count);
    }
    // Red phase must fail here with 404, after successful authentication and opening stock.
    const first = await create("0.75", "BAG");
    assert.equal(first.status, 201, "Authorized showroom request must exist and succeed");
    const req = first.body.transferRequest;
    assert.match(req.id, /^[0-9a-f-]{36}$/i);
    assert.equal(req.status, "REQUESTED");
    assert.equal(req.requestedById, manager.id);
    assert.equal(req.companyId, company.id);
    assert.equal(req.transferId, null);
    assert.equal(req.lines[0].productId, product.id);
    assert.equal(req.lines[0].requestedBaseQuantity, "37.500");
    await verify("100.000", "10.000", "0.000", 2);
    // Requests are not reservations; a request may exceed currently available stock.
    const large = await create("150", "KG", sst);
    assert.equal(large.status, 201);
    assert.equal(large.body.transferRequest.status, "REQUESTED");
    const largeId = large.body.transferRequest.id as string;
    assert.equal((await fulfill(largeId)).status, 409);
    assert.equal((await get(largeId)).body.transferRequest.status, "REQUESTED");
    await verify("100.000", "10.000", "0.000", 2);
    assert.equal((await create("1", "KG", null)).status, 401);
    assert.equal((await create("1", "KG", vt)).status, 403);
    assert.equal((await create("1", "KG", wmt)).status, 403);
    assert.equal((await create("0")).status, 400);
    assert.equal((await create("-1")).status, 400);
    assert.equal((await create("1", "INVALID")).status, 400);
    assert.equal((await request("/v1/transfer-requests", mt, { ...input("1"), sourceSiteId: b.code })).status, 400);
    assert.equal((await request("/v1/transfer-requests", mt, { ...input("1"), sourceSiteId: f.code })).status, 404);
    assert.equal((await request("/v1/transfer-requests", mt, { ...input("1"), lines: [{ productId: foreignProduct.id, quantity: "1", unitCode: "KG" }] })).status, 404);
    assert.equal((await get(req.id, vt)).status, 200);
    assert.equal((await get(req.id, fmt)).status, 404);
    assert.equal((await get(req.id, null)).status, 401);
    assert.equal((await fulfill(req.id, null)).status, 401);
    assert.equal((await fulfill(req.id, ft)).status, 404);
    assert.equal((await fulfill(req.id, mt)).status, 403);
    assert.equal((await fulfill(req.id, rt)).status, 403);
    assert.equal((await fulfill(req.id, ot)).status, 403);
    assert.equal((await fulfill(req.id, vt)).status, 403);
    // Snapshot the original conversion: a catalog change must not alter the request.
    await prisma.productUnit.update({ where: { productId_unitCode: { productId: product.id, unitCode: "BAG" } }, data: { numerator: 60n } });
    const results = await Promise.all([fulfill(req.id), fulfill(req.id)]);
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
    const accepted = results.find(r => r.status === 201)!.body;
    assert.equal(accepted.transferRequest.status, "DISPATCHED");
    const transfer = accepted.transfer;
    assert.equal(accepted.transferRequest.transferId, transfer.id);
    assert.equal(transfer.status, "DISPATCHED");
    assert.equal(transfer.lines[0].dispatchedBaseQuantity, "37.500");
    assert.equal(transfer.dispatchedById, sender.id);
    await verify("62.500", "10.000", "37.500", 3);
    const saved = await get(req.id);
    assert.equal(saved.status, 200);
    assert.equal(saved.body.transferRequest.transferId, transfer.id);
    assert.equal(saved.body.transferRequest.lines[0].requestedBaseQuantity, "37.500");
    assert.equal((await fulfill(req.id)).status, 409);
    const received = await request(`/v1/transfers/${transfer.id}/receive`, rt, {
      lines: [{ transferLineId: transfer.lines[0].id, quantity: "37.5", unitCode: "KG" }],
    });
    assert.equal(received.status, 200);
    assert.equal(received.body.transfer.status, "RECEIVED");
    await verify("62.500", "47.500", "0.000", 4);
    assert.equal((await fulfill(req.id)).status, 409);
    const foreignStock = await request(`/v1/stock?${new URLSearchParams({ productId: foreignProduct.id })}`, ft);
    assert.equal(foreignStock.status, 200);
    assert.equal(foreignStock.body.totalBaseQuantity, "999.000");
    assert.equal(foreignStock.body.inTransit.baseQuantity, "0.000");
    console.log("Transfer request reconciled: 37.500 KG dispatched once; 62.500 KG source + 47.500 KG destination = 110.000 KG; unfulfilled request did not reserve stock");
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
