import { Router } from "express";
import { prisma } from "../config/prisma";
import { getAuthContext, requireAuth } from "../middleware/auth.middleware";
import type { Prisma } from "../generated/prisma/client";

const router = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
class OffcutError extends Error {
  constructor(public readonly status: 400 | 404, message: string) { super(message); }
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
const selection = {
  id: true, companyId: true, productId: true, siteId: true, siteCode: true,
  itemCode: true, reference: true, createdAt: true, remainderLengthMm: true,
  remainderWeightKg: true, remainderLocation: true, remainderStatus: true, minimumUsableLengthMm: true,
} satisfies Prisma.SteelCutSelect;
type OffcutRow = Prisma.SteelCutGetPayload<{ select: typeof selection }>;
function serialize(row: OffcutRow) {
  return { id: row.id, cutId: row.id, companyId: row.companyId, productId: row.productId,
    siteId: row.siteId, siteCode: row.siteCode, itemCode: row.itemCode, reference: row.reference,
    createdAt: row.createdAt, lengthMm: row.remainderLengthMm, weightKg: row.remainderWeightKg.toFixed(3),
    location: row.remainderLocation, status: row.remainderStatus, minimumUsableLengthMm: row.minimumUsableLengthMm };
}
function scope(companyId: string): Prisma.SteelCutWhereInput {
  // Keep historical records, including inactive products/sites, but never cross tenants.
  return { companyId, product: { companyId }, site: { companyId }, remainderLengthMm: { gt: 0 }, remainderWeightKg: { gt: 0 } };
}
function sendError(error: unknown, res: import("express").Response) {
  if (error instanceof OffcutError) { res.status(error.status).json({ error: error.message }); return; }
  console.error("Offcut inventory lookup failed");
  res.status(500).json({ error: "Internal server error" });
}
const options = { isolationLevel: "RepeatableRead" as const, maxWait: 10000, timeout: 15000 };
router.get("/", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const productId = uuid(req.query.productId);
    const siteCode = optionalText(req.query.siteId, "site code");
    const location = optionalText(req.query.location, "location");
    const minimum = integer(req.query.minLengthMm, 1, 1, 2147483647, "minimum length");
    const status = req.query.status;
    if (status !== undefined && status !== "USABLE" && status !== "SCRAP" && status !== "PENDING_CLASSIFICATION") throw new OffcutError(400, "Invalid classification status");
    const classification: Prisma.SteelCutWhereInput = status === undefined ? { remainderStatus: { in: ["USABLE", "PENDING_CLASSIFICATION"] } } : { remainderStatus: status };
    const limit = integer(req.query.limit, 100, 1, 200, "limit");
    const offset = integer(req.query.offset, 0, 0, 1000000, "offset");
    const result = await prisma.$transaction(async tx => {
      const product = await tx.product.findFirst({ where: { id: productId, companyId: user.companyId }, select: { id: true } });
      if (!product) throw new OffcutError(404, "Product not found");
      const site = siteCode === undefined ? undefined : await tx.site.findFirst({ where: { code: siteCode, companyId: user.companyId }, select: { id: true } });
      if (siteCode !== undefined && !site) throw new OffcutError(404, "Site not found");
      const rows = await tx.steelCut.findMany({ where: { ...scope(user.companyId), ...classification, productId,
        remainderLengthMm: { gte: minimum }, ...(site ? { siteId: site.id } : {}),
        ...(location !== undefined ? { remainderLocation: location } : {}) },
        select: selection, orderBy: [{ remainderLengthMm: "asc" }, { id: "asc" }], skip: offset, take: limit + 1 });
      const hasMore = rows.length > limit;
      return { offcuts: rows.slice(0, limit).map(serialize), pagination: { offset, limit, hasMore, nextOffset: hasMore ? offset + limit : null } };
    }, options);
    res.set("Cache-Control", "no-store").status(200).json(result);
  } catch (error) { sendError(error, res); }
});
router.get("/recommendations", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const productId = uuid(req.query.productId);
    const siteCode = optionalText(req.query.siteId, "site code");
    if (siteCode === undefined || req.query.requiredLengthMm === undefined) {
      throw new OffcutError(400, "Site and required length are required");
    }
    const requiredLengthMm = integer(req.query.requiredLengthMm, 0, 1, 2147483647, "required length");
    const limit = integer(req.query.limit, 5, 1, 20, "limit");
    const result = await prisma.$transaction(async tx => {
      const product = await tx.product.findFirst({ where: { id: productId, companyId: user.companyId, isActive: true }, select: { id: true } });
      if (!product) throw new OffcutError(404, "Product not found");
      const site = await tx.site.findFirst({ where: { code: siteCode, companyId: user.companyId, isActive: true }, select: { id: true } });
      if (!site) throw new OffcutError(404, "Site not found");
      const rows = await tx.steelCut.findMany({
        where: { ...scope(user.companyId), productId: product.id, siteId: site.id,
          remainderStatus: "USABLE", remainderLengthMm: { gte: requiredLengthMm } },
        select: selection, orderBy: [{ remainderLengthMm: "asc" }, { id: "asc" }], take: limit,
      });
      const recommendations = rows.map(row => ({ ...serialize(row), excessLengthMm: row.remainderLengthMm - requiredLengthMm }));
      return { requiredLengthMm, recommendedOffcutId: recommendations[0]?.id ?? null, recommendations };
    }, options);
    res.set("Cache-Control", "no-store").status(200).json(result);
  } catch (error) { sendError(error, res); }
});
router.get("/:id", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const id = uuid(req.params.id);
    const row = await prisma.steelCut.findFirst({ where: { ...scope(user.companyId), id }, select: selection });
    if (!row) throw new OffcutError(404, "Offcut not found");
    res.set("Cache-Control", "no-store").status(200).json({ offcut: serialize(row) });
  } catch (error) { sendError(error, res); }
});
export default router;
