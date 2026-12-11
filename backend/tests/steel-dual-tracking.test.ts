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

test("dual-tracked products reconcile measured weight and whole pieces atomically", { timeout: 120_000 }, async () => {
  const run = randomUUID();
  const code = `DUAL-${run}`;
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
    const meta = { code, name: "Synthetic dual-tracked material", category: "Synthetic test", baseUnit: "KG" };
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
    assert.equal((await post({ ...payload, pieceDelta: undefined })).status, 400, "Weight-only writes must not bypass piece tracking");
    const receipt = await post({ ...payload, companyId: foreign.id, actorId: viewer.id });
    assert.equal(receipt.status, 201, "Authorized dual receipt must succeed");
    assert.equal(receipt.body.movement.quantity, "2000.000");
    assert.equal(receipt.body.movement.pieceDelta, "200");
    assert.deepEqual(await balance(), { weight: "2000.000", pieces: "200", entries: 1 });
    // Piece-based issue requires explicitly measured weight; no guessed standard weight.
    const pieceIssue = await post({ ...payload, unitCode: "PCS", quantity: "-12", pieceDelta: "-12", measuredWeightKg: "-120.500" });
    assert.equal(pieceIssue.status, 201);
    assert.equal(pieceIssue.body.movement.quantity, "-120.500");
    assert.equal(pieceIssue.body.movement.pieceDelta, "-12");
    assert.equal((await post({ ...payload, unitCode: "KG", quantity: "-30.250", pieceDelta: "-3" })).status, 201);
    assert.deepEqual(await balance(), { weight: "1849.250", pieces: "185", entries: 3 });
    for (const change of [
      { quantity: "1", unitCode: "KG", pieceDelta: "0" },
      { quantity: "1", unitCode: "KG", pieceDelta: "1.5" },
      { quantity: "1", unitCode: "KG", pieceDelta: "-1" },
      { quantity: "-12", unitCode: "PCS", pieceDelta: "-12" },
      { quantity: "-12", unitCode: "PCS", pieceDelta: "-11", measuredWeightKg: "-120.500" },
      { quantity: "-12", unitCode: "PCS", pieceDelta: "-12", measuredWeightKg: "120.500" },
      { quantity: "1", unitCode: "KG", pieceDelta: "1", measuredWeightKg: "2" },
    ]) assert.equal((await post({ ...payload, ...change })).status, 400);
    assert.equal((await post({ ...payload, unitCode: "KG", quantity: "-1", pieceDelta: "-186" })).status, 409, "Cannot oversell pieces even when weight remains");
    assert.equal((await post({ ...payload, unitCode: "KG", quantity: "-1850", pieceDelta: "-1" })).status, 409, "Cannot oversell weight even when pieces remain");
    assert.equal((await post({ ...payload, productId: foreignProduct.id })).status, 404);
    assert.equal((await post({ ...payload, siteId: other.code })).status, 403);
    assert.equal((await post(payload, viewerToken)).status, 403);
    assert.equal((await post(payload, null)).status, 401);
    assert.equal((await post({ ...payload, productId: ordinary.id, unitCode: "KG" })).status, 400, "Non-dual products must reject piece fields");
    assert.equal((await post({ itemId: code, siteId: site.code, quantity: 1 }, token, "/movements")).status, 409);
    assert.deepEqual(await balance(), { weight: "1849.250", pieces: "185", entries: 3 });
    // Both dispatches have enough weight individually, but not enough pieces together.
    const dispatch = { ...payload, unitCode: "KG", quantity: "-900", pieceDelta: "-100" };
    const competing = await Promise.all([post(dispatch), post(dispatch)]);
    assert.deepEqual(competing.map(x => x.status).sort((a, b) => a - b), [201, 409]);
    assert.deepEqual(await balance(), { weight: "949.250", pieces: "85", entries: 4 });
    assert.equal((await post({ ...payload, productId: foreignProduct.id, quantity: "1", pieceDelta: "100" }, foreignToken)).status, 201);
    async function lookup(id: string, auth: string, unitCode: string) {
      return fetch(`${base}/v1/stock?${new URLSearchParams({ productId: id, unitCode })}`, { headers: { Authorization: `Bearer ${auth}` }, signal: AbortSignal.timeout(15000) });
    }
    const kg = await lookup(product.id, viewerToken, "KG");
    assert.equal(kg.status, 200);
    const stock = await kg.json();
    assert.equal(stock.totalBaseQuantity, "949.250");
    assert.equal(stock.totalPieceCount, "85");
    assert.equal(stock.sites.find((s: { siteId: string }) => s.siteId === site.id)?.pieceCount, "85");
    assert.equal(stock.sites.find((s: { siteId: string }) => s.siteId === other.id)?.pieceCount, "0");
    const pcs = await lookup(product.id, viewerToken, "PCS");
    assert.equal(pcs.status, 200);
    assert.equal((await pcs.json()).totalQuantity, "85.000", "Piece display must use recorded counts, not weight divided by a standard factor");
    const foreignRead = await lookup(foreignProduct.id, viewerToken, "KG");
    assert.equal(foreignRead.status, 404);
    await foreignRead.text();
    assert.deepEqual(await balance(), { weight: "949.250", pieces: "85", entries: 4 });
    console.log("Dual stock reconciled: 949.250 KG and 85 PCS; competing piece dispatch refused");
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
