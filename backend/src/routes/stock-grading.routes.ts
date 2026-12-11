import { Router } from "express";
import { prisma } from "../config/prisma";
import { requireAuth, getAuthContext } from "../middleware/auth.middleware";
import { toBaseMilli, formatBaseMilli, UnitConversionError } from "../services/unit-conversion";
import { BASE_RATIO, legacyQuantity } from "../services/ledger-quantity";

export const regradeRoutes = Router();
export const stockGradeRoutes = Router();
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
function serialize<T extends {baseQuantity: {toFixed(n: number): string}; ratioNumerator: bigint; ratioDenominator: bigint}>(r: T) {
  return { ...r, baseQuantity: r.baseQuantity.toFixed(3), ratioNumerator: r.ratioNumerator.toString(), ratioDenominator: r.ratioDenominator.toString() };
}
regradeRoutes.post("/", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const body = req.body ?? {};
    const productId = id(body.productId), siteCode = field(body.siteId, "site"), unitCode = field(body.unitCode, "unit");
    const reference = field(body.reference, "reference"), reason = field(body.reason, "reason", 500);
    const quantity = body.quantity;
    if (typeof quantity !== "string" || !/^\d{1,18}(?:\.\d{1,12})?$/.test(quantity)) throw new GradeError(400, "Invalid quantity");
    const toGrade = body.toGrade;
    if (toGrade !== "SECONDS" && toGrade !== "SCRAP") throw new GradeError(400, "Invalid target grade");
    const result = await prisma.$transaction(async tx => {
      const product = await tx.product.findFirst({ where: { id: productId, companyId: user.companyId, isActive: true }, include: { units: true } });
      if (!product) throw new GradeError(404, "Product not found");
      const site = await tx.site.findFirst({ where: { code: siteCode, companyId: user.companyId, isActive: true } });
      if (!site) throw new GradeError(404, "Site not found");
      const actor = await tx.teamUser.findFirst({ where: { id: user.id, companyId: user.companyId, isActive: true, role: "ADMINISTRATOR", siteAccess: { some: { siteId: site.id } } }, select: { id: true } });
      if (!actor) throw new GradeError(403, "Administrator site access required");
      if (product.tracksPieces) throw new GradeError(409, "Dual-tracked grading not supported yet");
      const ratio = unitCode === product.baseUnit ? BASE_RATIO : product.units.find(u => u.unitCode === unitCode);
      if (!ratio) throw new GradeError(400, "Unit not permitted");
      const amount = toBaseMilli(quantity, ratio);
      if (amount <= 0n) throw new GradeError(400, "Quantity must be positive");
      const key = JSON.stringify(["stockroom:stock:v1", user.companyId, product.code, site.code]);
      await tx.$queryRaw<Array<{locked: number}>>`SELECT 1::integer AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}::text, 0::bigint))`;
      const balance = await tx.stockMovement.aggregate({ where: { companyId: user.companyId, itemId: product.code, siteId: site.code }, _sum: { quantity: true }, _count: { pieceDelta: true } });
      if (balance._count.pieceDelta !== 0) throw new GradeError(409, "Piece history requires reconciliation");
      const available = toBaseMilli(balance._sum.quantity?.toFixed(3) ?? "0", BASE_RATIO);
      if (available < amount) throw new GradeError(409, "Insufficient good stock");
      const baseQuantity = formatBaseMilli(amount), deduction = formatBaseMilli(-amount);
      try { legacyQuantity(deduction); legacyQuantity(formatBaseMilli(available - amount)); } catch { throw new GradeError(409, "Ledger compatibility range exceeded"); }
      const movement = await tx.stockMovement.create({ data: { companyId: user.companyId, itemId: product.code, siteId: site.code, actorId: actor.id, quantity: deduction, pieceDelta: null, movementType: "REGRADE", reasonCode: "STOCK_REGRADING", reasonNote: reason } });
      return tx.stockRegrade.create({ data: { companyId: user.companyId, productId: product.id, siteId: site.id, itemCode: product.code, siteCode: site.code, createdById: actor.id, movementId: movement.id, toGrade, reference, reason, unitCode, enteredQuantity: quantity, baseUnit: product.baseUnit, baseQuantity, ratioNumerator: ratio.numerator, ratioDenominator: ratio.denominator } });
    }, { isolationLevel: "ReadCommitted", maxWait: 10000, timeout: 25000 });
    res.set("Cache-Control", "no-store").status(201).json({ regrade: serialize(result) });
  } catch (e) { fail(e,res); }
});
regradeRoutes.get("/:id", requireAuth, async (req, res): Promise<void> => {
  try {
    const {user} = getAuthContext(res);
    const row = await prisma.stockRegrade.findFirst({ where: { id: id(req.params.id), companyId: user.companyId } });
    if (!row) throw new GradeError(404, "Regrade not found");
    res.set("Cache-Control", "no-store").json({ regrade: serialize(row) });
  } catch (e) { fail(e,res); }
});
stockGradeRoutes.get("/", requireAuth, async (req, res): Promise<void> => {
  try {
    const {user} = getAuthContext(res);
    const productId = id(req.query.productId), siteCode = field(req.query.siteId, "site");
    const result = await prisma.$transaction(async tx => {
      const product = await tx.product.findFirst({ where: { id: productId, companyId: user.companyId } });
      const site = await tx.site.findFirst({ where: { code: siteCode, companyId: user.companyId } });
      if (!product || !site) throw new GradeError(404, "Product or site not found");
      if (product.tracksPieces) throw new GradeError(409, "Dual-tracked grading not supported yet");
      const ledger = await tx.stockMovement.aggregate({ where: { companyId: user.companyId, itemId: product.code, siteId: site.code }, _sum: { quantity: true } });
      const groups = await tx.stockRegrade.groupBy({ by: ["toGrade"], where: { companyId: user.companyId, productId, siteId: site.id }, _sum: { baseQuantity: true } });
      const good = toBaseMilli(ledger._sum.quantity?.toFixed(3) ?? "0", BASE_RATIO);
      const amount = (grade: string) => toBaseMilli(groups.find(g => g.toGrade === grade)?._sum.baseQuantity?.toFixed(3) ?? "0", BASE_RATIO);
      const seconds = amount("SECONDS"), scrap = amount("SCRAP");
      return { productId, siteId: site.code, baseUnit: product.baseUnit, goodBaseQuantity: formatBaseMilli(good), secondsBaseQuantity: formatBaseMilli(seconds), scrapBaseQuantity: formatBaseMilli(scrap), totalPhysicalBaseQuantity: formatBaseMilli(good + seconds + scrap) };
    }, { isolationLevel: "RepeatableRead", maxWait: 10000, timeout: 15000 });
    res.set("Cache-Control", "no-store").json(result);
  } catch(e) { fail(e,res); }
});


export const regradeRequestRoutes = Router();
const approvalOptions = { isolationLevel: "ReadCommitted" as const, maxWait: 10000, timeout: 25000 };
function requestResponse<T extends {baseQuantity: {toFixed(n: number): string}; ratioNumerator: bigint; ratioDenominator: bigint; approval: {approvedById: string; regradeId: string; approvedAt: Date} | null}>(row: T) {
  const { approval, ...rest } = row;
  return { ...serialize(rest), status: approval ? "APPROVED" : "PENDING_APPROVAL", approvedById: approval?.approvedById ?? null, regradeId: approval?.regradeId ?? null, approvedAt: approval?.approvedAt ?? null };
}
regradeRequestRoutes.post("/", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const body = req.body ?? {};
    const productId = id(body.productId), siteCode = field(body.siteId, "site"), unitCode = field(body.unitCode, "unit");
    const reference = field(body.reference, "reference"), reason = field(body.reason, "reason", 500);
    const quantity = body.quantity;
    if (typeof quantity !== "string" || !/^\d{1,18}(?:\.\d{1,12})?$/.test(quantity)) throw new GradeError(400, "Invalid quantity");
    const toGrade = body.toGrade;
    if (toGrade !== "SECONDS" && toGrade !== "SCRAP") throw new GradeError(400, "Invalid target grade");
    const row = await prisma.$transaction(async tx => {
      const product = await tx.product.findFirst({ where: { id: productId, companyId: user.companyId, isActive: true }, include: { units: true } });
      const site = await tx.site.findFirst({ where: { code: siteCode, companyId: user.companyId, isActive: true } });
      if (!product || !site) throw new GradeError(404, "Product or site not found");
      const actor = await tx.teamUser.findFirst({ where: { id: user.id, companyId: user.companyId, isActive: true, role: { in: ["ADMINISTRATOR", "YARD_SUPERVISOR", "SHOWROOM_MANAGER"] }, siteAccess: { some: { siteId: site.id } } }, select: { id: true } });
      if (!actor) throw new GradeError(403, "Assigned requester required");
      if (product.tracksPieces) throw new GradeError(409, "Dual-tracked grading not supported yet");
      const ratio = unitCode === product.baseUnit ? BASE_RATIO : product.units.find(u => u.unitCode === unitCode);
      if (!ratio) throw new GradeError(400, "Unit not permitted");
      const amount = toBaseMilli(quantity, ratio);
      if (amount <= 0n) throw new GradeError(400, "Quantity must be positive");
      // The database independently derives threshold flags; caller cost is never trusted.
      return tx.stockRegradeRequest.create({ data: { companyId: user.companyId, productId, siteId: site.id, itemCode: product.code, siteCode: site.code, requestedById: actor.id, reference, reason, toGrade, unitCode, enteredQuantity: quantity, baseUnit: product.baseUnit, baseQuantity: formatBaseMilli(amount), ratioNumerator: ratio.numerator, ratioDenominator: ratio.denominator, approvalReasons: ["COST_UNVERIFIED"] }, include: { approval: true } });
    }, approvalOptions);
    res.set("Cache-Control", "no-store").status(201).json({ request: requestResponse(row) });
  } catch (e) { fail(e,res); }
});
regradeRequestRoutes.get("/:id", requireAuth, async (req,res): Promise<void> => {
  try {
    const {user} = getAuthContext(res);
    const row = await prisma.stockRegradeRequest.findFirst({ where: { id: id(req.params.id), companyId: user.companyId }, include: { approval: true } });
    if (!row) throw new GradeError(404, "Request not found");
    res.set("Cache-Control", "no-store").json({ request: requestResponse(row) });
  } catch(e) { fail(e,res); }
});
regradeRequestRoutes.post("/:id/approve", requireAuth, async (req,res): Promise<void> => {
  try {
    const {user} = getAuthContext(res);
    const requestId = id(req.params.id);
    const result = await prisma.$transaction(async tx => {
      const row = await tx.stockRegradeRequest.findFirst({ where: { id: requestId, companyId: user.companyId } });
      if (!row) throw new GradeError(404, "Request not found");
      const actor = await tx.teamUser.findFirst({ where: { id: user.id, companyId: user.companyId, isActive: true, role: "ADMINISTRATOR", siteAccess: { some: { siteId: row.siteId } } }, select: { id: true } });
      if (!actor) throw new GradeError(403, "Administrator site access required");
      const key = JSON.stringify(["stockroom:stock:v1", user.companyId, row.itemCode, row.siteCode]);
      await tx.$queryRaw<Array<{locked: number}>>`SELECT 1::integer AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}::text, 0::bigint))`;
      if (await tx.stockRegradeApproval.findUnique({ where: { requestId } })) throw new GradeError(409, "Request already approved");
      const product = await tx.product.findFirst({ where: { id: row.productId, companyId: user.companyId, isActive: true }, include: { units: true } });
      const site = await tx.site.findFirst({ where: { id: row.siteId, companyId: user.companyId, isActive: true } });
      if (!product || !site || product.tracksPieces || product.code !== row.itemCode || product.baseUnit !== row.baseUnit || site.code !== row.siteCode) throw new GradeError(409, "Product or site changed; new request required");
      const ratio = row.unitCode === product.baseUnit ? BASE_RATIO : product.units.find(u => u.unitCode === row.unitCode);
      if (!ratio || ratio.numerator !== row.ratioNumerator || ratio.denominator !== row.ratioDenominator) throw new GradeError(409, "Unit conversion changed; new request required");
      const amount = toBaseMilli(row.baseQuantity.toFixed(3), BASE_RATIO);
      const balance = await tx.stockMovement.aggregate({ where: { companyId: user.companyId, itemId: row.itemCode, siteId: row.siteCode }, _sum: { quantity: true }, _count: { pieceDelta: true } });
      if (balance._count.pieceDelta !== 0) throw new GradeError(409, "Piece history requires reconciliation");
      const available = toBaseMilli(balance._sum.quantity?.toFixed(3) ?? "0", BASE_RATIO);
      if (available < amount) throw new GradeError(409, "Insufficient good stock");
      const deduction = formatBaseMilli(-amount);
      try { legacyQuantity(deduction); legacyQuantity(formatBaseMilli(available - amount)); } catch { throw new GradeError(409, "Ledger compatibility range exceeded"); }
      const movement = await tx.stockMovement.create({ data: { companyId: user.companyId, itemId: row.itemCode, siteId: row.siteCode, actorId: actor.id, quantity: deduction, pieceDelta: null, movementType: "REGRADE", reasonCode: "STOCK_REGRADING", reasonNote: row.reason } });
      const regrade = await tx.stockRegrade.create({ data: { companyId: user.companyId, productId: row.productId, siteId: row.siteId, itemCode: row.itemCode, siteCode: row.siteCode, createdById: actor.id, movementId: movement.id, reference: row.reference, reason: row.reason, toGrade: row.toGrade, unitCode: row.unitCode, enteredQuantity: row.enteredQuantity, baseUnit: row.baseUnit, baseQuantity: row.baseQuantity, ratioNumerator: row.ratioNumerator, ratioDenominator: row.ratioDenominator } });
      const approval = await tx.stockRegradeApproval.create({ data: { requestId, companyId: user.companyId, approvedById: actor.id, regradeId: regrade.id } });
      return requestResponse({ ...row, approval });
    }, approvalOptions);
    res.set("Cache-Control", "no-store").status(200).json({ request: result });
  } catch(e) { fail(e,res); }
});
