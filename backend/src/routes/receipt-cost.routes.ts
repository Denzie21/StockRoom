import { Router } from "express";
import { prisma } from "../config/prisma";
import { requireAuth, getAuthContext } from "../middleware/auth.middleware";
import type { Prisma } from "../generated/prisma/client";

export const receiptCostRoutes = Router();
export const damagedStockRoutes = Router();
export const regradeCostAllocationRoutes = Router();
class CostError extends Error {
  constructor(public readonly status: 400 | 403 | 404 | 409, message: string) { super(message); }
}
function field(value: unknown, name: string, max = 128): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max || value.includes("\u0000")) throw new CostError(400, `Invalid ${name}`);
  return value.trim();
}
function uuid(value: unknown): string {
  const s = field(value, "receipt line ID");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) throw new CostError(400, "Invalid receipt line ID");
  return s.toLowerCase();
}
function money(value: unknown): string {
  if (typeof value !== "string" || !/^\d{1,16}(?:\.\d{1,2})?$/.test(value)) throw new CostError(400, "Cost must be a non-negative INR decimal with at most two decimal places");
  const [whole, fraction = ""] = value.split(".");
  return `${BigInt(whole!).toString()}.${fraction.padEnd(2, "0")}`;
}
function fail(e: unknown, res: import("express").Response) {
  if (e instanceof CostError) { res.status(e.status).json({ error: e.message }); return; }
  if (typeof e === "object" && e !== null && "code" in e && e.code === "P2002") { res.status(409).json({ error: "Duplicate cost record or allocation" }); return; }
  console.error("Receipt costing or damaged-stock query failed");
  res.status(500).json({ error: "Internal server error" });
}
function serialize<T extends {totalCostInr: {toFixed(n: number): string}}>(row: T) {
  return { ...row, totalCostInr: row.totalCostInr.toFixed(2) };
}
function receiptScope(id: string, companyId: string): Prisma.ReceiptLineWhereInput {
  return { id, receipt: { purchaseOrder: { companyId, destinationSite: { companyId } } }, movement: { companyId }, purchaseOrderLine: { product: { companyId } } };
}
const readOptions = { isolationLevel: "RepeatableRead" as const, maxWait: 10000, timeout: 15000 };
receiptCostRoutes.post("/", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const body = req.body ?? {};
    const receiptLineId = uuid(body.receiptLineId);
    const totalCostInr = money(body.totalCostInr);
    const invoiceReference = field(body.invoiceReference, "invoice reference", 200);
    const result = await prisma.$transaction(async tx => {
      const line = await tx.receiptLine.findFirst({ where: receiptScope(receiptLineId, user.companyId), select: { receipt: { select: { purchaseOrder: { select: { destinationSiteId: true } } } } } });
      if (!line) throw new CostError(404, "Receipt line not found");
      const siteId = line.receipt.purchaseOrder.destinationSiteId;
      const actor = await tx.teamUser.findFirst({ where: { id: user.id, companyId: user.companyId, isActive: true, role: "ADMINISTRATOR", siteAccess: { some: { siteId, site: { companyId: user.companyId, isActive: true } } } }, select: { id: true } });
      if (!actor) throw new CostError(403, "Administrator access to receipt site required");
      return tx.receiptCost.create({ data: { companyId: user.companyId, receiptLineId, totalCostInr, invoiceReference, recordedById: actor.id } });
    }, { isolationLevel: "ReadCommitted", maxWait: 10000, timeout: 25000 });
    res.set("Cache-Control", "no-store").status(201).json({ receiptCost: serialize(result) });
  } catch(e) { fail(e,res); }
});
receiptCostRoutes.get("/:receiptLineId", requireAuth, async (req,res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const receiptLineId = uuid(req.params.receiptLineId);
    const result = await prisma.$transaction(async tx => {
      const line = await tx.receiptLine.findFirst({ where: receiptScope(receiptLineId, user.companyId), select: { id: true } });
      if (!line) throw new CostError(404, "Receipt line not found");
      const cost = await tx.receiptCost.findFirst({ where: { receiptLineId, companyId: user.companyId } });
      return cost ? serialize(cost) : null;
    }, readOptions);
    res.set("Cache-Control", "no-store").json({ receiptCost: result });
  } catch(e) { fail(e,res); }
});
function cutoff(value: unknown): Date {
  if (value === undefined) return new Date();
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) throw new CostError(400, "asOf must be a UTC ISO timestamp with milliseconds");
  const d = new Date(value);
  if (!Number.isFinite(d.getTime()) || d.toISOString() !== value) throw new CostError(400, "Invalid asOf timestamp");
  return d;
}
type ReportRow = {sourceKind: "ORDINARY_REGRADE" | "STEEL_REGRADE" | "SCRAP_OFFCUT"; pieceCount: string | null; offcutCount: string | null; productId: string; itemCode: string; productName: string; siteId: string; category: string; baseUnit: string; toGrade: string; baseQuantity: string; acquisitionCostInr: string | null; carryingValueInr: string | null; valuationStatus: string};
damagedStockRoutes.get("/", requireAuth, async (req,res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const siteCode = req.query.siteId === undefined ? null : field(req.query.siteId, "site code");
    const category = req.query.category === undefined ? null : field(req.query.category, "category", 200);
    const asOf = cutoff(req.query.asOf);
    const result = await prisma.$transaction(async tx => {
      if (siteCode !== null && !await tx.site.findFirst({ where: { companyId: user.companyId, code: siteCode }, select: { id: true } })) throw new CostError(404, "Site not found");
      // Aggregate three disjoint sources using current catalog names/categories.
      // Only USABLE offcuts may be issued or recut. Immutable SCRAP remainders are never consumed.
      // The material view includes roots and descendants, with each remainder's original creation timestamp.
      // Only allocations recorded at or before the cutoff contribute to valuation.
      const rows = await tx.$queryRaw<ReportRow[]>`
        SELECT r.product_id::text AS "productId", r.item_code AS "itemCode", p.name AS "productName",
               r.site_code AS "siteId", p.category AS category, r.base_unit AS "baseUnit",
               r.to_grade AS "toGrade", SUM(r.base_quantity)::text AS "baseQuantity",
               'ORDINARY_REGRADE'::text AS "sourceKind", NULL::text AS "pieceCount", NULL::text AS "offcutCount",
               CASE WHEN COUNT(a.id)=COUNT(*) THEN SUM(v.cost)::numeric(30,2)::text ELSE NULL END AS "acquisitionCostInr",
               CASE WHEN r.to_grade='SCRAP' THEN '0.00'
                    WHEN COUNT(a.id)=COUNT(*) THEN SUM(round(v.cost / 2, 2))::numeric(30,2)::text ELSE NULL END AS "carryingValueInr",
               CASE WHEN COUNT(a.id)=COUNT(*) THEN 'ALLOCATED'
                    WHEN COUNT(a.id)>0 THEN 'PARTIALLY_ALLOCATED'
                    WHEN r.to_grade='SCRAP' THEN 'SCRAP_ZERO' ELSE 'UNALLOCATED' END AS "valuationStatus"
          FROM stock_regrades r
          JOIN products p ON p.id=r.product_id AND p.company_id=r.company_id
          JOIN sites s ON s.id=r.site_id AND s.company_id=r.company_id
          LEFT JOIN regrade_cost_allocations a ON a.regrade_id=r.id AND a.company_id=r.company_id AND a.recorded_at <= ${asOf}::timestamptz
          LEFT JOIN LATERAL (SELECT SUM(l.acquisition_cost_inr) AS cost FROM regrade_cost_allocation_lines l WHERE l.allocation_id=a.id) v ON a.id IS NOT NULL
         WHERE r.company_id=${user.companyId}::uuid AND r.created_at <= ${asOf}::timestamptz
           AND (${siteCode}::text IS NULL OR r.site_code=${siteCode}::text)
           AND (${category}::text IS NULL OR p.category=${category}::text)
         GROUP BY r.product_id,r.item_code,p.name,r.site_code,p.category,r.base_unit,r.to_grade
        UNION ALL
        SELECT r.product_id::text, r.item_code, p.name, r.site_code, p.category, r.base_unit,
               r.to_grade, SUM(r.base_quantity)::text,
               'STEEL_REGRADE'::text, SUM(r.piece_count)::text, NULL::text,
               NULL::text, CASE WHEN r.to_grade='SCRAP' THEN '0.00' ELSE NULL END,
               CASE WHEN r.to_grade='SCRAP' THEN 'SCRAP_ZERO' ELSE 'UNALLOCATED' END
          FROM steel_stock_regrades r
          JOIN products p ON p.id=r.product_id AND p.company_id=r.company_id
          JOIN sites s ON s.id=r.site_id AND s.company_id=r.company_id
         WHERE r.company_id=${user.companyId}::uuid AND r.created_at <= ${asOf}::timestamptz
           AND (${siteCode}::text IS NULL OR r.site_code=${siteCode}::text)
           AND (${category}::text IS NULL OR p.category=${category}::text)
         GROUP BY r.product_id,r.item_code,p.name,r.site_code,p.category,r.base_unit,r.to_grade
        UNION ALL
        SELECT m.product_id::text, m.item_code, p.name, m.site_code, p.category, 'KG'::text,
               'SCRAP'::text, SUM(m.weight_kg)::text,
               'SCRAP_OFFCUT'::text, NULL::text, COUNT(*)::text,
               NULL::text, '0.00'::text, 'SCRAP_ZERO'::text
          FROM offcut_material m
          JOIN products p ON p.id=m.product_id AND p.company_id=m.company_id
          JOIN sites s ON s.id=m.site_id AND s.company_id=m.company_id
         WHERE m.company_id=${user.companyId}::uuid AND m.created_at <= ${asOf}::timestamptz
           AND m.status='SCRAP' AND m.length_mm>0 AND m.weight_kg>0
           AND (${siteCode}::text IS NULL OR m.site_code=${siteCode}::text)
           AND (${category}::text IS NULL OR p.category=${category}::text)
         GROUP BY m.product_id,m.item_code,p.name,m.site_code,p.category
         ORDER BY "siteId",category,"itemCode","productId","baseUnit","toGrade","sourceKind"
         LIMIT 10001`;
      if (rows.length > 10000) throw new CostError(409, "Report too large; narrow site or category filter");
      return rows;
    }, readOptions);
    res.set("Cache-Control", "no-store").json({ asOf: asOf.toISOString(), rows: result });
  } catch(e) { fail(e,res); }
});

function milli(value: unknown): bigint {
  if (typeof value !== "string" || !/^\d{1,15}(?:\.\d{1,3})?$/.test(value)) throw new CostError(400,"Invalid allocation quantity");
  const [w,f=""] = value.split(".");
  const n = BigInt(w!) * 1000n + BigInt(f.padEnd(3,"0"));
  if (n <= 0n) throw new CostError(400,"Allocation quantity must be positive");
  return n;
}
function fixed(n: bigint, scale: number): string {
  const base=10n**BigInt(scale);
  return `${n/base}.${(n%base).toString().padStart(scale,"0")}`;
}
function cents(value: string): bigint { return BigInt(value.replace(".","")); }
function allocationJson(row: Prisma.RegradeCostAllocationGetPayload<{include:{lines:true; regrade:{select:{toGrade:true}}}}>) {
  const total=row.lines.reduce((sum,line)=>sum+cents(line.acquisitionCostInr.toFixed(2)),0n);
  const {regrade,lines,...header}=row;
  return {...header, acquisitionCostInr:fixed(total,2), carryingValueInr:fixed(regrade.toGrade==="SCRAP"?0n:(total+1n)/2n,2),
    lines:lines.map(line=>({...line,baseQuantity:line.baseQuantity.toFixed(3),acquisitionCostInr:line.acquisitionCostInr.toFixed(2)}))};
}
const allocationInclude={lines:true,regrade:{select:{toGrade:true}}} as const;
regradeCostAllocationRoutes.post("/",requireAuth,async(req,res):Promise<void>=>{
  try {
    const {user}=getAuthContext(res), body=req.body??{};
    const regradeId=uuid(body.regradeId), evidenceReference=field(body.evidenceReference,"evidence reference",200), reason=field(body.reason,"reason",500);
    if (!Array.isArray(body.lines)||body.lines.length<1||body.lines.length>50) throw new CostError(400,"Provide 1 to 50 allocation lines");
    const lines: Array<{receiptLineId:string; quantity:bigint}> = body.lines.map((line:unknown)=>{
      if (!line||typeof line!=="object"||Array.isArray(line)) throw new CostError(400,"Invalid allocation line");
      const data=line as Record<string,unknown>;
      return {receiptLineId:uuid(data.receiptLineId),quantity:milli(data.quantity)};
    });
    if (new Set(lines.map(l=>l.receiptLineId)).size!==lines.length) throw new CostError(400,"Duplicate receipt line");
    lines.sort((a,b)=>a.receiptLineId.localeCompare(b.receiptLineId));
    const result=await prisma.$transaction(async tx=>{
      const regrade=await tx.stockRegrade.findFirst({where:{id:regradeId,companyId:user.companyId,product:{companyId:user.companyId},site:{companyId:user.companyId}}});
      if (!regrade) throw new CostError(404,"Regrade not found");
      const actor=await tx.teamUser.findFirst({where:{id:user.id,companyId:user.companyId,isActive:true,role:"ADMINISTRATOR",siteAccess:{some:{siteId:regrade.siteId,site:{companyId:user.companyId,isActive:true}}}},select:{id:true}});
      if (!actor) throw new CostError(403,"Administrator access to regrade site required");
      if (lines.reduce((s,l)=>s+l.quantity,0n)!==milli(regrade.baseQuantity.toFixed(3))) throw new CostError(400,"Allocation must equal the complete regrade quantity");
      const lock=JSON.stringify(["stockroom:regrade-cost:v1",user.companyId,regradeId]);
      await tx.$queryRaw`SELECT 1::integer AS locked FROM pg_advisory_xact_lock(hashtextextended(${lock}::text,0::bigint))`;
      if (await tx.regradeCostAllocation.findUnique({where:{regradeId},select:{id:true}})) throw new CostError(409,"Regrade already allocated");
      // Lock all receipt costs in stable order before reading allocation budgets.
      for(const line of lines){
        const receipt=await tx.receiptLine.findFirst({where:receiptScope(line.receiptLineId,user.companyId),include:{receiptCost:true,receipt:{include:{purchaseOrder:true}},purchaseOrderLine:true}});
        if(!receipt) throw new CostError(404,"Receipt line not found");
        if(receipt.receipt.purchaseOrder.destinationSiteId!==regrade.siteId||receipt.purchaseOrderLine.productId!==regrade.productId||receipt.baseUnit!==regrade.baseUnit||receipt.receipt.createdAt>regrade.createdAt) throw new CostError(409,"Receipt does not match regrade material, site or date");
        if(!receipt.receiptCost||receipt.receiptCost.companyId!==user.companyId) throw new CostError(409,"Receipt cost is unknown");
        await tx.$queryRaw`SELECT id FROM receipt_costs WHERE id=${receipt.receiptCost.id}::uuid FOR UPDATE`;
        const used=await tx.regradeCostAllocationLine.aggregate({where:{receiptLineId:line.receiptLineId},_sum:{baseQuantity:true}});
        const usedText=used._sum.baseQuantity?.toFixed(3);
        const consumed=usedText&&usedText!=="0.000"?milli(usedText):0n;
        if(consumed+line.quantity>milli(receipt.receivedBaseQuantity.toFixed(3))) throw new CostError(409,"Receipt allocation quantity exceeded");
      }
      const header=await tx.regradeCostAllocation.create({data:{regradeId,companyId:user.companyId,recordedById:actor.id,evidenceReference,reason}});
      for(const line of lines){
        // The database trigger computes the authoritative cost from cumulative allocated quantity.
        await tx.regradeCostAllocationLine.create({data:{allocationId:header.id,receiptLineId:line.receiptLineId,baseQuantity:fixed(line.quantity,3),acquisitionCostInr:"0.00"}});
      }
      return allocationJson(await tx.regradeCostAllocation.findUniqueOrThrow({where:{id:header.id},include:allocationInclude}));
    },{isolationLevel:"ReadCommitted",maxWait:10000,timeout:30000});
    res.set("Cache-Control","no-store").status(201).json({allocation:result});
  }catch(e){fail(e,res);}
});
regradeCostAllocationRoutes.get("/:id",requireAuth,async(req,res):Promise<void>=>{
  try{
    const {user}=getAuthContext(res);
    const row=await prisma.regradeCostAllocation.findFirst({where:{id:uuid(req.params.id),companyId:user.companyId,regrade:{companyId:user.companyId}},include:allocationInclude});
    if(!row) throw new CostError(404,"Allocation not found");
    res.set("Cache-Control","no-store").json({allocation:allocationJson(row)});
  }catch(e){fail(e,res);}
});
