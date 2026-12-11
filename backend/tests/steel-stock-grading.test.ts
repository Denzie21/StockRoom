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

test("steel regrading conserves weight and pieces and excludes damaged steel from ordinary consumption", { timeout: 180_000 }, async () => {
  const run = randomUUID();
  const password = "Synthetic-Steel-Grading-Test-Only!";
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
    const metadata = { code: `GRADE-${run}`, name: "Synthetic steel", category: "TMT", baseUnit: "KG", tracksPieces: true };
    const product = await prisma.product.create({ data: { ...metadata, companyId: company.id } });
    const foreignProduct = await prisma.product.create({ data: { ...metadata, companyId: foreign.id } });
    await prisma.productUnit.create({ data: { productId: product.id, unitCode: "TONNE", numerator: 1000n, denominator: 1n } });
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
    async function seed(token: string, productId: string, siteId: string, quantity: string, pieceDelta: string) {
      const response = await request("/v1/movements", token, { productId, siteId, quantity, reasonCode: quantity.startsWith("-") ? "STOCK_ISSUED" : "STOCK_RECEIVED", unitCode: "KG", pieceDelta });
      assert.equal(response.status, 201, "Measured opening stock prerequisite must succeed");
    }
    await seed(st, product.id, a.code, "1000", "100");
    await seed(rt, product.id, b.code, "100", "10");
    await seed(ft, foreignProduct.id, f.code, "999", "99");
    const input = (quantity: string, pieceCount: string, toGrade: "SECONDS" | "SCRAP", reference = randomUUID()) => ({
      productId: product.id, siteId: a.code, quantity, unitCode: "KG", pieceCount, toGrade,
      reference, reason: "Synthetic damaged steel inspection",
    });
    const regrade = (data: Record<string, unknown>, token: string | null = st) => request("/v1/steel-regrades", token, data);
    const gradeStock = (productId = product.id, siteId = a.code, token: string | null = vt) => request(`/v1/steel-stock-grades?${new URLSearchParams({ productId, siteId })}`, token);
    const move = (quantity: string, pieceDelta: string, productId = product.id) => request("/v1/movements", st, { productId, siteId: a.code, quantity, reasonCode: quantity.startsWith("-") ? "STOCK_ISSUED" : "STOCK_RECEIVED", unitCode: "KG", pieceDelta });
    const first = await regrade({ ...input("125.500", "12", "SECONDS"), companyId: foreign.id, actorId: viewer.id });
    assert.equal(first.status, 201, "Authorized dual-tracked steel regrade endpoint must exist and succeed");
    const firstId = first.body.regrade.id as string;
    assert.equal(first.body.regrade.baseQuantity, "125.500");
    assert.equal(first.body.regrade.pieceCount, "12");
    assert.equal(first.body.regrade.toGrade, "SECONDS");
    assert.equal(first.body.regrade.companyId, company.id);
    assert.equal(first.body.regrade.createdById, sender.id);
    const movement = await prisma.stockMovement.findUniqueOrThrow({ where: { id: first.body.regrade.movementId } });
    assert.equal(movement.quantity.toFixed(3), "-125.500");
    assert.equal(movement.pieceDelta, -12n);
    assert.equal(movement.companyId, company.id);
    assert.equal(movement.actorId, sender.id);
    assert.equal(movement.itemId, product.code);
    assert.equal(movement.siteId, a.code);
    assert.equal((await regrade(input("74.500", "8", "SCRAP"))).status, 201);
    async function verify(good: string, goodPieces: string, seconds: string, secondsPieces: string, scrap: string, scrapPieces: string, physical: string, physicalPieces: string, count: number) {
      const grades = await gradeStock();
      assert.equal(grades.status, 200);
      const fields = { goodBaseQuantity: good, goodPieceCount: goodPieces, secondsBaseQuantity: seconds, secondsPieceCount: secondsPieces, scrapBaseQuantity: scrap, scrapPieceCount: scrapPieces, totalPhysicalBaseQuantity: physical, totalPhysicalPieceCount: physicalPieces };
      for (const [key, expected] of Object.entries(fields)) assert.equal(grades.body[key], expected, key);
      const stock = await request(`/v1/stock?${new URLSearchParams({ productId: product.id, unitCode: "KG" })}`, showroomToken);
      assert.equal(stock.status, 200);
      const source = stock.body.sites.find((s: {siteCode: string}) => s.siteCode === a.code);
      assert.equal(source?.baseQuantity, good);
      assert.equal(source?.pieceCount, goodPieces);
      const dest = stock.body.sites.find((s: {siteCode: string}) => s.siteCode === b.code);
      assert.equal(dest?.baseQuantity, "100.000");
      assert.equal(dest?.pieceCount, "10");
      const pieces = await request(`/v1/stock?${new URLSearchParams({ productId: product.id, unitCode: "PCS" })}`, showroomToken);
      assert.equal(pieces.status, 200);
      assert.equal(pieces.body.totalPieceCount, (BigInt(goodPieces) + 10n).toString());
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

      assert.equal(card.body.totalPieceBalance, goodPieces);
      assert.equal(card.body.closingPieceBalance, goodPieces);

      console.log(
        "PASS: Showroom legacy stock, inventory discovery and stock card reconcile to good stock"
      );

      const ledger = await prisma.stockMovement.aggregate({ where: { companyId: company.id, itemId: product.code, siteId: a.code }, _sum: { quantity: true, pieceDelta: true }, _count: { _all: true } });
      assert.equal(ledger._sum.quantity?.toFixed(3), good);
      assert.equal(ledger._sum.pieceDelta?.toString(), goodPieces);
      assert.equal(ledger._count._all, count);
    }
    await verify("800.000", "80", "125.500", "12", "74.500", "8", "1000.000", "100", 3);
    const lookup = await request(`/v1/steel-regrades/${firstId}`, vt);
    assert.equal(lookup.status, 200);
    assert.equal(lookup.body.regrade.id, firstId);
    assert.equal((await request(`/v1/steel-regrades/${firstId}`, ft)).status, 404);
    assert.equal((await gradeStock(foreignProduct.id, f.code)).status, 404);
    assert.equal((await gradeStock(product.id, f.code)).status, 404);
    assert.equal((await gradeStock(product.id, a.code, null)).status, 401);
    assert.equal((await regrade(input("1", "1", "SECONDS"), null)).status, 401);
    for (const token of [vt, ot, yardToken, showroomToken]) assert.equal((await regrade(input("1", "1", "SECONDS"), token)).status, 403);
    assert.equal((await regrade({ ...input("1", "1", "SCRAP"), productId: foreignProduct.id })).status, 404);
    const ordinary = await prisma.product.create({ data: { ...metadata, code: `ORD-${run}`, tracksPieces: false, companyId: company.id } });
    assert.equal((await regrade({ ...input("1", "1", "SCRAP"), productId: ordinary.id })).status, 409);
    assert.equal((await request("/v1/regrades", st, input("1", "1", "SCRAP"))).status, 409, "Ordinary regrade API must not bypass dual tracking");
    for (const invalid of [{quantity:"0"},{quantity:"-1"},{quantity:"0.0001"},{pieceCount:undefined},{pieceCount:"0"},{pieceCount:"-1"},{pieceCount:"1.5"},{pieceCount:1},{pieceCount:"9223372036854775808"},{reason:" "},{reference:" "},{toGrade:"GOOD"},{unitCode:"PCS"}]) {
      assert.equal((await regrade({ ...input("1", "1", "SCRAP"), ...invalid })).status, 400);
    }
    // Reject insufficient weight, insufficient pieces and inconsistent zero balances independently.
    for (const [kg, pcs] of [["800.001","1"],["1","81"],["800","79"],["799","80"]]) {
      assert.equal((await regrade(input(kg!, pcs!, "SCRAP"))).status, 409);
    }
    assert.equal((await move("-801", "-1")).status, 409);
    assert.equal((await move("-1", "-81")).status, 409);
    for (const [quantity, pieceCount] of [["801","1"],["1","81"]]) {
      assert.equal((await request("/v1/transfers", st, { sourceSiteId: a.code, destinationSiteId: b.code, lines: [{ productId: product.id, quantity, unitCode: "KG", pieceCount }] })).status, 409);
    }
    assert.equal((await move("-50", "-5")).status, 201);
    const duplicate = { ...input("0.020", "2", "SECONDS"), unitCode: "TONNE" };
    const sameRef = await Promise.all([regrade(duplicate), regrade(duplicate)]);
    assert.deepEqual(sameRef.map(r => r.status).sort(), [201, 409]);
    await verify("730.000", "73", "145.500", "14", "74.500", "8", "950.000", "95", 5);
    // Regrading and ordinary issue use the same lock on an independent steel product.
    const raceProduct = await prisma.product.create({ data: { ...metadata, code: `RACE-${run}`, companyId: company.id } });
    await seed(st, raceProduct.id, a.code, "20", "2");
    const race = await Promise.all([regrade({ ...input("12", "1", "SCRAP"), productId: raceProduct.id }), move("-12", "-1", raceProduct.id)]);
    assert.deepEqual(race.map(r => r.status).sort(), [201, 409]);
    const raceStock = await gradeStock(raceProduct.id);
    assert.equal(raceStock.status, 200);
    assert.equal(raceStock.body.goodBaseQuantity, "8.000");
    assert.equal(raceStock.body.goodPieceCount, "1");
    assert.equal(raceStock.body.scrapBaseQuantity, race[0].status === 201 ? "12.000" : "0.000");
    assert.equal(raceStock.body.scrapPieceCount, race[0].status === 201 ? "1" : "0");
    // A last full bar cannot simultaneously be recategorized and cut into pieces.
    const cutProduct = await prisma.product.create({ data: { ...metadata, code: `CUT-RACE-${run}`, companyId: company.id } });
    await seed(st, cutProduct.id, a.code, "10", "1");
    const cutRace = await Promise.all([
      regrade({ ...input("10", "1", "SECONDS"), productId: cutProduct.id }),
      request("/v1/cuts", st, { productId: cutProduct.id, siteId: a.code, reference: randomUUID(), inputLengthMm: 12000, inputWeightKg: "10.000", issuedPieces: [{lengthMm:9495, weightKg:"7.800"}], remainder:{lengthMm:2500, weightKg:"2.100", location:"SYNTHETIC-RACK"}, cuttingLoss:{lengthMm:5, weightKg:"0.100"} }),
    ]);
    assert.deepEqual(cutRace.map(r => r.status).sort(), [201,409]);
    const last = await gradeStock(cutProduct.id);
    assert.equal(last.status, 200);
    assert.equal(last.body.goodBaseQuantity, "0.000");
    assert.equal(last.body.goodPieceCount, "0");
    assert.equal(last.body.secondsBaseQuantity, cutRace[0].status === 201 ? "10.000" : "0.000");
    assert.equal(last.body.secondsPieceCount, cutRace[0].status === 201 ? "1" : "0");
    const cuts = await prisma.steelCut.count({ where: { companyId: company.id, productId: cutProduct.id } });
    assert.equal(cuts, cutRace[1].status === 201 ? 1 : 0);
    await assert.rejects(prisma.$executeRaw`UPDATE steel_stock_regrades SET reason='tampered' WHERE id=${firstId}::uuid`);
    await assert.rejects(prisma.$executeRaw`DELETE FROM steel_stock_regrades WHERE id=${firstId}::uuid`);
    await verify("730.000", "73", "145.500", "14", "74.500", "8", "950.000", "95", 5);
    console.log("Steel grading verified: 730.000 KG/73 good + 145.500 KG/14 seconds + 74.500 KG/8 scrap + 50.000 KG/5 issued = 1000.000 KG/100 pieces; shared issue and cut locks; immutable history");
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
