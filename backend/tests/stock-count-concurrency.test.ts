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

test("concurrent counts and stock movements preserve the ledger without freezing inventory", { timeout: 180_000 }, async () => {
  const run = randomUUID();
  const password = "Synthetic-Concurrency-Test-Only!";
  const userIds: string[] = [];
  let server: Server | undefined;
  try {
    const db = await prisma.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");
    const company = await prisma.company.create({ data: { name: `Synthetic count company ${run}` } });
    const a = await prisma.site.create({ data: { companyId: company.id, code: `A-${run}`, name: "Synthetic source yard" } });
    const b = await prisma.site.create({ data: { companyId: company.id, code: `B-${run}`, name: "Synthetic destination" } });
    const metadata = { code: `COUNT-${run}`, name: "Synthetic packaged material", category: "Synthetic test", baseUnit: "KG" };
    const product = await prisma.product.create({ data: { ...metadata, companyId: company.id } });
    const passwordHash = await hashPassword(password);
    async function staff(label: string, companyId: string, siteId: string, role: "YARD_SUPERVISOR" | "VIEWER" | "SHOWROOM_MANAGER" | "SHOWROOM_STAFF" | "ADMINISTRATOR") {
      const user = await prisma.teamUser.create({ data: { companyId, name: `Synthetic ${label}`, email: `approval-${label}-${run}@stockroom.example`, passwordHash, role } });
      userIds.push(user.id);
      await prisma.userSite.create({ data: { userId: user.id, siteId } });
      return user;
    }
    const sender = await staff("yard", company.id, a.id, "YARD_SUPERVISOR");
    await prisma.userSite.create({ data: { userId: sender.id, siteId: b.id } });
    const counter = await staff("counter", company.id, a.id, "SHOWROOM_STAFF");
    const manager = await staff("manager", company.id, a.id, "SHOWROOM_MANAGER");
    const admin = await staff("admin", company.id, a.id, "ADMINISTRATOR");
    const viewer = await staff("viewer", company.id, a.id, "VIEWER");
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
    const vt = await login(viewer), at = await login(admin);
    async function move(productId: string, quantity: string, unitCode = "KG", token = yt, siteId = a.code) {
      const result = await request("/v1/movements", token, { productId, siteId, quantity, reasonCode: quantity.startsWith("-") ? "STOCK_ISSUED" : "STOCK_RECEIVED", unitCode });
      assert.equal(result.status, 201, "Stock movement prerequisite must succeed");
    }
    await move(product.id, "100");
    await move(product.id, "10", "KG", yt, b.code);
    type Count = { id: string; status: string; lines: Array<{ id: string; productId: string }> };
    async function openCount(): Promise<Count> {
      const r = await request("/v1/counts", ct, { siteId: a.code, scopeType: "ITEM_GROUP", scopeLabel: "Synthetic concurrent count", productIds: [product.id] });
      assert.equal(r.status, 201);
      assert.equal(r.body.count.status, "OPEN");
      return r.body.count;
    }
    async function submit(count: Count, quantity: string) {
      const r = await request(`/v1/counts/${count.id}/submit`, ct, { lines: [{ countLineId: count.lines[0].id, quantity, unitCode: "KG" }] });
      assert.equal(r.status, 200);
      assert.equal(r.body.count.status, "SUBMITTED");
    }
    const approve = (count: Count, token = mt) => request(`/v1/counts/${count.id}/approve`, token, { lines: [{ countLineId: count.lines[0].id, reasonCode: "MISCOUNT" }] });
    async function status(count: Count, expected: string) {
      const r = await request(`/v1/counts/${count.id}`, ct);
      assert.equal(r.status, 200);
      assert.equal(r.body.count.status, expected);
    }
    async function balances(expectedA: string, expectedB: string) {
      const r = await request(`/v1/stock?${new URLSearchParams({ productId: product.id })}`, vt);
      assert.equal(r.status, 200);
      assert.equal(r.body.sites.find((site: { siteCode: string }) => site.siteCode === a.code)?.baseQuantity, expectedA);
      assert.equal(r.body.sites.find((site: { siteCode: string }) => site.siteCode === b.code)?.baseQuantity, expectedB);
    }
    const rows = () => prisma.stockMovement.count({ where: { companyId: company.id, itemId: product.code } });
    assert.equal(await rows(), 2);

    // Two distinct counts capture the same stock snapshot. A different site's stock addition is allowed
    // while they are open and must not invalidate the source site's count.
    const first = await openCount();
    const second = await openCount();
    assert.notEqual(first.id, second.id);
    await move(product.id, "3", "KG", yt, b.code);
    await submit(first, "99.500");
    await submit(second, "99.500");
    await balances("100.000", "13.000");
    assert.equal(await rows(), 3);
    const competing = await Promise.all([approve(first), approve(second)]);
    assert.deepEqual(competing.map(r => r.status).sort((x, y) => x - y), [200, 409], "Overlapping counts must not apply the discrepancy twice");
    const winner = competing[0].status === 200 ? first : second;
    const loser = competing[0].status === 200 ? second : first;
    await status(winner, "APPROVED");
    await status(loser, "SUBMITTED");
    assert.equal(await rows(), 4);
    await balances("99.500", "13.000");
    const adjustment = await prisma.stockMovement.findFirstOrThrow({ where: { companyId: company.id, itemId: product.code, siteId: a.code, quantity: "-0.500" } });
    assert.equal(adjustment.actorId, manager.id);
    assert.equal(await prisma.stockCountApproval.count({ where: { countId: { in: [first.id, second.id] } } }), 1);
    assert.equal(await prisma.stockCountAdjustment.count({ where: { movementId: adjustment.id } }), 1);

    // Race an approval against an ordinary issue. Both possible serial orders are valid:
    // approval then issue -> 97.100; issue then stale approval refusal -> 97.500.
    const race = await openCount();
    await submit(race, "99.100");
    const [decision, issue] = await Promise.all([
      approve(race),
      request("/v1/movements", yt, { productId: product.id, siteId: a.code, quantity: "-2", reasonCode: "STOCK_ISSUED", unitCode: "KG" }),
    ]);
    assert.equal(issue.status, 201, "Ordinary issue must not be blocked by an active count");
    assert.ok([200, 409].includes(decision.status), `Unexpected approval status ${decision.status}`);
    const approved = decision.status === 200;
    await status(race, approved ? "APPROVED" : "SUBMITTED");
    await balances(approved ? "97.100" : "97.500", "13.000");
    assert.equal(await rows(), approved ? 6 : 5);

    // An issue while a count is still OPEN must succeed. Its submission may still be captured,
    // but even a physically plausible result cannot be applied to the old snapshot.
    const stale = await openCount();
    await move(product.id, "-1");
    const physical = approved ? "96.100" : "96.500";
    await submit(stale, physical);
    const beforeStale = await rows();
    assert.equal((await approve(stale, at)).status, 409, "Intervening issue must invalidate the count snapshot");
    await status(stale, "SUBMITTED");
    assert.equal(await rows(), beforeStale);
    await balances(physical, "13.000");
    // A fresh count against the new balance can be approved with no adjustment.
    const fresh = await openCount();
    await submit(fresh, physical);
    const match = await request(`/v1/counts/${fresh.id}/approve`, mt, { lines: [] });
    assert.equal(match.status, 200);
    await status(fresh, "APPROVED");
    assert.equal(await rows(), beforeStale);
    await balances(physical, "13.000");
    console.log(`Concurrent count checks passed: one overlapping adjustment; ordinary issues accepted; stale snapshot refused; fresh count approved; source ${physical} KG, destination 13.000 KG`);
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
