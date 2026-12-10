/// <reference types="node" />
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { env } from "../src/config/env";
import { prisma } from "../src/config/prisma";
import { hashPassword } from "../src/services/password.service";
import { type ImportPreview, type PreviewProduct } from "../src/services/client-import-preview.service";
import { planClientImport, type ImportPlanRequest } from "../src/services/client-import-plan.service";
import { persistClientImport, type ClientImportResult } from "../src/services/client-import-persistence.service";

// Trusted internal service contract. Synthetic fixtures only, no client files.
assert.equal(env.NODE_ENV, "test");
assert.equal(env.postgres.database, "stockroom_auth_ledger_test");
assert.equal(env.postgres.host, "127.0.0.1");
assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());

type Principal = {companyId:string; actorId:string};
type Row = {rowNumber:number;product:PreviewProduct|null;balances:Array<{siteCode:string;quantity:string;unitCode:string;pieceCount?:string}>;corrections:string[]};
type Request = {sourceSha256:string;staging:{mappingVersion:string;siteCodes:string[];rows:Row[]}};
type State = {manifestId:string;sourceSha256:string;planSha256:string;status:"PENDING"|"IN_PROGRESS"|"COMPLETED";totalBatches:number;completedBatches:number;insertedProducts:number;insertedMovements:number;preview:ImportPreview;batches:Array<{index:number;status:"PENDING"|"COMMITTED";batchId:string|null}>};
type Contract = {
  registerClientImport: (principal:Principal,request:ImportPlanRequest,options:{maxRowsPerBatch:number})=>Promise<State & {replayed:boolean}>;
  getClientImportStatus: (principal:Principal,manifestId:string)=>Promise<State>;
  processClientImportBatch: (principal:Principal,manifestId:string,index:number)=>Promise<ClientImportResult>;
};
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
const product=(code:string,steel=false):PreviewProduct=>({code,name:`Synthetic ${code}`,category:"Synthetic",baseUnit:"KG",tracksPieces:steel,hsnCode:"001234",units:steel?[{unitCode:"TONNE",numerator:"1000",denominator:"1"}]:[{unitCode:"BAG",numerator:"50",denominator:"1"}]});

test("registered import manifests resume from committed batch audits without duplicate stock",{timeout:240000},async()=>{
  try {
    assert.ok(existsSync(resolve(process.cwd(),"src/services/client-import-manifest.service.ts")),"Client import manifest service must exist (TDD red phase)");
    const modulePath="../src/services/client-import-manifest.service.ts";
    const mod=await import(modulePath) as Contract;
    for(const name of ["registerClientImport","getClientImportStatus","processClientImportBatch"] as const) assert.equal(typeof mod[name],"function");
    const {registerClientImport:register,getClientImportStatus:status,processClientImportBatch:processBatch}=mod;
    const db=await prisma.$queryRaw<Array<{database:string}>>`SELECT current_database() AS database`;
    assert.equal(db[0]?.database,"stockroom_auth_ledger_test");
    const run=randomUUID();
    const company=await prisma.company.create({data:{name:`Synthetic manifest ${run}`}});
    const foreign=await prisma.company.create({data:{name:`Synthetic foreign manifest ${run}`}});
    const a=await prisma.site.create({data:{companyId:company.id,code:`A-${run}`,name:"Synthetic A"}});
    const b=await prisma.site.create({data:{companyId:company.id,code:`B-${run}`,name:"Synthetic B"}});
    const fa=await prisma.site.create({data:{companyId:foreign.id,code:a.code,name:"Synthetic foreign A"}});
    const fb=await prisma.site.create({data:{companyId:foreign.id,code:b.code,name:"Synthetic foreign B"}});
    const passwordHash=await hashPassword("Synthetic-Manifest-Test-Only!");
    async function staff(label:string,companyId:string,siteIds:string[],role:"ADMINISTRATOR"|"VIEWER",isActive=true):Promise<Principal>{
      const user=await prisma.teamUser.create({data:{companyId,name:`Synthetic ${label}`,email:`manifest-${label}-${run}@stockroom.example`,passwordHash,role,isActive}});
      await prisma.userSite.createMany({data:siteIds.map(siteId=>({userId:user.id,siteId}))});
      return {companyId,actorId:user.id};
    }
    const admin=await staff("admin",company.id,[a.id,b.id],"ADMINISTRATOR");
    const limited=await staff("limited",company.id,[a.id],"ADMINISTRATOR");
    const viewer=await staff("viewer",company.id,[a.id,b.id],"VIEWER");
    const inactive=await staff("inactive",company.id,[a.id,b.id],"ADMINISTRATOR",false);
    const other=await staff("other",foreign.id,[fa.id,fb.id],"ADMINISTRATOR");
    const balance=(siteCode:string,quantity:string,unitCode="KG",pieceCount?:string)=>({siteCode,quantity,unitCode,...(pieceCount===undefined?{}:{pieceCount})});
    const row=(rowNumber:number,code:string,qty:string):Row=>({rowNumber,product:product(code),balances:[balance(a.code,qty),balance(b.code,"0")],corrections:[]});
    const ordinary=`ORD-${run}`,steel=`STEEL-${run}`,zero=`ZERO-${run}`,dup=`DUP-${run}`,bad=`BAD-${run}`;
    const request:Request={sourceSha256:digest(`synthetic source ${run}`),staging:{mappingVersion:"SYNTHETIC-V1",siteCodes:[a.code,b.code],rows:[
      {rowNumber:2,product:product(ordinary),balances:[balance(a.code,"2.001","BAG"),balance(b.code,"12.125")],corrections:["Approved synthetic correction"]},
      row(3,dup,"1"),
      {rowNumber:4,product:product(steel,true),balances:[balance(a.code,"0.1255","TONNE","12"),balance(b.code,"0","KG","0")],corrections:[]},
      row(5,dup.toLowerCase(),"2"),row(6,bad,"-1"),row(7,zero,"0"),row(8,`EXTRA-${run}`,"3.125")
    ]}};
    const options={maxRowsPerBatch:2};
    const plan=planClientImport(request,{...options,activeSiteCount:2});
    assert.deepEqual(plan.batches.map(x=>x.staging.rows.map(r=>r.rowNumber)),[[2,4],[7,8]]);
    assert.deepEqual([plan.preview.loaded,plan.preview.corrected,plan.preview.excluded],[3,1,3]);
    async function counts(companyId:string){return [await prisma.product.count({where:{companyId}}),await prisma.stockMovement.count({where:{companyId}}),await prisma.clientImportBatch.count({where:{companyId}})];}
    for(const actor of [limited,viewer,inactive,{companyId:company.id,actorId:other.actorId}]) await assert.rejects(register(actor,request,options),{code:"FORBIDDEN"});
    const before=structuredClone(request);
    const registrations=await Promise.all([register(admin,request,options),register(admin,structuredClone(request),options)]);
    const first=registrations[0]!;
    assert.deepEqual(request,before);
    assert.equal(first.manifestId,registrations[1]!.manifestId);
    assert.deepEqual(registrations.map(r=>r.replayed).sort(),[false,true]);
    assert.equal(first.planSha256,plan.planSha256);assert.equal(first.sourceSha256,request.sourceSha256);
    assert.deepEqual(first.preview,plan.preview);
    assert.deepEqual([first.status,first.totalBatches,first.completedBatches],["PENDING",2,0]);
    assert.deepEqual(await counts(company.id),[0,0,0],"Registration must not insert inventory or batch audits");
    const id=first.manifestId;
    const changed=structuredClone(request);changed.staging.rows[0]!.balances[0]!.quantity="3";
    await assert.rejects(register(admin,changed,options),{code:"CONFLICT"});
    const changedExcluded=structuredClone(request);changedExcluded.staging.rows[4]!.balances[0]!.quantity="-2";
    await assert.rejects(register(admin,changedExcluded,options),{code:"CONFLICT"});
    await assert.rejects(register(admin,request,{maxRowsPerBatch:1}),{code:"CONFLICT"});
    await assert.rejects(status(other,id),{code:"NOT_FOUND"});
    await assert.rejects(processBatch(other,id,0),{code:"NOT_FOUND"});
    await assert.rejects(status(limited,id),{code:"FORBIDDEN"});
    await assert.rejects(processBatch(limited,id,0),{code:"FORBIDDEN"});
    await assert.rejects(processBatch(admin,id,2),{code:"INVALID_INPUT"});
    await assert.rejects(processBatch(admin,id,1),{code:"CONFLICT"},"New batches must be processed in order");
    // Simulate a trusted worker that commits batch 0 and disappears before notifying its caller.
    // No mutable job progress is written: the durable batch audit is the completion evidence.
    const committed=await persistClientImport(admin,plan.batches[0]!);
    assert.equal(committed.replayed,false);
    const partial=await status(admin,id);
    assert.deepEqual([partial.status,partial.completedBatches,partial.insertedProducts,partial.insertedMovements],["IN_PROGRESS",1,2,3]);
    assert.deepEqual(partial.batches.map(x=>[x.index,x.status,x.batchId]),[[0,"COMMITTED",committed.batchId],[1,"PENDING",null]]);
    assert.deepEqual(await counts(company.id),[2,3,1]);
    const replay=await processBatch(admin,id,0);
    assert.equal(replay.replayed,true);assert.equal(replay.batchId,committed.batchId);
    assert.deepEqual([replay.insertedProducts,replay.insertedMovements],[0,0]);
    // Authorization must be checked again after registration (including retries).
    await prisma.teamUser.update({where:{id:admin.actorId},data:{isActive:false}});
    await assert.rejects(processBatch(admin,id,1),{code:"FORBIDDEN"});
    await prisma.teamUser.update({where:{id:admin.actorId},data:{isActive:true}});
    assert.deepEqual(await counts(company.id),[2,3,1]);
    const race=await Promise.all([processBatch(admin,id,1),processBatch(admin,id,1)]);
    assert.equal(race[0]!.batchId,race[1]!.batchId);
    assert.deepEqual(race.map(x=>x.replayed).sort(),[false,true]);
    const complete=await status(admin,id);
    assert.deepEqual([complete.status,complete.totalBatches,complete.completedBatches,complete.insertedProducts,complete.insertedMovements],["COMPLETED",2,2,4,4]);
    assert.deepEqual(complete.preview,plan.preview,"Excluded source evidence survives completion");
    assert.deepEqual(await counts(company.id),[4,4,2]);
    const again=await register(admin,request,options);
    assert.equal(again.replayed,true);assert.equal(again.manifestId,id);assert.equal(again.status,"COMPLETED");
    const stock=await prisma.stockMovement.findMany({where:{companyId:company.id}});
    assert.deepEqual(stock.map(x=>[x.quantity.toFixed(3),x.pieceDelta?.toString()??null]).sort(),[["100.050",null],["12.125",null],["125.500","12"],["3.125",null]].sort());
    // A separate tenant may register the same source without reading or mutating this tenant's data.
    const foreignPlan=await register(other,request,options);assert.notEqual(foreignPlan.manifestId,id);
    assert.equal(foreignPlan.status,"PENDING");assert.deepEqual(await counts(foreign.id),[0,0,0]);
    // A registered all-excluded plan is complete without any persistence work.
    const excluded:Request={sourceSha256:digest(`excluded ${run}`),staging:{...request.staging,rows:[{...row(2,`EXCLUDED-${run}`,"-1")} ]}};
    const noWork=await register(admin,excluded,options);
    assert.deepEqual([noWork.status,noWork.totalBatches,noWork.completedBatches,noWork.preview.excluded],["COMPLETED",0,0,1]);
    // A conflicting later batch must leave the earlier batch intact and the manifest incomplete.
    const conflictCode=`CONFLICT-${run}`;
    const conflicting:Request={sourceSha256:digest(`conflict ${run}`),staging:{...request.staging,rows:[row(2,`SAFE-${run}`,"1"),row(3,conflictCode,"2")]}};
    const conflict=await register(admin,conflicting,{maxRowsPerBatch:1});
    await processBatch(admin,conflict.manifestId,0);
    await prisma.product.create({data:{companyId:company.id,code:conflictCode,name:"Synthetic conflicting item",category:"Synthetic",baseUnit:"KG"}});
    const beforeFailure=await counts(company.id);
    await assert.rejects(processBatch(admin,conflict.manifestId,1),{code:"CONFLICT"});
    assert.deepEqual(await counts(company.id),beforeFailure);
    const failed=await status(admin,conflict.manifestId);assert.deepEqual([failed.status,failed.completedBatches],["IN_PROGRESS",1]);
    // Original manifest is immutable. SQL uses raw queries so RED test typechecks before schema exists.
    await assert.rejects(prisma.$executeRaw`UPDATE client_import_manifests SET plan_sha256=plan_sha256 WHERE id=${id}::uuid`);
    await assert.rejects(prisma.$executeRaw`DELETE FROM client_import_manifests WHERE id=${id}::uuid`);
    console.log("Manifest verified: 7 source rows / 2 batches; 4 products / 4 movements; 240.800 KG / 12 steel pieces; commit recovery, replay, isolation, conflict and immutable audit");
  } finally { await prisma.$disconnect(); }
});
