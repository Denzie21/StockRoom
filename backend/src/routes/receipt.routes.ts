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
const MAX_PIECES = 9223372036854775807n;
function parseWeight(value: unknown): bigint {
  if (typeof value !== "string" || !/^\d{1,15}(?:\.\d{1,3})?$/.test(value)) {
    throw new ReceiptError(400, "Weight must be a non-negative decimal string with at most three decimal places");
  }
  return toBaseMilli(value, BASE_RATIO);
}
function parseWeighbridge(value: unknown) {
  const data = record(value);
  const slipNumber = identifier(data.slipNumber, "weighbridge slip number", 200);
  const gross = parseWeight(data.grossKg);
  const tare = parseWeight(data.tareKg);
  const invoice = parseWeight(data.invoiceWeightKg);
  if (gross <= tare || invoice <= 0n) throw new ReceiptError(400, "Gross must exceed tare and invoice weight must be positive");
  const net = gross - tare;
  const difference = net >= invoice ? net - invoice : invoice - net;
  return { slipNumber, gross, tare, invoice, net, varianceFlag: difference * 200n > invoice };
}
function parsePieces(value: unknown): bigint {
  if (typeof value !== "string" || !/^[0-9]{1,19}$/.test(value)) throw new ReceiptError(400, "Piece count must be a positive whole-number string");
  const pieces = BigInt(value);
  if (pieces <= 0n || pieces > MAX_PIECES) throw new ReceiptError(400, "Piece count is outside the supported range");
  return pieces;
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
    return { purchaseOrderLineId, unitCode, quantity, pieceCount: line.pieceCount, weighbridge: line.weighbridge };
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
        // Dual-tracked steel requires explicit measured KG and whole pieces.
        if (product.tracksPieces && product.baseUnit !== "KG") throw new ReceiptError(409, "Dual tracking requires KG base unit");
        if (product.tracksPieces && (line.weighbridge === undefined || line.pieceCount === undefined || line.unitCode === "PCS")) {
          throw new ReceiptError(400, "Steel receipt requires a permitted weight unit, weighbridge data and piece count");
        }
        if (!product.tracksPieces && line.pieceCount !== undefined) throw new ReceiptError(400, "Piece count is only permitted for dual-tracked products");
        const pieceCount = product.tracksPieces ? parsePieces(line.pieceCount) : null;
        const weighbridge = line.weighbridge === undefined ? null : parseWeighbridge(line.weighbridge);
        // A single slip represents one weighed material in this slice. Do not
        // allocate a mixed truck's gross/tare to multiple product lines.
        if (weighbridge && (product.baseUnit !== "KG" || input.lines.length !== 1)) {
          throw new ReceiptError(400, "Weighed receipts require one KG-based product line");
        }
        // Use the ordered unit snapshot even if the catalog ratio changed.
        const ratio = line.unitCode === original.unitCode ? original : line.unitCode === original.baseUnit ? BASE_RATIO : product.units.find(unit => unit.unitCode === line.unitCode);
        if (!ratio) throw new ReceiptError(400, "Unit is not permitted for this product");
        const enteredBase = toBaseMilli(line.quantity, ratio);
        if (weighbridge && enteredBase !== weighbridge.net) throw new ReceiptError(400, "Entered quantity must equal measured net weight");
        const delta = weighbridge ? weighbridge.net : enteredBase;
        if (delta <= 0n) throw new ReceiptError(400, "Received quantity must be positive");
        const ordered = toBaseMilli(original.orderedBaseQuantity.toFixed(3), BASE_RATIO);
        const alreadyReceived = toBaseMilli(original.receivedBaseQuantity.toFixed(3), BASE_RATIO);
        const next = alreadyReceived + delta;
        if (next > ordered) throw new ReceiptError(409, "Receipt exceeds outstanding ordered quantity");
        return { line, original, ratio, delta, next, pieceCount, weighbridge, itemId: product.code,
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
          _sum: { quantity: true, pieceDelta: true }, _count: { _all: true, pieceDelta: true },
        });
        if (line.pieceCount !== null ? stock._count._all !== stock._count.pieceDelta : stock._count.pieceDelta !== 0) {
          throw new ReceiptError(409, "Existing piece history requires reconciliation");
        }
        try {
          const available = toBaseMilli(stock._sum.quantity?.toFixed(3) ?? "0", BASE_RATIO);
          if (available < 0n) throw new ReceiptError(409, "Existing negative balance requires reconciliation");
          if (line.pieceCount !== null) {
            const pieces = stock._sum.pieceDelta ?? 0n;
            if (pieces < 0n || (available === 0n) !== (pieces === 0n) || pieces + line.pieceCount > MAX_PIECES) {
              throw new ReceiptError(409, "Existing weight or piece balance requires reconciliation");
            }
          }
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
          quantity: formatBaseMilli(line.delta), actorId: receiver.id, pieceDelta: line.pieceCount, movementType: "RECEIPT", reasonCode: "PURCHASE_RECEIPT",
        } });
        await tx.receiptLine.create({ data: {
          receiptId: receipt.id, purchaseOrderLineId: line.original.id, movementId: movement.id,
          unitCode: line.line.unitCode, enteredQuantity: line.line.quantity, baseUnit: line.original.baseUnit,
          numerator: line.ratio.numerator, denominator: line.ratio.denominator,
          receivedBaseQuantity: formatBaseMilli(line.delta),
          pieceCount: line.pieceCount,
          slipNumber: line.weighbridge?.slipNumber ?? null,
          grossKg: line.weighbridge ? formatBaseMilli(line.weighbridge.gross) : null,
          tareKg: line.weighbridge ? formatBaseMilli(line.weighbridge.tare) : null,
          netKg: line.weighbridge ? formatBaseMilli(line.weighbridge.net) : null,
          invoiceWeightKg: line.weighbridge ? formatBaseMilli(line.weighbridge.invoice) : null,
          varianceFlag: line.weighbridge?.varianceFlag ?? null,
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
        pieceCount: line.pieceCount?.toString() ?? null,
        weighbridge: line.slipNumber !== null ? {
          slipNumber: line.slipNumber, grossKg: line.grossKg?.toFixed(3), tareKg: line.tareKg?.toFixed(3),
          netKg: line.netKg?.toFixed(3), invoiceWeightKg: line.invoiceWeightKg?.toFixed(3), varianceFlag: line.varianceFlag,
        } : null,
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
