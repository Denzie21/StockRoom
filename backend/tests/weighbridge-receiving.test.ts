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

test("steel receipts store measured net weight and pieces and flag invoice discrepancies above 0.5 percent", { timeout: 120_000 }, async () => {
  const run = randomUUID();
  const password = "Synthetic-Weighbridge-Test-Only!";
  const userIds: string[] = [];
  let server: Server | undefined;
  try {
    const db = await prisma.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");
    const company = await prisma.company.create({ data: { name: `Synthetic weighed receipt company ${run}` } });
    const site = await prisma.site.create({ data: { companyId: company.id, code: `WEIGH-${run}`, name: "Synthetic yard" } });
    const product = await prisma.product.create({
      data: {
        companyId: company.id, code: `STEEL-${run}`, name: "Synthetic steel", category: "Steel", baseUnit: "KG", tracksPieces: true,
      }
    });
    await prisma.productUnit.create({ data: { productId: product.id, unitCode: "TONNE", numerator: 1000n, denominator: 1n } });
    const passwordHash = await hashPassword(password);
    async function staff(role: "PURCHASE" | "YARD_SUPERVISOR" | "VIEWER", label: string) {
      const user = await prisma.teamUser.create({
        data: {
          companyId: company.id, name: `Synthetic ${label}`, email: `weigh-${label}-${run}@stockroom.example`, passwordHash, role,
        }
      });
      userIds.push(user.id);
      await prisma.userSite.create({ data: { userId: user.id, siteId: site.id } });
      return user;
    }
    const buyer = await staff("PURCHASE", "buyer");
    const receiver = await staff("YARD_SUPERVISOR", "receiver");
    const viewer = await staff("VIEWER", "viewer");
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
      const result = await request("/auth/login", null, { email: user.email, password });
      assert.equal(result.status, 200);
      assert.equal(result.body.user.id, user.id);
      assert.match(result.body.token, /^[a-f0-9]{64}$/);
      return result.body.token as string;
    }
    const buyerToken = await login(buyer);
    const token = await login(receiver);
    const viewerToken = await login(viewer);
    const created = await request("/v1/purchase-orders", buyerToken, {
      supplierName: `Synthetic supplier ${run}`, siteId: site.code,
      lines: [{ productId: product.id, quantity: "2", unitCode: "TONNE" }],
    });
    assert.equal(created.status, 201, "Purchase order prerequisite must succeed");
    const order = created.body.purchaseOrder;
    const lineId = order.lines[0].id as string;
    assert.equal(order.lines[0].orderedBaseQuantity, "2000.000");
    const measured = (reference: string, quantity: string, grossKg: string, tareKg: string, invoiceWeightKg: string, pieceCount: string, unitCode = "KG") => ({
      purchaseOrderLineId: lineId, quantity, unitCode, pieceCount,
      weighbridge: { slipNumber: `${run}-${reference}`, grossKg, tareKg, invoiceWeightKg },
    });
    const receive = (reference: string, line: Record<string, unknown>, auth: string | null = token) => request("/v1/receipts", auth, {
      purchaseOrderId: order.id, deliveryReference: `${run}-${reference}`, lines: [line],
    });
    async function verify(weight: string, pieces: string, count: number, status: string) {
      const scope = { companyId: company.id, itemId: product.code, siteId: site.code };
      const aggregate = await prisma.stockMovement.aggregate({ where: scope, _sum: { quantity: true, pieceDelta: true } });
      assert.equal(aggregate._sum.quantity?.toFixed(3) ?? "0.000", weight);
      assert.equal((aggregate._sum.pieceDelta ?? 0n).toString(), pieces);
      assert.equal(await prisma.stockMovement.count({ where: scope }), count);
      const stock = await request(`/v1/stock?${new URLSearchParams({ productId: product.id })}`, token);
      assert.equal(stock.status, 200);
      assert.equal(stock.body.totalBaseQuantity, weight);
      assert.equal(stock.body.totalPieceCount, pieces);
      const po = await request(`/v1/purchase-orders/${order.id}`, token);
      assert.equal(po.status, 200);
      assert.equal(po.body.purchaseOrder.status, status);
      assert.equal(po.body.purchaseOrder.lines[0].receivedBaseQuantity, weight);
    }
    await verify("0.000", "0", 0, "OPEN");
    // 995 / 1000 is exactly 0.5% short. Must not flag the boundary.
    const firstInput = measured("slip-a", "0.995", "5995.000", "5000.000", "1000.000", "100", "TONNE");
    const first = await receive("first", firstInput);
    assert.equal(first.status, 201, "Authorized steel receipt with weighbridge and pieces must succeed");
    const firstLine = first.body.receipt.lines[0];
    assert.equal(firstLine.receivedBaseQuantity, "995.000");
    assert.equal(firstLine.weighbridge.slipNumber, firstInput.weighbridge.slipNumber);
    assert.equal(firstLine.weighbridge.grossKg, "5995.000");
    assert.equal(firstLine.weighbridge.tareKg, "5000.000");
    assert.equal(firstLine.weighbridge.netKg, "995.000");
    assert.equal(firstLine.weighbridge.invoiceWeightKg, "1000.000");
    assert.equal(firstLine.weighbridge.varianceFlag, false);
    assert.equal(firstLine.pieceCount, "100");
    const movement = await prisma.stockMovement.findUniqueOrThrow({ where: { id: firstLine.movementId } });
    assert.equal(movement.actorId, receiver.id);
    assert.equal(movement.quantity.toFixed(3), "995.000");
    assert.equal(movement.pieceDelta, 100n);
    await verify("995.000", "100", 1, "PARTIALLY_RECEIVED");
    // Reject malformed measurements, missing pieces and mismatched entered weight.
    const valid = measured("validation", "10", "5010", "5000", "10", "1");
    const invalid: Record<string, unknown>[] = [
      { ...valid, weighbridge: undefined },
      { ...valid, pieceCount: undefined },
      { ...valid, pieceCount: "1.5" },
      { ...valid, pieceCount: "0" },
      { ...valid, pieceCount: "-1" },
      { ...valid, quantity: "11" },
      { ...valid, weighbridge: { ...valid.weighbridge, grossKg: "4999" } },
      { ...valid, weighbridge: { ...valid.weighbridge, tareKg: "-1" } },
      { ...valid, weighbridge: { ...valid.weighbridge, invoiceWeightKg: "0" } },
      { ...valid, weighbridge: { ...valid.weighbridge, slipNumber: " " } },
      { ...valid, weighbridge: { ...valid.weighbridge, grossKg: "5010.0001" } },
    ];
    for (const [i, line] of invalid.entries()) assert.equal((await receive(`invalid-${i}`, line)).status, 400, `Invalid measurement ${i} must be rejected`);
    assert.equal((await receive("anonymous", valid, null)).status, 401);
    assert.equal((await receive("viewer", valid, viewerToken)).status, 403);
    assert.equal((await receive("first", firstInput)).status, 409);
    assert.equal((await receive("excess", measured("excess", "1006", "6006", "5000", "1006", "101"))).status, 409);
    await verify("995.000", "100", 1, "PARTIALLY_RECEIVED");
    // A difference of 5.001 / 1000 is 0.5001%, just above tolerance.
    const second = await receive("second", measured("slip-b", "994.999", "5994.999", "5000.000", "1000.000", "100"));
    assert.equal(second.status, 201, "A flagged receipt remains recorded at measured net weight");
    assert.equal(second.body.receipt.lines[0].weighbridge.varianceFlag, true);
    assert.equal(second.body.receipt.lines[0].weighbridge.netKg, "994.999");
    await verify("1989.999", "200", 2, "PARTIALLY_RECEIVED");
    // Supply a third measured delivery to complete the order exactly.
    const final = await receive("final", measured("slip-c", "10.001", "5010.001", "5000.000", "10.001", "1"));
    assert.equal(final.status, 201);
    assert.equal(final.body.receipt.lines[0].weighbridge.varianceFlag, false);
    await verify("2000.000", "201", 3, "RECEIVED");
    assert.equal((await receive("after-completion", valid)).status, 409);
    await verify("2000.000", "201", 3, "RECEIVED");
    console.log("Steel receipts reconciled: 2000.000 KG and 201 PCS; exact tolerance boundary verified");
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
