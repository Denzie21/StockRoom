import { Router } from "express";
import { prisma } from "../config/prisma";
import { requireAuth, getAuthContext } from "../middleware/auth.middleware";
import type { Prisma } from "../generated/prisma/client";

export const receiptCostRoutes = Router();
export const damagedStockRoutes = Router();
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
  if (typeof e === "object" && e !== null && "code" in e && e.code === "P2002") { res.status(409).json({ error: "Receipt cost already recorded" }); return; }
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
type ReportRow = {productId: string; itemCode: string; productName: string; siteId: string; category: string; baseUnit: string; toGrade: string; baseQuantity: string};
damagedStockRoutes.get("/", requireAuth, async (req,res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const siteCode = req.query.siteId === undefined ? null : field(req.query.siteId, "site code");
    const category = req.query.category === undefined ? null : field(req.query.category, "category", 200);
    const asOf = cutoff(req.query.asOf);
    const result = await prisma.$transaction(async tx => {
      if (siteCode !== null && !await tx.site.findFirst({ where: { companyId: user.companyId, code: siteCode }, select: { id: true } })) throw new CostError(404, "Site not found");
      // Aggregate immutable regrades, using current catalog names/categories until category snapshots exist.
      // No receipt costs are joined: the receipt-to-damaged-stock allocation policy is unresolved.
      const rows = await tx.$queryRaw<ReportRow[]>`
        SELECT r.product_id::text AS "productId", r.item_code AS "itemCode", p.name AS "productName",
               r.site_code AS "siteId", p.category AS category, r.base_unit AS "baseUnit",
               r.to_grade AS "toGrade", SUM(r.base_quantity)::text AS "baseQuantity"
          FROM stock_regrades r
          JOIN products p ON p.id=r.product_id AND p.company_id=r.company_id
          JOIN sites s ON s.id=r.site_id AND s.company_id=r.company_id
         WHERE r.company_id=${user.companyId}::uuid AND r.created_at <= ${asOf}::timestamptz
           AND (${siteCode}::text IS NULL OR r.site_code=${siteCode}::text)
           AND (${category}::text IS NULL OR p.category=${category}::text)
         GROUP BY r.product_id,r.item_code,p.name,r.site_code,p.category,r.base_unit,r.to_grade
         ORDER BY r.site_code,p.category,r.item_code,r.product_id,r.base_unit,r.to_grade
         LIMIT 10001`;
      if (rows.length > 10000) throw new CostError(409, "Report too large; narrow site or category filter");
      return rows.map(row => ({ ...row, acquisitionCostInr: null,
        carryingValueInr: row.toGrade === "SCRAP" ? "0.00" : null,
        valuationStatus: row.toGrade === "SCRAP" ? "SCRAP_ZERO" : "UNALLOCATED" }));
    }, readOptions);
    res.set("Cache-Control", "no-store").json({ asOf: asOf.toISOString(), rows: result });
  } catch(e) { fail(e,res); }
});
