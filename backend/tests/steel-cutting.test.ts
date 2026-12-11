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

// Synthetic fixtures only; never run against hosted or development data.
assert.equal(env.NODE_ENV, "test");
assert.equal(env.postgres.database, "stockroom_auth_ledger_test");
assert.equal(env.postgres.host, "127.0.0.1");
assert.equal(env.redis.host, "127.0.0.1");
assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());
assert.ok(!process.env.REDIS_URL?.trim());

test("steel cutting conserves measured weight and length and records each transformation once", { timeout: 120_000 }, async () => {
  const run = randomUUID();
  const code = `CUT-${run}`;
  const password = "Synthetic-Dual-Tracking-Test-Only!";
  let server: Server | undefined;
  const userIds: string[] = [];
  try {
    const db = await prisma.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");
    // Raw SQL allows this red-phase test to compile with the current Prisma schema.
    const columns = await prisma.$queryRaw<Array<{ table_name: string; column_name: string }>>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND (
        (table_name = 'products' AND column_name = 'tracks_pieces') OR
        (table_name = 'stock_movements' AND column_name = 'piece_delta')
      )`;
    assert.equal(columns.length, 2, "Dual tracking requires products.tracks_pieces and stock_movements.piece_delta");

    const company = await prisma.company.create({ data: { name: `Synthetic dual company ${run}` } });
    const foreign = await prisma.company.create({ data: { name: `Synthetic foreign dual ${run}` } });
    const site = await prisma.site.create({ data: { companyId: company.id, code: `SITE-${run}`, name: "Synthetic yard" } });
    const other = await prisma.site.create({ data: { companyId: company.id, code: `OTHER-${run}`, name: "Synthetic unassigned yard" } });
    const foreignSite = await prisma.site.create({ data: { companyId: foreign.id, code: site.code, name: "Synthetic foreign yard" } });
    const meta = { code, name: "Synthetic steel bar", category: "Synthetic test", baseUnit: "KG" };
    const product = await prisma.product.create({ data: { ...meta, companyId: company.id } });
    const foreignProduct = await prisma.product.create({ data: { ...meta, companyId: foreign.id } });
    const ordinary = await prisma.product.create({ data: { ...meta, code: `ORDINARY-${run}`, companyId: company.id } });
    // Enable dual tracking only on newly created empty products; never fabricate historical counts.
    await prisma.$executeRaw`UPDATE public.products SET tracks_pieces = true WHERE id IN (${product.id}::uuid, ${foreignProduct.id}::uuid)`;
    await prisma.productUnit.createMany({ data: [product.id, foreignProduct.id].map(productId => ({ productId, unitCode: "TONNE", numerator: 1000n, denominator: 1n })) });
    const passwordHash = await hashPassword(password);
    const supervisor = await prisma.teamUser.create({ data: { companyId: company.id, name: "Synthetic Supervisor", email: `dual-supervisor-${run}@stockroom.example`, passwordHash, role: "YARD_SUPERVISOR" } });
    userIds.push(supervisor.id);
    const viewer = await prisma.teamUser.create({ data: { companyId: company.id, name: "Synthetic Viewer", email: `dual-viewer-${run}@stockroom.example`, passwordHash, role: "VIEWER" } });
    userIds.push(viewer.id);
    const foreignUser = await prisma.teamUser.create({ data: { companyId: foreign.id, name: "Synthetic Foreign User", email: `dual-foreign-${run}@stockroom.example`, passwordHash, role: "YARD_SUPERVISOR" } });
    userIds.push(foreignUser.id);
    await prisma.userSite.createMany({ data: [{ userId: supervisor.id, siteId: site.id }, { userId: viewer.id, siteId: site.id }, { userId: foreignUser.id, siteId: foreignSite.id }] });
    await connectRedis();
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    async function login(email: string, id: string): Promise<string> {
      const response = await fetch(`${base}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(15000) });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.user.id, id);
      assert.match(body.token, /^[a-f0-9]{64}$/);
      return body.token;
    }
    const token = await login(supervisor.email, supervisor.id);
    const viewerToken = await login(viewer.email, viewer.id);
    const foreignToken = await login(foreignUser.email, foreignUser.id);
    const payload = { productId: product.id, siteId: site.code, quantity: "2", unitCode: "TONNE", pieceDelta: "200" };
    async function post(data: Record<string, unknown>, auth: string | null = token, path = "/v1/movements") {
      // R10: Explicit audit reasons for synthetic movement fixtures.
      if (path === "/v1/movements") {
        data = {
          reasonCode:
            typeof data.quantity === "string" &&
            data.quantity.startsWith("-")
              ? "STOCK_ISSUED"
              : "STOCK_RECEIVED",
          ...data
        };
      }
      const response = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(data), signal: AbortSignal.timeout(30000) });
      const raw = await response.text();
      return { status: response.status, body: response.headers.get("content-type")?.includes("application/json") ? JSON.parse(raw) : null };
    }
    async function balance() {
      const rows = await prisma.$queryRaw<Array<{ weight: string; pieces: string; entries: number }>>`
        SELECT COALESCE(SUM(quantity), 0)::numeric(18,3)::text AS weight,
               COALESCE(SUM(piece_delta), 0)::text AS pieces, COUNT(*)::integer AS entries
        FROM public.stock_movements WHERE company_id = ${company.id}::uuid AND item_id = ${code} AND site_id = ${site.code}`;
      return rows[0];
    }
    // Establish measured opening stock, then exercise both existing issue paths.
    assert.equal((await post(payload)).status, 201);
    assert.equal((await post({ ...payload, unitCode: "PCS", quantity: "-12", pieceDelta: "-12", measuredWeightKg: "-120.500" })).status, 201);
    assert.equal((await post({ ...payload, unitCode: "KG", quantity: "-30.250", pieceDelta: "-3" })).status, 201);
    assert.deepEqual(await balance(), { weight: "1849.250", pieces: "185", entries: 3 });
    const cut = {
      productId: product.id, siteId: site.code, reference: `CUT-1-${run}`,
      inputLengthMm: 12000, inputWeightKg: "10.000",
      issuedPieces: [{ lengthMm: 4000, weightKg: "3.300" }, { lengthMm: 3000, weightKg: "2.500" }],
      remainder: { lengthMm: 4995, weightKg: "4.100", location: "SYNTHETIC-RACK-A" },
      cuttingLoss: { lengthMm: 5, weightKg: "0.100" },
    };
    const cutPost = (data: Record<string, unknown>, auth: string | null = token) => post(data, auth, "/v1/cuts");
    // First feature assertion intentionally fails with 404 before the route exists.
    const first = await cutPost({ ...cut, companyId: foreign.id, actorId: viewer.id });
    assert.equal(first.status, 201, "Authorized steel cut must exist and succeed");
    assert.equal(first.body.cut.productId, product.id);
    assert.equal(first.body.cut.siteId, site.id);
    assert.equal(first.body.cut.companyId, company.id);
    assert.equal(first.body.cut.createdById, supervisor.id);
    assert.equal(first.body.cut.inputWeightKg, "10.000");
    assert.equal(first.body.cut.inputLengthMm, 12000);
    assert.equal(first.body.cut.issuedPieces.length, 2);
    assert.deepEqual(first.body.cut.issuedPieces.map((p: { lengthMm: number; weightKg: string }) => ({ lengthMm: p.lengthMm, weightKg: p.weightKg })).sort((a: { lengthMm: number }, b: { lengthMm: number }) => a.lengthMm - b.lengthMm), [{ lengthMm: 3000, weightKg: "2.500" }, { lengthMm: 4000, weightKg: "3.300" }]);
    assert.equal(first.body.cut.remainder.lengthMm, 4995);
    assert.equal(first.body.cut.remainder.weightKg, "4.100");
    assert.equal(first.body.cut.remainder.location, "SYNTHETIC-RACK-A");
    assert.equal(first.body.cut.cuttingLoss.weightKg, "0.100");
    assert.deepEqual(await balance(), { weight: "1839.250", pieces: "184", entries: 4 });
    const invalid = (changes: Record<string, unknown>) => ({ ...cut, reference: randomUUID(), ...changes });
    assert.equal((await cutPost(cut)).status, 409, "Same reference cannot consume a second bar");
    assert.equal((await cutPost(invalid({ inputLengthMm: 11999 }))).status, 400);
    assert.equal((await cutPost(invalid({ inputWeightKg: "10.001" }))).status, 400);
    assert.equal((await cutPost(invalid({ issuedPieces: [] }))).status, 400);
    assert.equal((await cutPost(invalid({ issuedPieces: [{ lengthMm: 7000, weightKg: "-5.800" }] }))).status, 400);
    assert.equal((await cutPost(invalid({ remainder: { ...cut.remainder, location: " " } }))).status, 400);
    assert.equal((await cutPost(invalid({ productId: ordinary.id }))).status, 409);
    assert.equal((await cutPost(invalid({ productId: foreignProduct.id }))).status, 404);
    assert.equal((await cutPost(invalid({ siteId: other.code }))).status, 403);
    assert.equal((await cutPost(invalid({}), viewerToken)).status, 403);
    assert.equal((await cutPost(invalid({}), null)).status, 401);
    assert.deepEqual(await balance(), { weight: "1839.250", pieces: "184", entries: 4 });
    // A second bar: simultaneous duplicate submissions must produce exactly one cut.
    const secondPayload = { ...cut, reference: `CUT-2-${run}` };
    const race = await Promise.all([cutPost(secondPayload), cutPost(secondPayload)]);
    assert.deepEqual(race.map(r => r.status).sort((a,b) => a-b), [201,409]);
    const second = race.find(r => r.status === 201)!;
    const third = await cutPost({ ...cut, reference: `CUT-3-${run}` });
    assert.equal(third.status, 201);
    assert.deepEqual(await balance(), { weight: "1819.250", pieces: "182", entries: 6 });
    const lookup = async (id: string, auth = token) => {
      const response = await fetch(`${base}/v1/cuts/${id}`, { headers: { Authorization: `Bearer ${auth}` }, signal: AbortSignal.timeout(15000) });
      const raw = await response.text();
      return { status: response.status, body: response.headers.get("content-type")?.includes("application/json") ? JSON.parse(raw) : null };
    };
    let issuedMilli = 0n, remainderMilli = 0n, lossMilli = 0n;
    const milli = (v: string) => { assert.match(v, /^\d+\.\d{3}$/); return BigInt(v.replace(".", "")); };
    for (const id of [first.body.cut.id, second.body.cut.id, third.body.cut.id]) {
      const saved = await lookup(id);
      assert.equal(saved.status, 200);
      const c = saved.body.cut;
      assert.equal(c.inputLengthMm, 12000);
      assert.equal(c.issuedPieces.reduce((sum: number, p: { lengthMm: number }) => sum + p.lengthMm, 0) + c.remainder.lengthMm + c.cuttingLoss.lengthMm, c.inputLengthMm);
      const issued = c.issuedPieces.reduce((sum: bigint, p: { weightKg: string }) => sum + milli(p.weightKg), 0n);
      assert.equal(issued + milli(c.remainder.weightKg) + milli(c.cuttingLoss.weightKg), milli(c.inputWeightKg));
      issuedMilli += issued; remainderMilli += milli(c.remainder.weightKg); lossMilli += milli(c.cuttingLoss.weightKg);
      assert.equal((await lookup(id, foreignToken)).status, 404);
    }
    assert.equal(issuedMilli, 17400n);
    assert.equal(remainderMilli, 12300n);
    assert.equal(lossMilli, 300n);
    assert.equal(1819250n + 120500n + 30250n + issuedMilli + remainderMilli + lossMilli, 2000000n);
    // Remaining full bars only: pending offcuts must not appear as full-length pieces.
    const stockResponse = await fetch(`${base}/v1/stock?productId=${product.id}&unitCode=KG`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
    assert.equal(stockResponse.status, 200);
    const stock = await stockResponse.json();
    assert.equal(stock.totalBaseQuantity, "1819.250");
    assert.equal(stock.totalPieceCount, "182");
    const movements = await prisma.stockMovement.findMany({ where: { companyId: company.id, itemId: code, siteId: site.code, quantity: "-10.000" } });
    assert.equal(movements.length, 3);
    for (const m of movements) { assert.equal(m.actorId, supervisor.id); assert.equal(m.pieceDelta, -1n); }
    // Separate synthetic product: distinct references must still compete for physical stock.
    const lastBar = await prisma.product.create({ data: { ...meta, code: `LAST-BAR-${run}`, companyId: company.id, tracksPieces: true } });
    assert.equal((await post({ ...payload, productId: lastBar.id, unitCode: "KG", quantity: "10.000", pieceDelta: "1" })).status, 201);
    const lastRace = await Promise.all([
      cutPost({ ...cut, productId: lastBar.id, reference: `LAST-A-${run}` }),
      cutPost({ ...cut, productId: lastBar.id, reference: `LAST-B-${run}` }),
    ]);
    assert.deepEqual(lastRace.map(r => r.status).sort((a,b) => a-b), [201,409], "Distinct references cannot consume the same last bar");
    const lastBalance = await prisma.stockMovement.aggregate({ where: { companyId: company.id, itemId: lastBar.code, siteId: site.code }, _sum: { quantity: true, pieceDelta: true }, _count: { _all: true } });
    assert.equal(lastBalance._sum.quantity?.toFixed(3), "0.000");
    assert.equal(lastBalance._sum.pieceDelta, 0n);
    assert.equal(lastBalance._count._all, 2);
    console.log("Cutting reconciled: 1819.250 KG full bars + 150.750 KG prior issues + 17.400 KG cut issues + 12.300 KG remainders + 0.300 KG cutting loss = 2000.000 KG; three bars consumed once each");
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
