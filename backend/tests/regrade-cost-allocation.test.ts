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

test("explicit receipt cost allocations preserve historical valuation and prevent double allocation", { timeout: 180_000 }, async () => {
  const run = randomUUID();
  const password = "Synthetic-Allocation-Test-Only!";
  const userIds: string[] = [];
  let server: Server | undefined;
  try {
    const db = await prisma.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");
    const company = await prisma.company.create({ data: { name: `Synthetic grading company ${run}` } });
    const foreign = await prisma.company.create({ data: { name: `Synthetic foreign grading company ${run}` } });
    const a = await prisma.site.create({ data: { companyId: company.id, code: `A-${run}`, name: "Synthetic source yard" } });
    const b = await prisma.site.create({ data: { companyId: company.id, code: `B-${run}`, name: "Synthetic destination" } });
    const c = await prisma.site.create({ data: { companyId: company.id, code: `C-${run}`, name: "Synthetic other site" } });
    const f = await prisma.site.create({ data: { companyId: foreign.id, code: `F-${run}`, name: "Synthetic foreign site" } });
    const metadata = { code: `GRADE-${run}`, name: "Synthetic packaged material", category: `Synthetic category ${run}`, baseUnit: "KG" };
    const product = await prisma.product.create({ data: { ...metadata, companyId: company.id } });
    const foreignProduct = await prisma.product.create({ data: { ...metadata, companyId: foreign.id } });
    await prisma.productUnit.create({ data: { productId: product.id, unitCode: "BAG", numerator: 50n, denominator: 1n } });
    const passwordHash = await hashPassword(password);
    async function staff(label: string, companyId: string, siteId: string, role: "YARD_SUPERVISOR" | "VIEWER" | "ADMINISTRATOR" | "SHOWROOM_STAFF") {
      const user = await prisma.teamUser.create({ data: { companyId, name: `Synthetic ${label}`, email: `cost-${label}-${run}@stockroom.example`, passwordHash, role } });
      userIds.push(user.id);
      await prisma.userSite.create({ data: { userId: user.id, siteId } });
      return user;
    }
    const sender = await staff("sender", company.id, a.id, "ADMINISTRATOR");
    const yard = await staff("yard", company.id, a.id, "YARD_SUPERVISOR");
    const receiver = await staff("receiver", company.id, b.id, "YARD_SUPERVISOR");
    const other = await staff("other", company.id, c.id, "ADMINISTRATOR");
    const viewer = await staff("viewer", company.id, a.id, "VIEWER");
    const outsider = await staff("foreign", foreign.id, f.id, "ADMINISTRATOR");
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
    const yardToken = await login(yard);
    // Costs are recorded separately from receiving; older receipts remain valid and uncosted.
    async function receive(token: string, productId: string, siteId: string, quantity: string) {
      const po = await request("/v1/purchase-orders", token, {
        supplierName: `Synthetic supplier ${run}`, siteId,
        lines: [{ productId, quantity, unitCode: "KG" }],
      });
      assert.equal(po.status, 201, "Purchase order prerequisite must succeed");
      const order = po.body.purchaseOrder;
      const receipt = await request("/v1/receipts", token, {
        purchaseOrderId: order.id, deliveryReference: randomUUID(),
        lines: [{ purchaseOrderLineId: order.lines[0].id, quantity, unitCode: "KG" }],
      });
      assert.equal(receipt.status, 201, "Receipt prerequisite must succeed");
      const line = await prisma.receiptLine.findFirstOrThrow({ where: { receiptId: receipt.body.receipt.id } });
      return line.id;
    }
    const first = await receive(st, product.id, a.code, "100");
    const second = await receive(st, product.id, a.code, "50");
    const otherLine = await receive(ot, product.id, c.code, "10");
    const foreignLine = await receive(ft, foreignProduct.id, f.code, "999");
    const cost = (receiptLineId: string, totalCostInr: string, token: string | null = st, extra: Record<string, unknown> = {}) => request("/v1/receipt-costs", token, {
      receiptLineId, totalCostInr, invoiceReference: `INV-${run}`, ...extra,
    });
    assert.equal((await cost(first, "2500.00")).status, 201);
    assert.equal((await cost(second, "1000.00")).status, 201);
    assert.equal((await cost(foreignLine, "999.00", ft)).status, 201);
    // The other site's receipt deliberately remains uncosted.
    async function grade(token: string, productId: string, siteId: string, quantity: string, toGrade: "SECONDS" | "SCRAP") {
      const r = await request("/v1/regrades", token, { productId, siteId, quantity, unitCode: "KG", toGrade, reference: randomUUID(), reason: "Synthetic damaged stock" });
      assert.equal(r.status, 201, "Regrading prerequisite must succeed");
      return r.body.regrade;
    }
    const secs = await grade(st, product.id, a.code, "12.500", "SECONDS");
    const scrap = await grade(st, product.id, a.code, "7.500", "SCRAP");
    const otherGrade = await grade(ot, product.id, c.code, "2", "SECONDS");
    const foreignGrade = await grade(ft, foreignProduct.id, f.code, "9", "SECONDS");
    const cutoff = async () => (await prisma.$queryRaw<Array<{ at: Date }>>`SELECT clock_timestamp()::timestamptz(3) AS at`)[0]!.at.toISOString();
    const report = (asOf: string, token: string = vt, siteId: string = a.code) => request(`/v1/damaged-stock?${new URLSearchParams({ siteId, category: metadata.category, asOf })}`, token);
    const prior = await cutoff();
    const before = await report(prior);
    assert.equal(before.status, 200);
    assert.equal(before.body.rows.find((r: {toGrade: string}) => r.toGrade === "SECONDS").carryingValueInr, null);
    const movementCount = await prisma.stockMovement.count({ where: { companyId: company.id } });
    await new Promise(resolve => setTimeout(resolve, 20));
    const allocate = (regradeId: string, lines: Array<{receiptLineId: string; quantity: string}>, token: string | null = st, extra: Record<string, unknown> = {}) => request("/v1/regrade-cost-allocations", token, {
      regradeId, lines, evidenceReference: `TRACE-${run}`, reason: "Synthetic receipt identification verified by administrator", ...extra,
    });
    const split = [{receiptLineId: first, quantity: "10.000"}, {receiptLineId: second, quantity: "2.500"}];
    const created = await allocate(secs.id, split, st, { companyId: foreign.id, recordedById: outsider.id, acquisitionCostInr: "0.00" });
    assert.equal(created.status, 201, "Authorized cost allocation endpoint must exist and succeed");
    const saved = created.body.allocation;
    assert.equal(saved.regradeId, secs.id);
    assert.equal(saved.companyId, company.id);
    assert.equal(saved.recordedById, sender.id);
    assert.equal(saved.acquisitionCostInr, "300.00");
    assert.equal(saved.carryingValueInr, "150.00");
    assert.equal(saved.lines.length, 2);
    assert.equal(saved.lines.find((r: {receiptLineId: string}) => r.receiptLineId === first).acquisitionCostInr, "250.00");
    assert.equal(saved.lines.find((r: {receiptLineId: string}) => r.receiptLineId === second).acquisitionCostInr, "50.00");
    assert.equal((await allocate(secs.id, split)).status, 409);
    const detail = await request(`/v1/regrade-cost-allocations/${saved.id}`, vt);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.allocation.acquisitionCostInr, "300.00");
    assert.equal((await request(`/v1/regrade-cost-allocations/${saved.id}`, ft)).status, 404);
    assert.equal((await allocate(foreignGrade.id, [{receiptLineId: foreignLine, quantity: "9"}])).status, 404);
    assert.equal((await allocate(scrap.id, [{receiptLineId: foreignLine, quantity: "7.5"}])).status, 404);
    assert.equal((await allocate(scrap.id, [{receiptLineId: otherLine, quantity: "7.5"}])).status, 409);
    assert.equal((await allocate(otherGrade.id, [{receiptLineId: otherLine, quantity: "2"}], ot)).status, 409, "Unknown receipt cost cannot be allocated");
    assert.equal((await allocate(scrap.id, [{receiptLineId: first, quantity: "7.5"}], ot)).status, 403);
    for (const token of [vt, yardToken, rt]) assert.equal((await allocate(scrap.id, [{receiptLineId: first, quantity: "7.5"}], token)).status, 403);
    assert.equal((await allocate(scrap.id, [{receiptLineId: first, quantity: "7.5"}], null)).status, 401);
    for (const quantity of ["0", "-1", "7.5001", "NaN", "1e3"]) assert.equal((await allocate(scrap.id, [{receiptLineId: first, quantity}])).status, 400);
    assert.equal((await allocate(scrap.id, [{receiptLineId: first, quantity: "7"}])).status, 400);
    assert.equal((await allocate(scrap.id, [{receiptLineId: first, quantity: "3"}, {receiptLineId: first, quantity: "4.5"}])).status, 400);
    assert.equal((await allocate(scrap.id, [{receiptLineId: first, quantity: "7.5"}], st, { evidenceReference: " " })).status, 400);
    const race = await Promise.all([allocate(scrap.id, [{receiptLineId: first, quantity: "7.500"}]), allocate(scrap.id, [{receiptLineId: first, quantity: "7.500"}])]);
    assert.deepEqual(race.map(x => x.status).sort(), [201, 409]);
    const scrapCost = race.find(x => x.status === 201)!.body.allocation;
    assert.equal(scrapCost.acquisitionCostInr, "187.50");
    assert.equal(scrapCost.carryingValueInr, "0.00");
    assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id } }), movementCount);
    await assert.rejects(prisma.$executeRaw`UPDATE regrade_cost_allocations SET reason = 'Changed' WHERE id = ${saved.id}::uuid`);
    await assert.rejects(prisma.$executeRaw`DELETE FROM regrade_cost_allocations WHERE id = ${saved.id}::uuid`);
    await assert.rejects(prisma.$executeRaw`UPDATE regrade_cost_allocation_lines SET base_quantity = 1 WHERE allocation_id = ${saved.id}::uuid`);
    const historical = await report(prior);
    assert.equal(historical.status, 200);
    assert.equal(historical.body.rows.find((r: {toGrade: string}) => r.toGrade === "SECONDS").acquisitionCostInr, null);
    const current = await report(await cutoff());
    assert.equal(current.status, 200);
    const s = current.body.rows.find((r: {toGrade: string}) => r.toGrade === "SECONDS");
    const x = current.body.rows.find((r: {toGrade: string}) => r.toGrade === "SCRAP");
    assert.equal(s.baseQuantity, "12.500");
    assert.equal(s.acquisitionCostInr, "300.00");
    assert.equal(s.carryingValueInr, "150.00");
    assert.equal(s.valuationStatus, "ALLOCATED");
    assert.equal(x.baseQuantity, "7.500");
    assert.equal(x.acquisitionCostInr, "187.50");
    assert.equal(x.carryingValueInr, "0.00");
    const balance = await request(`/v1/stock-grades?${new URLSearchParams({ productId: product.id, siteId: a.code })}`, vt);
    assert.equal(balance.body.goodBaseQuantity, "130.000");
    assert.equal(balance.body.totalPhysicalBaseQuantity, "150.000");
    // Receipt #2 has only 47.500 KG left in the explicit damaged-stock allocation budget.
    const pending = await grade(st, product.id, a.code, "50", "SECONDS");
    assert.equal((await allocate(pending.id, [{receiptLineId: second, quantity: "50"}])).status, 409);
    const mixed = await report(await cutoff());
    const mixedSeconds = mixed.body.rows.find((r: {toGrade: string}) => r.toGrade === "SECONDS");
    assert.equal(mixedSeconds.baseQuantity, "62.500");
    assert.equal(mixedSeconds.acquisitionCostInr, null, "Incomplete groups must not present a partial cost as a complete value");
    assert.equal(mixedSeconds.carryingValueInr, null);
    assert.equal(mixedSeconds.valuationStatus, "PARTIALLY_ALLOCATED");
    const final = await request(`/v1/stock-grades?${new URLSearchParams({ productId: product.id, siteId: a.code })}`, vt);
    assert.equal(final.body.goodBaseQuantity, "80.000");
    assert.equal(final.body.secondsBaseQuantity, "62.500");
    assert.equal(final.body.scrapBaseQuantity, "7.500");
    assert.equal(final.body.totalPhysicalBaseQuantity, "150.000");
    assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id } }), movementCount + 1);
    console.log("Explicit allocations verified: INR 300.00 acquisition / 150.00 seconds carrying value; INR 187.50 scrap acquisition / zero carrying value; historical and partial valuations; 150.000 KG reconciled");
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
