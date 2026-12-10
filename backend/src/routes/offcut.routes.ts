import { Router } from "express";
import { prisma } from "../config/prisma";
import { getAuthContext, requireAuth } from "../middleware/auth.middleware";
import type { Prisma } from "../generated/prisma/client";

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
const selection = {
  id: true, companyId: true, productId: true, siteId: true, siteCode: true,
  itemCode: true, reference: true, createdAt: true, remainderLengthMm: true,
  remainderWeightKg: true, remainderLocation: true, remainderStatus: true, minimumUsableLengthMm: true,
  issuance: { select: { id: true, reference: true, reason: true, issuedById: true, lengthMm: true, weightKg: true, issuedAt: true } },
} satisfies Prisma.SteelCutSelect;
type OffcutRow = Prisma.SteelCutGetPayload<{ select: typeof selection }>;
function serialize(row: OffcutRow) {
  return { id: row.id, cutId: row.id, companyId: row.companyId, productId: row.productId,
    siteId: row.siteId, siteCode: row.siteCode, itemCode: row.itemCode, reference: row.reference,
    createdAt: row.createdAt, lengthMm: row.remainderLengthMm, weightKg: row.remainderWeightKg.toFixed(3),
    location: row.remainderLocation, status: row.remainderStatus, minimumUsableLengthMm: row.minimumUsableLengthMm,
    availability: row.issuance ? "ISSUED" : row.remainderStatus === "USABLE" ? "AVAILABLE" : "NOT_AVAILABLE",
    issuance: row.issuance ? { ...row.issuance, weightKg: row.issuance.weightKg.toFixed(3) } : null };
}
function scope(companyId: string): Prisma.SteelCutWhereInput {
  // Keep historical records, including inactive products/sites, but never cross tenants.
  return { companyId, product: { companyId }, site: { companyId }, remainderLengthMm: { gt: 0 }, remainderWeightKg: { gt: 0 } };
}
function sendError(error: unknown, res: import("express").Response) {
  if (error instanceof OffcutError) { res.status(error.status).json({ error: error.message }); return; }
  if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
    res.status(409).json({ error: "Offcut already issued or issuance reference already used" }); return;
  }
  console.error("Offcut operation failed");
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
      const rows = await tx.steelCut.findMany({ where: { ...scope(user.companyId), ...classification, productId, issuance: { is: null },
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
          remainderStatus: "USABLE", issuance: { is: null }, remainderLengthMm: { gte: requiredLengthMm } },
        select: selection, orderBy: [{ remainderLengthMm: "asc" }, { id: "asc" }], take: limit,
      });
      const recommendations = rows.map(row => ({ ...serialize(row), excessLengthMm: row.remainderLengthMm - requiredLengthMm }));
      return { requiredLengthMm, recommendedOffcutId: recommendations[0]?.id ?? null, recommendations };
    }, options);
    res.set("Cache-Control", "no-store").status(200).json(result);
  } catch (error) { sendError(error, res); }
});
router.post("/:id/issue", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const id = uuid(req.params.id);
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) throw new OffcutError(400, "Invalid issuance data");
    const reference = optionalText(req.body.reference, "reference");
    const reason = optionalText(req.body.reason, "reason");
    if (!reference || !reason) throw new OffcutError(400, "Reference and reason are required");
    const result = await prisma.$transaction(async tx => {
      // Serialize issuance of the same remainder; uniqueness also protects direct inserts.
      const key = JSON.stringify(["stockroom:offcut:issue:v1", user.companyId, id]);
      await tx.$queryRaw<Array<{ locked: number }>>`SELECT 1::integer AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}::text, 0::bigint))`;
      const row = await tx.steelCut.findFirst({ where: { ...scope(user.companyId), id }, select: {
        ...selection, product: { select: { isActive: true, tracksPieces: true, baseUnit: true } }, site: { select: { isActive: true } },
      } });
      if (!row) throw new OffcutError(404, "Offcut not found");
      const actor = await tx.teamUser.findFirst({ where: { id: user.id, companyId: user.companyId, isActive: true,
        role: { in: ["ADMINISTRATOR", "YARD_SUPERVISOR"] }, siteAccess: { some: { siteId: row.siteId } } }, select: { id: true } });
      if (!actor) throw new OffcutError(403, "Offcut issuance access denied");
      if (!row.product.isActive || !row.site.isActive || !row.product.tracksPieces || row.product.baseUnit !== "KG" || row.remainderStatus !== "USABLE" || row.issuance) throw new OffcutError(409, "Offcut is not available for issuance");
      if (await tx.offcutIssuance.findFirst({ where: { companyId: user.companyId, reference }, select: { id: true } })) throw new OffcutError(409, "Issuance reference already used");
      const issuance = await tx.offcutIssuance.create({ data: { companyId: user.companyId, cutId: row.id, reference, reason, issuedById: actor.id,
        lengthMm: row.remainderLengthMm, weightKg: row.remainderWeightKg }, select: selection.issuance.select });
      // Do not write a stock movement: the full bar was deducted at cutting time.
      return serialize({ ...row, issuance });
    }, { isolationLevel: "ReadCommitted", maxWait: 10000, timeout: 25000 });
    res.set("Cache-Control", "no-store").status(201).json({ offcut: result });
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
