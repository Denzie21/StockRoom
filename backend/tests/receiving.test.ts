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

test("partial receipts reconcile stock and outstanding orders atomically without overreceiving", { timeout: 120_000 }, async () => {
  const run = randomUUID();
  const password = "Synthetic-Receiving-Test-Only!";
  const userIds: string[] = [];
  let server: Server | undefined;
  try {
    const db = await prisma.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");
    const company = await prisma.company.create({ data: { name: `Synthetic receiving company ${run}` } });
    const foreign = await prisma.company.create({ data: { name: `Synthetic foreign receiving company ${run}` } });
    const site = await prisma.site.create({ data: { companyId: company.id, code: `RECEIVE-${run}`, name: "Synthetic assigned site" } });
    const other = await prisma.site.create({ data: { companyId: company.id, code: `OTHER-${run}`, name: "Synthetic unassigned site" } });
    const foreignSite = await prisma.site.create({ data: { companyId: foreign.id, code: `FOREIGN-${run}`, name: "Synthetic foreign site" } });
    const packaged = await prisma.product.create({ data: { companyId: company.id, code: `PACK-${run}`, name: "Synthetic packaged material", category: "Synthetic test", baseUnit: "KG" } });
    const tiles = await prisma.product.create({ data: { companyId: company.id, code: `TILE-${run}`, name: "Synthetic tiles", category: "Synthetic test", baseUnit: "PCS" } });
    await prisma.productUnit.create({ data: { productId: packaged.id, unitCode: "BAG", numerator: 50n, denominator: 1n } });
    const passwordHash = await hashPassword(password);
    async function staff(companyId: string, siteId: string, role: "PURCHASE" | "YARD_SUPERVISOR" | "VIEWER", label: string) {
      const user = await prisma.teamUser.create({ data: { companyId, name: `Synthetic ${label}`, email: `receipt-${label}-${run}@stockroom.example`, passwordHash, role } });
      userIds.push(user.id);
      await prisma.userSite.create({ data: { userId: user.id, siteId } });
      return user;
    }
    const buyer = await staff(company.id, site.id, "PURCHASE", "buyer");
    const receiver = await staff(company.id, site.id, "YARD_SUPERVISOR", "receiver");
    const unassigned = await staff(company.id, other.id, "YARD_SUPERVISOR", "unassigned");
    const viewer = await staff(company.id, site.id, "VIEWER", "viewer");
    const outsider = await staff(foreign.id, foreignSite.id, "YARD_SUPERVISOR", "foreign");
    await connectRedis();
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    async function request(path: string, auth: string | null, data?: Record<string, unknown>) {
      const response = await fetch(`${base}${path}`, {
        method: data ? "POST" : "GET",
        headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(data ? { "Content-Type": "application/json" } : {}) },
        ...(data ? { body: JSON.stringify(data) } : {}), signal: AbortSignal.timeout(30000),
      });
      const raw = await response.text();
      return { status: response.status, body: response.headers.get("content-type")?.includes("application/json") ? JSON.parse(raw) : null };
    }
    async function login(user: { id: string; email: string }) {
      const response = await request("/auth/login", null, { email: user.email, password });
      assert.equal(response.status, 200);
      assert.equal(response.body.user.id, user.id);
      assert.match(response.body.token, /^[a-f0-9]{64}$/);
      return response.body.token as string;
    }
    const buyerToken = await login(buyer);
    const token = await login(receiver);
    const unassignedToken = await login(unassigned);
    const viewerToken = await login(viewer);
    const foreignToken = await login(outsider);
    const created = await request("/v1/purchase-orders", buyerToken, {
      supplierName: `Synthetic Supplier ${run}`, siteId: site.code,
      lines: [{ productId: packaged.id, quantity: "20", unitCode: "BAG" }, { productId: tiles.id, quantity: "2", unitCode: "PCS" }],
    });
    assert.equal(created.status, 201, "Verified purchase order prerequisite must succeed");
    const order = created.body.purchaseOrder;
    const firstLine = order.lines.find((line: { productId: string }) => line.productId === packaged.id);
    const secondLine = order.lines.find((line: { productId: string }) => line.productId === tiles.id);
    assert.ok(firstLine && secondLine);
    assert.equal(firstLine.orderedBaseQuantity, "1000.000");
    assert.equal(secondLine.orderedBaseQuantity, "2.000");
    // Synthetic catalog change: the existing order must keep its original 50 kg/bag snapshot.
    await prisma.productUnit.update({ where: { productId_unitCode: { productId: packaged.id, unitCode: "BAG" } }, data: { numerator: 60n } });
    type ReceiptLine = { purchaseOrderLineId: string; quantity: string; unitCode: string };
    const line = (quantity: string, unitCode = "BAG"): ReceiptLine => ({ purchaseOrderLineId: firstLine.id, quantity, unitCode });
    const tileLine = (quantity: string): ReceiptLine => ({ purchaseOrderLineId: secondLine.id, quantity, unitCode: "PCS" });
    const receive = (reference: string, lines: ReceiptLine[], auth: string | null = token, overrides: Record<string, unknown> = {}) => request("/v1/receipts", auth, {
      purchaseOrderId: order.id, deliveryReference: `${run}-${reference}`, lines, ...overrides,
    });
    async function verify(status: string, expectedFirst: string, expectedSecond: string, movementCount: number) {
      const result = await request(`/v1/purchase-orders/${order.id}`, token);
      assert.equal(result.status, 200);
      assert.equal(result.body.purchaseOrder.status, status);
      const lines = result.body.purchaseOrder.lines;
      assert.equal(lines.find((x: { id: string }) => x.id === firstLine.id).receivedBaseQuantity, expectedFirst);
      assert.equal(lines.find((x: { id: string }) => x.id === secondLine.id).receivedBaseQuantity, expectedSecond);
      for (const [product, expected] of [[packaged, expectedFirst], [tiles, expectedSecond]] as const) {
        const stock = await request(`/v1/stock?${new URLSearchParams({ productId: product.id })}`, token);
        assert.equal(stock.status, 200);
        assert.equal(stock.body.totalBaseQuantity, expected);
        const exact = await prisma.stockMovement.aggregate({ where: { companyId: company.id, itemId: product.code, siteId: site.code }, _sum: { quantity: true } });
        assert.equal(exact._sum.quantity?.toFixed(3) ?? "0.000", expected);
      }
      assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id } }), movementCount);
      assert.equal(await prisma.stockMovement.count({ where: { companyId: foreign.id } }), 0);
    }
    await verify("OPEN", "0.000", "0.000", 0);
    const first = await receive("first", [line("5")], token, { companyId: foreign.id, actorId: outsider.id, siteId: foreignSite.code });
    assert.equal(first.status, 201, "Authorized partial receipt must exist and succeed");
    await verify("PARTIALLY_RECEIVED", "250.000", "0.000", 1);
    const written = await prisma.stockMovement.findFirstOrThrow({ where: { companyId: company.id, itemId: packaged.code, siteId: site.code } });
    assert.equal(written.actorId, receiver.id);
    // Exact order snapshot, repeat submission and authorization.
    assert.equal((await receive("first", [line("5")])).status, 409, "Duplicate delivery reference must not add stock");
    assert.equal((await receive("viewer", [line("1")], viewerToken)).status, 403);
    assert.equal((await receive("unassigned", [line("1")], unassignedToken)).status, 403);
    assert.equal((await receive("buyer", [line("1")], buyerToken)).status, 403);
    assert.equal((await receive("foreign", [line("1")], foreignToken)).status, 404);
    assert.equal((await receive("anonymous", [line("1")], null)).status, 401);
    for (const [i, lines] of [[line("0")], [line("-1")], [line("0.000001", "KG")], [line("1", "UNKNOWN")], [line("1"), line("1")], []].entries()) {
      assert.equal((await receive(`invalid-${i}`, lines)).status, 400);
    }
    assert.equal((await receive("unknown-line", [{ ...line("1"), purchaseOrderLineId: randomUUID() }])).status, 404);
    assert.equal((await receive("too-much", [line("16")])).status, 409);
    assert.equal((await receive("atomic-fail", [line("1"), tileLine("3")])).status, 409, "A rejected line must roll back the entire receipt");
    await verify("PARTIALLY_RECEIVED", "250.000", "0.000", 1);
    const simultaneous = await Promise.all([receive("race-a", [line("10")]), receive("race-b", [line("10")])]);
    assert.deepEqual(simultaneous.map(x => x.status).sort((a, b) => a - b), [201, 409], "Only one competing delivery fits the outstanding quantity");
    await verify("PARTIALLY_RECEIVED", "750.000", "0.000", 2);
    assert.equal((await receive("fractional", [line("0.125", "KG")])).status, 201);
    await verify("PARTIALLY_RECEIVED", "750.125", "0.000", 3);
    assert.equal((await receive("final", [line("249.875", "KG"), tileLine("2")])).status, 201);
    await verify("RECEIVED", "1000.000", "2.000", 5);
    assert.equal((await receive("after-completion", [line("1")])).status, 409);
    await verify("RECEIVED", "1000.000", "2.000", 5);
    console.log("Partial receipts reconciled: 1000.000 KG and 2.000 PCS; duplicate, excess and competing receipts refused");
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
