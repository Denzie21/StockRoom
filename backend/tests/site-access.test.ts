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

const password = "StockRoom-Synthetic-Site-Test-Only!";

test("site assignment limits writes while company stock remains visible and viewers are read-only", { timeout: 120_000 }, async () => {
  const run = randomUUID();
  const siteA = `SITE-A-${run}`;
  const siteB = `SITE-B-${run}`;
  const itemId = `SITE-TEST-${run}`;
  const userIds: string[] = [];
  let server: Server | undefined;
  try {
    const db = await prisma.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");
    const passwordHash = await hashPassword(password);
    const company = await prisma.company.create({ data: { name: `Synthetic site test ${run}` } });
    const a = await prisma.site.create({ data: { companyId: company.id, code: siteA, name: "Synthetic yard A" } });
    const b = await prisma.site.create({ data: { companyId: company.id, code: siteB, name: "Synthetic yard B" } });
    const foreign = await prisma.company.create({ data: { name: `Synthetic foreign company ${run}` } });
    const foreignCode = `FOREIGN-${run}`;
    const foreignSite = await prisma.site.create({ data: { companyId: foreign.id, code: foreignCode, name: "Foreign site" } });
    const supervisor = await prisma.teamUser.create({ data: { companyId: company.id, name: "Synthetic Supervisor", email: `supervisor-${run}@stockroom.example`, passwordHash, role: "YARD_SUPERVISOR" } });
    userIds.push(supervisor.id);
    const viewer = await prisma.teamUser.create({ data: { companyId: company.id, name: "Synthetic Viewer", email: `viewer-${run}@stockroom.example`, passwordHash, role: "VIEWER" } });
    userIds.push(viewer.id);
    await prisma.userSite.createMany({ data: [{ userId: supervisor.id, siteId: a.id }, { userId: viewer.id, siteId: a.id }] });
    await prisma.stockMovement.createMany({ data: [
      { companyId: company.id, itemId, siteId: siteA, quantity: 100, actorId: supervisor.id },
      { companyId: company.id, itemId, siteId: siteB, quantity: 250, actorId: supervisor.id },
    ] });
    await connectRedis();
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    async function login(email: string, userId: string) {
      const res = await fetch(`${base}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(15000) });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.user.id, userId);
      assert.match(body.token, /^[a-f0-9]{64}$/);
      return body.token as string;
    }
    async function stock(token: string, siteId: string) {
      const res = await fetch(`${base}/stock-on-hand?${new URLSearchParams({ itemId, siteId })}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
      assert.equal(res.status, 200);
      return (await res.json()).quantity;
    }
    async function move(token: string, siteId: string) {
      const res = await fetch(`${base}/movements`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ itemId, siteId, quantity: -3, reasonCode: "STOCK_ISSUED", role: "ADMINISTRATOR", companyId: company.id }), signal: AbortSignal.timeout(15000) });
      await res.text();
      return res.status;
    }
    const token = await login(supervisor.email, supervisor.id);
    const viewToken = await login(viewer.email, viewer.id);
    const workspaceUrl = `${base}/auth/workspace`;
    assert.equal((await fetch(workspaceUrl)).status, 401);
    async function workspace(accessToken: string) {
      const response = await fetch(`${workspaceUrl}?companyId=${foreign.id}`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      assert.equal(response.status, 200);
      return response.json();
    }
    const summary = await workspace(token);
    assert.equal(summary.company, company.name);
    assert.equal(summary.products, 0);
    assert.deepEqual(summary.sites.map((site: { code: string }) => site.code), [siteA, siteB]);
    assert.equal(summary.sites[0].canRecord, true);
    assert.equal(summary.sites[1].canRecord, false);
    assert.equal(summary.sites[1].movements, 1);
    assert.equal((await workspace(viewToken)).sites[0].canRecord, false);
    assert.equal(await stock(token, siteA), 100);
    assert.equal(await stock(token, siteB), 250);
    assert.equal(await stock(viewToken, siteB), 250);
    assert.equal(await move(token, siteA), 201, "Assigned supervisor must be able to issue stock");
    assert.equal(await stock(token, siteA), 97);
    assert.equal((await workspace(token)).sites[0].movements, 2);
    assert.equal(await move(token, siteB), 403, "Unassigned site write must be refused");
    assert.equal(await stock(token, siteB), 250, "Refused write must not change stock");
    assert.equal(await move(viewToken, siteA), 403, "Viewer must not write even at assigned site");
    assert.equal(await stock(token, siteA), 97);
    // A foreign membership must never authorize a foreign company site.
    await prisma.userSite.create({ data: { userId: supervisor.id, siteId: foreignSite.id } });
    assert.equal(await move(token, foreignCode), 404);
    assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id, itemId, siteId: foreignCode } }), 0);
    // A newly assigned site is writable, then denied after revocation.
    await prisma.userSite.create({ data: { userId: supervisor.id, siteId: b.id } });
    assert.equal(await move(token, siteB), 201);
    assert.equal(await stock(token, siteB), 247);
    await prisma.userSite.delete({ where: { userId_siteId: { userId: supervisor.id, siteId: b.id } } });
    assert.equal(await move(token, siteB), 403);
    assert.equal(await stock(token, siteB), 247);
    // Deactivated accounts / users without any active own-company site cannot log in.
    const orphan = await prisma.teamUser.create({ data: {
      companyId: company.id, name: "Unassigned synthetic user", email: `orphan-${run}@stockroom.example`, passwordHash, role: "YARD_SUPERVISOR",
    } });
    userIds.push(orphan.id);
    await prisma.userSite.create({ data: { userId: orphan.id, siteId: foreignSite.id } });
    const denied = await fetch(`${base}/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: orphan.email, password }), signal: AbortSignal.timeout(15000),
    });
    assert.equal(denied.status, 401);
    await denied.text();
    await prisma.site.update({ where: { id: a.id }, data: { isActive: false } });
    assert.equal(await move(token, siteA), 401, "Existing session loses access with its last active company site");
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
