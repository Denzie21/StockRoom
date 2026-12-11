import { Router } from "express";
import { prisma } from "../config/prisma";
import type { Prisma } from "../generated/prisma/client";
import { getAuthContext, requireAuth } from "../middleware/auth.middleware";
import { BASE_RATIO, legacyQuantity } from "../services/ledger-quantity";
import { formatBaseMilli, toBaseMilli, UnitConversionError } from "../services/unit-conversion";

const router = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
class CountError extends Error {
  constructor(public readonly status: 400 | 403 | 404 | 409, message: string) { super(message); }
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CountError(400, "Invalid count data");
  return value as Record<string, unknown>;
}
function text(value: unknown, field: string, max = 128): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max || value.includes("\u0000")) throw new CountError(400, `Invalid ${field}`);
  return value.trim();
}
function uuid(value: unknown) {
  const id = text(value, "ID").toLowerCase();
  if (!UUID.test(id)) throw new CountError(400, "Invalid ID");
  return id;
}
function uniqueIds(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) throw new CountError(400, "Provide between 1 and 50 products");
  const ids = value.map(uuid);
  if (new Set(ids).size !== ids.length) throw new CountError(400, "Duplicate product");
  return ids;
}
function parseSubmission(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) throw new CountError(400, "Provide between 1 and 50 count lines");
  const seen = new Set<string>();
  return value.map((raw: unknown) => {
    const line = record(raw);
    const id = uuid(line.countLineId);
    if (seen.has(id)) throw new CountError(400, "Duplicate count line");
    seen.add(id);
    const quantity = line.quantity;
    if (typeof quantity !== "string" || !/^\d{1,18}(?:\.\d{1,12})?$/.test(quantity)) throw new CountError(400, "Quantity must be a non-negative decimal string");
    return { id, quantity, unitCode: text(line.unitCode, "unit code") };
  });
}
async function authorize(tx: Prisma.TransactionClient, companyId: string, actorId: string, siteId: string) {
  const actor = await tx.teamUser.findFirst({ where: { id: actorId, companyId, isActive: true,
    role: { in: ["ADMINISTRATOR", "YARD_SUPERVISOR", "SHOWROOM_MANAGER", "SHOWROOM_STAFF"] }, siteAccess: { some: { siteId } } }, select: { id: true } });
  if (!actor) throw new CountError(403, "Count access denied");
}
async function lockCount(tx: Prisma.TransactionClient, companyId: string, id: string) {
  const key = JSON.stringify(["stockroom:count:v1", companyId, id]);
  await tx.$queryRaw<Array<{ locked: number }>>`SELECT 1::integer AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}::text, 0::bigint))`;
}
// Explicit allowlist: expected quantities and internal ledger metadata never leave this serializer.
async function blindCount(tx: Prisma.TransactionClient, id: string, companyId: string) {
  const count = await tx.stockCount.findFirst({ where: { id, companyId }, select: {
    id: true, companyId: true, siteId: true, siteCode: true, scopeType: true, scopeLabel: true, createdById: true, createdAt: true,
    approval: { select: { id: true } },
    submission: { select: { id: true, submittedById: true, createdAt: true } },
    lines: { orderBy: { productId: "asc" }, select: { id: true, productId: true, itemCode: true, productName: true, baseUnit: true, unitSnapshot: true,
      submissionLine: { select: { enteredQuantity: true, unitCode: true, countedBaseQuantity: true } } } },
  } });
  if (!count) throw new CountError(404, "Count not found");
  return { id: count.id, companyId: count.companyId, siteId: count.siteId, siteCode: count.siteCode, scopeType: count.scopeType,
    scopeLabel: count.scopeLabel, createdById: count.createdById, createdAt: count.createdAt, status: count.approval ? "APPROVED" : count.submission ? "SUBMITTED" : "OPEN",
    submission: count.submission, lines: count.lines.map(line => ({ id: line.id, productId: line.productId, itemCode: line.itemCode,
      productName: line.productName, baseUnit: line.baseUnit, units: line.unitSnapshot,
      enteredQuantity: line.submissionLine?.enteredQuantity ?? null, unitCode: line.submissionLine?.unitCode ?? null,
      countedBaseQuantity: line.submissionLine?.countedBaseQuantity.toFixed(3) ?? null })) };
}
function savedRatio(snapshot: unknown, unitCode: string) {
  if (!Array.isArray(snapshot)) throw new CountError(409, "Count unit configuration requires reconciliation");
  const unit = snapshot.find((raw: unknown) => raw && typeof raw === "object" && "unitCode" in raw && raw.unitCode === unitCode);
  if (!unit) throw new CountError(400, "Unit is not permitted for this count line");
  if (typeof unit.numerator !== "string" || typeof unit.denominator !== "string" || !/^[1-9]\d{0,18}$/.test(unit.numerator) || !/^[1-9]\d{0,18}$/.test(unit.denominator)) throw new CountError(409, "Count unit configuration requires reconciliation");
  return { numerator: BigInt(unit.numerator), denominator: BigInt(unit.denominator) };
}
function sendError(error: unknown, res: import("express").Response) {
  if (error instanceof CountError) { res.status(error.status).json({ error: error.message }); return; }
  if (error instanceof UnitConversionError) { res.status(400).json({ error: error.message }); return; }
  if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") { res.status(409).json({ error: "Count conflicts with an existing record" }); return; }
  console.error("Stock count operation failed");
  res.status(500).json({ error: "Internal server error" });
}
const snapshotOptions = { isolationLevel: "RepeatableRead" as const, maxWait: 10000, timeout: 25000 };
router.post("/", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const input = record(req.body);
    const siteCode = text(input.siteId, "site code");
    const scopeType = input.scopeType;
    if (scopeType !== "RACK" && scopeType !== "ITEM_GROUP") throw new CountError(400, "Invalid count scope");
    const scopeLabel = text(input.scopeLabel, "scope label", 200);
    const productIds = uniqueIds(input.productIds);
    const count = await prisma.$transaction(async tx => {
      const site = await tx.site.findFirst({ where: { companyId: user.companyId, code: siteCode, isActive: true }, select: { id: true, code: true } });
      if (!site) throw new CountError(404, "Site not found");
      await authorize(tx, user.companyId, user.id, site.id);
      const products = await tx.product.findMany({ where: { companyId: user.companyId, isActive: true, id: { in: productIds } }, include: { units: true } });
      if (products.length !== productIds.length) throw new CountError(404, "Product not found");
      if (products.some(p => p.tracksPieces)) throw new CountError(409, "Steel counts require the dual-tracked count workflow");
      // RepeatableRead keeps all product balances and movement counts on the same committed snapshot.
      const header = await tx.stockCount.create({ data: { companyId: user.companyId, siteId: site.id, siteCode: site.code, scopeType, scopeLabel, createdById: user.id } });
      for (const product of products) {
        const stock = await tx.stockMovement.aggregate({ where: { companyId: user.companyId, itemId: product.code, siteId: site.code }, _sum: { quantity: true }, _count: { _all: true, pieceDelta: true } });
        if (stock._count.pieceDelta !== 0) throw new CountError(409, "Product history requires reconciliation");
        const expected = toBaseMilli(stock._sum.quantity?.toFixed(3) ?? "0", BASE_RATIO);
        if (expected < 0n) throw new CountError(409, "Product history requires reconciliation");
        const units = [{ unitCode: product.baseUnit, numerator: "1", denominator: "1" }, ...product.units.filter(u => u.unitCode !== product.baseUnit).map(u => ({ unitCode: u.unitCode, numerator: u.numerator.toString(), denominator: u.denominator.toString() }))];
        await tx.stockCountLine.create({ data: { countId: header.id, productId: product.id, itemCode: product.code, productName: product.name, baseUnit: product.baseUnit,
          expectedBaseQuantity: formatBaseMilli(expected), snapshotMovementCount: stock._count._all, unitSnapshot: units } });
      }
      return blindCount(tx, header.id, user.companyId);
    }, snapshotOptions);
    res.status(201).json({ count });
  } catch (error) { sendError(error, res); }
});
router.get("/:id", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const id = uuid(req.params.id);
    const count = await prisma.$transaction(tx => blindCount(tx, id, user.companyId), snapshotOptions);
    res.status(200).json({ count });
  } catch (error) { sendError(error, res); }
});
router.post("/:id/submit", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const id = uuid(req.params.id);
    const entries = parseSubmission(record(req.body).lines);
    const count = await prisma.$transaction(async tx => {
      await lockCount(tx, user.companyId, id);
      const header = await tx.stockCount.findFirst({ where: { id, companyId: user.companyId }, include: { submission: true, lines: { include: { product: true } } } });
      if (!header) throw new CountError(404, "Count not found");
      const site = await tx.site.findFirst({ where: { id: header.siteId, companyId: user.companyId, code: header.siteCode, isActive: true }, select: { id: true } });
      if (!site) throw new CountError(409, "Count site requires reconciliation");
      await authorize(tx, user.companyId, user.id, site.id);
      if (header.submission) throw new CountError(409, "Count already submitted");
      if (entries.length !== header.lines.length) throw new CountError(400, "Submit every count line exactly once");
      const prepared = entries.map(entry => {
        const line = header.lines.find(l => l.id === entry.id);
        if (!line || line.product.companyId !== user.companyId) throw new CountError(404, "Count line not found");
        if (line.product.tracksPieces || line.product.code !== line.itemCode || line.product.baseUnit !== line.baseUnit || !line.product.isActive) throw new CountError(409, "Product configuration changed; reconciliation required");
        const ratio = savedRatio(line.unitSnapshot, entry.unitCode);
        const quantity = toBaseMilli(entry.quantity, ratio);
        if (quantity < 0n) throw new CountError(400, "Quantity must be non-negative");
        return { countLineId: line.id, unitCode: entry.unitCode, enteredQuantity: entry.quantity, numerator: ratio.numerator, denominator: ratio.denominator, countedBaseQuantity: formatBaseMilli(quantity) };
      });
      const submission = await tx.stockCountSubmission.create({ data: { countId: id, submittedById: user.id } });
      await tx.stockCountSubmissionLine.createMany({ data: prepared.map(line => ({ ...line, submissionId: submission.id })) });
      // No stock writes. Approval must later verify snapshot movement history before adjustment.
      return blindCount(tx, id, user.companyId);
    }, { isolationLevel: "ReadCommitted", maxWait: 10000, timeout: 25000 });
    res.status(200).json({ count });
  } catch (error) { sendError(error, res); }
});
const REASONS = new Set(["BREAKAGE", "CUTTING_WASTAGE", "MISCOUNT", "FOUND", "SAMPLE", "THEFT_SUSPECTED", "OTHER"]);
function parseReasons(value: unknown) {
  if (!Array.isArray(value) || value.length > 50) throw new CountError(400, "Provide adjustment reasons for changed lines");
  const result = new Map<string, { reasonCode: string; note: string | null }>();
  for (const raw of value) {
    const entry = record(raw);
    const id = uuid(entry.countLineId);
    if (result.has(id)) throw new CountError(400, "Duplicate adjustment line");
    const reasonCode = text(entry.reasonCode, "adjustment reason");
    if (!REASONS.has(reasonCode)) throw new CountError(400, "Invalid adjustment reason");
    const note = entry.note === undefined ? null : text(entry.note, "adjustment note", 500);
    if (reasonCode === "OTHER" && !note) throw new CountError(400, "Other requires an explanation");
    result.set(id, { reasonCode, note });
  }
  return result;
}
function needsAdmin(expected: bigint, delta: bigint) {
  return delta !== 0n && (expected === 0n || (delta < 0n ? -delta : delta) * 200n > expected);
}
async function reviewContext(tx: Prisma.TransactionClient, companyId: string, actorId: string, id: string) {
  const header = await tx.stockCount.findFirst({ where: { id, companyId }, include: {
    approval: true, submission: true, lines: { orderBy: { productId: "asc" }, include: { product: true, submissionLine: true, adjustment: true } },
  } });
  if (!header) throw new CountError(404, "Count not found");
  const site = await tx.site.findFirst({ where: { id: header.siteId, companyId, code: header.siteCode, isActive: true }, select: { id: true } });
  if (!site) throw new CountError(409, "Count site requires reconciliation");
  const actor = await tx.teamUser.findFirst({ where: { id: actorId, companyId, isActive: true,
    role: { in: ["ADMINISTRATOR", "YARD_SUPERVISOR", "SHOWROOM_MANAGER"] }, siteAccess: { some: { siteId: site.id } } }, select: { id: true, role: true } });
  if (!actor) throw new CountError(403, "Count review access denied");
  if (!header.submission) throw new CountError(409, "Count not submitted");
  const lines = header.lines.map(line => {
    if (!line.submissionLine || line.submissionLine.submissionId !== header.submission!.id || line.product.companyId !== companyId) throw new CountError(409, "Count history requires reconciliation");
    const expected = toBaseMilli(line.expectedBaseQuantity.toFixed(3), BASE_RATIO);
    const counted = toBaseMilli(line.submissionLine.countedBaseQuantity.toFixed(3), BASE_RATIO);
    if (expected < 0n || counted < 0n) throw new CountError(409, "Count history requires reconciliation");
    const delta = counted - expected;
    return { line, expected, counted, delta, requiresAdministrator: needsAdmin(expected, delta) };
  });
  return { header, actor, lines };
}
router.get("/:id/review", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const id = uuid(req.params.id);
    const count = await prisma.$transaction(async tx => {
      const { header, lines } = await reviewContext(tx, user.companyId, user.id, id);
      const blind = await blindCount(tx, id, user.companyId);
      return { ...blind, approval: header.approval, lines: blind.lines.map(line => {
        const entry = lines.find(item => item.line.id === line.id)!;
        return { ...line, expectedBaseQuantity: formatBaseMilli(entry.expected), varianceBaseQuantity: formatBaseMilli(entry.delta),
          requiresAdministrator: entry.requiresAdministrator, adjustmentMovementId: entry.line.adjustment?.movementId ?? null,
          reasonCode: entry.line.adjustment?.reasonCode ?? null, note: entry.line.adjustment?.note ?? null };
      }) };
    }, snapshotOptions);
    res.status(200).json({ count });
  } catch (error) { sendError(error, res); }
});
router.post("/:id/approve", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const id = uuid(req.params.id);
    const reasons = parseReasons(record(req.body).lines);
    const count = await prisma.$transaction(async tx => {
      await lockCount(tx, user.companyId, id);
      const { header, actor, lines } = await reviewContext(tx, user.companyId, user.id, id);
      if (header.approval) throw new CountError(409, "Count already approved");
      if (actor.role !== "ADMINISTRATOR" && lines.some(line => line.requiresAdministrator)) throw new CountError(403, "Administrator approval required");
      const changed = lines.filter(line => line.delta !== 0n);
      if (reasons.size !== changed.length || changed.some(entry => !reasons.has(entry.line.id))) throw new CountError(400, "Provide one reason for every changed line only");
      // Same company/product/site lock namespace as receipts, transfers and manual movements.
      const keys = lines.map(({ line }) => JSON.stringify(["stockroom:stock:v1", user.companyId, line.itemCode, header.siteCode]));
      for (const key of [...new Set(keys)].sort()) {
        await tx.$queryRaw<Array<{ locked: number }>>`SELECT 1::integer AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}::text, 0::bigint))`;
      }
      // ReadCommitted sees writes committed before obtaining the locks, including net-zero activity.
      for (const { line, expected, counted, delta } of lines) {
        if (!line.product.isActive || line.product.tracksPieces || line.product.code !== line.itemCode || line.product.baseUnit !== line.baseUnit) throw new CountError(409, "Product configuration changed; recount required");
        const stock = await tx.stockMovement.aggregate({ where: { companyId: user.companyId, itemId: line.itemCode, siteId: header.siteCode }, _sum: { quantity: true }, _count: { _all: true, pieceDelta: true } });
        if (stock._count.pieceDelta !== 0 || stock._count._all !== line.snapshotMovementCount || toBaseMilli(stock._sum.quantity?.toFixed(3) ?? "0", BASE_RATIO) !== expected) throw new CountError(409, "Count snapshot is stale; recount required");
        try { legacyQuantity(formatBaseMilli(counted)); if (delta !== 0n) legacyQuantity(formatBaseMilli(delta)); }
        catch (error) { if (error instanceof UnitConversionError || error instanceof RangeError) throw new CountError(409, "Adjustment exceeds ledger compatibility range"); throw error; }
      }
      const approval = await tx.stockCountApproval.create({ data: { countId: id, approvedById: actor.id } });
      for (const { line, delta } of changed) {
        const reason = reasons.get(line.id)!;
        const quantity = formatBaseMilli(delta);
        const movement = await tx.stockMovement.create({ data: { companyId: user.companyId, itemId: line.itemCode, siteId: header.siteCode, actorId: actor.id, quantity, pieceDelta: null, movementType: "COUNT_ADJUSTMENT", reasonCode: reason.reasonCode, reasonNote: reason.note } });
        await tx.stockCountAdjustment.create({ data: { approvalId: approval.id, countLineId: line.id, movementId: movement.id, varianceBaseQuantity: quantity, ...reason } });
      }
      return blindCount(tx, id, user.companyId);
    }, { isolationLevel: "ReadCommitted", maxWait: 10000, timeout: 25000 });
    res.status(200).json({ count });
  } catch (error) { sendError(error, res); }
});

export default router;
