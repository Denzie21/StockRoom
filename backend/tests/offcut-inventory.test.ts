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

test("offcut inventory lists company-scoped recorded remainders by minimum length without inflating full-bar stock", { timeout: 120_000 }, async () => {
  const run = randomUUID();
  const code = `OFFCUT-${run}`;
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
    const other = await prisma.site.create({ data: { companyId: company.id, code: `OTHER-${run}`, name: "Synthetic second yard" } });
    const foreignSite = await prisma.site.create({ data: { companyId: foreign.id, code: site.code, name: "Synthetic foreign yard" } });
    const meta = { code, name: "Synthetic steel bar", category: "Synthetic test", baseUnit: "KG" };
    const product = await prisma.product.create({ data: { ...meta, companyId: company.id } });
    const foreignProduct = await prisma.product.create({ data: { ...meta, companyId: foreign.id } });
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
    await prisma.userSite.createMany({ data: [{ userId: supervisor.id, siteId: site.id }, { userId: supervisor.id, siteId: other.id }, { userId: viewer.id, siteId: site.id }, { userId: foreignUser.id, siteId: foreignSite.id }] });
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
    // All fixtures are synthetic. Each cut has exactly one recorded remainder.
    assert.equal((await post({ ...payload, quantity: "20.000", unitCode: "KG", pieceDelta: "2" })).status, 201);
    assert.equal((await post({ ...payload, siteId: other.code, quantity: "10.000", unitCode: "KG", pieceDelta: "1" })).status, 201);
    assert.equal((await post({ ...payload, productId: foreignProduct.id, siteId: foreignSite.code, quantity: "10.000", unitCode: "KG", pieceDelta: "1" }, foreignToken)).status, 201);
    const cut = {
      productId: product.id, siteId: site.code, reference: `OFFCUT-A-${run}`,
      inputLengthMm: 12000, inputWeightKg: "10.000",
      issuedPieces: [{ lengthMm: 4000, weightKg: "3.300" }, { lengthMm: 3000, weightKg: "2.500" }],
      remainder: { lengthMm: 4995, weightKg: "4.100", location: "SYNTHETIC-RACK-A" },
      cuttingLoss: { lengthMm: 5, weightKg: "0.100" },
    };
    const cutPost = (data: Record<string, unknown>, auth = token) => post(data, auth, "/v1/cuts");
    const a = await cutPost(cut);
    assert.equal(a.status, 201, "Existing steel cutting must work before offcut feature testing");
    const b = await cutPost({ ...cut, reference: `OFFCUT-B-${run}`,
      issuedPieces: [{ lengthMm: 9000, weightKg: "7.400" }],
      remainder: { lengthMm: 2995, weightKg: "2.500", location: "SYNTHETIC-RACK-B" } });
    assert.equal(b.status, 201);
    const c = await cutPost({ ...cut, siteId: other.code, reference: `OFFCUT-C-${run}`,
      issuedPieces: [{ lengthMm: 6000, weightKg: "5.000" }],
      remainder: { lengthMm: 5995, weightKg: "4.900", location: "SYNTHETIC-RACK-C" } });
    assert.equal(c.status, 201);
    const f = await cutPost({ ...cut, productId: foreignProduct.id, siteId: foreignSite.code, reference: `OFFCUT-FOREIGN-${run}` }, foreignToken);
    assert.equal(f.status, 201);
    const ids = [a.body.cut.id, b.body.cut.id, c.body.cut.id];
    const baseline = await balance();
    assert.deepEqual(baseline, { weight: "0.000", pieces: "0", entries: 3 });
    async function get(path: string, auth: string | null = token) {
      const response = await fetch(`${base}${path}`, { headers: auth ? { Authorization: `Bearer ${auth}` } : {}, signal: AbortSignal.timeout(15000) });
      const raw = await response.text();
      return { status: response.status, body: response.headers.get("content-type")?.includes("application/json") ? JSON.parse(raw) : null };
    }
    // First feature assertion is expected to fail with HTTP 404 until the route is registered.
    const all = await get(`/v1/offcuts?productId=${product.id}&minLengthMm=1`);
    assert.equal(all.status, 200, "Authorized offcut inventory must exist and succeed");
    assert.ok(Array.isArray(all.body.offcuts));
    assert.deepEqual(all.body.offcuts.map((x: { id: string }) => x.id).sort(), [...ids].sort());
    const expected = [
      { id: ids[0], siteId: site.id, siteCode: site.code, lengthMm: 4995, weightKg: "4.100", location: "SYNTHETIC-RACK-A" },
      { id: ids[1], siteId: site.id, siteCode: site.code, lengthMm: 2995, weightKg: "2.500", location: "SYNTHETIC-RACK-B" },
      { id: ids[2], siteId: other.id, siteCode: other.code, lengthMm: 5995, weightKg: "4.900", location: "SYNTHETIC-RACK-C" },
    ];
    for (const e of expected) {
      const item = all.body.offcuts.find((x: { id: string }) => x.id === e.id);
      assert.ok(item);
      for (const [key, value] of Object.entries(e)) assert.equal(item[key], value);
      assert.equal(item.cutId, e.id);
      assert.equal(item.companyId, company.id);
      assert.equal(item.productId, product.id);
      assert.equal(item.status, "PENDING_CLASSIFICATION");
      const detail = await get(`/v1/offcuts/${e.id}`, viewerToken);
      assert.equal(detail.status, 200);
      assert.equal(detail.body.offcut.id, e.id);
      assert.equal(detail.body.offcut.status, "PENDING_CLASSIFICATION");
      assert.equal((await get(`/v1/offcuts/${e.id}`, foreignToken)).status, 404);
    }
    // Inclusive minimum length and site filter; read access is company-wide.
    const boundary = await get(`/v1/offcuts?productId=${product.id}&minLengthMm=4995`, viewerToken);
    assert.equal(boundary.status, 200);
    assert.deepEqual(boundary.body.offcuts.map((x: { id: string }) => x.id).sort(), [ids[0], ids[2]].sort());
    const above = await get(`/v1/offcuts?productId=${product.id}&minLengthMm=4996`);
    assert.equal(above.status, 200);
    assert.deepEqual(above.body.offcuts.map((x: { id: string }) => x.id), [ids[2]]);
    const filtered = await get(`/v1/offcuts?productId=${product.id}&siteId=${encodeURIComponent(site.code)}&minLengthMm=1`);
    assert.equal(filtered.status, 200);
    assert.deepEqual(filtered.body.offcuts.map((x: { id: string }) => x.id).sort(), [ids[0], ids[1]].sort());
    const empty = await get(`/v1/offcuts?productId=${product.id}&minLengthMm=5996`);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.offcuts, []);
    assert.equal((await get(`/v1/offcuts?productId=${foreignProduct.id}&minLengthMm=1`)).status, 404);
    assert.equal((await get(`/v1/offcuts/${f.body.cut.id}`)).status, 404);
    const foreignList = await get(`/v1/offcuts?productId=${foreignProduct.id}&minLengthMm=1`, foreignToken);
    assert.equal(foreignList.status, 200);
    assert.deepEqual(foreignList.body.offcuts.map((x: { id: string }) => x.id), [f.body.cut.id]);
    for (const invalid of ["0", "-1", "1.5", "2147483648", "invalid"]) {
      assert.equal((await get(`/v1/offcuts?productId=${product.id}&minLengthMm=${invalid}`)).status, 400);
    }
    assert.equal((await get(`/v1/offcuts?productId=invalid&minLengthMm=1`)).status, 400);
    assert.equal((await get(`/v1/offcuts?productId=${product.id}&minLengthMm=1`, null)).status, 401);
    assert.equal((await get(`/v1/offcuts/${randomUUID()}`)).status, 404);
    // Read-only projection: no additional ledger movements and no full-bar availability.
    assert.deepEqual(await balance(), baseline);
    const stock = await get(`/v1/stock?productId=${product.id}&unitCode=KG`);
    assert.equal(stock.status, 200);
    assert.equal(stock.body.totalBaseQuantity, "0.000");
    assert.equal(stock.body.totalPieceCount, "0");
    const count = await prisma.stockMovement.count({ where: { companyId: company.id, itemId: code } });
    assert.equal(count, 5);
    const remainderMilli = all.body.offcuts.reduce((sum: bigint, x: { weightKg: string }) => sum + BigInt(x.weightKg.replace(".", "")), 0n);
    assert.equal(remainderMilli, 11500n);
    assert.equal(5800n + 7400n + 5000n + remainderMilli + 300n, 30000n);
    console.log("Offcut inventory verified: 3 recorded remainders / 11.500 KG; minimum length and site filters; tenant isolation; no new ledger movements");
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
