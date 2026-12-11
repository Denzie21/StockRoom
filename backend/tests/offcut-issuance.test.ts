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

test("offcut issuance consumes usable remainders once and excludes them from recommendations without double deduction", { timeout: 180_000 }, async () => {
  const run = randomUUID();
  const code = `ISSUE-${run}`;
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
    const restricted = await prisma.teamUser.create({ data: { companyId: company.id, name: "Synthetic Other Yard Supervisor", email: `offcut-restricted-${run}@stockroom.example`, passwordHash, role: "YARD_SUPERVISOR" } });
    userIds.push(restricted.id);
    await prisma.userSite.create({ data: { userId: restricted.id, siteId: other.id } });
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
    const restrictedToken = await login(restricted.email, restricted.id);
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
    function ids(result: { status: number; body: any }, field: "recommendations" | "offcuts"): string[] {
      assert.equal(result.status, 200);
      assert.ok(Array.isArray(result.body[field]));
      return result.body[field].map((x: { id: string }) => x.id);
    }
    const ordered = [bestA, bestB].sort();
    const firstId = ordered[0]!;
    const secondId = ordered[1]!;
    assert.deepEqual(ids(await get(path), "recommendations"), [...ordered, longer]);
    const listPath = `/v1/offcuts?productId=${product.id}&siteId=${encodeURIComponent(site.code)}`;
    const issue = (id: string, ref: string, auth: string | null = token, reason = "Synthetic whole offcut issue") =>
      post({ reference: `${ref}-${run}`, reason }, auth, `/v1/offcuts/${id}/issue`);
    const original = await prisma.steelCut.findUniqueOrThrow({ where: { id: firstId } });
    // The red-phase assertion occurs after all existing cutting/classification/recommendation checks.
    const issued = await issue(firstId, "FIRST");
    assert.equal(issued.status, 201, "Authorized offcut issuance endpoint must exist and succeed");
    function assertIssued(result: { status: number; body: any }, id: string, ref: string) {
      assert.equal(result.status, 201);
      const row = result.body.offcut;
      assert.equal(row.id, id);
      assert.equal(row.status, "USABLE", "Original classification is not rewritten");
      assert.equal(row.availability, "ISSUED");
      assert.equal(row.weightKg, "2.100");
      assert.equal(row.lengthMm, 2500);
      assert.equal(row.issuance.reference, `${ref}-${run}`);
      assert.equal(row.issuance.reason, "Synthetic whole offcut issue");
      assert.equal(row.issuance.issuedById, supervisor.id);
      assert.equal(row.issuance.weightKg, "2.100");
      assert.equal(row.issuance.lengthMm, 2500);
      assert.ok(typeof row.issuance.id === "string" && row.issuance.id.length > 0);
      assert.ok(Number.isFinite(Date.parse(row.issuance.issuedAt)));
      return row.issuance.id as string;
    }
    const issuanceId = assertIssued(issued, firstId, "FIRST");
    assert.deepEqual(await prisma.steelCut.findUniqueOrThrow({ where: { id: firstId } }), original);
    const historical = await get(`/v1/offcuts/${firstId}`, viewerToken);
    assert.equal(historical.status, 200);
    assert.equal(historical.body.offcut.status, "USABLE");
    assert.equal(historical.body.offcut.availability, "ISSUED");
    assert.equal(historical.body.offcut.issuance.id, issuanceId);
    assert.deepEqual(ids(await get(path), "recommendations"), [secondId, longer]);
    assert.ok(!ids(await get(listPath), "offcuts").includes(firstId));
    assert.ok(!ids(await get(`${listPath}&status=USABLE`), "offcuts").includes(firstId));
    assert.equal((await issue(firstId, "REPLAY")).status, 409);
    assert.equal((await issue(secondId, "FIRST")).status, 409, "Reference must be unique within a company");
    assert.equal((await issue(secondId, "VIEWER", viewerToken)).status, 403);
    assert.equal((await issue(secondId, "OTHER-YARD-ROLE", restrictedToken)).status, 403);
    assert.equal((await issue(secondId, "FOREIGN", foreignToken)).status, 404);
    assert.equal((await issue(foreignCut, "FOREIGN-ID")).status, 404);
    assert.equal((await issue(secondId, "UNAUTH", null)).status, 401);
    assert.equal((await issue(scrap, "SCRAP")).status, 409);
    assert.equal((await issue(pending, "PENDING")).status, 409);
    assert.equal((await issue(secondId, "NO-REASON", token, " ")).status, 400);
    assert.equal((await post({ reference: " ", reason: "Synthetic" }, token, `/v1/offcuts/${secondId}/issue`)).status, 400);
    assert.equal((await issue(randomUUID(), "MISSING")).status, 404);
    await prisma.site.update({ where: { id: other.id }, data: { isActive: false } });
    assert.equal((await issue(otherYard, "INACTIVE-SITE")).status, 409);
    await prisma.product.update({ where: { id: differentProduct.id }, data: { isActive: false } });
    assert.equal((await issue(otherItem, "INACTIVE-PRODUCT")).status, 409);
    // Different references racing for the same remaining offcut must not both succeed.
    const raceRefs = ["RACE-A", "RACE-B"];
    const raced = await Promise.all(raceRefs.map(ref => issue(secondId, ref)));
    assert.deepEqual(raced.map(r => r.status).sort((a, b) => a - b), [201, 409]);
    const winner = raced.findIndex(r => r.status === 201);
    assertIssued(raced[winner]!, secondId, raceRefs[winner]!);
    assert.deepEqual(ids(await get(path), "recommendations"), [longer]);
    assert.deepEqual(ids(await get(`${listPath}&status=USABLE`), "offcuts"), [short, longer]);
    assert.deepEqual(ids(await get(`${listPath}&status=SCRAP`), "offcuts"), [scrap]);
    assert.deepEqual(ids(await get(`${listPath}&status=PENDING_CLASSIFICATION`), "offcuts"), [pending]);
    // Raw query intentionally avoids depending on a not-yet-generated Prisma model in red phase.
    const rows = await prisma.$queryRaw<Array<{ count: bigint }>>`SELECT count(*) AS count FROM public.offcut_issuances WHERE company_id = ${company.id}::uuid`;
    assert.equal(rows[0]?.count, 2n);
    // Check immutable audit records without committing any attempted modification.
    await assert.rejects(prisma.$transaction(async tx => {
      await tx.$executeRaw`UPDATE public.offcut_issuances SET reason = 'Synthetic tampering attempt' WHERE id = ${issuanceId}::uuid`;
      throw new Error("ROLLBACK: issuance update unexpectedly allowed");
    }), (error: unknown) => error instanceof Error && !error.message.includes("ROLLBACK: issuance update unexpectedly allowed") && /immutable|append.only/i.test(error.message));
    const stock = await get(`/v1/stock?productId=${product.id}&unitCode=KG`);
    assert.equal(stock.status, 200);
    assert.equal(stock.body.totalBaseQuantity, "0.000");
    assert.equal(stock.body.totalPieceCount, "0");
    assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id } }), baseline);
    assert.equal(await prisma.steelCut.count({ where: { companyId: company.id } }), cutsBefore);
    // Six 10 KG bars at the primary yard: 47.4 prior issue, 4.2 offcut issue,
    // 3.7 still usable, 0.8 scrap, 3.3 pending, 0.6 cutting loss.
    const milli = (s: string) => BigInt(s.replace(".", ""));
    const mainCuts = await prisma.steelCut.findMany({ where: { companyId: company.id, productId: product.id, siteId: site.id } });
    assert.equal(mainCuts.length, 6);
    const input = mainCuts.reduce((sum, c) => sum + milli(c.inputWeightKg.toFixed(3)), 0n);
    const remainder = mainCuts.reduce((sum, c) => sum + milli(c.remainderWeightKg.toFixed(3)), 0n);
    const loss = mainCuts.reduce((sum, c) => sum + milli(c.lossWeightKg.toFixed(3)), 0n);
    assert.equal(input, 60000n); assert.equal(remainder, 12000n); assert.equal(loss, 600n);
    const priorIssues = input - remainder - loss;
    const available = (await get(`${listPath}&status=USABLE`)).body.offcuts as Array<{ weightKg: string }>;
    const remaining = available.reduce((sum, row) => sum + milli(row.weightKg), 0n);
    assert.equal(remaining, 3700n);
    assert.equal(priorIssues + 4200n + remaining + 800n + 3300n + loss, input);
    console.log("Offcut issuance verified: 4.200 KG issued once; 3.700 KG still usable; 60.000 KG reconciled; no second full-bar deduction");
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
