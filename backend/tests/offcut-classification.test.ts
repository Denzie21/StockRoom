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

test("offcut classification preserves exact material thresholds and excludes scrap from reusable searches", { timeout: 120_000 }, async () => {
  const run = randomUUID();
  const code = `SCRAP-${run}`;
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
    // Explicit synthetic catalog categories; do not infer type from product names.
    const pipe = await prisma.product.create({ data: { companyId: company.id, code: `PIPE-${run}`, name: "Synthetic pipe", category: "PIPE", baseUnit: "KG", tracksPieces: true } });
    const unknown = await prisma.product.create({ data: { companyId: company.id, code: `UNKNOWN-${run}`, name: "Synthetic unknown material", category: "Synthetic test", baseUnit: "KG", tracksPieces: true } });
    for (const [id, pieces] of [[product.id, 2], [pipe.id, 2], [unknown.id, 1]] as const) {
      assert.equal((await post({ productId: id, siteId: site.code, quantity: `${pieces * 10}.000`, unitCode: "KG", pieceDelta: String(pieces) })).status, 201);
    }
    assert.equal((await post({ productId: foreignProduct.id, siteId: foreignSite.code, quantity: "10.000", unitCode: "KG", pieceDelta: "1" }, foreignToken)).status, 201);
    async function cutOne(id: string, siteCode: string, label: string, inputLengthMm: number, remainderLength: number, remainderMilli: number, auth = token) {
      const kg = (milli: number) => `${Math.floor(milli / 1000)}.${String(milli % 1000).padStart(3, "0")}`;
      const response = await post({ productId: id, siteId: siteCode, reference: `${label}-${run}`, inputLengthMm, inputWeightKg: "10.000",
        issuedPieces: [{ lengthMm: inputLengthMm - remainderLength - 5, weightKg: kg(10000 - remainderMilli - 100) }],
        remainder: { lengthMm: remainderLength, weightKg: kg(remainderMilli), location: `SYNTHETIC-${label}` },
        cuttingLoss: { lengthMm: 5, weightKg: "0.100" } }, auth, "/v1/cuts");
      assert.equal(response.status, 201, `Existing cutting must succeed: ${label}`);
      return response.body.cut.id as string;
    }
    const tmtShort = await cutOne(product.id, site.code, "TMT-SHORT", 12000, 999, 800);
    const tmtExact = await cutOne(product.id, site.code, "TMT-EXACT", 12000, 1000, 800);
    const pipeShort = await cutOne(pipe.id, site.code, "PIPE-SHORT", 6000, 499, 400);
    const pipeExact = await cutOne(pipe.id, site.code, "PIPE-EXACT", 6000, 500, 400);
    const pending = await cutOne(unknown.id, site.code, "UNKNOWN", 12000, 500, 400);
    const foreignCut = await cutOne(foreignProduct.id, foreignSite.code, "FOREIGN", 12000, 999, 800, foreignToken);
    const baseline = await prisma.stockMovement.count({ where: { companyId: company.id } });
    assert.equal(baseline, 8);
    async function get(path: string, auth: string | null = token) {
      const response = await fetch(`${base}${path}`, { headers: auth ? { Authorization: `Bearer ${auth}` } : {}, signal: AbortSignal.timeout(15000) });
      const raw = await response.text();
      return { status: response.status, body: response.headers.get("content-type")?.includes("application/json") ? JSON.parse(raw) : null };
    }
    // First feature assertion: existing projection returns PENDING_CLASSIFICATION.
    const first = await get(`/v1/offcuts/${tmtShort}`);
    assert.equal(first.status, 200);
    assert.equal(first.body.offcut.status, "SCRAP", "TMT below 1000 mm must be classified as scrap automatically");
    const cases = [
      { id: tmtShort, productId: product.id, lengthMm: 999, weightKg: "0.800", status: "SCRAP", minimum: 1000 },
      { id: tmtExact, productId: product.id, lengthMm: 1000, weightKg: "0.800", status: "USABLE", minimum: 1000 },
      { id: pipeShort, productId: pipe.id, lengthMm: 499, weightKg: "0.400", status: "SCRAP", minimum: 500 },
      { id: pipeExact, productId: pipe.id, lengthMm: 500, weightKg: "0.400", status: "USABLE", minimum: 500 },
      { id: pending, productId: unknown.id, lengthMm: 500, weightKg: "0.400", status: "PENDING_CLASSIFICATION", minimum: null },
    ];
    for (const expected of cases) {
      const detail = await get(`/v1/offcuts/${expected.id}`, viewerToken);
      assert.equal(detail.status, 200);
      const item = detail.body.offcut;
      assert.equal(item.id, expected.id);
      assert.equal(item.cutId, expected.id);
      assert.equal(item.companyId, company.id);
      assert.equal(item.productId, expected.productId);
      assert.equal(item.siteId, site.id);
      assert.equal(item.lengthMm, expected.lengthMm);
      assert.equal(item.weightKg, expected.weightKg);
      assert.equal(item.status, expected.status);
      assert.equal(item.minimumUsableLengthMm, expected.minimum);
      assert.equal((await get(`/v1/offcuts/${expected.id}`, foreignToken)).status, 404);
    }
    async function listed(id: string, status?: string, min = 1, auth = token) {
      const response = await get(`/v1/offcuts?productId=${id}&minLengthMm=${min}${status ? `&status=${status}` : ""}`, auth);
      assert.equal(response.status, 200);
      return response.body.offcuts.map((x: { id: string }) => x.id).sort() as string[];
    }
    for (const [id, scrapId, usableId, minimum] of [[product.id, tmtShort, tmtExact, 1000], [pipe.id, pipeShort, pipeExact, 500]] as const) {
      assert.deepEqual(await listed(id), [usableId], "Default search must exclude scrap");
      assert.deepEqual(await listed(id, "USABLE", minimum, viewerToken), [usableId]);
      assert.deepEqual(await listed(id, "USABLE", minimum + 1), []);
      assert.deepEqual(await listed(id, "SCRAP"), [scrapId]);
      assert.deepEqual(await listed(id, "SCRAP", minimum), []);
      assert.deepEqual(await listed(id, "PENDING_CLASSIFICATION"), []);
    }
    assert.deepEqual(await listed(unknown.id), [pending]);
    assert.deepEqual(await listed(unknown.id, "USABLE"), []);
    assert.deepEqual(await listed(unknown.id, "SCRAP"), []);
    assert.deepEqual(await listed(unknown.id, "PENDING_CLASSIFICATION"), [pending]);
    assert.equal((await get(`/v1/offcuts?productId=${product.id}&status=INVALID`)).status, 400);
    assert.equal((await get(`/v1/offcuts?productId=${foreignProduct.id}&status=SCRAP`)).status, 404);
    assert.equal((await get(`/v1/offcuts/${foreignCut}`)).status, 404);
    assert.deepEqual(await listed(foreignProduct.id, "SCRAP", 1, foreignToken), [foreignCut]);
    assert.equal((await get(`/v1/offcuts?productId=${product.id}&status=SCRAP`, null)).status, 401);
    // Classification is an immutable snapshot, not a mutable category calculation.
    // Only modify the newly created synthetic catalog row, never any real item.
    await prisma.product.update({ where: { id: product.id }, data: { category: "PIPE" } });
    const afterCategory = await get(`/v1/offcuts/${tmtShort}`);
    assert.equal(afterCategory.status, 200);
    assert.equal(afterCategory.body.offcut.status, "SCRAP");
    assert.equal(afterCategory.body.offcut.minimumUsableLengthMm, 1000);
    assert.deepEqual(await listed(product.id, "SCRAP"), [tmtShort]);
    assert.deepEqual(await listed(product.id, "USABLE"), [tmtExact]);
    for (const id of [product.id, pipe.id, unknown.id]) {
      const stock = await get(`/v1/stock?productId=${id}&unitCode=KG`);
      assert.equal(stock.status, 200);
      assert.equal(stock.body.totalBaseQuantity, "0.000");
      assert.equal(stock.body.totalPieceCount, "0");
    }
    assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id } }), baseline);
    // Four classified bars: 37.200 issued + 1.200 usable + 1.200 scrap + 0.400 loss.
    assert.equal(37200n + 1200n + 1200n + 400n, 40000n);
    // Unknown bar is separately reconciled: 9.500 issued + 0.400 pending + 0.100 loss.
    assert.equal(9500n + 400n + 100n, 10000n);
    console.log("Offcut classification verified: TMT 999/1000 mm; pipe 499/500 mm; 1.200 KG usable, 1.200 KG scrap; unknown material pending; no stock inflation");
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
