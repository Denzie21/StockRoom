/// <reference types="node" />
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { env } from "../src/config/env";
import { prisma } from "../src/config/prisma";
import { hashPassword } from "../src/services/password.service";
import { type PreviewProduct } from "../src/services/client-import-preview.service";

import { type ClientImportResult } from "../src/services/client-import-persistence.service";

// Trusted internal service contract. Synthetic fixtures only, no client files.
assert.equal(env.NODE_ENV, "test");
assert.equal(env.postgres.database, "stockroom_auth_ledger_test");
assert.equal(env.postgres.host, "127.0.0.1");
assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());

type Principal = {companyId:string; actorId:string};
type Row = {rowNumber:number;product:PreviewProduct|null;balances:Array<{siteCode:string;quantity:string;unitCode:string;pieceCount?:string}>;corrections:string[]};
type Request = {sourceSha256:string;staging:{mappingVersion:string;siteCodes:string[];rows:Row[]}};
import { registerClientImport, getClientImportStatus } from "../src/services/client-import-manifest.service";

// Dynamic service import permits the red phase before BullMQ is installed.
// This is an internal queue contract, not an HTTP API. Queue payloads contain
// only authenticated principal identifiers and registered manifest/batch IDs.
type BatchResult = Pick<ClientImportResult,"batchId"|"replayed"|"insertedProducts"|"insertedMovements">;
type Producer = {
  enqueue: (principal:Principal,manifestId:string,index:number)=>Promise<string>;
  wait: (jobId:string,timeoutMs:number)=>Promise<BatchResult>;
  close: ()=>Promise<void>;
};
type Worker = {close:()=>Promise<void>};
type Contract = {
  createClientImportQueue: (options:{queueName:string})=>Promise<Producer>;
  startClientImportWorker: (options:{queueName:string;afterCommit?:(result:BatchResult)=>Promise<void>})=>Promise<Worker>;
};
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
const product=(code:string,steel=false):PreviewProduct=>({code,name:`Synthetic ${code}`,category:"Synthetic",baseUnit:"KG",tracksPieces:steel,hsnCode:"001234",units:steel?[{unitCode:"TONNE",numerator:"1000",denominator:"1"}]:[{unitCode:"BAG",numerator:"50",denominator:"1"}]});
assert.equal(env.redis.host,"127.0.0.1");
assert.equal(env.redis.port,6379);
assert.ok(!process.env.REDIS_URL?.trim());

test("BullMQ import jobs recover committed batches, recheck authorization and preserve tenant isolation",{timeout:240000},async()=>{
  let producer:Producer|undefined, worker:Worker|undefined;
  try {
    assert.ok(existsSync(resolve(process.cwd(),"src/queues/client-import.queue.ts")),"Client import queue service must exist (TDD red phase)");
    const modulePath="../src/queues/client-import.queue.ts";
    const mod=await import(modulePath) as Contract;
    assert.equal(typeof mod.createClientImportQueue,"function");
    assert.equal(typeof mod.startClientImportWorker,"function");
    const db=await prisma.$queryRaw<Array<{database:string}>>`SELECT current_database() AS database`;
    assert.equal(db[0]?.database,"stockroom_auth_ledger_test");
    const run=randomUUID();
    const company=await prisma.company.create({data:{name:`Synthetic queue ${run}`}});
    const foreign=await prisma.company.create({data:{name:`Synthetic foreign queue ${run}`}});
    const a=await prisma.site.create({data:{companyId:company.id,code:`A-${run}`,name:"Synthetic A"}});
    const b=await prisma.site.create({data:{companyId:company.id,code:`B-${run}`,name:"Synthetic B"}});
    const fa=await prisma.site.create({data:{companyId:foreign.id,code:a.code,name:"Synthetic foreign A"}});
    const fb=await prisma.site.create({data:{companyId:foreign.id,code:b.code,name:"Synthetic foreign B"}});
    const passwordHash=await hashPassword("Synthetic-Queue-Test-Only!");
    async function staff(label:string,companyId:string,siteIds:string[],role:"ADMINISTRATOR"|"VIEWER",isActive=true):Promise<Principal>{
      const user=await prisma.teamUser.create({data:{companyId,name:`Synthetic ${label}`,email:`queue-${label}-${run}@stockroom.example`,passwordHash,role,isActive}});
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
    const registered=await registerClientImport(admin,request,options);
    const id=registered.manifestId;
    const foreignRegistered=await registerClientImport(other,request,options);
    assert.notEqual(foreignRegistered.manifestId,id);
    assert.deepEqual([registered.totalBatches,registered.completedBatches],[2,0]);
    async function counts(companyId:string){return [await prisma.product.count({where:{companyId}}),await prisma.stockMovement.count({where:{companyId}}),await prisma.clientImportBatch.count({where:{companyId}})];}
    const queueName=`stockroom-import-test-${run}`;
    producer=await mod.createClientImportQueue({queueName});
    for(const actor of [limited,viewer,inactive,{companyId:company.id,actorId:other.actorId}]) await assert.rejects(producer.enqueue(actor,id,0),{code:"FORBIDDEN"});
    await assert.rejects(producer.enqueue(other,id,0),{code:"NOT_FOUND"});
    await assert.rejects(producer.enqueue(admin,id,2),{code:"INVALID_INPUT"});
    await assert.rejects(producer.enqueue(admin,id,1),{code:"CONFLICT"});
    assert.deepEqual(await counts(company.id),[0,0,0]);

    // Queue a job before starting a worker, then revoke the operator. The worker
    // must reauthorize at execution, not trust the authorization at enqueue time.
    const revokedJob=await producer.enqueue(admin,id,0);
    await prisma.teamUser.update({where:{id:admin.actorId},data:{isActive:false}});
    let afterCommitCalls=0;
    let interruptedBatchId:string|undefined;
    worker=await mod.startClientImportWorker({queueName,afterCommit:async result=>{
      afterCommitCalls++;
      // Simulate a real retryable processor failure AFTER the database commit,
      // BEFORE BullMQ can acknowledge completion. Never put this hook in job data.
      if(afterCommitCalls===1){
        assert.equal(result.replayed,false);
        interruptedBatchId=result.batchId;
        throw new Error("Synthetic post-commit processor interruption");
      }
    }});
    await assert.rejects(producer.wait(revokedJob,45000),/FORBIDDEN|administrator|authoriz/i);
    assert.equal(afterCommitCalls,0);
    assert.deepEqual(await counts(company.id),[0,0,0]);
    await prisma.teamUser.update({where:{id:admin.actorId},data:{isActive:true}});

    const job0=await producer.enqueue(admin,id,0);
    const recovered=await producer.wait(job0,90000);
    assert.equal(afterCommitCalls,2,"BullMQ must execute the failed processor again");
    assert.equal(recovered.batchId,interruptedBatchId);
    assert.equal(recovered.replayed,true);
    assert.deepEqual([recovered.insertedProducts,recovered.insertedMovements],[0,0]);
    const partial=await getClientImportStatus(admin,id);
    assert.deepEqual([partial.status,partial.completedBatches,partial.insertedProducts,partial.insertedMovements],["IN_PROGRESS",1,2,3]);
    assert.deepEqual(await counts(company.id),[2,3,1]);
    assert.deepEqual(await counts(foreign.id),[0,0,0]);

    // Stop and restart the worker; committed progress is in PostgreSQL, not RAM.
    await worker.close(); worker=undefined;
    const [job1,job2]=await Promise.all([producer.enqueue(admin,id,1),producer.enqueue(admin,id,1)]);
    assert.notEqual(job1,job2,"Independent delivery attempts must get independent queue IDs");
    assert.deepEqual(await counts(company.id),[2,3,1]);
    worker=await mod.startClientImportWorker({queueName});
    const results=await Promise.all([producer.wait(job1,90000),producer.wait(job2,90000)]);
    assert.equal(results[0]!.batchId,results[1]!.batchId);
    assert.deepEqual(results.map(r=>r.replayed).sort(),[false,true]);
    const complete=await getClientImportStatus(admin,id);
    assert.deepEqual([complete.status,complete.completedBatches,complete.insertedProducts,complete.insertedMovements],["COMPLETED",2,4,4]);
    assert.deepEqual(await counts(company.id),[4,4,2]);
    const total=await prisma.stockMovement.aggregate({where:{companyId:company.id},_sum:{quantity:true,pieceDelta:true}});
    assert.equal(total._sum.quantity?.toFixed(3),"240.800");
    assert.equal(total._sum.pieceDelta,12n);
    const repeatedJob=await producer.enqueue(admin,id,0);
    const repeated=await producer.wait(repeatedJob,45000);
    assert.equal(repeated.replayed,true);
    assert.equal(repeated.batchId,recovered.batchId);
    assert.deepEqual(await counts(company.id),[4,4,2]);

    const foreignJob=await producer.enqueue(other,foreignRegistered.manifestId,0);
    const foreignResult=await producer.wait(foreignJob,45000);
    assert.equal(foreignResult.replayed,false);
    assert.notEqual(foreignResult.batchId,recovered.batchId);
    assert.deepEqual(await counts(foreign.id),[2,3,1]);
    assert.deepEqual(await counts(company.id),[4,4,2]);
    console.log("BullMQ verified: revoked operator refused; post-commit retry replayed; worker restart and duplicate delivery safe; 240.800 KG / 12 steel pieces; tenant isolation");
  } finally {
    // Close only this test's resources. Never FLUSHDB, delete shared keys, or
    // delete immutable inventory fixtures. The unique queue name isolates tests.
    try { if(worker) await worker.close(); }
    finally { try { if(producer) await producer.close(); } finally { await prisma.$disconnect(); } }
  }
});
