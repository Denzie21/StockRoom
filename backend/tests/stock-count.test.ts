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

test("scoped blind counts capture physical quantities without changing inventory", { timeout: 180_000 }, async () => {
  const run = randomUUID();
  const password = "Synthetic-Count-Test-Only!";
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
    async function staff(label: string, companyId: string, siteId: string, role: "YARD_SUPERVISOR" | "VIEWER" | "SHOWROOM_MANAGER" | "SHOWROOM_STAFF") {
      const user = await prisma.teamUser.create({ data: { companyId, name: `Synthetic ${label}`, email: `count-${label}-${run}@stockroom.example`, passwordHash, role } });
      userIds.push(user.id);
      await prisma.userSite.create({ data: { userId: user.id, siteId } });
      return user;
    }
    const sender = await staff("sender", company.id, a.id, "YARD_SUPERVISOR");
    const receiver = await staff("receiver", company.id, b.id, "YARD_SUPERVISOR");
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
    const st = await login(sender), rt = await login(receiver), vt = await login(viewer), ft = await login(outsider);
    async function seed(token: string, productId: string, siteId: string, quantity: string) {
      const result = await request("/v1/movements", token, { productId, siteId, quantity, reasonCode: quantity.startsWith("-") ? "STOCK_ISSUED" : "STOCK_RECEIVED", unitCode: "KG" });
      assert.equal(result.status, 201, "Opening stock prerequisite must succeed");
    }
    await seed(st, product.id, a.code, "100");
    await seed(rt, product.id, b.code, "10");
    await seed(ft, foreignProduct.id, f.code, "999");
    await seed(st, excludedProduct.id, a.code, "12");
    const secondSeed = await request("/v1/movements", st, { productId: secondProduct.id, siteId: a.code, quantity: "3", reasonCode: "STOCK_RECEIVED", unitCode: "PCS" });
    assert.equal(secondSeed.status, 201);
    const input = { siteId: a.code, scopeType: "RACK", scopeLabel: "Synthetic rack A-01", productIds: [product.id, secondProduct.id] };
    const create = (token: string | null = st, data: Record<string, unknown> = input) => request("/v1/counts", token, data);
    const get = (id: string, token: string | null = st) => request(`/v1/counts/${id}`, token);
    const submit = (id: string, lines: unknown[], token: string | null = st) => request(`/v1/counts/${id}/submit`, token, { lines });
    // Count responses must not expose the expected stock snapshot or derived variance.
    function blind(value: unknown) {
      if (!value || typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        assert.ok(!/expected|variance|systemQuantity|onHand|stockBalance|ledgerBalance|openingBalance/i.test(key), `Blind response leaked ${key}`);
        blind(child);
      }
    }
    async function verifyUnchanged() {
      for (const [id, expected] of [[product.id, "100.000"], [secondProduct.id, "3.000"], [excludedProduct.id, "12.000"]] as const) {
        const stock = await request(`/v1/stock?${new URLSearchParams({ productId: id })}`, vt);
        assert.equal(stock.status, 200);
        assert.equal(stock.body.sites.find((site: { siteCode: string }) => site.siteCode === a.code)?.baseQuantity, expected);
      }
      assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id } }), 4, "Count creation and submission must not append stock movements");
    }
    // Red phase must fail here with 404 after the real opening stock and auth checks.
    const created = await create();
    assert.equal(created.status, 201, "Authorized scoped count must exist and succeed");
    const count = created.body.count;
    assert.match(count.id, /^[0-9a-f-]{36}$/i);
    assert.equal(count.status, "OPEN");
    assert.equal(count.companyId, company.id);
    assert.equal(count.createdById, sender.id);
    assert.equal(count.siteId, a.id);
    assert.equal(count.scopeType, "RACK");
    assert.equal(count.scopeLabel, input.scopeLabel);
    assert.deepEqual(count.lines.map((l: { productId: string }) => l.productId).sort(), [product.id, secondProduct.id].sort());
    blind(count);
    const saved = await get(count.id);
    assert.equal(saved.status, 200);
    blind(saved.body.count);
    await verifyUnchanged();
    assert.equal((await create(null)).status, 401);
    assert.equal((await create(vt)).status, 403);
    assert.equal((await create(rt)).status, 403);
    assert.equal((await create(st, { ...input, siteId: f.code })).status, 404);
    assert.equal((await create(st, { ...input, productIds: [foreignProduct.id] })).status, 404);
    assert.equal((await create(st, { ...input, productIds: [] })).status, 400);
    assert.equal((await create(st, { ...input, productIds: [product.id, product.id] })).status, 400);
    assert.equal((await create(st, { ...input, scopeLabel: " " })).status, 400);
    assert.equal((await create(st, { ...input, scopeType: "INVALID" })).status, 400);
    assert.equal((await get(count.id, ft)).status, 404);
    assert.equal((await get(count.id, null)).status, 401);
    const kg = count.lines.find((l: { productId: string }) => l.productId === product.id);
    const pcs = count.lines.find((l: { productId: string }) => l.productId === secondProduct.id);
    assert.match(kg.id, /^[0-9a-f-]{36}$/i);
    assert.match(pcs.id, /^[0-9a-f-]{36}$/i);
    const entries = [{ countLineId: kg.id, quantity: "1.99", unitCode: "BAG" }, { countLineId: pcs.id, quantity: "0", unitCode: "PCS" }];
    assert.equal((await submit(count.id, entries, null)).status, 401);
    assert.equal((await submit(count.id, entries, ft)).status, 404);
    assert.equal((await submit(count.id, entries, rt)).status, 403);
    assert.equal((await submit(count.id, entries, vt)).status, 403);
    assert.equal((await submit(count.id, [entries[0]])).status, 400);
    assert.equal((await submit(count.id, [entries[0], entries[0]])).status, 400);
    assert.equal((await submit(count.id, [{ ...entries[0], quantity: "-1" }, entries[1]])).status, 400);
    assert.equal((await submit(count.id, [{ ...entries[0], unitCode: "INVALID" }, entries[1]])).status, 400);
    assert.equal((await submit(count.id, [{ ...entries[0], quantity: "0.000001", unitCode: "KG" }, entries[1]])).status, 400);
    assert.equal((await submit(count.id, [{ ...entries[0], countLineId: randomUUID() }, entries[1]])).status, 404);
    assert.equal((await get(count.id)).body.count.status, "OPEN");
    await verifyUnchanged();
    const results = await Promise.all([submit(count.id, entries), submit(count.id, entries)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    const accepted = results.find(r => r.status === 200)!.body.count;
    assert.equal(accepted.status, "SUBMITTED");
    blind(accepted);
    assert.equal(accepted.lines.find((l: { id: string }) => l.id === kg.id).countedBaseQuantity, "99.500");
    assert.equal(accepted.lines.find((l: { id: string }) => l.id === pcs.id).countedBaseQuantity, "0.000");
    const final = await get(count.id);
    assert.equal(final.status, 200);
    assert.equal(final.body.count.status, "SUBMITTED");
    blind(final.body.count);
    assert.equal((await submit(count.id, entries)).status, 409);
    await verifyUnchanged();
    const group = await create(st, { ...input, scopeType: "ITEM_GROUP", scopeLabel: "Synthetic group", productIds: [excludedProduct.id] });
    assert.equal(group.status, 201);
    assert.equal(group.body.count.lines.length, 1);
    blind(group.body.count);
    await verifyUnchanged();
    console.log("Blind counts submitted: 99.500 KG and 0.000 PCS; original stock unchanged; duplicate submission refused");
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
