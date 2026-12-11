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

test("offcut recommendations rank only usable matching material at the requested active site without reserving stock", { timeout: 120_000 }, async () => {
  const run = randomUUID();
  const code = `RECOMMEND-${run}`;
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
    const meta = { code, name: "Synthetic steel bar", category: "TMT", baseUnit: "KG" };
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
    const differentProduct = await prisma.product.create({ data: { companyId: company.id, code: `DIFFERENT-${run}`, name: "Synthetic alternate steel", category: "TMT", baseUnit: "KG", tracksPieces: true } });
    for (const [id, siteCode, pieces, auth] of [
      [product.id, site.code, 6, token],
      [product.id, other.code, 1, token],
      [differentProduct.id, site.code, 1, token],
      [foreignProduct.id, foreignSite.code, 1, foreignToken],
    ] as const) {
      assert.equal((await post({ productId: id, siteId: siteCode, quantity: `${pieces * 10}.000`, unitCode: "KG", pieceDelta: String(pieces) }, auth)).status, 201);
    }
    async function cutOne(id: string, siteCode: string, label: string, remainderLength: number, remainderMilli: number, auth = token) {
      const kg = (milli: number) => `${Math.floor(milli / 1000)}.${String(milli % 1000).padStart(3, "0")}`;
      const response = await post({ productId: id, siteId: siteCode, reference: `${label}-${run}`, inputLengthMm: 12000, inputWeightKg: "10.000",
        issuedPieces: [{ lengthMm: 12000 - remainderLength - 5, weightKg: kg(10000 - remainderMilli - 100) }],
        remainder: { lengthMm: remainderLength, weightKg: kg(remainderMilli), location: `SYNTHETIC-${label}` },
        cuttingLoss: { lengthMm: 5, weightKg: "0.100" } }, auth, "/v1/cuts");
      assert.equal(response.status, 201, `Existing cutting must succeed: ${label}`);
      return response.body.cut.id as string;
    }
    const scrap = await cutOne(product.id, site.code, "SCRAP", 999, 800);
    const short = await cutOne(product.id, site.code, "SHORT", 1000, 800);
    const bestA = await cutOne(product.id, site.code, "BEST-A", 2500, 2100);
    const bestB = await cutOne(product.id, site.code, "BEST-B", 2500, 2100);
    const longer = await cutOne(product.id, site.code, "LONGER", 3500, 2900);
    // A formerly unknown category remains pending after catalog correction.
    await prisma.product.update({ where: { id: product.id }, data: { category: "Synthetic unknown" } });
    const pending = await cutOne(product.id, site.code, "PENDING", 4000, 3300);
    await prisma.product.update({ where: { id: product.id }, data: { category: "TMT" } });
    const otherYard = await cutOne(product.id, other.code, "OTHER-YARD", 2000, 1700);
    const otherItem = await cutOne(differentProduct.id, site.code, "OTHER-ITEM", 2000, 1700);
    const foreignCut = await cutOne(foreignProduct.id, foreignSite.code, "FOREIGN", 2000, 1700, foreignToken);
    const baseline = await prisma.stockMovement.count({ where: { companyId: company.id } });
    assert.equal(baseline, 11);
    const cutsBefore = await prisma.steelCut.count({ where: { companyId: company.id } });
    assert.equal(cutsBefore, 8);
    async function get(path: string, auth: string | null = token) {
      const response = await fetch(`${base}${path}`, { headers: auth ? { Authorization: `Bearer ${auth}` } : {}, signal: AbortSignal.timeout(15000) });
      const raw = await response.text();
      return { status: response.status, body: response.headers.get("content-type")?.includes("application/json") ? JSON.parse(raw) : null };
    }
    // Verify the existing classification before the new feature assertion.
    for (const [id, status] of [[scrap, "SCRAP"], [short, "USABLE"], [bestA, "USABLE"], [bestB, "USABLE"], [longer, "USABLE"], [pending, "PENDING_CLASSIFICATION"]] as const) {
      const result = await get(`/v1/offcuts/${id}`);
      assert.equal(result.status, 200);
      assert.equal(result.body.offcut.status, status);
    }
    const url = (id: string, siteCode: string, length: string, extra = "") => `/v1/offcuts/recommendations?productId=${id}&siteId=${encodeURIComponent(siteCode)}&requiredLengthMm=${length}${extra}`;
    const path = url(product.id, site.code, "2000");
    const first = await get(path);
    // Current generic /:id handler rejects the literal recommendations as an invalid UUID.
    assert.equal(first.status, 200, "Offcut recommendation endpoint must exist and succeed");
    const ordered = [bestA, bestB].sort();
    const expected = [...ordered, longer];
    function ids(result: { status: number; body: any }): string[] {
      assert.equal(result.status, 200);
      assert.ok(Array.isArray(result.body.recommendations));
      return result.body.recommendations.map((x: { id: string }) => x.id);
    }
    assert.deepEqual(ids(first), expected);
    assert.equal(first.body.requiredLengthMm, 2000);
    assert.equal(first.body.recommendedOffcutId, ordered[0]);
    for (const [i, row] of first.body.recommendations.entries()) {
      assert.equal(row.cutId, expected[i]);
      assert.equal(row.companyId, company.id);
      assert.equal(row.productId, product.id);
      assert.equal(row.siteId, site.id);
      assert.equal(row.siteCode, site.code);
      assert.equal(row.status, "USABLE");
      assert.equal(row.minimumUsableLengthMm, 1000);
      assert.equal(row.lengthMm, i < 2 ? 2500 : 3500);
      assert.equal(row.excessLengthMm, i < 2 ? 500 : 1500);
      assert.equal(row.weightKg, i < 2 ? "2.100" : "2.900");
      assert.ok(row.location.startsWith("SYNTHETIC-"));
    }
    assert.deepEqual(ids(await get(path, viewerToken)), expected, "Company-wide read access");
    assert.deepEqual(ids(await get(url(product.id, site.code, "2500"))), expected, "Inclusive exact fit");
    assert.deepEqual(ids(await get(url(product.id, site.code, "2501"))), [longer]);
    assert.deepEqual(ids(await get(url(product.id, site.code, "3500"))), [longer]);
    const empty = await get(url(product.id, site.code, "3501"));
    assert.deepEqual(ids(empty), [], "Pending material must not qualify even when long enough");
    assert.equal(empty.body.recommendedOffcutId, null);
    assert.deepEqual(ids(await get(url(product.id, site.code, "1"))), [short, ...expected], "Scrap must never qualify");
    assert.deepEqual(ids(await get(url(product.id, site.code, "2000", "&limit=1"))), [ordered[0]]);
    assert.deepEqual(ids(await get(url(product.id, other.code, "2000"), viewerToken)), [otherYard], "Viewer may read unassigned own-company sites");
    assert.deepEqual(ids(await get(url(differentProduct.id, site.code, "2000"))), [otherItem]);
    assert.deepEqual(ids(await get(url(foreignProduct.id, foreignSite.code, "2000"), foreignToken)), [foreignCut]);
    assert.equal((await get(url(foreignProduct.id, site.code, "2000"))).status, 404);
    assert.equal((await get(path, foreignToken)).status, 404);
    assert.equal((await get(path, null)).status, 401);
    assert.equal((await get(url(product.id, "MISSING-SITE", "2000"))).status, 404);
    for (const invalid of ["0", "-1", "1.5", "2147483648", "abc", ""]) {
      assert.equal((await get(url(product.id, site.code, invalid))).status, 400);
    }
    assert.equal((await get(`/v1/offcuts/recommendations?productId=${product.id}&siteId=${site.code}`)).status, 400);
    assert.equal((await get(`/v1/offcuts/recommendations?productId=${product.id}&requiredLengthMm=2000`)).status, 400);
    assert.equal((await get(url(product.id, site.code, "2000", "&limit=0"))).status, 400);
    assert.equal((await get(url(product.id, site.code, "2000", "&limit=21"))).status, 400);
    assert.equal((await get(url(product.id, site.code, "2000", "&requiredLengthMm=3000"))).status, 400);
    // Repeated and concurrent lookups must not reserve stock or append ledger entries.
    const repeated = await Promise.all([get(path), get(path), get(path)]);
    for (const response of repeated) assert.deepEqual(ids(response), expected);
    // Historical records stay visible but inactive products and sites cannot be recommended.
    await prisma.site.update({ where: { id: other.id }, data: { isActive: false } });
    assert.equal((await get(url(product.id, other.code, "2000"))).status, 404);
    assert.equal((await get(`/v1/offcuts/${otherYard}`)).status, 200);
    await prisma.product.update({ where: { id: differentProduct.id }, data: { isActive: false } });
    assert.equal((await get(url(differentProduct.id, site.code, "2000"))).status, 404);
    assert.equal((await get(`/v1/offcuts/${otherItem}`)).status, 200);
    const stock = await get(`/v1/stock?productId=${product.id}&unitCode=KG`);
    assert.equal(stock.status, 200);
    assert.equal(stock.body.totalBaseQuantity, "0.000");
    assert.equal(stock.body.totalPieceCount, "0");
    assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id } }), baseline);
    assert.equal(await prisma.steelCut.count({ where: { companyId: company.id } }), cutsBefore);
    console.log("Offcut recommendations verified: deterministic best fit; exact length; active product/site and tenant isolation; no stock reservation or ledger writes");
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
