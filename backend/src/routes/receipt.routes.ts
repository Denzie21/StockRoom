import { Router } from "express";
import { prisma } from "../config/prisma";
import { getAuthContext, requireAuth } from "../middleware/auth.middleware";
import { BASE_RATIO, legacyQuantity } from "../services/ledger-quantity";
import { formatBaseMilli, toBaseMilli, UnitConversionError } from "../services/unit-conversion";

const router = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
class ReceiptError extends Error {
  constructor(public readonly status: 400 | 403 | 404 | 409, message: string) { super(message); }
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ReceiptError(400, "Invalid receipt data");
  return value as Record<string, unknown>;
}
function identifier(value: unknown, field: string, max = 128): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max || value.includes("\u0000")) {
    throw new ReceiptError(400, `Invalid ${field}`);
  }
  return value.trim();
}
function uuid(value: unknown, field: string): string {
  const id = identifier(value, field).toLowerCase();
  if (!UUID.test(id)) throw new ReceiptError(400, `Invalid ${field}`);
  return id;
}
function parseReceipt(value: unknown) {
  const data = record(value);
  const purchaseOrderId = uuid(data.purchaseOrderId, "purchase order ID");
  const deliveryReference = identifier(data.deliveryReference, "delivery reference", 200);
  if (!Array.isArray(data.lines) || data.lines.length < 1 || data.lines.length > 50) {
    throw new ReceiptError(400, "Provide between 1 and 50 receipt lines");
  }
  const seen = new Set<string>();
  const lines = data.lines.map((value: unknown) => {
    const line = record(value);
    const purchaseOrderLineId = uuid(line.purchaseOrderLineId, "purchase order line ID");
    if (seen.has(purchaseOrderLineId)) throw new ReceiptError(400, "Duplicate receipt line");
    seen.add(purchaseOrderLineId);
    const unitCode = identifier(line.unitCode, "unit code");
    const quantity = line.quantity;
    if (typeof quantity !== "string" || !/^\d{1,18}(?:\.\d{1,12})?$/.test(quantity)) {
      throw new ReceiptError(400, "Quantity must be a positive decimal string");
    }
    return { purchaseOrderLineId, unitCode, quantity };
  });
  return { purchaseOrderId, deliveryReference, lines };
}

router.post("/", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const input = parseReceipt(req.body);
    const result = await prisma.$transaction(async tx => {
      // Lock the order before reading its outstanding quantities. ReadCommitted
      // ensures a waiting receiver sees the previous receiver's committed changes.
      const orderLock = JSON.stringify(["stockroom:purchase-order:v1", user.companyId, input.purchaseOrderId]);
      await tx.$queryRaw<Array<{ locked: number }>>`
        SELECT 1::integer AS locked
        FROM pg_advisory_xact_lock(hashtextextended(${orderLock}::text, 0::bigint))
      `;
      const order = await tx.purchaseOrder.findFirst({
        where: { id: input.purchaseOrderId, companyId: user.companyId },
        include: { lines: { include: { product: { include: { units: true } } } } },
      });
      if (!order) throw new ReceiptError(404, "Purchase order not found");
      const site = await tx.site.findFirst({
        where: { id: order.destinationSiteId, companyId: user.companyId, code: order.siteId, isActive: true },
        select: { id: true, code: true },
      });
      if (!site) throw new ReceiptError(409, "Destination site is unavailable or requires reconciliation");
      const receiver = await tx.teamUser.findFirst({ where: {
        id: user.id, companyId: user.companyId, isActive: true,
        role: { in: ["ADMINISTRATOR", "YARD_SUPERVISOR"] }, siteAccess: { some: { siteId: site.id } },
      }, select: { id: true } });
      if (!receiver) throw new ReceiptError(403, "Receiving access denied");
      if (order.status === "RECEIVED") throw new ReceiptError(409, "Purchase order is already received");
      const duplicate = await tx.receipt.findFirst({ where: { purchaseOrderId: order.id, deliveryReference: input.deliveryReference }, select: { id: true } });
      if (duplicate) throw new ReceiptError(409, "Delivery reference already received for this order");

      const byId = new Map(order.lines.map(line => [line.id, line] as const));
      const prepared = input.lines.map(line => {
        const original = byId.get(line.purchaseOrderLineId);
        if (!original || original.product.companyId !== user.companyId || !original.product.isActive) {
          throw new ReceiptError(404, "Order line or product not found");
        }
        const product = original.product;
        if (product.baseUnit !== original.baseUnit) throw new ReceiptError(409, "Product base unit changed; reconcile the order");
        // A steel receipt needs a separate measured-weight/piece contract.
        if (product.tracksPieces) throw new ReceiptError(409, "Dual-tracked receiving requires the steel receiving workflow");
        // Use the ordered unit snapshot even if the catalog ratio changed.
        const ratio = line.unitCode === original.unitCode ? original : line.unitCode === original.baseUnit ? BASE_RATIO : product.units.find(unit => unit.unitCode === line.unitCode);
        if (!ratio) throw new ReceiptError(400, "Unit is not permitted for this product");
        const delta = toBaseMilli(line.quantity, ratio);
        if (delta <= 0n) throw new ReceiptError(400, "Received quantity must be positive");
        const ordered = toBaseMilli(original.orderedBaseQuantity.toFixed(3), BASE_RATIO);
        const alreadyReceived = toBaseMilli(original.receivedBaseQuantity.toFixed(3), BASE_RATIO);
        const next = alreadyReceived + delta;
        if (next > ordered) throw new ReceiptError(409, "Receipt exceeds outstanding ordered quantity");
        return { line, original, ratio, delta, next, itemId: product.code,
          lockKey: JSON.stringify(["stockroom:stock:v1", user.companyId, product.code, site.code]) };
      });
      // Deterministic lock ordering across multi-product receipts. The namespace
      // is identical to movement.repository.ts, including product and site codes.
      for (const key of [...new Set(prepared.map(line => line.lockKey))].sort()) {
        await tx.$queryRaw<Array<{ locked: number }>>`
          SELECT 1::integer AS locked
          FROM pg_advisory_xact_lock(hashtextextended(${key}::text, 0::bigint))
        `;
      }
      for (const line of prepared) {
        const stock = await tx.stockMovement.aggregate({
          where: { companyId: user.companyId, itemId: line.itemId, siteId: site.code },
          _sum: { quantity: true }, _count: { pieceDelta: true },
        });
        if (stock._count.pieceDelta !== 0) throw new ReceiptError(409, "Existing dual-tracked history requires reconciliation");
        try {
          const available = toBaseMilli(stock._sum.quantity?.toFixed(3) ?? "0", BASE_RATIO);
          if (available < 0n) throw new ReceiptError(409, "Existing negative balance requires reconciliation");
          legacyQuantity(formatBaseMilli(available + line.delta));
          legacyQuantity(formatBaseMilli(line.delta));
        } catch (error) {
          if (error instanceof UnitConversionError || error instanceof RangeError) throw new ReceiptError(409, "Stock exceeds current ledger precision or compatibility range");
          throw error;
        }
      }
      // All writes below are in the same transaction. No nested transaction,
      // no external API call, and no change to an existing ledger entry.
      const receipt = await tx.receipt.create({ data: {
        purchaseOrderId: order.id, receivedById: receiver.id, deliveryReference: input.deliveryReference,
      } });
      for (const line of prepared) {
        const movement = await tx.stockMovement.create({ data: {
          companyId: user.companyId, itemId: line.itemId, siteId: site.code,
          quantity: formatBaseMilli(line.delta), actorId: receiver.id, pieceDelta: null,
        } });
        await tx.receiptLine.create({ data: {
          receiptId: receipt.id, purchaseOrderLineId: line.original.id, movementId: movement.id,
          unitCode: line.line.unitCode, enteredQuantity: line.line.quantity, baseUnit: line.original.baseUnit,
          numerator: line.ratio.numerator, denominator: line.ratio.denominator,
          receivedBaseQuantity: formatBaseMilli(line.delta),
        } });
        await tx.purchaseOrderLine.update({ where: { id: line.original.id }, data: { receivedBaseQuantity: formatBaseMilli(line.next) } });
      }
      const nextByLine = new Map(prepared.map(line => [line.original.id, line.next] as const));
      const complete = order.lines.every(line => (nextByLine.get(line.id) ?? toBaseMilli(line.receivedBaseQuantity.toFixed(3), BASE_RATIO)) === toBaseMilli(line.orderedBaseQuantity.toFixed(3), BASE_RATIO));
      const status = complete ? "RECEIVED" : "PARTIALLY_RECEIVED";
      await tx.purchaseOrder.update({ where: { id: order.id }, data: { status } });
      const saved = await tx.receipt.findUniqueOrThrow({ where: { id: receipt.id }, include: { lines: { orderBy: { purchaseOrderLineId: "asc" } } } });
      return { receipt: { ...saved, lines: saved.lines.map(line => ({ ...line,
        numerator: line.numerator.toString(), denominator: line.denominator.toString(), receivedBaseQuantity: line.receivedBaseQuantity.toFixed(3),
      })) }, purchaseOrderStatus: status };
    }, { isolationLevel: "ReadCommitted", maxWait: 10000, timeout: 25000 });
    res.status(201).json(result);
  } catch (error) {
    if (error instanceof ReceiptError) { res.status(error.status).json({ error: error.message }); return; }
    if (error instanceof UnitConversionError) { res.status(400).json({ error: error.message }); return; }
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
      res.status(409).json({ error: "Receipt conflicts with an existing record" }); return;
    }
    console.error("Receiving failed");
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
