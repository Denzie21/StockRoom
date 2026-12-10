import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { previewClientImport, type ImportPreview, type PreviewProduct } from "../src/services/client-import-preview.service";

// Synthetic fixtures only. Planning is pure: no Prisma, Redis, or workbook access.
type Row = {rowNumber:number; product:PreviewProduct|null; balances:Array<{siteCode:string;quantity:string;unitCode:string;pieceCount?:string}>; corrections:string[]};
type Staging = {mappingVersion:string;siteCodes:string[];rows:Row[]};
type Request = {sourceSha256:string;staging:Staging};
type Options = {maxRowsPerBatch:number;activeSiteCount:number};
type Batch = {index:number;sourceSha256:string;payloadSha256:string;staging:Staging};
type Plan = {sourceSha256:string;planSha256:string;preview:ImportPreview;batches:Batch[]};
type Planner = (request:Request,options:Options)=>Plan;
const sha = (s:string)=>createHash("sha256").update(s).digest("hex");
const product = (code:string):PreviewProduct=>({code,name:`Synthetic ${code}`,category:"Synthetic",baseUnit:"KG",tracksPieces:false,hsnCode:"001234",units:[{unitCode:"BAG",numerator:"50",denominator:"1"}]});
function row(n:number,code=`SYN-${n}`):Row {return {rowNumber:n,product:product(code),balances:[{siteCode:"A",quantity:"2.001",unitCode:"BAG"},{siteCode:"B",quantity:"0",unitCode:"KG"}],corrections:[]};}
const request = (rows:Row[]):Request=>({sourceSha256:sha("synthetic dataset"),staging:{mappingVersion:"SYNTHETIC-V1",siteCodes:["A","B"],rows}});
const hex = /^[0-9a-f]{64}$/;

test("whole-dataset import planning is deterministic, globally validated and safely bounded", async()=>{
  assert.ok(existsSync(resolve(process.cwd(),"src/services/client-import-plan.service.ts")),"Client import plan service must exist (TDD red phase)");
  const modulePath="../src/services/client-import-plan.service.ts";
  const mod=await import(modulePath) as {planClientImport?:Planner};
  assert.equal(typeof mod.planClientImport,"function");
  const plan=mod.planClientImport!;
  const options={maxRowsPerBatch:2,activeSiteCount:2};
  const rows=[row(2),row(3,"DUP"),row(4),row(5,"dup"),row(6),row(7),row(8)];
  rows[2]!.corrections=["Approved synthetic correction"];
  rows[4]!.balances[1]!.quantity="-1";
  const input=request(rows), before=structuredClone(input);
  const first=plan(input,options);
  assert.deepEqual(input,before,"Planning must not mutate source input");
  assert.equal(first.sourceSha256,input.sourceSha256);
  assert.match(first.planSha256,hex);
  assert.deepEqual(first.preview,previewClientImport(input.staging));
  assert.deepEqual([first.preview.loaded,first.preview.corrected,first.preview.excluded],[3,1,3]);
  assert.deepEqual(first.preview.rows.filter(r=>r.status==="excluded").map(r=>r.rowNumber),[3,5,6]);
  assert.deepEqual(first.batches.map(b=>b.index),[0,1]);
  assert.deepEqual(first.batches.map(b=>b.staging.rows.map(r=>r.rowNumber)),[[2,4],[7,8]],"Duplicate codes spanning candidate batches must both be excluded");
  assert.equal(new Set(first.batches.map(b=>b.sourceSha256)).size,2);
  for(const b of first.batches){
    assert.match(b.sourceSha256,hex);assert.match(b.payloadSha256,hex);
    assert.notEqual(b.sourceSha256,input.sourceSha256);
    assert.equal(b.staging.mappingVersion,input.staging.mappingVersion);
    assert.deepEqual(b.staging.siteCodes,input.staging.siteCodes);
    const p=previewClientImport(b.staging);assert.equal(p.excluded,0);
    assert.ok(b.staging.rows.length<=2);
  }
  assert.deepEqual(plan(structuredClone(input),options),first);
  // Object key ordering must not affect fingerprints. Array order is significant.
  const reordered={staging:{rows:input.staging.rows,siteCodes:input.staging.siteCodes,mappingVersion:input.staging.mappingVersion},sourceSha256:input.sourceSha256};
  assert.deepEqual(plan(reordered,options),first);
  const changed=structuredClone(input);changed.staging.rows[0]!.balances[0]!.quantity="3";
  const changedPlan=plan(changed,options);
  assert.notEqual(changedPlan.planSha256,first.planSha256);
  assert.equal(changedPlan.batches[0]!.sourceSha256,first.batches[0]!.sourceSha256,"Stable chunk identity must not depend on changed payload");
  assert.notEqual(changedPlan.batches[0]!.payloadSha256,first.batches[0]!.payloadSha256);
  const changedExcluded=structuredClone(input);changedExcluded.staging.rows[4]!.balances[1]!.quantity="-2";
  assert.notEqual(plan(changedExcluded,options).planSha256,first.planSha256,"Excluded evidence must also be fingerprinted");
  assert.notEqual(plan(input,{...options,maxRowsPerBatch:3}).planSha256,first.planSha256,"Batch policy changes must invalidate registered plan");
  const other={...input,sourceSha256:sha("other synthetic dataset")};
  assert.notEqual(plan(other,options).batches[0]!.sourceSha256,first.batches[0]!.sourceSha256);
  const invalid=structuredClone(input);invalid.staging.rows[1]!.rowNumber=2;
  assert.throws(()=>plan(invalid,options));
  const incomplete=request([row(2)]);incomplete.staging.rows[0]!.balances.pop();
  assert.throws(()=>plan(incomplete,options),"Accepted rows require complete selected-site coverage");
  assert.throws(()=>plan(input,{maxRowsPerBatch:201,activeSiteCount:2}));
  assert.throws(()=>plan(input,{maxRowsPerBatch:2,activeSiteCount:1}));
  const excluded=request([row(2)]);excluded.staging.rows[0]!.product=null;
  const empty=plan(excluded,options);assert.equal(empty.preview.excluded,1);assert.deepEqual(empty.batches,[]);
  const zero=request([row(2)]);zero.staging.rows[0]!.balances[0]!.quantity="0";
  assert.equal(plan(zero,options).batches.length,1,"Zero-stock products still need persistence");
  // Whole-file scale test; synthetic only. 100 rows per batch = 66 batches.
  const big=request(Array.from({length:6512},(_,i)=>row(i+2)));
  const large=plan(big,{maxRowsPerBatch:100,activeSiteCount:5});
  assert.equal(large.preview.rowCount,6512);assert.equal(large.preview.loaded,6512);
  assert.equal(large.batches.length,66);assert.equal(large.batches.at(-1)!.staging.rows.length,12);
  assert.deepEqual(large.batches.flatMap(b=>b.staging.rows.map(r=>r.rowNumber)),big.staging.rows.map(r=>r.rowNumber));
  for(const b of large.batches){assert.ok(b.staging.rows.length*5<=2000);assert.ok(Buffer.byteLength(JSON.stringify(b.staging),"utf8")<=2_000_000);}
  // 200-row request at 15 active sites must shrink to <= 133 rows per transaction.
  const bounded=plan(request(Array.from({length:201},(_,i)=>row(i+2))),{maxRowsPerBatch:200,activeSiteCount:15});
  assert.ok(bounded.batches.length>=2);
  assert.ok(bounded.batches.every(b=>b.staging.rows.length*15<=2000));
  console.log("Whole-file import plan verified: global duplicate exclusion, deterministic fingerprints, complete site coverage, 6,512 synthetic rows / 66 batches, bounded lock budget");
});
