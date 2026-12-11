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

test("count approvals enforce exact variance limits and append audited adjustments only once", { timeout: 180_000 }, async () => {
  const run = randomUUID();
  const password = "Synthetic-Approval-Test-Only!";
  const userIds: string[] = [];
  let server: Server | undefined;
  try {
    const db = await prisma.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");
    const company = await prisma.company.create({ data: { name: `Synthetic count company ${run}` } });
    const foreign = await prisma.company.create({ data: { name: `Synthetic foreign count company ${run}` } });
    const a = await prisma.site.create({ data: { companyId: company.id, code: `A-${run}`, name: "Synthetic source yard" } });
    const b = await prisma.site.create({ data: { companyId: company.id, code: `B-${run}`, name: "Synthetic destination" } });
    const f = await prisma.site.create({ data: { companyId: foreign.id, code: `F-${run}`, name: "Synthetic foreign site" } });
    const metadata = { code: `COUNT-${run}`, name: "Synthetic packaged material", category: "Synthetic test", baseUnit: "KG" };
    const product = await prisma.product.create({ data: { ...metadata, companyId: company.id } });
    const foreignProduct = await prisma.product.create({ data: { ...metadata, companyId: foreign.id } });
    const secondProduct = await prisma.product.create({ data: { ...metadata, code: `COUNT-SECOND-${run}`, baseUnit: "PCS", companyId: company.id } });
    const excludedProduct = await prisma.product.create({ data: { ...metadata, code: `COUNT-EXCLUDED-${run}`, companyId: company.id } });
    await prisma.productUnit.create({ data: { productId: product.id, unitCode: "BAG", numerator: 50n, denominator: 1n } });
    const passwordHash = await hashPassword(password);
    async function staff(label: string, companyId: string, siteId: string, role: "YARD_SUPERVISOR" | "VIEWER" | "SHOWROOM_MANAGER" | "SHOWROOM_STAFF" | "ADMINISTRATOR") {
      const user = await prisma.teamUser.create({ data: { companyId, name: `Synthetic ${label}`, email: `approval-${label}-${run}@stockroom.example`, passwordHash, role } });
      userIds.push(user.id);
      await prisma.userSite.create({ data: { userId: user.id, siteId } });
      return user;
    }
    const sender = await staff("yard", company.id, a.id, "YARD_SUPERVISOR");
    const counter = await staff("counter", company.id, a.id, "SHOWROOM_STAFF");
    const manager = await staff("manager", company.id, a.id, "SHOWROOM_MANAGER");
    const admin = await staff("admin", company.id, a.id, "ADMINISTRATOR");
    const unassigned = await staff("unassigned", company.id, b.id, "ADMINISTRATOR");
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
    const yt = await login(sender), ct = await login(counter), mt = await login(manager);
    const at = await login(admin), ut = await login(unassigned), vt = await login(viewer), ft = await login(outsider);
    async function move(productId: string, quantity: string, unitCode = "KG", token = yt, siteId = a.code) {
      const result = await request("/v1/movements", token, { productId, siteId, quantity, reasonCode: quantity.startsWith("-") ? "STOCK_ISSUED" : "STOCK_RECEIVED", unitCode });
      assert.equal(result.status, 201, "Stock movement prerequisite must succeed");
    }
    await move(product.id, "100");
    await move(secondProduct.id, "3", "PCS");
    await move(excludedProduct.id, "12");
    await move(foreignProduct.id, "999", "KG", ft, f.code);
    const zeroProduct = await prisma.product.create({ data: { ...metadata, code: `ZERO-${run}`, companyId: company.id } });
    const aboveProduct = await prisma.product.create({ data: { ...metadata, code: `ABOVE-${run}`, companyId: company.id } });
    await move(aboveProduct.id, "100");
    const mixedProduct = await prisma.product.create({ data: { ...metadata, code: `MIXED-${run}`, companyId: company.id } });
    await move(mixedProduct.id, "100");
    const staleProduct = await prisma.product.create({ data: { ...metadata, code: `STALE-${run}`, companyId: company.id } });
    await move(staleProduct.id, "100");
    const noChangeProduct = await prisma.product.create({ data: { ...metadata, code: `MATCH-${run}`, companyId: company.id } });
    await move(noChangeProduct.id, "10");
    type CountLine = { id: string; productId: string; countedBaseQuantity: string | null };
    type Count = { id: string; status: string; lines: CountLine[] };
    async function openCount(productIds: string[]): Promise<Count> {
      const result = await request("/v1/counts", ct, { siteId: a.code, scopeType: "ITEM_GROUP", scopeLabel: "Synthetic approval group", productIds });
      assert.equal(result.status, 201);
      return result.body.count;
    }
    async function submit(count: Count, quantities: Record<string, { quantity: string; unitCode: string }>) {
      const result = await request(`/v1/counts/${count.id}/submit`, ct, { lines: count.lines.map(line => ({ countLineId: line.id, ...quantities[line.productId] })) });
      assert.equal(result.status, 200);
      assert.equal(result.body.count.status, "SUBMITTED");
      return result.body.count as Count;
    }
    function lineId(count: Count, productId: string) { return count.lines.find(l => l.productId === productId)!.id; }
    const approve = (count: Count, lines: unknown[], token: string | null = mt) => request(`/v1/counts/${count.id}/approve`, token, { lines });
    const get = (count: Count, token = ct) => request(`/v1/counts/${count.id}`, token);
    const review = (count: Count, token: string | null = mt) => request(`/v1/counts/${count.id}/review`, token);
    const reason = (count: Count, productId: string, reasonCode = "MISCOUNT", note?: string) => ({ countLineId: lineId(count, productId), reasonCode, ...(note !== undefined ? { note } : {}) });
    async function balance(productId: string, expected: string) {
      const result = await request(`/v1/stock?${new URLSearchParams({ productId })}`, vt);
      assert.equal(result.status, 200);
      assert.equal(result.body.sites.find((site: { siteCode: string }) => site.siteCode === a.code)?.baseQuantity, expected);
    }
    const ledgerCount = () => prisma.stockMovement.count({ where: { companyId: company.id } });
    function blind(value: unknown) {
      if (!value || typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        assert.ok(!/expected|variance|systemQuantity|onHand|stockBalance|ledgerBalance|openingBalance/i.test(key), `Blind response leaked ${key}`);
        blind(child);
      }
    }
    const openingRows = await ledgerCount();
    const exact = await openCount([product.id]);
    await submit(exact, { [product.id]: { quantity: "1.99", unitCode: "BAG" } });
    await balance(product.id, "100.000");
    // Red phase: the established count workflow succeeds, but approval does not exist yet.
    const first = await approve(exact, [reason(exact, product.id)]);
    assert.equal(first.status, 200, "Assigned manager must be able to approve an exact 0.5 percent variance");
    assert.equal(first.body.count.status, "APPROVED");
    await balance(product.id, "99.500");
    assert.equal(await ledgerCount(), openingRows + 1);
    const adjustment = await prisma.stockMovement.findFirstOrThrow({ where: { companyId: company.id, itemId: product.code, siteId: a.code, quantity: "-0.500" } });
    assert.equal(adjustment.actorId, manager.id);
    assert.equal((await approve(exact, [reason(exact, product.id)])).status, 409);
    const approvedBlind = await get(exact);
    assert.equal(approvedBlind.body.count.status, "APPROVED");
    blind(approvedBlind.body.count);
    const reviewed = await review(exact);
    assert.equal(reviewed.status, 200);
    const reviewedLine = reviewed.body.count.lines.find((line: CountLine) => line.productId === product.id);
    assert.equal(reviewedLine.expectedBaseQuantity, "100.000");
    assert.equal(reviewedLine.countedBaseQuantity, "99.500");
    assert.equal(reviewedLine.varianceBaseQuantity, "-0.500");
    assert.equal(reviewedLine.requiresAdministrator, false);
    assert.equal(reviewedLine.adjustmentMovementId, adjustment.id);
    assert.equal(reviewedLine.reasonCode, "MISCOUNT");
    assert.equal(reviewed.body.count.approval.approvedById, manager.id);
    assert.equal((await review(exact, ct)).status, 403);
    assert.equal((await review(exact, vt)).status, 403);
    assert.equal((await review(exact, ft)).status, 404);
    assert.equal((await review(exact, ut)).status, 403);
    assert.equal((await review(exact, null)).status, 401);

    // Isolate the just-over-threshold case so a larger variance cannot mask a boundary bug.
    const above = await openCount([aboveProduct.id]);
    await submit(above, { [aboveProduct.id]: { quantity: "99.499", unitCode: "KG" } });
    const aboveRows = await ledgerCount();
    for (const token of [mt, yt]) assert.equal((await approve(above, [reason(above, aboveProduct.id)], token)).status, 403);
    assert.equal(await ledgerCount(), aboveRows);
    await balance(aboveProduct.id, "100.000");

    const mixed = await openCount([mixedProduct.id, aboveProduct.id, secondProduct.id]);
    await submit(mixed, { [mixedProduct.id]: { quantity: "100.500", unitCode: "KG" }, [aboveProduct.id]: { quantity: "99.499", unitCode: "KG" }, [secondProduct.id]: { quantity: "0", unitCode: "PCS" } });
    const valid = [reason(mixed, mixedProduct.id, "FOUND"), reason(mixed, aboveProduct.id, "OTHER", "Synthetic reconciliation note"), reason(mixed, secondProduct.id, "BREAKAGE")];
    const beforeMixed = await ledgerCount();
    assert.equal((await approve(mixed, valid, null)).status, 401);
    assert.equal((await approve(mixed, valid, ft)).status, 404);
    for (const token of [ct, vt, ut, mt, yt]) assert.equal((await approve(mixed, valid, token)).status, 403);
    assert.equal((await approve(mixed, valid.slice(0, 2), at)).status, 400);
    assert.equal((await approve(mixed, [valid[0], valid[0], valid[2]], at)).status, 400);
    assert.equal((await approve(mixed, [valid[0], { ...valid[1], note: " " }, valid[2]], at)).status, 400);
    assert.equal((await approve(mixed, [valid[0], { ...valid[1], reasonCode: "INVALID" }, valid[2]], at)).status, 400);
    assert.equal((await get(mixed)).body.count.status, "SUBMITTED");
    assert.equal(await ledgerCount(), beforeMixed);
    await balance(mixedProduct.id, "100.000"); await balance(aboveProduct.id, "100.000"); await balance(secondProduct.id, "3.000");
    const largeReview = await review(mixed, at);
    assert.equal(largeReview.status, 200);
    assert.equal(largeReview.body.count.lines.find((l: CountLine) => l.productId === aboveProduct.id).requiresAdministrator, true);
    const competing = await Promise.all([approve(mixed, valid, at), approve(mixed, valid, at)]);
    assert.deepEqual(competing.map(r => r.status).sort(), [200, 409]);
    assert.equal(competing.find(r => r.status === 200)!.body.count.status, "APPROVED");
    assert.equal(await ledgerCount(), beforeMixed + 3);
    await balance(mixedProduct.id, "100.500"); await balance(aboveProduct.id, "99.499"); await balance(secondProduct.id, "0.000");
    const mixedReview = await review(mixed, at);
    assert.equal(mixedReview.body.count.lines.find((l: CountLine) => l.productId === aboveProduct.id).note, "Synthetic reconciliation note");

    const zero = await openCount([zeroProduct.id]);
    await submit(zero, { [zeroProduct.id]: { quantity: "0.001", unitCode: "KG" } });
    const zeroReasons = [reason(zero, zeroProduct.id, "FOUND")];
    assert.equal((await approve(zero, zeroReasons, mt)).status, 403, "Positive count against zero expected requires administrator");
    assert.equal((await approve(zero, zeroReasons, at)).status, 200);
    await balance(zeroProduct.id, "0.001");
    const match = await openCount([noChangeProduct.id]);
    await submit(match, { [noChangeProduct.id]: { quantity: "10", unitCode: "KG" } });
    const beforeMatch = await ledgerCount();
    assert.equal((await approve(match, [], yt)).status, 200, "No-variance count requires no adjustment reasons or movement");
    assert.equal(await ledgerCount(), beforeMatch);
    const stale = await openCount([staleProduct.id]);
    await submit(stale, { [staleProduct.id]: { quantity: "99.500", unitCode: "KG" } });
    // Net-zero intervening activity must still invalidate the original snapshot.
    await move(staleProduct.id, "-1"); await move(staleProduct.id, "1");
    const beforeStale = await ledgerCount();
    assert.equal((await approve(stale, [reason(stale, staleProduct.id)], at)).status, 409);
    assert.equal((await get(stale)).body.count.status, "SUBMITTED");
    assert.equal(await ledgerCount(), beforeStale);
    await balance(staleProduct.id, "100.000");
    const pending = await openCount([excludedProduct.id]);
    assert.equal((await approve(pending, [], at)).status, 409);
    await balance(excludedProduct.id, "12.000");
    const foreignStock = await prisma.stockMovement.aggregate({ where: { companyId: foreign.id, itemId: foreignProduct.code, siteId: f.code }, _sum: { quantity: true } });
    assert.equal(foreignStock._sum.quantity?.toFixed(3), "999.000");
    console.log("Count approvals verified: exact 0.5% permitted, larger and zero-baseline differences escalated, duplicate and stale approvals refused");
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
