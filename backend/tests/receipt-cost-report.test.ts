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

test("receipt costs are immutable and dated damaged-stock reports never invent acquisition values", { timeout: 180_000 }, async () => {
  const run = randomUUID();
  const password = "Synthetic-Cost-Report-Test-Only!";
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
    const stockCount = await prisma.stockMovement.count({ where: { companyId: company.id } });
    const cost = (receiptLineId: string, totalCostInr: string, token: string | null = st, extra: Record<string, unknown> = {}) => request("/v1/receipt-costs", token, {
      receiptLineId, totalCostInr, invoiceReference: `INV-${run}`, ...extra,
    });
    const created = await cost(first, "2500.25", st, { companyId: foreign.id, recordedById: outsider.id });
    assert.equal(created.status, 201, "Authorized receipt cost endpoint must exist and succeed");
    const saved = created.body.receiptCost;
    assert.equal(saved.receiptLineId, first);
    assert.equal(saved.totalCostInr, "2500.25");
    assert.equal(saved.companyId, company.id);
    assert.equal(saved.recordedById, sender.id);
    assert.equal(saved.invoiceReference, `INV-${run}`);
    const lookup = (lineId: string, token: string | null = st) => request(`/v1/receipt-costs/${lineId}`, token);
    const stored = await lookup(first, vt);
    assert.equal(stored.status, 200);
    assert.equal(stored.body.receiptCost.totalCostInr, "2500.25");
    const unknown = await lookup(second);
    assert.equal(unknown.status, 200);
    assert.equal(unknown.body.receiptCost, null, "Uncosted receipts must not be treated as zero");
    assert.equal((await lookup(first, ft)).status, 404);
    assert.equal((await lookup(foreignLine)).status, 404);
    assert.equal((await lookup(first, null)).status, 401);
    assert.equal((await cost(first, "9999.00")).status, 409);
    assert.equal((await cost(foreignLine, "1.00")).status, 404);
    assert.equal((await cost(randomUUID(), "1.00")).status, 404);
    assert.equal((await cost(otherLine, "1.00")).status, 403);
    for (const token of [vt, yardToken, rt]) assert.equal((await cost(second, "1.00", token)).status, 403);
    assert.equal((await cost(second, "1.00", null)).status, 401);
    for (const value of ["-1", "0.001", "NaN", "Infinity", "1e3", "99999999999999999.00", ""]) {
      assert.equal((await cost(second, value)).status, 400);
    }
    assert.equal((await cost(second, "0.00", st, { invoiceReference: " " })).status, 400);
    // A documented zero cost is distinct from missing cost. Competing cost submissions must not overwrite.
    const race = await Promise.all([cost(second, "0.00"), cost(second, "0.00")]);
    assert.deepEqual(race.map(x => x.status).sort(), [201, 409]);
    const zero = await lookup(second);
    assert.equal(zero.status, 200);
    assert.equal(zero.body.receiptCost.totalCostInr, "0.00");
    assert.equal((await lookup(otherLine, ot)).body.receiptCost, null);
    assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id } }), stockCount);
    await assert.rejects(prisma.$executeRaw`UPDATE receipt_costs SET total_cost_inr = 1 WHERE id = ${saved.id}::uuid`);
    await assert.rejects(prisma.$executeRaw`DELETE FROM receipt_costs WHERE id = ${saved.id}::uuid`);
    // Capture an inclusive cutoff strictly before the first regrade (avoid same-millisecond ambiguity).
    const cutoff = (await prisma.$queryRaw<Array<{ at: Date }>>`SELECT clock_timestamp()::timestamptz(3) AS at`)[0]!.at.toISOString();
    await new Promise(resolve => setTimeout(resolve, 20));
    async function grade(token: string, productId: string, siteId: string, quantity: string, toGrade: "SECONDS" | "SCRAP") {
      const r = await request("/v1/regrades", token, { productId, siteId, quantity, unitCode: "KG", toGrade, reference: randomUUID(), reason: "Synthetic damaged stock" });
      assert.equal(r.status, 201, "Regrading prerequisite must succeed");
      return r.body.regrade;
    }
    const regrade = await grade(st, product.id, a.code, "12.500", "SECONDS");
    await new Promise(resolve => setTimeout(resolve, 20));
    await grade(st, product.id, a.code, "7.500", "SCRAP");
    await grade(ot, product.id, c.code, "2", "SECONDS");
    await grade(ft, foreignProduct.id, f.code, "9", "SECONDS");
    const report = (params: Record<string, string>, token: string | null = vt) => request(`/v1/damaged-stock?${new URLSearchParams(params)}`, token);
    const before = await report({ siteId: a.code, asOf: cutoff });
    assert.equal(before.status, 200);
    assert.deepEqual(before.body.rows, []);
    const historical = await report({ siteId: a.code, asOf: regrade.createdAt });
    assert.equal(historical.status, 200);
    assert.equal(historical.body.rows.length, 1);
    assert.equal(historical.body.rows[0].toGrade, "SECONDS");
    assert.equal(historical.body.rows[0].baseQuantity, "12.500");
    const asOf = (await prisma.$queryRaw<Array<{ at: Date }>>`SELECT clock_timestamp()::timestamptz(3) AS at`)[0]!.at.toISOString();
    const current = await report({ siteId: a.code, category: metadata.category, asOf });
    assert.equal(current.status, 200);
    assert.equal(current.body.asOf, asOf);
    assert.equal(current.body.rows.length, 2);
    const secs = current.body.rows.find((row: {toGrade: string}) => row.toGrade === "SECONDS");
    const scrap = current.body.rows.find((row: {toGrade: string}) => row.toGrade === "SCRAP");
    assert.ok(secs && scrap);
    for (const row of [secs, scrap]) {
      assert.equal(row.productId, product.id);
      assert.equal(row.siteId, a.code);
      assert.equal(row.category, metadata.category);
      assert.equal(row.baseUnit, "KG");
      assert.equal(row.acquisitionCostInr, null, "Receipt cost alone is not a material allocation");
    }
    assert.equal(secs.baseQuantity, "12.500");
    assert.equal(secs.carryingValueInr, null);
    assert.equal(secs.valuationStatus, "UNALLOCATED");
    assert.equal(scrap.baseQuantity, "7.500");
    assert.equal(scrap.carryingValueInr, "0.00");
    assert.equal(scrap.valuationStatus, "SCRAP_ZERO");
    const all = await report({ asOf });
    assert.equal(all.status, 200);
    assert.equal(all.body.rows.length, 3);
    assert.ok(all.body.rows.every((row: {productId: string}) => row.productId === product.id));
    assert.equal((await report({ category: "No matching category", asOf })).body.rows.length, 0);
    assert.equal((await report({ siteId: f.code, asOf })).status, 404);
    assert.equal((await report({ siteId: a.code, asOf: "invalid" })).status, 400);
    assert.equal((await report({ siteId: a.code, asOf }, null)).status, 401);
    const balance = await request(`/v1/stock-grades?${new URLSearchParams({ productId: product.id, siteId: a.code })}`, vt);
    assert.equal(balance.status, 200);
    assert.equal(balance.body.goodBaseQuantity, "130.000");
    assert.equal(balance.body.secondsBaseQuantity, "12.500");
    assert.equal(balance.body.scrapBaseQuantity, "7.500");
    assert.equal(balance.body.totalPhysicalBaseQuantity, "150.000");
    assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id } }), stockCount + 3);
    console.log("Receipt costs and dated damaged stock verified: 150.000 KG reconciled; unknown and zero distinct; seconds unallocated; scrap carrying value zero; no extra stock movements");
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
