import { Router } from "express";
import { prisma } from "../config/prisma";
import { getAuthContext, requireAuth } from "../middleware/auth.middleware";
import type { Prisma } from "../generated/prisma/client";

import { BASE_RATIO } from "../services/ledger-quantity";
import { formatBaseMilli, toBaseMilli, UnitConversionError } from "../services/unit-conversion";

const router = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
class OffcutError extends Error {
  constructor(public readonly status: 400 | 403 | 404 | 409, message: string) { super(message); }
}
function uuid(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new OffcutError(400, "Invalid ID");
  return value.toLowerCase();
}
function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.trim().length > 128 || value.includes("\u0000")) throw new OffcutError(400, `Invalid ${field}`);
  return value.trim();
}
function integer(value: unknown, fallback: number, min: number, max: number, field: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d{1,10}$/.test(value)) throw new OffcutError(400, `Invalid ${field}`);
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new OffcutError(400, `Invalid ${field}`);
  return n;
}
type Row = {
  id: string; cut_id: string; parent_offcut_id: string | null; company_id: string; product_id: string; site_id: string; site_code: string; item_code: string;
  reference: string; created_at: Date; length_mm: number; weight_kg: { toFixed(n: number): string }; location: string; status: string; minimum_usable_length_mm: number | null;
  product_active: boolean; site_active: boolean; tracks_pieces: boolean; base_unit: string; availability: string; issuance: unknown; recut: unknown;
};
function serialize(row: Row) {
  return { id: row.id, cutId: row.cut_id, parentOffcutId: row.parent_offcut_id, companyId: row.company_id, productId: row.product_id,
    siteId: row.site_id, siteCode: row.site_code, itemCode: row.item_code, reference: row.reference, createdAt: row.created_at,
    lengthMm: row.length_mm, weightKg: row.weight_kg.toFixed(3), location: row.location, status: row.status,
    minimumUsableLengthMm: row.minimum_usable_length_mm, availability: row.availability, issuance: row.issuance, recut: row.recut };
}
function sendError(error: unknown, res: import("express").Response) {
  if (error instanceof OffcutError) { res.status(error.status).json({ error: error.message }); return; }
  if (error instanceof UnitConversionError) { res.status(400).json({ error: error.message }); return; }
  if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
    res.status(409).json({ error: "Offcut already consumed or reference already used" }); return;
  }
  console.error("Offcut operation failed", error instanceof Error ? error.name : "Unknown error");
  res.status(500).json({ error: "Internal server error" });
}
const options = { isolationLevel: "RepeatableRead" as const, maxWait: 10000, timeout: 15000 };
const writeOptions = { isolationLevel: "ReadCommitted" as const, maxWait: 10000, timeout: 25000 };
async function load(tx: Prisma.TransactionClient, companyId: string, id: string): Promise<Row> {
  const rows = await tx.$queryRaw<Row[]>`SELECT * FROM offcut_inventory WHERE company_id=${companyId}::uuid AND id=${id}::uuid`;
  const row = rows[0];
  if (!row) throw new OffcutError(404, "Offcut not found");
  return row;
}
async function source(tx: Prisma.TransactionClient, companyId: string, actorId: string, id: string) {
  const key = JSON.stringify(["stockroom:offcut:issue:v1", companyId, id]);
  await tx.$queryRaw<Array<{locked:number}>>`SELECT 1::integer AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}::text,0::bigint))`;
  const row = await load(tx, companyId, id);
  const actor = await tx.teamUser.findFirst({ where: { id: actorId, companyId, isActive: true, role: { in: ["ADMINISTRATOR","YARD_SUPERVISOR"] }, siteAccess: { some: { siteId: row.site_id } } }, select: { id: true } });
  if (!actor) throw new OffcutError(403, "Offcut consumption access denied");
  if (!row.product_active || !row.site_active || !row.tracks_pieces || row.base_unit !== "KG" || row.availability !== "AVAILABLE" || row.minimum_usable_length_mm === null) throw new OffcutError(409, "Offcut is not available for consumption");
  return { row, actor, threshold: row.minimum_usable_length_mm };
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new OffcutError(400,"Invalid offcut data");
  return value as Record<string, unknown>;
}
function requiredText(value: unknown, field: string): string {
  const text = optionalText(value,field); if (text === undefined) throw new OffcutError(400,`Missing ${field}`); return text;
}
function length(value: unknown, zero=false): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < (zero?0:1) || value > 2147483647) throw new OffcutError(400,"Invalid length");
  return value;
}
function weight(value: unknown, zero=false): bigint {
  if (typeof value !== "string" || !/^\d{1,18}(?:\.\d{1,3})?$/.test(value)) throw new OffcutError(400,"Invalid weight");
  const n = toBaseMilli(value, BASE_RATIO);
  if (n < (zero?0n:1n)) throw new OffcutError(400,"Invalid weight");
  return n;
}
function parseRecut(data: Record<string,unknown>) {
  if (!Array.isArray(data.issuedPieces) || data.issuedPieces.length < 1 || data.issuedPieces.length > 50) throw new OffcutError(400,"Provide 1 to 50 issued pieces");
  const pieces = data.issuedPieces.map((raw:unknown)=>{const p=record(raw);return {lengthMm:length(p.lengthMm),weight:weight(p.weightKg)};});
  const r=record(data.remainder), l=record(data.cuttingLoss);
  const remainderLengthMm=length(r.lengthMm), remainderWeight=weight(r.weightKg), remainderLocation=requiredText(r.location,"remainder location");
  const lossLengthMm=length(l.lengthMm,true), lossWeight=weight(l.weightKg,true);
  if ((lossLengthMm===0)!==(lossWeight===0n)) throw new OffcutError(400,"Loss length and weight must both be zero or both positive");
  return { issuedPieces:pieces.map(p=>({lengthMm:p.lengthMm,weightKg:formatBaseMilli(p.weight)})), remainderLengthMm,remainderWeightKg:formatBaseMilli(remainderWeight),remainderLocation,lossLengthMm,lossWeightKg:formatBaseMilli(lossWeight),
    totalLength:pieces.reduce((s,p)=>s+p.lengthMm,0)+remainderLengthMm+lossLengthMm,totalWeight:pieces.reduce((s,p)=>s+p.weight,0n)+remainderWeight+lossWeight };
}
router.get("/", requireAuth, async (req,res): Promise<void> => {
  try {
    const {user}=getAuthContext(res);
    const productId=uuid(req.query.productId),siteCode=optionalText(req.query.siteId,"site code"),location=optionalText(req.query.location,"location");
    const minimum=integer(req.query.minLengthMm,1,1,2147483647,"minimum length"),limit=integer(req.query.limit,100,1,200,"limit"),offset=integer(req.query.offset,0,0,1000000,"offset");
    const status=req.query.status;
    if (status!==undefined && status!=="USABLE" && status!=="SCRAP" && status!=="PENDING_CLASSIFICATION") throw new OffcutError(400,"Invalid classification status");
    const filter=status??null;
    const result=await prisma.$transaction(async tx=>{
      const product=await tx.product.findFirst({where:{id:productId,companyId:user.companyId},select:{id:true}});
      if(!product) throw new OffcutError(404,"Product not found");
      const site=siteCode===undefined?undefined:await tx.site.findFirst({where:{code:siteCode,companyId:user.companyId},select:{id:true}});
      if(siteCode!==undefined&&!site) throw new OffcutError(404,"Site not found");
      const siteId=site?.id??null, rack=location??null;
      const rows=await tx.$queryRaw<Row[]>`SELECT * FROM offcut_inventory WHERE company_id=${user.companyId}::uuid AND product_id=${productId}::uuid
        AND availability NOT IN ('ISSUED','RECUT') AND length_mm>=${minimum}::integer AND (${siteId}::uuid IS NULL OR site_id=${siteId}::uuid)
        AND (${rack}::text IS NULL OR location=${rack}::text) AND ((${filter}::text IS NULL AND status IN ('USABLE','PENDING_CLASSIFICATION')) OR status=${filter}::text)
        ORDER BY length_mm,id LIMIT ${limit+1}::integer OFFSET ${offset}::integer`;
      const hasMore=rows.length>limit;
      return {offcuts:rows.slice(0,limit).map(serialize),pagination:{offset,limit,hasMore,nextOffset:hasMore?offset+limit:null}};
    },options);
    res.set("Cache-Control","no-store").status(200).json(result);
  }catch(error){sendError(error,res);}
});
router.get("/recommendations",requireAuth,async(req,res):Promise<void>=>{
  try{
    const {user}=getAuthContext(res); const productId=uuid(req.query.productId),siteCode=requiredText(req.query.siteId,"site code");
    if(req.query.requiredLengthMm===undefined) throw new OffcutError(400,"Required length missing");
    const requiredLengthMm=integer(req.query.requiredLengthMm,0,1,2147483647,"required length"),limit=integer(req.query.limit,5,1,20,"limit");
    const result=await prisma.$transaction(async tx=>{
      const product=await tx.product.findFirst({where:{id:productId,companyId:user.companyId,isActive:true},select:{id:true}});
      if(!product) throw new OffcutError(404,"Product not found");
      const site=await tx.site.findFirst({where:{code:siteCode,companyId:user.companyId,isActive:true},select:{id:true}});
      if(!site) throw new OffcutError(404,"Site not found");
      const rows=await tx.$queryRaw<Row[]>`SELECT * FROM offcut_inventory WHERE company_id=${user.companyId}::uuid AND product_id=${product.id}::uuid AND site_id=${site.id}::uuid
        AND availability='AVAILABLE' AND product_active AND site_active AND tracks_pieces AND base_unit='KG' AND length_mm>=${requiredLengthMm}::integer ORDER BY length_mm,id LIMIT ${limit}::integer`;
      const recommendations=rows.map(row=>({...serialize(row),excessLengthMm:row.length_mm-requiredLengthMm}));
      return {requiredLengthMm,recommendedOffcutId:recommendations[0]?.id??null,recommendations};
    },options); res.set("Cache-Control","no-store").status(200).json(result);
  }catch(error){sendError(error,res);}
});
router.post("/:id/issue",requireAuth,async(req,res):Promise<void>=>{
  try{
    const {user}=getAuthContext(res),id=uuid(req.params.id),data=record(req.body),reference=requiredText(data.reference,"reference"),reason=requiredText(data.reason,"reason");
    const result=await prisma.$transaction(async tx=>{
      const {row,actor}=await source(tx,user.companyId,user.id,id);
      if(await tx.offcutIssuance.findFirst({where:{companyId:user.companyId,reference},select:{id:true}})) throw new OffcutError(409,"Issuance reference already used");
      await tx.offcutIssuance.create({data:{companyId:user.companyId,cutId:row.parent_offcut_id===null?id:null,recutId:row.parent_offcut_id===null?null:id,reference,reason,issuedById:actor.id,lengthMm:row.length_mm,weightKg:row.weight_kg.toFixed(3)}});
      return serialize(await load(tx,user.companyId,id));
    },writeOptions); res.set("Cache-Control","no-store").status(201).json({offcut:result});
  }catch(error){sendError(error,res);}
});
router.post("/:id/recut",requireAuth,async(req,res):Promise<void>=>{
  try{
    const {user}=getAuthContext(res),id=uuid(req.params.id),data=record(req.body),reference=requiredText(data.reference,"reference"),reason=requiredText(data.reason,"reason");
    const result=await prisma.$transaction(async tx=>{
      const {row,actor,threshold}=await source(tx,user.companyId,user.id,id);
      if(await tx.offcutRecut.findFirst({where:{companyId:user.companyId,reference},select:{id:true}})) throw new OffcutError(409,"Recut reference already used");
      const {totalLength,totalWeight,...measurements}=parseRecut(data);
      if(totalLength!==row.length_mm || totalWeight!==toBaseMilli(row.weight_kg.toFixed(3),BASE_RATIO)) throw new OffcutError(400,"Recutting length and weight must reconcile exactly");
      const recut=await tx.offcutRecut.create({data:{companyId:user.companyId,rootCutId:row.cut_id,sourceId:id,reference,reason,recutById:actor.id,minimumUsableLengthMm:threshold,...measurements},select:{id:true}});
      return {offcut:serialize(await load(tx,user.companyId,id)),remainder:serialize(await load(tx,user.companyId,recut.id))};
    },writeOptions); res.set("Cache-Control","no-store").status(201).json(result);
  }catch(error){sendError(error,res);}
});
router.get("/:id",requireAuth,async(req,res):Promise<void>=>{
  try{const {user}=getAuthContext(res); const row=await load(prisma,user.companyId,uuid(req.params.id)); res.set("Cache-Control","no-store").status(200).json({offcut:serialize(row)});}
  catch(error){sendError(error,res);}
});
export default router;
