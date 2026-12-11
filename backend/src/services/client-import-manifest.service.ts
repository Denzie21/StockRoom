import { prisma } from "../config/prisma";
import type { Prisma } from "../generated/prisma/client";
import { planClientImport, type ImportPlanRequest, type ImportPlanBatch } from "./client-import-plan.service";
import { persistClientImport, type ClientImportResult } from "./client-import-persistence.service";
import { previewClientImport, type ImportPreview } from "./client-import-preview.service";

type Principal = {companyId:string; actorId:string};
type Options = {maxRowsPerBatch:number;expectedPlanSha256?:string};
type Manifest = Prisma.ClientImportManifestGetPayload<{}>;
export type ClientImportState = {
  manifestId:string; sourceSha256:string; planSha256:string;
  status:"PENDING"|"IN_PROGRESS"|"COMPLETED"; totalBatches:number; completedBatches:number;
  insertedProducts:number; insertedMovements:number; preview:ImportPreview;
  batches:Array<{index:number;status:"PENDING"|"COMMITTED";batchId:string|null}>;
};
export class ClientImportManifestError extends Error {
  constructor(public readonly code:"FORBIDDEN"|"NOT_FOUND"|"CONFLICT"|"INVALID_INPUT",message:string){super(message);}
}
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function checkPrincipal(p:Principal):void {
  if (!p || typeof p.companyId!=="string" || typeof p.actorId!=="string" || !UUID.test(p.companyId)||!UUID.test(p.actorId)) throw new ClientImportManifestError("FORBIDDEN","Authorized administrator required");
}
function json(value:unknown):Prisma.InputJsonValue {return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;}
function conflict(message:string):never {throw new ClientImportManifestError("CONFLICT",message);}
async function authorize(tx:Prisma.TransactionClient,p:Principal,siteCodes:string[]):Promise<void>{
  const actor=await tx.$queryRaw<Array<{id:string}>>`SELECT id::text FROM team_users WHERE id=${p.actorId}::uuid AND company_id=${p.companyId}::uuid AND is_active AND role='ADMINISTRATOR' FOR SHARE`;
  if(actor.length!==1) throw new ClientImportManifestError("FORBIDDEN","Active company administrator required");
  const assigned=await tx.$queryRaw<Array<{code:string}>>`
    SELECT s.code FROM sites s JOIN user_sites us ON us.site_id=s.id AND us.user_id=${p.actorId}::uuid
    WHERE s.company_id=${p.companyId}::uuid AND s.is_active AND s.code IN (SELECT jsonb_array_elements_text(${JSON.stringify(siteCodes)}::jsonb))
    ORDER BY s.code FOR SHARE OF s,us`;
  if(assigned.length!==siteCodes.length) throw new ClientImportManifestError("FORBIDDEN","All selected sites must be active, assigned and in the company");
}
async function loadManifest(tx:Prisma.TransactionClient,p:Principal,id:string):Promise<Manifest>{
  if(typeof id!=="string"||!UUID.test(id)) throw new ClientImportManifestError("INVALID_INPUT","Invalid manifest ID");
  const row=await tx.clientImportManifest.findFirst({where:{id,companyId:p.companyId}});
  if(!row) throw new ClientImportManifestError("NOT_FOUND","Manifest not found");
  await authorize(tx,p,row.siteCodes);
  return row;
}
function definitions(row:Manifest):ImportPlanBatch[]{
  const batches=row.plan as unknown as ImportPlanBatch[];
  if(!Array.isArray(batches)||batches.length!==row.totalBatches||batches.some((b,i)=>b.index!==i)) conflict("Stored manifest batch definitions are inconsistent");
  return batches;
}
async function state(tx:Prisma.TransactionClient,row:Manifest):Promise<ClientImportState>{
  const batches=definitions(row);
  const audits=batches.length?await tx.clientImportBatch.findMany({where:{companyId:row.companyId,sourceSha256:{in:batches.map(b=>b.sourceSha256)}},select:{id:true,sourceSha256:true,payloadSha256:true,mappingVersion:true,siteCodes:true,insertedProducts:true,insertedMovements:true}}):[];
  const bySource=new Map(audits.map(a=>[a.sourceSha256,a]));
  let completedBatches=0, insertedProducts=0, insertedMovements=0, gap=false;
  const progress:ClientImportState["batches"]=batches.map(b=>{
    const a=bySource.get(b.sourceSha256);
    if(!a){gap=true;return {index:b.index,status:"PENDING",batchId:null};}
    if(gap) conflict("Committed batch exists after an incomplete earlier batch");
    if(a.payloadSha256!==b.payloadSha256||a.mappingVersion!==row.mappingVersion||JSON.stringify(a.siteCodes)!==JSON.stringify(row.siteCodes)) conflict("Committed batch does not match registered plan");
    const expected=previewClientImport(b.staging);
    const accepted=expected.rows.filter(r=>r.status!=="excluded");
    const movements=accepted.reduce((n,r)=>n+r.openingBalances.filter(x=>x.shouldPost).length,0);
    if(accepted.length!==b.staging.rows.length||a.insertedProducts!==accepted.length||a.insertedMovements!==movements) conflict("Committed batch counts do not reconcile with registered plan");
    completedBatches++;insertedProducts+=a.insertedProducts;insertedMovements+=a.insertedMovements;
    return {index:b.index,status:"COMMITTED",batchId:a.id};
  });
  return {manifestId:row.id,sourceSha256:row.sourceSha256,planSha256:row.planSha256,status:completedBatches===row.totalBatches?"COMPLETED":completedBatches===0?"PENDING":"IN_PROGRESS",totalBatches:row.totalBatches,completedBatches,insertedProducts,insertedMovements,preview:row.preview as unknown as ImportPreview,batches:progress};
}
const writeOptions={isolationLevel:"ReadCommitted",maxWait:30000,timeout:120000} as const;
const readOptions={isolationLevel:"RepeatableRead",maxWait:30000,timeout:120000} as const;
// Trusted internal entry point: principal must come from an authenticated operator.
// Register during controlled provisioning, never expose this function as an unauthenticated route.
export async function registerClientImport(p:Principal,request:ImportPlanRequest,options:Options):Promise<ClientImportState & {replayed:boolean}>{
  checkPrincipal(p);
  return prisma.$transaction(async tx=>{
    const key=JSON.stringify(["stockroom:client-import:v1",p.companyId]);
    await tx.$queryRaw`SELECT 1::integer AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}::text,0::bigint))`;
    const activeSiteCount=await tx.site.count({where:{companyId:p.companyId,isActive:true}});
    // Validate the entire plan on the server; caller cannot submit a forged batch definition.
    let plan:ReturnType<typeof planClientImport>, siteCodes:string[];
    try{
      plan=planClientImport(request,{maxRowsPerBatch:options.maxRowsPerBatch,activeSiteCount});
      siteCodes=(request.staging as {siteCodes:string[]}).siteCodes.slice();
    }catch(e){throw new ClientImportManifestError("INVALID_INPUT",e instanceof Error?e.message:"Invalid staging plan");}
    await authorize(tx,p,siteCodes);
    if(options.expectedPlanSha256!==undefined &&
       options.expectedPlanSha256!==plan.planSha256)
      conflict("Approved plan fingerprint does not match server plan");
    const existing=await tx.clientImportManifest.findUnique({where:{companyId_sourceSha256:{companyId:p.companyId,sourceSha256:plan.sourceSha256}}});
    if(existing){
      if(existing.planSha256!==plan.planSha256) conflict("Source already registered with a different plan");
      return {...await state(tx,existing),replayed:true};
    }
    // Do not adopt prior standalone batches as a newly approved dataset.
    const prior=await tx.clientImportBatch.findFirst({where:{companyId:p.companyId,sourceSha256:{in:[plan.sourceSha256,...plan.batches.map(b=>b.sourceSha256)]}},select:{id:true}});
    if(prior) conflict("Existing import audit requires reconciliation before registration");
    const row=await tx.clientImportManifest.create({data:{companyId:p.companyId,sourceSha256:plan.sourceSha256,planSha256:plan.planSha256,mappingVersion:plan.preview.mappingVersion,recordedById:p.actorId,siteCodes,preview:json(plan.preview),plan:json(plan.batches),totalBatches:plan.batches.length}});
    return {...await state(tx,row),replayed:false};
  },writeOptions);
}
export async function getClientImportStatus(p:Principal,manifestId:string):Promise<ClientImportState>{
  checkPrincipal(p);
  return prisma.$transaction(async tx=>state(tx,await loadManifest(tx,p,manifestId)),readOptions);
}
export async function processClientImportBatch(p:Principal,manifestId:string,index:number):Promise<ClientImportResult>{
  checkPrincipal(p);
  const batch=await prisma.$transaction(async tx=>{
    const row=await loadManifest(tx,p,manifestId);
    const batches=definitions(row);
    if(!Number.isSafeInteger(index)||index<0||index>=batches.length) throw new ClientImportManifestError("INVALID_INPUT","Invalid batch index");
    const current=await state(tx,row);
    if(index>current.completedBatches) conflict("Earlier batch must commit first");
    return batches[index]!;
  },readOptions);
  // No enclosing transaction or held advisory lock here: persistence obtains the same
  // tenant lock itself, rechecks authorization, and atomically commits or replays.
  // A previously committed prefix cannot disappear because batch audits are immutable.
  return persistClientImport(p,batch);
}


export async function getClientImportPlanningPolicy(
  p: Principal,
  siteCodes: string[],
  maxRowsPerBatch: number
) {
  checkPrincipal(p);

  if (
    !Array.isArray(siteCodes) ||
    siteCodes.length > 128 ||
    siteCodes.some(code =>
      typeof code !== "string" ||
      !code.trim() ||
      code.length > 1000
    ) ||
    new Set(siteCodes).size !== siteCodes.length ||
    !Number.isSafeInteger(maxRowsPerBatch) ||
    maxRowsPerBatch < 1 ||
    maxRowsPerBatch > 200
  ) {
    throw new ClientImportManifestError(
      "INVALID_INPUT",
      "Invalid import planning policy"
    );
  }

  return prisma.$transaction(async tx => {
    await authorize(tx, p, siteCodes);

    const activeSiteCount = await tx.site.count({
      where: {
        companyId: p.companyId,
        isActive: true
      }
    });

    return {
      maxRowsPerBatch,
      activeSiteCount
    };
  }, readOptions);
}
