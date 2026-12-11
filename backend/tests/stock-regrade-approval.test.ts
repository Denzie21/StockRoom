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

test("regrading requests enforce approval, exact quantity thresholds and atomic posting", { timeout: 180_000 }, async () => {
  const run = randomUUID();
  const password = "Synthetic-Grading-Test-Only!";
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
    const metadata = { code: `GRADE-${run}`, name: "Synthetic packaged material", category: "Synthetic test", baseUnit: "KG" };
    const product = await prisma.product.create({ data: { ...metadata, companyId: company.id } });
    const foreignProduct = await prisma.product.create({ data: { ...metadata, companyId: foreign.id } });
    await prisma.productUnit.create({ data: { productId: product.id, unitCode: "BAG", numerator: 50n, denominator: 1n } });
    const passwordHash = await hashPassword(password);
    async function staff(label: string, companyId: string, siteId: string, role: "YARD_SUPERVISOR" | "VIEWER" | "ADMINISTRATOR" | "SHOWROOM_STAFF" | "SHOWROOM_MANAGER") {
      const user = await prisma.teamUser.create({ data: { companyId, name: `Synthetic ${label}`, email: `grade-${label}-${run}@stockroom.example`, passwordHash, role } });
      userIds.push(user.id);
      await prisma.userSite.create({ data: { userId: user.id, siteId } });
      return user;
    }
    const sender = await staff("sender", company.id, a.id, "ADMINISTRATOR");
    const showroom = await staff("showroom", company.id, b.id, "SHOWROOM_STAFF");
    const yard = await staff("yard", company.id, a.id, "YARD_SUPERVISOR");
    const receiver = await staff("receiver", company.id, b.id, "YARD_SUPERVISOR");
    const other = await staff("other", company.id, c.id, "ADMINISTRATOR");
    const viewer = await staff("viewer", company.id, a.id, "VIEWER");
    const outsider = await staff("foreign", foreign.id, f.id, "ADMINISTRATOR");
    const manager = await staff("manager", company.id, a.id, "SHOWROOM_MANAGER");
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
    const showroomToken = await login(showroom), yardToken = await login(yard);
    const mt = await login(manager);
    async function seed(token: string, productId: string, siteId: string, quantity: string) {
      const result = await request("/v1/movements", token, { productId, siteId, quantity, reasonCode: quantity.startsWith("-") ? "STOCK_ISSUED" : "STOCK_RECEIVED", unitCode: "KG" });
      assert.equal(result.status, 201, "Opening stock prerequisite must succeed");
    }
    await seed(st, product.id, a.code, "300");
    await seed(rt, product.id, b.code, "10");
    await seed(ft, foreignProduct.id, f.code, "999");
    const boxProduct = await prisma.product.create({ data: { ...metadata, code: `BOX-${run}`, baseUnit: "BOX", companyId: company.id } });
    assert.equal((await request("/v1/movements", st, { productId: boxProduct.id, siteId: a.code, quantity: "50", reasonCode: "STOCK_RECEIVED", unitCode: "BOX" })).status, 201);
    const input = (quantity: string, toGrade: "SECONDS" | "SCRAP" = "SECONDS", reference = randomUUID()) => ({
      productId: product.id, siteId: a.code, quantity, unitCode: "KG", toGrade, reference,
      reason: "Synthetic damage inspection",
    });
    const submit = (data: Record<string, unknown>, token: string | null = yardToken) => request("/v1/regrade-requests", token, data);
    const approve = (id: string, token: string | null = st) => request(`/v1/regrade-requests/${id}/approve`, token, {});
    const get = (id: string, token: string | null = vt) => request(`/v1/regrade-requests/${id}`, token);
    async function verify(good: string, seconds: string, scrap: string, physical: string, movements: number) {
      const result = await request(`/v1/stock-grades?${new URLSearchParams({ productId: product.id, siteId: a.code })}`, vt);
      assert.equal(result.status, 200);
      assert.equal(result.body.goodBaseQuantity, good);
      assert.equal(result.body.secondsBaseQuantity, seconds);
      assert.equal(result.body.scrapBaseQuantity, scrap);
      assert.equal(result.body.totalPhysicalBaseQuantity, physical);
      assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id, itemId: product.code, siteId: a.code } }), movements);
    }
    const firstInput = input("100", "SECONDS");
    const first = await submit(firstInput);
    assert.equal(first.status, 201, "Authorized regrade request endpoint must exist and succeed");
    const id = first.body.request.id as string;
    assert.equal(first.body.request.status, "PENDING_APPROVAL");
    assert.equal(first.body.request.requestedById, yard.id);
    assert.equal(first.body.request.companyId, company.id);
    assert.equal(first.body.request.baseQuantity, "100.000");
    assert.deepEqual(first.body.request.approvalReasons, ["COST_UNVERIFIED"]);
    const above = await submit(input("100.001", "SCRAP"), mt);
    assert.equal(above.status, 201);
    const aboveId = above.body.request.id as string;
    assert.equal(above.body.request.requestedById, manager.id);
    assert.deepEqual([...above.body.request.approvalReasons].sort(), ["COST_UNVERIFIED", "WEIGHT_LIMIT"]);
    // Conversion must be evaluated in base units, not merely the entered quantity.
    const converted = await submit({ ...input("2.001"), unitCode: "BAG" });
    assert.equal(converted.status, 201);
    assert.equal(converted.body.request.baseQuantity, "100.050");
    assert.deepEqual([...converted.body.request.approvalReasons].sort(), ["COST_UNVERIFIED", "WEIGHT_LIMIT"]);
    const boxes = (quantity: string) => ({ ...input(quantity), productId: boxProduct.id, unitCode: "BOX" });
    const exactBoxes = await submit(boxes("20"));
    assert.equal(exactBoxes.status, 201);
    assert.deepEqual(exactBoxes.body.request.approvalReasons, ["COST_UNVERIFIED"]);
    const aboveBoxes = await submit(boxes("21"));
    assert.equal(aboveBoxes.status, 201);
    assert.deepEqual([...aboveBoxes.body.request.approvalReasons].sort(), ["BOX_LIMIT", "COST_UNVERIFIED"]);
    // Cost is server-owned. Caller-supplied figures must not waive approval.
    const forged = await submit({ ...input("1"), cost: "0", costAtReceipt: "0", approvalRequired: false });
    assert.ok(forged.status === 400 || forged.status === 201);
    if (forged.status === 201) {
      assert.equal(forged.body.request.status, "PENDING_APPROVAL");
      assert.ok(forged.body.request.approvalReasons.includes("COST_UNVERIFIED"));
    }
    await verify("300.000", "0.000", "0.000", "300.000", 1);
    assert.equal((await get(id)).status, 200);
    assert.equal((await get(id, ft)).status, 404);
    assert.equal((await get(id, null)).status, 401);
    assert.equal((await submit(input("1"), null)).status, 401);
    for (const token of [vt, ot, showroomToken, rt]) assert.equal((await submit(input("1"), token)).status, 403);
    assert.equal((await submit({ ...input("1"), productId: foreignProduct.id })).status, 404);
    for (const bad of [{ quantity: "0" }, { quantity: "-1" }, { reason: " " }, { reference: " " }, { toGrade: "GOOD" }]) {
      assert.equal((await submit({ ...input("1"), ...bad })).status, 400);
    }
    assert.equal((await submit(firstInput)).status, 409);
    assert.equal((await request("/v1/regrades", yardToken, input("1"))).status, 403);
    assert.equal((await request("/v1/regrades", mt, input("1"))).status, 403);
    for (const token of [yardToken, mt, vt, ot, showroomToken]) assert.equal((await approve(id, token)).status, 403);
    assert.equal((await approve(id, ft)).status, 404);
    assert.equal((await approve(id, null)).status, 401);
    await verify("300.000", "0.000", "0.000", "300.000", 1);
    // Exactly one approval may post the request, even under simultaneous retries.
    const race = await Promise.all([approve(id), approve(id)]);
    assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
    const approved = await get(id);
    assert.equal(approved.body.request.status, "APPROVED");
    assert.equal(approved.body.request.approvedById, sender.id);
    assert.equal(typeof approved.body.request.regradeId, "string");
    const posted = await request(`/v1/regrades/${approved.body.request.regradeId}`, vt);
    assert.equal(posted.status, 200);
    assert.equal(posted.body.regrade.baseQuantity, "100.000");
    assert.equal(posted.body.regrade.toGrade, "SECONDS");
    await verify("200.000", "100.000", "0.000", "300.000", 2);
    // Requests do not reserve good stock. Recheck at approval under the stock lock.
    assert.equal((await request("/v1/movements", st, { productId: product.id, siteId: a.code, quantity: "-100", reasonCode: "STOCK_ISSUED", unitCode: "KG" })).status, 201);
    assert.equal((await approve(aboveId)).status, 409);
    assert.equal((await get(aboveId)).body.request.status, "PENDING_APPROVAL");
    await verify("100.000", "100.000", "0.000", "200.000", 3);
    // Request and approval records must be append-only.
    await assert.rejects(prisma.$executeRaw`UPDATE stock_regrade_requests SET reason = 'tampered' WHERE id = ${id}::uuid`);
    await assert.rejects(prisma.$executeRaw`DELETE FROM stock_regrade_requests WHERE id = ${id}::uuid`);
    await assert.rejects(prisma.$executeRaw`UPDATE stock_regrade_approvals SET approved_by_id = ${yard.id}::uuid WHERE request_id = ${id}::uuid`);
    await assert.rejects(prisma.$executeRaw`DELETE FROM stock_regrade_approvals WHERE request_id = ${id}::uuid`);
    console.log("Regrade approval verified: exact KG/BOX boundaries; unknown cost fails closed; one approval posts; stale stock refused; 300.000 KG reconciled");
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
