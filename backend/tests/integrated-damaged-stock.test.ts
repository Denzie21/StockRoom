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

test("integrated damaged-stock reporting preserves grade quantities, historical valuations and offcut lineage", { timeout: 180_000 }, async () => {
  const run = randomUUID();
  const password = "Synthetic-Integrated-Report-Test-Only!";
  const userIds: string[] = [];
  let server: Server | undefined;
  try {
    const db = await prisma.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");
    const company = await prisma.company.create({ data: { name: `Synthetic grading company ${run}` } });
    const foreign = await prisma.company.create({ data: { name: `Synthetic foreign grading company ${run}` } });
    const a = await prisma.site.create({ data: { companyId: company.id, code: `A-${run}`, name: "Synthetic source yard" } });
    const c = await prisma.site.create({ data: { companyId: company.id, code: `C-${run}`, name: "Synthetic other site" } });
    const f = await prisma.site.create({ data: { companyId: foreign.id, code: `F-${run}`, name: "Synthetic foreign site" } });
    const metadata = { code: `GRADE-${run}`, name: "Synthetic packaged material", category: `Synthetic category ${run}`, baseUnit: "KG" };
    const product = await prisma.product.create({ data: { ...metadata, companyId: company.id } });
    const foreignProduct = await prisma.product.create({ data: { ...metadata, companyId: foreign.id } });
    await prisma.productUnit.create({ data: { productId: product.id, unitCode: "BAG", numerator: 50n, denominator: 1n } });
    const passwordHash = await hashPassword(password);
    async function staff(label: string, companyId: string, siteId: string, role: "YARD_SUPERVISOR" | "VIEWER" | "ADMINISTRATOR" | "SHOWROOM_STAFF") {
      const user = await prisma.teamUser.create({ data: { companyId, name: `Synthetic ${label}`, email: `cost-${label}-${run}@stockroom.example`, passwordHash, role } });
      userIds.push(user.id);
      await prisma.userSite.create({ data: { userId: user.id, siteId } });
      return user;
    }
    const sender = await staff("sender", company.id, a.id, "ADMINISTRATOR");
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
    const st = await login(sender), ot = await login(other), vt = await login(viewer), ft = await login(outsider);
    // Costs are recorded separately from receiving; older receipts remain valid and uncosted.
    async function receive(token: string, productId: string, siteId: string, quantity: string) {
      const po = await request("/v1/purchase-orders", token, {
        supplierName: `Synthetic supplier ${run}`, siteId,
        lines: [{ productId, quantity, unitCode: "KG" }],
      });
      assert.equal(po.status, 201, "Purchase order prerequisite must succeed");
      const order = po.body.purchaseOrder;
      const receipt = await request("/v1/receipts", token, {
        purchaseOrderId: order.id, deliveryReference: randomUUID(),
        lines: [{ purchaseOrderLineId: order.lines[0].id, quantity, unitCode: "KG" }],
      });
      assert.equal(receipt.status, 201, "Receipt prerequisite must succeed");
      const line = await prisma.receiptLine.findFirstOrThrow({ where: { receiptId: receipt.body.receipt.id } });
      return line.id;
    }
    const line = await receive(st, product.id, a.code, "100");
    assert.equal((await request("/v1/receipt-costs", st, { receiptLineId: line, totalCostInr: "2500.00", invoiceReference: `INV-${run}` })).status, 201);
    async function grade(token: string, productId: string, siteId: string, quantity: string, toGrade: "SECONDS" | "SCRAP") {
      const r = await request("/v1/regrades", token, { productId, siteId, quantity, unitCode: "KG", toGrade, reference: randomUUID(), reason: "Synthetic damaged stock" });
      assert.equal(r.status, 201, "Ordinary regrade prerequisite");
      return r.body.regrade.id as string;
    }
    const secondsId = await grade(st, product.id, a.code, "12.500", "SECONDS");
    await grade(st, product.id, a.code, "7.500", "SCRAP");
    const cutoff = async () => (await prisma.$queryRaw<Array<{ at: Date }>>`SELECT clock_timestamp()::timestamptz(3) AS at`)[0]!.at.toISOString();
    const beforeAllocation = await cutoff();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal((await request("/v1/regrade-cost-allocations", st, { regradeId: secondsId, evidenceReference: `TRACE-${run}`, reason: "Synthetic receipt identification", lines: [{receiptLineId: line, quantity: "12.500"}] })).status, 201);
    const steelMeta = {code: `STEEL-${run}`, name: "Synthetic TMT", category: "TMT", baseUnit: "KG", tracksPieces: true};
    const steel = await prisma.product.create({ data: {...steelMeta, companyId: company.id} });
    const foreignSteel = await prisma.product.create({ data: {...steelMeta, companyId: foreign.id} });
    async function seed(token: string, productId: string, siteId: string, quantity: string, pieceDelta?: string) {
      assert.equal((await request("/v1/movements", token, {productId, siteId, quantity, reasonCode: quantity.startsWith("-") ? "STOCK_ISSUED" : "STOCK_RECEIVED", unitCode: "KG", ...(pieceDelta ? {pieceDelta} : {})})).status, 201);
    }
    await seed(st, steel.id, a.code, "100", "10");
    await seed(ot, steel.id, c.code, "20", "2");
    await seed(ft, foreignSteel.id, f.code, "30", "3");
    await seed(ft, foreignProduct.id, f.code, "30");
    await grade(ft, foreignProduct.id, f.code, "9", "SCRAP");
    async function steelGrade(token: string, productId: string, siteId: string, quantity: string, pieceCount: string, toGrade: "SECONDS" | "SCRAP") {
      assert.equal((await request("/v1/steel-regrades", token, {productId, siteId, quantity, pieceCount, unitCode: "KG", toGrade, reference: randomUUID(), reason: "Synthetic steel inspection"})).status, 201, "Steel regrade prerequisite");
    }
    await steelGrade(st, steel.id, a.code, "20", "2", "SECONDS");
    await steelGrade(st, steel.id, a.code, "10", "1", "SCRAP");
    await steelGrade(ot, steel.id, c.code, "10", "1", "SCRAP");
    await steelGrade(ft, foreignSteel.id, f.code, "10", "1", "SCRAP");
    const beforeCuts = await cutoff();
    await new Promise(resolve => setTimeout(resolve, 25));
    async function cut(lengthMm: number, weightKg: string, issuedWeight: string) {
      const r = await request("/v1/cuts", st, { productId: steel.id, siteId: a.code, reference: randomUUID(), inputLengthMm: 12000, inputWeightKg: "10.000", issuedPieces: [{lengthMm: 12000-lengthMm-5, weightKg: issuedWeight}], remainder: {lengthMm, weightKg, location:"SYNTHETIC-RACK"}, cuttingLoss:{lengthMm:5,weightKg:"0.100"} });
      assert.equal(r.status, 201, "Cutting prerequisite");
      return r.body.cut.id as string;
    }
    await cut(999,"0.800","9.100");
    const parent = await cut(2500,"2.100","7.800");
    const beforeRecut = await cutoff();
    await new Promise(resolve => setTimeout(resolve, 25));
    const recut = await request(`/v1/offcuts/${parent}/recut`, st, {reference:randomUUID(),reason:"Synthetic recut", issuedPieces:[{lengthMm:1505,weightKg:"1.300"}], remainder:{lengthMm:990,weightKg:"0.700",location:"SYNTHETIC-SCRAP"},cuttingLoss:{lengthMm:5,weightKg:"0.100"}});
    assert.equal(recut.status, 201, "Recutting prerequisite");
    assert.equal(recut.body.remainder.status, "SCRAP");
    assert.equal(recut.body.offcut.availability, "RECUT");
    const issued = await cut(2500,"2.100","7.800");
    assert.equal((await request(`/v1/offcuts/${issued}/issue`, st, {reference:randomUUID(),reason:"Synthetic whole issue"})).status, 201);
    const usable = await cut(2500,"2.100","7.800");
    const usableDetail = await request(`/v1/offcuts/${usable}`, vt);
    assert.equal(usableDetail.body.offcut.availability,"AVAILABLE");
    const asOf = await cutoff();
    const movementCount = await prisma.stockMovement.count({where:{companyId:company.id}});
    type Row = {productId:string;siteId:string;sourceKind:string;toGrade:string;baseQuantity:string;pieceCount:string|null;offcutCount:string|null;acquisitionCostInr:string|null;carryingValueInr:string|null;valuationStatus:string};
    async function report(params: Record<string,string>, token: string|null=vt): Promise<Row[]> {
      const r = await request(`/v1/damaged-stock?${new URLSearchParams(params)}`,token);
      assert.equal(r.status,200,"Damaged-stock report prerequisite");
      assert.ok(Array.isArray(r.body.rows));
      return r.body.rows as Row[];
    }
    const rows = await report({siteId:a.code,asOf});
    const steelSeconds = rows.find(r=>r.productId===steel.id && r.toGrade==="SECONDS");
    assert.ok(steelSeconds, "Integrated damaged-stock report must include full-piece steel regrades");
    assert.equal(rows.length,5);
    const expectRow = (list:Row[], productId:string, sourceKind:string, toGrade:string, expected:Partial<Row>)=>{
      const matches = list.filter(r=>r.productId===productId&&r.sourceKind===sourceKind&&r.toGrade===toGrade);
      assert.equal(matches.length,1,`${sourceKind}/${toGrade} unique group`);
      for(const [key,value] of Object.entries(expected)) assert.equal(matches[0]![key as keyof Row],value,key);
    };
    expectRow(rows, product.id,"ORDINARY_REGRADE","SECONDS",{baseQuantity:"12.500",pieceCount:null,offcutCount:null,acquisitionCostInr:"312.50",carryingValueInr:"156.25",valuationStatus:"ALLOCATED"});
    expectRow(rows, product.id,"ORDINARY_REGRADE","SCRAP",{baseQuantity:"7.500",pieceCount:null,offcutCount:null,acquisitionCostInr:null,carryingValueInr:"0.00",valuationStatus:"SCRAP_ZERO"});
    expectRow(rows, steel.id,"STEEL_REGRADE","SECONDS",{baseQuantity:"20.000",pieceCount:"2",offcutCount:null,acquisitionCostInr:null,carryingValueInr:null,valuationStatus:"UNALLOCATED"});
    expectRow(rows, steel.id,"STEEL_REGRADE","SCRAP",{baseQuantity:"10.000",pieceCount:"1",offcutCount:null,acquisitionCostInr:null,carryingValueInr:"0.00",valuationStatus:"SCRAP_ZERO"});
    expectRow(rows, steel.id,"SCRAP_OFFCUT","SCRAP",{baseQuantity:"1.500",pieceCount:null,offcutCount:"2",acquisitionCostInr:null,carryingValueInr:"0.00",valuationStatus:"SCRAP_ZERO"});
    const historical = await report({siteId:a.code,asOf:beforeAllocation});
    assert.equal(historical.length,2);
    expectRow(historical,product.id,"ORDINARY_REGRADE","SECONDS",{acquisitionCostInr:null,carryingValueInr:null,valuationStatus:"UNALLOCATED"});
    const preCutRows = await report({siteId:a.code,asOf:beforeCuts});
    assert.equal(preCutRows.length,4);
    assert.ok(!preCutRows.some(r=>r.sourceKind==="SCRAP_OFFCUT"));
    const preRecutRows = await report({siteId:a.code,asOf:beforeRecut});
    expectRow(preRecutRows,steel.id,"SCRAP_OFFCUT","SCRAP",{baseQuantity:"0.800",offcutCount:"1"});
    const steelOnly = await report({siteId:a.code,category:"TMT",asOf});
    assert.equal(steelOnly.length,3);
    assert.ok(steelOnly.every(r=>r.productId===steel.id));
    assert.equal((await report({siteId:c.code,asOf})).length,1);
    const all = await report({asOf});
    assert.equal(all.length,6);
    assert.ok(all.every(r=>[product.id,steel.id].includes(r.productId)));
    assert.equal((await report({siteId:f.code,asOf},ft)).length,2);
    assert.equal((await request(`/v1/damaged-stock?siteId=${f.code}`,vt)).status,404);
    assert.equal((await request(`/v1/damaged-stock?siteId=${a.code}`,ft)).status,404);
    assert.equal((await request("/v1/damaged-stock",null)).status,401);
    assert.equal((await request("/v1/damaged-stock?asOf=invalid",vt)).status,400);
    assert.equal((await report({siteId:a.code,category:"Synthetic nonexistent",asOf})).length,0);
    // Verify read-only report: good full stock 30 KG / 3 pieces; four cuts consume 40 KG.
    const gradeBalance=await request(`/v1/steel-stock-grades?${new URLSearchParams({productId:steel.id,siteId:a.code})}`,vt);
    assert.equal(gradeBalance.status,200);
    assert.equal(gradeBalance.body.goodBaseQuantity,"30.000");
    assert.equal(gradeBalance.body.goodPieceCount,"3");
    assert.equal(await prisma.stockMovement.count({where:{companyId:company.id}}),movementCount);
    // 100 KG = 30 good + 30 full-piece damaged + 35.9 issued + 1.5 scrap + 2.1 usable + .5 loss.
    assert.equal(30000+30000+35900+1500+2100+500,100000);
    console.log("Integrated damaged-stock report verified: five primary-yard groups; full-piece and offcut counts distinct; 1.500 KG scrap offcuts; historical valuations preserved; no report movements");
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
