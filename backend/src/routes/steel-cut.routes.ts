import { Router } from "express";
import { prisma } from "../config/prisma";
import { getAuthContext, requireAuth } from "../middleware/auth.middleware";
import { BASE_RATIO, legacyQuantity } from "../services/ledger-quantity";
import { formatBaseMilli, toBaseMilli, UnitConversionError } from "../services/unit-conversion";

const router = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
class CutError extends Error {
  constructor(public readonly status: 400 | 403 | 404 | 409, message: string) { super(message); }
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CutError(400, "Invalid cutting data");
  return value as Record<string, unknown>;
}
function text(value: unknown, field: string) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 128 || value.includes("\u0000")) throw new CutError(400, `Invalid ${field}`);
  return value.trim();
}
function uuid(value: unknown) {
  const id = text(value, "ID").toLowerCase();
  if (!UUID.test(id)) throw new CutError(400, "Invalid ID");
  return id;
}
function length(value: unknown, allowZero = false): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < (allowZero ? 0 : 1) || value > 2147483647) throw new CutError(400, "Length must be whole millimetres within supported range");
  return value;
}
function weight(value: unknown, allowZero = false): bigint {
  if (typeof value !== "string" || !/^\d{1,18}(?:\.\d{1,3})?$/.test(value)) throw new CutError(400, "Weight must be a decimal KG string with up to three fractional digits");
  const milli = toBaseMilli(value, BASE_RATIO);
  if (milli < (allowZero ? 0n : 1n)) throw new CutError(400, "Invalid weight");
  return milli;
}
function parseCut(raw: unknown) {
  const data = record(raw);
  const productId = uuid(data.productId), siteCode = text(data.siteId, "site code"), reference = text(data.reference, "reference");
  const inputLengthMm = length(data.inputLengthMm), inputWeight = weight(data.inputWeightKg);
  if (!Array.isArray(data.issuedPieces) || data.issuedPieces.length < 1 || data.issuedPieces.length > 50) throw new CutError(400, "Provide 1 to 50 issued pieces");
  const pieces = data.issuedPieces.map((rawPiece: unknown) => {
    const p = record(rawPiece);
    return { lengthMm: length(p.lengthMm), weight: weight(p.weightKg) };
  });
  const r = record(data.remainder), l = record(data.cuttingLoss);
  const remainderLengthMm = length(r.lengthMm), remainderWeight = weight(r.weightKg), remainderLocation = text(r.location, "remainder location");
  const lossLengthMm = length(l.lengthMm, true), lossWeight = weight(l.weightKg, true);
  if ((lossLengthMm === 0) !== (lossWeight === 0n)) throw new CutError(400, "Cutting loss length and weight must both be zero or both positive");
  if (pieces.reduce((sum, p) => sum + p.lengthMm, 0) + remainderLengthMm + lossLengthMm !== inputLengthMm ||
      pieces.reduce((sum, p) => sum + p.weight, 0n) + remainderWeight + lossWeight !== inputWeight) throw new CutError(400, "Cutting length and weight must reconcile exactly");
  return { productId, siteCode, reference, inputLengthMm, inputWeight, remainderLengthMm, remainderWeight, remainderLocation, lossLengthMm, lossWeight,
    issuedPieces: pieces.map(p => ({ lengthMm: p.lengthMm, weightKg: formatBaseMilli(p.weight) })) };
}
function serialize(cut: { id: string; companyId: string; productId: string; siteId: string; siteCode: string; itemCode: string; reference: string; createdById: string; movementId: string; createdAt: Date; inputLengthMm: number; inputWeightKg: { toFixed(n: number): string }; issuedPieces: unknown; remainderLengthMm: number; remainderWeightKg: { toFixed(n: number): string }; remainderLocation: string; lossLengthMm: number; lossWeightKg: { toFixed(n: number): string } }) {
  return { id: cut.id, companyId: cut.companyId, productId: cut.productId, siteId: cut.siteId, siteCode: cut.siteCode, itemCode: cut.itemCode, reference: cut.reference, createdById: cut.createdById, movementId: cut.movementId, createdAt: cut.createdAt,
    inputLengthMm: cut.inputLengthMm, inputWeightKg: cut.inputWeightKg.toFixed(3), issuedPieces: cut.issuedPieces,
    remainder: { lengthMm: cut.remainderLengthMm, weightKg: cut.remainderWeightKg.toFixed(3), location: cut.remainderLocation },
    cuttingLoss: { lengthMm: cut.lossLengthMm, weightKg: cut.lossWeightKg.toFixed(3) } };
}
function sendError(error: unknown, res: import("express").Response) {
  if (error instanceof CutError) { res.status(error.status).json({ error: error.message }); return; }
  if (error instanceof UnitConversionError) { res.status(400).json({ error: error.message }); return; }
  if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") { res.status(409).json({ error: "Cutting reference already exists" }); return; }
  console.error("Steel cutting operation failed");
  res.status(500).json({ error: "Internal server error" });
}
router.post("/", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const data = parseCut(req.body);
    const cut = await prisma.$transaction(async tx => {
      const site = await tx.site.findFirst({ where: { companyId: user.companyId, code: data.siteCode, isActive: true } });
      if (!site) throw new CutError(404, "Site not found");
      const actor = await tx.teamUser.findFirst({ where: { id: user.id, companyId: user.companyId, isActive: true, role: { in: ["ADMINISTRATOR", "YARD_SUPERVISOR"] }, siteAccess: { some: { siteId: site.id } } }, select: { id: true } });
      if (!actor) throw new CutError(403, "Cutting access denied");
      const product = await tx.product.findFirst({ where: { id: data.productId, companyId: user.companyId, isActive: true } });
      if (!product) throw new CutError(404, "Product not found");
      if (!product.tracksPieces || product.baseUnit !== "KG") throw new CutError(409, "Cutting requires a dual-tracked KG product");
      // Same stock namespace used by ordinary movements, receipts, transfers and count approval.
      const key = JSON.stringify(["stockroom:stock:v1", user.companyId, product.code, site.code]);
      await tx.$queryRaw<Array<{ locked: number }>>`SELECT 1::integer AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}::text, 0::bigint))`;
      if (await tx.steelCut.findFirst({ where: { companyId: user.companyId, reference: data.reference }, select: { id: true } })) throw new CutError(409, "Cutting reference already exists");
      const stock = await tx.stockMovement.aggregate({ where: { companyId: user.companyId, itemId: product.code, siteId: site.code }, _sum: { quantity: true, pieceDelta: true }, _count: { _all: true, pieceDelta: true } });
      if (stock._count._all !== stock._count.pieceDelta) throw new CutError(409, "Piece history requires reconciliation");
      const available = toBaseMilli(stock._sum.quantity?.toFixed(3) ?? "0", BASE_RATIO), pieces = stock._sum.pieceDelta ?? 0n;
      const next = available - data.inputWeight, nextPieces = pieces - 1n;
      if (available <= 0n || pieces <= 0n || next < 0n || nextPieces < 0n || ((next === 0n) !== (nextPieces === 0n))) throw new CutError(409, "Insufficient stock or inconsistent weight and piece balance");
      const quantity = formatBaseMilli(-data.inputWeight);
      try { legacyQuantity(quantity); legacyQuantity(formatBaseMilli(next)); }
      catch (error) { if (error instanceof UnitConversionError || error instanceof RangeError) throw new CutError(409, "Stock exceeds ledger compatibility range"); throw error; }
      const movement = await tx.stockMovement.create({ data: { companyId: user.companyId, itemId: product.code, siteId: site.code, actorId: actor.id, quantity, pieceDelta: -1n, movementType: "STEEL_CUT", reasonCode: "STEEL_PROCESSING" } });
      return tx.steelCut.create({ data: { companyId: user.companyId, productId: product.id, siteId: site.id, siteCode: site.code, itemCode: product.code, reference: data.reference, createdById: actor.id, movementId: movement.id,
        inputLengthMm: data.inputLengthMm, inputWeightKg: formatBaseMilli(data.inputWeight), issuedPieces: data.issuedPieces,
        remainderLengthMm: data.remainderLengthMm, remainderWeightKg: formatBaseMilli(data.remainderWeight), remainderLocation: data.remainderLocation,
        lossLengthMm: data.lossLengthMm, lossWeightKg: formatBaseMilli(data.lossWeight) } });
    }, { isolationLevel: "ReadCommitted", maxWait: 10000, timeout: 25000 });
    res.status(201).json({ cut: serialize(cut) });
  } catch (error) { sendError(error, res); }
});
router.get("/:id", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const cut = await prisma.steelCut.findFirst({ where: { id: uuid(req.params.id), companyId: user.companyId } });
    if (!cut) throw new CutError(404, "Cut not found");
    res.status(200).json({ cut: serialize(cut) });
  } catch (error) { sendError(error, res); }
});
export default router;
