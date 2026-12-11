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

test("stock grades separate good stock from seconds and scrap without allowing double consumption", { timeout: 180_000 }, async () => {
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
    async function staff(label: string, companyId: string, siteId: string, role: "YARD_SUPERVISOR" | "VIEWER" | "ADMINISTRATOR" | "SHOWROOM_STAFF") {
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
    async function seed(token: string, productId: string, siteId: string, quantity: string) {
      const result = await request("/v1/movements", token, { productId, siteId, quantity, reasonCode: quantity.startsWith("-") ? "STOCK_ISSUED" : "STOCK_RECEIVED", unitCode: "KG" });
      assert.equal(result.status, 201, "Opening stock prerequisite must succeed");
    }
    await seed(st, product.id, a.code, "100");
    await seed(rt, product.id, b.code, "10");
    await seed(ft, foreignProduct.id, f.code, "999");
    // This first milestone uses explicit administrator authorization, ordinary KG stock only.
    const input = (quantity: string, toGrade: "SECONDS" | "SCRAP", reference = randomUUID()) => ({
      productId: product.id, siteId: a.code, quantity, unitCode: "KG", toGrade,
      reference, reason: "Synthetic damaged material",
    });
    const regrade = (data: Record<string, unknown>, token: string | null = st) => request("/v1/regrades", token, data);
    const first = await regrade(input("12.500", "SECONDS"));
    assert.equal(first.status, 201, "Authorized stock regrade endpoint must exist and succeed");
    assert.equal(first.body.regrade.baseQuantity, "12.500");
    assert.equal(first.body.regrade.toGrade, "SECONDS");
    assert.equal(first.body.regrade.createdById, sender.id);
    assert.equal(first.body.regrade.companyId, company.id);
    const firstId = first.body.regrade.id as string;
    const firstMovement = await prisma.stockMovement.findUniqueOrThrow({ where: { id: first.body.regrade.movementId } });
    assert.equal(firstMovement.quantity.toFixed(3), "-12.500");
    assert.equal(firstMovement.companyId, company.id);
    assert.equal(firstMovement.actorId, sender.id);
    assert.equal(firstMovement.itemId, product.code);
    assert.equal(firstMovement.siteId, a.code);
    assert.equal((await regrade(input("7.500", "SCRAP"))).status, 201);
    async function verify(good: string, seconds: string, scrap: string, physical: string) {
      const grades = await request(`/v1/stock-grades?${new URLSearchParams({ productId: product.id, siteId: a.code })}`, vt);
      assert.equal(grades.status, 200);
      assert.equal(grades.body.goodBaseQuantity, good);
      assert.equal(grades.body.secondsBaseQuantity, seconds);
      assert.equal(grades.body.scrapBaseQuantity, scrap);
      assert.equal(grades.body.totalPhysicalBaseQuantity, physical);
      const stock = await request(`/v1/stock?${new URLSearchParams({ productId: product.id })}`, showroomToken);
      assert.equal(stock.status, 200);
      assert.equal(stock.body.sites.find((s: { siteCode: string }) => s.siteCode === a.code)?.baseQuantity, good);
      assert.equal(stock.body.sites.find((s: { siteCode: string }) => s.siteCode === b.code)?.baseQuantity, "10.000");
      // R35: Every ordinary stock lookup must exclude damaged stock.
      const legacyQuery = new URLSearchParams({
        itemId: product.code,
        siteId: a.code,
        companyId: foreign.id
      });

      const legacy = await request(
        `/stock-on-hand?${legacyQuery}`,
        showroomToken
      );

      assert.equal(legacy.status, 200);
      assert.equal(legacy.body.quantity, Number(good));

      const directory = await request(
        `/inventory/scopes?${new URLSearchParams({
          q: product.code,
          companyId: foreign.id
        })}`,
        showroomToken
      );

      assert.equal(directory.status, 200);

      const available = directory.body.items.find(
        (row: { itemId: string; siteId: string }) =>
          row.itemId === product.code &&
          row.siteId === a.code
      );

      assert.ok(available);
      assert.equal(available.quantity, Number(good));

      const cardQuery = new URLSearchParams({
        productId: product.id,
        siteId: a.id,
        companyId: foreign.id
      });

      const card = await request(
        `/v1/stock/card?${cardQuery}`,
        showroomToken
      );

      assert.equal(card.status, 200);
      assert.equal(card.body.totalBalance, good);
      assert.equal(card.body.closingBalance, good);
      assert.equal(card.body.hasMore, false);

      console.log(
        "PASS: Showroom legacy stock, inventory discovery and stock card reconcile to good stock"
      );

      const ledger = await prisma.stockMovement.aggregate({ where: { companyId: company.id, itemId: product.code, siteId: a.code }, _sum: { quantity: true } });
      assert.equal(ledger._sum.quantity?.toFixed(3), good);
    }
    await verify("80.000", "12.500", "7.500", "100.000");
    const lookup = await request(`/v1/regrades/${firstId}`, vt);
    assert.equal(lookup.status, 200);
    assert.equal(lookup.body.regrade.id, firstId);
    assert.equal((await request(`/v1/regrades/${firstId}`, ft)).status, 404);
    assert.equal((await request(`/v1/stock-grades?${new URLSearchParams({ productId: foreignProduct.id, siteId: f.code })}`, vt)).status, 404);
    assert.equal((await regrade(input("1", "SECONDS"), null)).status, 401);
    for (const token of [vt, ot, yardToken, showroomToken]) assert.equal((await regrade(input("1", "SECONDS"), token)).status, 403);
    assert.equal((await regrade({ ...input("1", "SECONDS"), productId: foreignProduct.id })).status, 404);
    for (const invalid of [{ quantity: "0" }, { quantity: "-1" }, { quantity: "0.0001" }, { reason: " " }, { reference: " " }, { toGrade: "GOOD" }]) {
      assert.equal((await regrade({ ...input("1", "SECONDS"), ...invalid })).status, 400);
    }
    assert.equal((await regrade(input("81", "SECONDS"))).status, 409);
    // Ordinary movements and transfers may only consume the good balance, not the damaged buckets.
    const move = (quantity: string, productId = product.id) => request("/v1/movements", st, { productId, siteId: a.code, quantity, reasonCode: quantity.startsWith("-") ? "STOCK_ISSUED" : "STOCK_RECEIVED", unitCode: "KG" });
    assert.equal((await move("-81")).status, 409);
    assert.equal((await request("/v1/transfers", st, { sourceSiteId: a.code, destinationSiteId: b.code, lines: [{ productId: product.id, quantity: "81", unitCode: "KG" }] })).status, 409);
    assert.equal((await move("-5")).status, 201);
    const duplicate = input("2", "SECONDS");
    const sameRef = await Promise.all([regrade(duplicate), regrade(duplicate)]);
    assert.deepEqual(sameRef.map(r => r.status).sort(), [201, 409]);
    await verify("73.000", "14.500", "7.500", "95.000");
    assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id, itemId: product.code, siteId: a.code } }), 5);
    // Regrade and normal issue compete for the same stock lock on an independent product.
    const raceProduct = await prisma.product.create({ data: { ...metadata, code: `GRADE-RACE-${run}`, companyId: company.id } });
    await seed(st, raceProduct.id, a.code, "10");
    const race = await Promise.all([regrade({ ...input("7", "SCRAP"), productId: raceProduct.id }), move("-7", raceProduct.id)]);
    assert.deepEqual(race.map(r => r.status).sort(), [201, 409]);
    const raceStock = await request(`/v1/stock-grades?${new URLSearchParams({ productId: raceProduct.id, siteId: a.code })}`, vt);
    assert.equal(raceStock.status, 200);
    assert.equal(raceStock.body.goodBaseQuantity, "3.000");
    assert.equal(raceStock.body.secondsBaseQuantity, "0.000");
    assert.equal(raceStock.body.scrapBaseQuantity, race[0].status === 201 ? "7.000" : "0.000");
    assert.equal(raceStock.body.totalPhysicalBaseQuantity, race[0].status === 201 ? "10.000" : "3.000");
    // The ordinary-grade endpoint cannot process dual-tracked steel until both measures are supported.
    const steel = await prisma.product.create({ data: { ...metadata, code: `GRADE-STEEL-${run}`, companyId: company.id, tracksPieces: true } });
    assert.equal((await regrade({ ...input("1", "SCRAP"), productId: steel.id })).status, 409);
    // Use the database itself to verify that the new audit record cannot be edited or removed.
    await assert.rejects(prisma.$executeRaw`UPDATE stock_regrades SET reason = 'tampered' WHERE id = ${firstId}::uuid`);
    await assert.rejects(prisma.$executeRaw`DELETE FROM stock_regrades WHERE id = ${firstId}::uuid`);
    await verify("73.000", "14.500", "7.500", "95.000");
    console.log("Stock grades verified: 73.000 KG good + 14.500 KG seconds + 7.500 KG scrap + 5.000 KG issued = 100.000 KG; damaged stock excluded; concurrent consumption protected");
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
