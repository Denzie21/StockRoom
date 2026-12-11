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

test("offcut recutting conserves material across generations and competes atomically with whole issuance", { timeout: 240_000 }, async () => {
  const run = randomUUID();
  const code = `RECUT-${run}`;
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
    // New contract: recut an available source into issued pieces and one new remainder.
    // All measurements are synthetic. The child inherits the source's saved threshold.
    type CutMeasurements = { issuedPieces: Array<{ lengthMm: number; weightKg: string }>; remainder: { lengthMm: number; weightKg: string; location: string }; cuttingLoss: { lengthMm: number; weightKg: string } };
    const firstMeasurements: CutMeasurements = { issuedPieces: [{ lengthMm: 1000, weightKg: "0.800" }], remainder: { lengthMm: 1495, weightKg: "1.200", location: "SYNTHETIC-RECUT-A" }, cuttingLoss: { lengthMm: 5, weightKg: "0.100" } };
    const childMeasurements: CutMeasurements = { issuedPieces: [{ lengthMm: 500, weightKg: "0.400" }], remainder: { lengthMm: 990, weightKg: "0.700", location: "SYNTHETIC-RECUT-SCRAP" }, cuttingLoss: { lengthMm: 5, weightKg: "0.100" } };
    const longMeasurements: CutMeasurements = { issuedPieces: [{ lengthMm: 1000, weightKg: "0.800" }], remainder: { lengthMm: 2495, weightKg: "2.000", location: "SYNTHETIC-RECUT-LONG" }, cuttingLoss: { lengthMm: 5, weightKg: "0.100" } };
    const recut = (id: string, ref: string, measurements: CutMeasurements = firstMeasurements, auth: string | null = token, reason = "Synthetic offcut recut") =>
      post({ reference: `${ref}-${run}`, reason, ...measurements }, auth, `/v1/offcuts/${id}/recut`);
    assert.equal((await get(`/v1/offcuts/${firstId}`)).body.offcut.availability, "AVAILABLE");
    const original = await prisma.steelCut.findUniqueOrThrow({ where: { id: firstId } });
    const first = await recut(firstId, "RECUT-FIRST");
    assert.equal(first.status, 201, "Authorized offcut recutting endpoint must exist and succeed");
    function assertRecut(result: { status: number; body: any }, sourceId: string, ref: string, measurements: CutMeasurements, classification: "USABLE" | "SCRAP") {
      assert.equal(result.status, 201);
      const source = result.body.offcut, child = result.body.remainder;
      assert.equal(source.id, sourceId);
      assert.equal(source.status, "USABLE");
      assert.equal(source.availability, "RECUT");
      assert.equal(source.issuance, null);
      assert.equal(source.recut.reference, `${ref}-${run}`);
      assert.equal(source.recut.reason, "Synthetic offcut recut");
      assert.equal(source.recut.recutById, supervisor.id);
      assert.ok(Number.isFinite(Date.parse(source.recut.recutAt)));
      assert.deepEqual(source.recut.issuedPieces, measurements.issuedPieces);
      assert.deepEqual(source.recut.cuttingLoss, measurements.cuttingLoss);
      assert.equal(source.recut.childOffcutId, child.id);
      assert.match(child.id, /^[0-9a-f-]{36}$/i);
      assert.notEqual(child.id, sourceId);
      assert.equal(child.parentOffcutId, sourceId);
      assert.equal(child.companyId, company.id);
      assert.equal(child.productId, product.id);
      assert.equal(child.siteId, site.id);
      assert.equal(child.lengthMm, measurements.remainder.lengthMm);
      assert.equal(child.weightKg, measurements.remainder.weightKg);
      assert.equal(child.location, measurements.remainder.location);
      assert.equal(child.minimumUsableLengthMm, 1000);
      assert.equal(child.status, classification);
      assert.equal(child.availability, classification === "USABLE" ? "AVAILABLE" : "NOT_AVAILABLE");
      return child.id as string;
    }
    const child = assertRecut(first, firstId, "RECUT-FIRST", firstMeasurements, "USABLE");
    assert.deepEqual(await prisma.steelCut.findUniqueOrThrow({ where: { id: firstId } }), original);
    const history = await get(`/v1/offcuts/${firstId}`, viewerToken);
    assert.equal(history.status, 200);
    assert.equal(history.body.offcut.availability, "RECUT");
    assert.equal(history.body.offcut.recut.childOffcutId, child);
    assert.deepEqual(ids(await get(path), "recommendations"), [secondId, longer]);
    assert.deepEqual(ids(await get(url(product.id, site.code, "1495")), "recommendations"), [child, secondId, longer]);
    assert.ok(!ids(await get(listPath), "offcuts").includes(firstId));
    assert.ok(ids(await get(`${listPath}&status=USABLE`), "offcuts").includes(child));
    assert.equal((await issue(firstId, "ISSUE-RECUT-SOURCE")).status, 409);
    assert.equal((await recut(firstId, "RECUT-AGAIN")).status, 409);
    // A duplicate reference cannot consume a different offcut.
    assert.equal((await recut(secondId, "RECUT-FIRST")).status, 409);
    assert.equal((await recut(secondId, "VIEWER", firstMeasurements, viewerToken)).status, 403);
    assert.equal((await recut(secondId, "UNASSIGNED", firstMeasurements, restrictedToken)).status, 403);
    assert.equal((await recut(secondId, "FOREIGN", firstMeasurements, foreignToken)).status, 404);
    assert.equal((await recut(foreignCut, "FOREIGN-ID")).status, 404);
    assert.equal((await get(`/v1/offcuts/${child}`, foreignToken)).status, 404);
    assert.equal((await recut(secondId, "UNAUTH", firstMeasurements, null)).status, 401);
    // Inputs for these ineligible 999 mm / 0.8 KG and 4000 mm / 3.3 KG sources reconcile exactly.
    const scrapMeasurements: CutMeasurements = { issuedPieces: [{ lengthMm: 494, weightKg: "0.400" }], remainder: { lengthMm: 500, weightKg: "0.300", location: "SYNTHETIC-SCRAP" }, cuttingLoss: { lengthMm: 5, weightKg: "0.100" } };
    const pendingMeasurements: CutMeasurements = { issuedPieces: [{ lengthMm: 1000, weightKg: "0.800" }], remainder: { lengthMm: 2995, weightKg: "2.400", location: "SYNTHETIC-PENDING" }, cuttingLoss: { lengthMm: 5, weightKg: "0.100" } };
    assert.equal((await recut(scrap, "SCRAP", scrapMeasurements)).status, 409);
    assert.equal((await recut(pending, "PENDING", pendingMeasurements)).status, 409);
    assert.equal((await recut(secondId, "BAD-LENGTH", { ...firstMeasurements, remainder: { ...firstMeasurements.remainder, lengthMm: 1496 } })).status, 400);
    assert.equal((await recut(secondId, "BAD-WEIGHT", { ...firstMeasurements, remainder: { ...firstMeasurements.remainder, weightKg: "1.201" } })).status, 400);
    assert.equal((await recut(secondId, "BAD-LOCATION", { ...firstMeasurements, remainder: { ...firstMeasurements.remainder, location: " " } })).status, 400);
    assert.equal((await recut(secondId, "BAD-REASON", firstMeasurements, token, " ")).status, 400);
    assert.equal((await recut(randomUUID(), "MISSING")).status, 404);
    const otherMeasurements: CutMeasurements = { issuedPieces: [{ lengthMm: 500, weightKg: "0.400" }], remainder: { lengthMm: 1495, weightKg: "1.200", location: "SYNTHETIC-OTHER" }, cuttingLoss: { lengthMm: 5, weightKg: "0.100" } };
    await prisma.site.update({ where: { id: other.id }, data: { isActive: false } });
    assert.equal((await recut(otherYard, "INACTIVE-SITE", otherMeasurements)).status, 409);
    await prisma.product.update({ where: { id: differentProduct.id }, data: { isActive: false } });
    assert.equal((await recut(otherItem, "INACTIVE-PRODUCT", otherMeasurements)).status, 409);
    // Recut a descendant; changing the catalog cannot change the inherited threshold.
    await prisma.product.update({ where: { id: product.id }, data: { category: "PIPE" } });
    const grandchild = assertRecut(await recut(child, "RECUT-CHILD", childMeasurements), child, "RECUT-CHILD", childMeasurements, "SCRAP");
    await prisma.product.update({ where: { id: product.id }, data: { category: "TMT" } });
    assert.equal((await get(`/v1/offcuts/${child}`)).body.offcut.availability, "RECUT");
    assert.equal((await issue(child, "ISSUE-CONSUMED-CHILD")).status, 409);
    assert.equal((await issue(grandchild, "ISSUE-SCRAP-CHILD")).status, 409);
    assert.deepEqual(ids(await get(`${listPath}&status=SCRAP`), "offcuts"), [grandchild, scrap]);
    // A usable child must support whole issuance, not merely be displayed.
    const longChild = assertRecut(await recut(longer, "RECUT-LONG", longMeasurements), longer, "RECUT-LONG", longMeasurements, "USABLE");
    assert.deepEqual(ids(await get(path), "recommendations"), [longChild, secondId]);
    const issuedChild = await issue(longChild, "ISSUE-CHILD");
    assert.equal(issuedChild.status, 201);
    assert.equal(issuedChild.body.offcut.availability, "ISSUED");
    assert.equal(issuedChild.body.offcut.issuance.weightKg, "2.000");
    assert.equal((await recut(longChild, "RECUT-ISSUED-CHILD", { ...firstMeasurements, remainder: { ...firstMeasurements.remainder, lengthMm: 1490, weightKg: "1.100" } })).status, 409);
    assert.deepEqual(ids(await get(path), "recommendations"), [secondId]);
    // Cross-operation race: either issue or recut wins, never both. If recut wins,
    // issue the child to reconcile both legitimate execution orders.
    const [raceIssue, raceRecut] = await Promise.all([issue(secondId, "RACE-ISSUE"), recut(secondId, "RACE-RECUT")]);
    assert.deepEqual([raceIssue.status, raceRecut.status].sort((a,b)=>a-b), [201,409]);
    let extraCutIssued = 0n, extraCutLoss = 0n, raceWholeIssued = 2100n;
    if (raceRecut.status === 201) {
      const raceChild = assertRecut(raceRecut, secondId, "RACE-RECUT", firstMeasurements, "USABLE");
      const consumed = await issue(raceChild, "ISSUE-RACE-CHILD");
      assert.equal(consumed.status, 201);
      assert.equal(consumed.body.offcut.issuance.weightKg, "1.200");
      extraCutIssued = 800n; extraCutLoss = 100n; raceWholeIssued = 1200n;
    } else {
      assert.equal(raceIssue.body.offcut.availability, "ISSUED");
    }
    assert.deepEqual(ids(await get(path), "recommendations"), []);
    assert.deepEqual(ids(await get(`${listPath}&status=USABLE`), "offcuts"), [short]);
    assert.deepEqual(ids(await get(`${listPath}&status=SCRAP`), "offcuts"), [grandchild, scrap]);
    assert.deepEqual(ids(await get(`${listPath}&status=PENDING_CLASSIFICATION`), "offcuts"), [pending]);
    // Database-level audit immutability and no fabricated full-bar movements.
    const rows = await prisma.$queryRaw<Array<{ count: bigint }>>`SELECT count(*) AS count FROM public.offcut_recuts WHERE company_id = ${company.id}::uuid`;
    assert.equal(rows[0]?.count, raceRecut.status === 201 ? 4n : 3n);
    await assert.rejects(prisma.$transaction(async tx => {
      await tx.$executeRaw`UPDATE public.offcut_recuts SET reference = 'Synthetic tampering attempt' WHERE company_id = ${company.id}::uuid AND reference = ${`RECUT-FIRST-${run}`}`;
      throw new Error("ROLLBACK: recut update unexpectedly allowed");
    }), (error: unknown) => error instanceof Error && !error.message.includes("ROLLBACK: recut update unexpectedly allowed") && /immutable|append.only/i.test(error.message));
    assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id } }), baseline);
    assert.equal(await prisma.steelCut.count({ where: { companyId: company.id } }), cutsBefore);
    const stock = await get(`/v1/stock?productId=${product.id}&unitCode=KG`);
    assert.equal(stock.status, 200);
    assert.equal(stock.body.totalBaseQuantity, "0.000");
    assert.equal(stock.body.totalPieceCount, "0");
    const milli = (s: string) => BigInt(s.replace(".", ""));
    const mainCuts = await prisma.steelCut.findMany({ where: { companyId: company.id, productId: product.id, siteId: site.id } });
    const input = mainCuts.reduce((sum,c)=>sum+milli(c.inputWeightKg.toFixed(3)),0n);
    const originalRemainder = mainCuts.reduce((sum,c)=>sum+milli(c.remainderWeightKg.toFixed(3)),0n);
    const originalLoss = mainCuts.reduce((sum,c)=>sum+milli(c.lossWeightKg.toFixed(3)),0n);
    assert.equal(input,60000n); assert.equal(originalRemainder,12000n); assert.equal(originalLoss,600n);
    const listWeight = async (status: string) => {
      const result = await get(`${listPath}&status=${status}`); assert.equal(result.status,200);
      return (result.body.offcuts as Array<{weightKg:string}>).reduce((sum,x)=>sum+milli(x.weightKg),0n);
    };
    const usable = await listWeight("USABLE"), scrapWeight = await listWeight("SCRAP"), pendingWeight = await listWeight("PENDING_CLASSIFICATION");
    assert.equal(usable,800n); assert.equal(scrapWeight,1500n); assert.equal(pendingWeight,3300n);
    const recutIssued = 2000n + extraCutIssued, wholeIssued = 2000n + raceWholeIssued, recutLoss = 300n + extraCutLoss;
    assert.equal(input-originalRemainder-originalLoss+recutIssued+wholeIssued+usable+scrapWeight+pendingWeight+originalLoss+recutLoss,input);
    console.log("Offcut recutting verified: lineage and inherited thresholds; issue-versus-recut race; 60.000 KG reconciled; no second full-bar deduction");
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
