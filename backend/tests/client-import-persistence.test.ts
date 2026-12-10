/// <reference types="node" />
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { env } from "../src/config/env";
import { prisma } from "../src/config/prisma";
import { hashPassword } from "../src/services/password.service";
import { previewClientImport, type ImportPreview, type PreviewProduct } from "../src/services/client-import-preview.service";

// Synthetic fixtures only. This is a trusted internal service contract, not an HTTP API.
assert.equal(env.NODE_ENV, "test");
assert.equal(env.postgres.database, "stockroom_auth_ledger_test");
assert.equal(env.postgres.host, "127.0.0.1");
assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());

type Principal = {companyId: string; actorId: string};
type Balance = {siteCode: string; quantity: string; unitCode: string; pieceCount?: string};
type Staging = {mappingVersion: string; siteCodes: string[]; rows: Array<{rowNumber: number; product: PreviewProduct | null; balances: Balance[]; corrections: string[]}>};
type Request = {sourceSha256: string; staging: Staging};
type ImportResult = {batchId: string; replayed: boolean; insertedProducts: number; insertedMovements: number; preview: ImportPreview};
type Persist = (principal: Principal, request: Request) => Promise<ImportResult>;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const product = (code: string, steel = false): PreviewProduct => ({code, name: `Synthetic ${code}`, category: "Synthetic", baseUnit: "KG", tracksPieces: steel, hsnCode: "001234", units: steel ? [{unitCode:"TONNE", numerator:"1000", denominator:"1"}] : [{unitCode:"BAG", numerator:"50", denominator:"1"}]});
const balance = (siteCode: string, quantity: string, unitCode = "KG", pieceCount?: string): Balance => ({siteCode, quantity, unitCode, ...(pieceCount === undefined ? {} : {pieceCount})});

test("tenant-scoped opening import is atomic, auditable and idempotent without inventing stock", {timeout:180000}, async () => {
  try {
    // Dynamic import keeps the RED test typecheckable before the implementation exists.
    assert.ok(existsSync(resolve(process.cwd(), "src/services/client-import-persistence.service.ts")), "Client import persistence service must exist (TDD red phase)");
    const modulePath = "../src/services/client-import-persistence.service.ts";
    const mod = await import(modulePath) as {persistClientImport?: Persist};
    assert.equal(typeof mod.persistClientImport, "function");
    const persist = mod.persistClientImport!;
    const db = await prisma.$queryRaw<Array<{database:string; server:string|null}>>`SELECT current_database() AS database, inet_server_addr()::text AS server`;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");
    // Docker may expose an internal container IP; the configured client host must be loopback.
    const run = randomUUID();
    const company = await prisma.company.create({data:{name:`Synthetic opening import ${run}`}});
    const foreign = await prisma.company.create({data:{name:`Synthetic foreign import ${run}`}});
    const a = await prisma.site.create({data:{companyId:company.id,code:`A-${run}`,name:"Synthetic A"}});
    const b = await prisma.site.create({data:{companyId:company.id,code:`B-${run}`,name:"Synthetic B"}});
    const fa = await prisma.site.create({data:{companyId:foreign.id,code:a.code,name:"Synthetic foreign A"}});
    const fb = await prisma.site.create({data:{companyId:foreign.id,code:b.code,name:"Synthetic foreign B"}});
    const onlyForeign = await prisma.site.create({data:{companyId:foreign.id,code:`F-${run}`,name:"Synthetic foreign-only site"}});
    const passwordHash = await hashPassword("Synthetic-Import-Test-Only!");
    async function staff(label:string, companyId:string, siteIds:string[], role:"ADMINISTRATOR"|"VIEWER", isActive=true) {
      const user = await prisma.teamUser.create({data:{companyId,name:`Synthetic ${label}`,email:`import-${label}-${run}@stockroom.example`,passwordHash,role,isActive}});
      await prisma.userSite.createMany({data:siteIds.map(siteId=>({userId:user.id,siteId}))});
      return {companyId,actorId:user.id};
    }
    const admin = await staff("admin",company.id,[a.id,b.id],"ADMINISTRATOR");
    const limited = await staff("limited",company.id,[a.id],"ADMINISTRATOR");
    const viewer = await staff("viewer",company.id,[a.id,b.id],"VIEWER");
    const inactive = await staff("inactive",company.id,[a.id,b.id],"ADMINISTRATOR",false);
    const outsider = await staff("foreign",foreign.id,[fa.id,fb.id],"ADMINISTRATOR");
    const code1 = `ORD-${run}`, code2 = `STEEL-${run}`, code3 = `ZERO-${run}`, bad = `BAD-${run}`;
    const request: Request = {sourceSha256:digest(`synthetic workbook ${run}`), staging:{mappingVersion:"SYNTHETIC-V1",siteCodes:[a.code,b.code],rows:[
      {rowNumber:2,product:product(code1),balances:[balance(a.code,"2.001","BAG"),balance(b.code,"12.125")],corrections:["Approved synthetic BAG mapping"]},
      {rowNumber:3,product:product(code2,true),balances:[balance(a.code,"0.1255","TONNE","12"),balance(b.code,"0","KG","0")],corrections:[]},
      {rowNumber:4,product:product(code3),balances:[balance(a.code,"0"),balance(b.code,"0")],corrections:[]},
      {rowNumber:5,product:product(bad),balances:[balance(a.code,"5"),balance(b.code,"-1")],corrections:[]},
    ]}};
    const expected = previewClientImport(request.staging);
    assert.deepEqual([expected.loaded,expected.corrected,expected.excluded],[2,1,1]);
    async function counts(companyId:string) {
      return [await prisma.product.count({where:{companyId}}),await prisma.stockMovement.count({where:{companyId}})];
    }
    // Role, active user, tenant membership and complete site assignment are checked at persistence time.
    for (const actor of [limited,viewer,inactive,{companyId:company.id,actorId:outsider.actorId}]) {
      await assert.rejects(persist(actor,request),{code:"FORBIDDEN"});
    }
    const wrongSite = structuredClone(request);
    wrongSite.staging.siteCodes.push(onlyForeign.code);
    await assert.rejects(persist(admin,wrongSite),{code:"FORBIDDEN"});
    assert.deepEqual(await counts(company.id),[0,0]);
    const before = structuredClone(request);
    const first = await persist(admin,request);
    assert.deepEqual(request,before,"Persistence must not mutate staging input");
    assert.match(first.batchId,/^[0-9a-f-]{36}$/i);
    assert.equal(first.replayed,false);
    assert.deepEqual([first.insertedProducts,first.insertedMovements],[3,3]);
    assert.deepEqual(first.preview,expected);
    assert.deepEqual(await counts(company.id),[3,3]);
    const items = await prisma.product.findMany({where:{companyId:company.id},include:{units:true}});
    const ordinary = items.find(p=>p.code===code1)!;
    const steel = items.find(p=>p.code===code2)!;
    assert.equal(ordinary.hsnCode,"001234");
    assert.equal(ordinary.tracksPieces,false);
    assert.equal(ordinary.units.length,1);
    assert.equal(ordinary.units[0]?.numerator,50n);
    assert.equal(ordinary.units[0]?.denominator,1n);
    assert.equal(steel.tracksPieces,true);
    assert.equal(steel.units[0]?.numerator,1000n);
    assert.ok(items.some(p=>p.code===code3));
    assert.ok(!items.some(p=>p.code===bad));
    const movements = await prisma.stockMovement.findMany({where:{companyId:company.id}});
    const actual = movements.map(m=>[m.itemId,m.siteId,m.quantity.toFixed(3),m.pieceDelta?.toString()??null,m.actorId]).sort((x,y)=>String(x[0])+String(x[1])<String(y[0])+String(y[1])?-1:1);
    const desired = [[code1,a.code,"100.050",null,admin.actorId],[code1,b.code,"12.125",null,admin.actorId],[code2,a.code,"125.500","12",admin.actorId]].sort((x,y)=>String(x[0])+String(x[1])<String(y[0])+String(y[1])?-1:1);
    assert.deepEqual(actual,desired,"Exact tenant-scoped stock; no zero or excluded movements");
    const repeat = await persist(admin,structuredClone(request));
    assert.equal(repeat.replayed,true);
    assert.equal(repeat.batchId,first.batchId);
    assert.deepEqual([repeat.insertedProducts,repeat.insertedMovements],[0,0]);
    assert.deepEqual(repeat.preview,first.preview);
    await assert.rejects(persist(limited,request),{code:"FORBIDDEN"},"Replay must recheck site authorization");
    const changed = structuredClone(request);
    changed.staging.rows[0]!.balances[0]!.quantity="3";
    await assert.rejects(persist(admin,changed),{code:"CONFLICT"},"Same source identity with changed normalized content must not be silently replayed");
    const sameProducts = {...request,sourceSha256:digest(`another synthetic workbook ${run}`)};
    await assert.rejects(persist(admin,sameProducts),{code:"CONFLICT"},"A different source cannot seed existing products again");
    const collision: Request = {sourceSha256:digest(`collision ${run}`),staging:{...request.staging,rows:[
      {rowNumber:2,product:product(`ROLLBACK-${run}`),balances:[balance(a.code,"1"),balance(b.code,"0")],corrections:[]},
      {rowNumber:3,product:product(code1),balances:[balance(a.code,"1"),balance(b.code,"0")],corrections:[]},
    ]}};
    await assert.rejects(persist(admin,collision),{code:"CONFLICT"});
    assert.deepEqual(await counts(company.id),[3,3],"Conflict cannot partially create products or movements");
    // A catalog-free legacy movement must not silently become new opening stock.
    const legacyCode=`LEGACY-${run}`;
    await prisma.stockMovement.create({data:{companyId:company.id,itemId:legacyCode,siteId:a.code,quantity:"1.000",actorId:admin.actorId}});
    const legacyRequest: Request={sourceSha256:digest(`legacy ${run}`),staging:{...request.staging,rows:[{rowNumber:2,product:product(legacyCode),balances:[balance(a.code,"2"),balance(b.code,"0")],corrections:[]}]}};
    await assert.rejects(persist(admin,legacyRequest),{code:"CONFLICT"});
    assert.deepEqual(await counts(company.id),[3,4]);
    // A trusted operator cannot claim incomplete coverage for an accepted product.
    const incomplete: Request={sourceSha256:digest(`incomplete ${run}`),staging:{...request.staging,rows:[{rowNumber:2,product:product(`INCOMPLETE-${run}`),balances:[balance(a.code,"1")],corrections:[]}]}};
    await assert.rejects(persist(admin,incomplete),{code:"INVALID_INPUT"});
    assert.deepEqual(await counts(company.id),[3,4]);
    // The same source fingerprint and site/product codes are independent in a different tenant.
    const other = await persist(outsider,request);
    assert.notEqual(other.batchId,first.batchId);
    assert.equal(other.replayed,false);
    assert.deepEqual(await counts(foreign.id),[3,3]);
    assert.deepEqual(await counts(company.id),[3,4]);
    // Competing identical imports must produce one insertion and one replay.
    const race: Request = {sourceSha256:digest(`race ${run}`),staging:{...request.staging,rows:[{rowNumber:2,product:product(`RACE-${run}`),balances:[balance(a.code,"3.125"),balance(b.code,"0")],corrections:[]}]}};
    const results=await Promise.all([persist(admin,structuredClone(race)),persist(admin,structuredClone(race))]);
    assert.equal(results[0]!.batchId,results[1]!.batchId);
    assert.deepEqual(results.map(r=>r.replayed).sort(),[false,true]);
    assert.equal(results.reduce((n,r)=>n+r.insertedProducts,0),1);
    assert.equal(results.reduce((n,r)=>n+r.insertedMovements,0),1);
    assert.deepEqual(await counts(company.id),[4,5]);
    const audit=await prisma.$queryRaw<Array<{company_id:string;recorded_by_id:string;source_sha256:string}>>`SELECT company_id::text,recorded_by_id::text,source_sha256 FROM client_import_batches WHERE id=${first.batchId}::uuid`;
    assert.deepEqual(audit,[{company_id:company.id,recorded_by_id:admin.actorId,source_sha256:request.sourceSha256}]);
    await assert.rejects(prisma.$executeRaw`UPDATE client_import_batches SET source_sha256=source_sha256 WHERE id=${first.batchId}::uuid`);
    await assert.rejects(prisma.$executeRaw`DELETE FROM client_import_batches WHERE id=${first.batchId}::uuid`);
    console.log("Opening import verified: 4 source rows; 3 products/3 movements; exact decimal/steel balances; replay, tenant isolation, conflict rollback, immutable audit and concurrent deduplication");
  } finally {
    await prisma.$disconnect();
  }
});
