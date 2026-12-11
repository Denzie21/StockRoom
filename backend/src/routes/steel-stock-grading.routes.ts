import { Router } from "express";
import { prisma } from "../config/prisma";
import { requireAuth, getAuthContext } from "../middleware/auth.middleware";
import { toBaseMilli, formatBaseMilli, UnitConversionError } from "../services/unit-conversion";
import { BASE_RATIO, legacyQuantity } from "../services/ledger-quantity";

export const steelRegradeRoutes = Router();
export const steelStockGradeRoutes = Router();
class GradeError extends Error {
  constructor(public readonly status: 400 | 403 | 404 | 409, message: string) { super(message); }
}
function id(v: unknown): string {
  if (typeof v !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) throw new GradeError(400, "Invalid ID");
  return v.toLowerCase();
}
function field(v: unknown, name: string, max = 128): string {
  if (typeof v !== "string" || !v.trim() || v.trim().length > max || v.includes("\u0000")) throw new GradeError(400, `Invalid ${name}`);
  return v.trim();
}
function fail(e: unknown, res: import("express").Response) {
  if (e instanceof GradeError) { res.status(e.status).json({ error: e.message }); return; }
  if (e instanceof UnitConversionError) { res.status(400).json({ error: e.message }); return; }
  if (typeof e === "object" && e !== null && "code" in e && e.code === "P2002") { res.status(409).json({ error: "Duplicate regrade reference" }); return; }
  console.error("Stock grading request failed");
  res.status(500).json({ error: "Internal server error" });
}
function serialize<T extends {pieceCount: bigint; baseQuantity: {toFixed(n: number): string}; ratioNumerator: bigint; ratioDenominator: bigint}>(r: T) {
  return { ...r, pieceCount: r.pieceCount.toString(), baseQuantity: r.baseQuantity.toFixed(3), ratioNumerator: r.ratioNumerator.toString(), ratioDenominator: r.ratioDenominator.toString() };
}
steelRegradeRoutes.post("/", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const body = req.body ?? {};
    const productId = id(body.productId), siteCode = field(body.siteId, "site"), unitCode = field(body.unitCode, "unit");
    const reference = field(body.reference, "reference"), reason = field(body.reason, "reason", 500);
    const quantity = body.quantity;
    if (typeof quantity !== "string" || !/^\d{1,18}(?:\.\d{1,12})?$/.test(quantity)) throw new GradeError(400, "Invalid quantity");
    const rawPieces = body.pieceCount;
    if (typeof rawPieces !== "string" || !/^\d{1,19}$/.test(rawPieces)) throw new GradeError(400, "Piece count must be a positive whole-number string");
    const pieceCount = BigInt(rawPieces);
    if (pieceCount <= 0n || pieceCount > 9223372036854775807n) throw new GradeError(400, "Piece count out of range");
    if (unitCode === "PCS") throw new GradeError(400, "Enter a weight unit and measured piece count");
    const toGrade = body.toGrade;
    if (toGrade !== "SECONDS" && toGrade !== "SCRAP") throw new GradeError(400, "Invalid target grade");
    const result = await prisma.$transaction(async tx => {
      const product = await tx.product.findFirst({ where: { id: productId, companyId: user.companyId, isActive: true }, include: { units: true } });
      if (!product) throw new GradeError(404, "Product not found");
      const site = await tx.site.findFirst({ where: { code: siteCode, companyId: user.companyId, isActive: true } });
      if (!site) throw new GradeError(404, "Site not found");
      const actor = await tx.teamUser.findFirst({ where: { id: user.id, companyId: user.companyId, isActive: true, role: "ADMINISTRATOR", siteAccess: { some: { siteId: site.id } } }, select: { id: true } });
      if (!actor) throw new GradeError(403, "Administrator site access required");
      if (!product.tracksPieces || product.baseUnit !== "KG") throw new GradeError(409, "Dual-tracked KG product required");
      const ratio = unitCode === product.baseUnit ? BASE_RATIO : product.units.find(u => u.unitCode === unitCode);
      if (!ratio) throw new GradeError(400, "Unit not permitted");
      const amount = toBaseMilli(quantity, ratio);
      if (amount <= 0n) throw new GradeError(400, "Quantity must be positive");
      const key = JSON.stringify(["stockroom:stock:v1", user.companyId, product.code, site.code]);
      await tx.$queryRaw<Array<{locked: number}>>`SELECT 1::integer AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}::text, 0::bigint))`;
      const balance = await tx.stockMovement.aggregate({ where: { companyId: user.companyId, itemId: product.code, siteId: site.code }, _sum: { quantity: true, pieceDelta: true }, _count: { _all: true, pieceDelta: true } });
      if (balance._count._all !== balance._count.pieceDelta) throw new GradeError(409, "Piece history requires reconciliation");
      const available = toBaseMilli(balance._sum.quantity?.toFixed(3) ?? "0", BASE_RATIO);
      const availablePieces = balance._sum.pieceDelta ?? 0n;
      if (available < amount || availablePieces < pieceCount) throw new GradeError(409, "Insufficient good stock weight or pieces");
      if ((available - amount === 0n) !== (availablePieces - pieceCount === 0n)) throw new GradeError(409, "Remaining weight and pieces must reconcile together");
      const baseQuantity = formatBaseMilli(amount), deduction = formatBaseMilli(-amount);
      try { legacyQuantity(deduction); legacyQuantity(formatBaseMilli(available - amount)); } catch { throw new GradeError(409, "Ledger compatibility range exceeded"); }
      const movement = await tx.stockMovement.create({ data: { companyId: user.companyId, itemId: product.code, siteId: site.code, actorId: actor.id, quantity: deduction, pieceDelta: -pieceCount, movementType: "REGRADE", reasonCode: "STEEL_REGRADING", reasonNote: reason } });
      return tx.steelStockRegrade.create({ data: { companyId: user.companyId, productId: product.id, siteId: site.id, itemCode: product.code, siteCode: site.code, createdById: actor.id, movementId: movement.id, toGrade, reference, reason, unitCode, enteredQuantity: quantity, baseUnit: product.baseUnit, baseQuantity, pieceCount, ratioNumerator: ratio.numerator, ratioDenominator: ratio.denominator } });
    }, { isolationLevel: "ReadCommitted", maxWait: 10000, timeout: 25000 });
    res.set("Cache-Control", "no-store").status(201).json({ regrade: serialize(result) });
  } catch (e) { fail(e,res); }
});
steelRegradeRoutes.get("/:id", requireAuth, async (req, res): Promise<void> => {
  try {
    const {user} = getAuthContext(res);
    const row = await prisma.steelStockRegrade.findFirst({ where: { id: id(req.params.id), companyId: user.companyId } });
    if (!row) throw new GradeError(404, "Regrade not found");
    res.set("Cache-Control", "no-store").json({ regrade: serialize(row) });
  } catch (e) { fail(e,res); }
});
steelStockGradeRoutes.get("/", requireAuth, async (req, res): Promise<void> => {
  try {
    const {user} = getAuthContext(res);
    const productId = id(req.query.productId), siteCode = field(req.query.siteId, "site");
    const result = await prisma.$transaction(async tx => {
      const product = await tx.product.findFirst({ where: { id: productId, companyId: user.companyId } });
      const site = await tx.site.findFirst({ where: { code: siteCode, companyId: user.companyId } });
      if (!product || !site) throw new GradeError(404, "Product or site not found");
      if (!product.tracksPieces || product.baseUnit !== "KG") throw new GradeError(409, "Dual-tracked KG product required");
      const ledger = await tx.stockMovement.aggregate({ where: { companyId: user.companyId, itemId: product.code, siteId: site.code }, _sum: { quantity: true, pieceDelta: true }, _count: { _all: true, pieceDelta: true } });
      if (ledger._count._all !== ledger._count.pieceDelta) throw new GradeError(409, "Piece history requires reconciliation");
      const groups = await tx.steelStockRegrade.groupBy({ by: ["toGrade"], where: { companyId: user.companyId, productId, siteId: site.id }, _sum: { baseQuantity: true, pieceCount: true } });
      const good = toBaseMilli(ledger._sum.quantity?.toFixed(3) ?? "0", BASE_RATIO);
      const amount = (grade: string) => toBaseMilli(groups.find(g => g.toGrade === grade)?._sum.baseQuantity?.toFixed(3) ?? "0", BASE_RATIO);
      const seconds = amount("SECONDS"), scrap = amount("SCRAP");
      const goodPieces = ledger._sum.pieceDelta ?? 0n;
      const pieces = (grade: string) => groups.find(g => g.toGrade === grade)?._sum.pieceCount ?? 0n;
      const secondsPieces = pieces("SECONDS"), scrapPieces = pieces("SCRAP");
      if (good < 0n || goodPieces < 0n || (good === 0n) !== (goodPieces === 0n)) throw new GradeError(409, "Good stock requires reconciliation");
      return { productId, siteId: site.code, baseUnit: product.baseUnit, goodBaseQuantity: formatBaseMilli(good), secondsBaseQuantity: formatBaseMilli(seconds), scrapBaseQuantity: formatBaseMilli(scrap), totalPhysicalBaseQuantity: formatBaseMilli(good + seconds + scrap), goodPieceCount: goodPieces.toString(), secondsPieceCount: secondsPieces.toString(), scrapPieceCount: scrapPieces.toString(), totalPhysicalPieceCount: (goodPieces + secondsPieces + scrapPieces).toString() };
    }, { isolationLevel: "RepeatableRead", maxWait: 10000, timeout: 15000 });
    res.set("Cache-Control", "no-store").json(result);
  } catch(e) { fail(e,res); }
});
