import { Router } from "express";
import { prisma } from "../config/prisma";
import { getAuthContext, requireAuth } from "../middleware/auth.middleware";
import { BASE_RATIO } from "../services/ledger-quantity";
import { formatBaseMilli, toBaseMilli, UnitConversionError } from "../services/unit-conversion";

const router = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
class OrderError extends Error {
  constructor(public readonly status: 400 | 403 | 404 | 409, message: string) { super(message); }
}
function identifier(value: unknown, field: string, max = 128): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new OrderError(400, `Invalid ${field}`);
  }
  return value.trim();
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new OrderError(400, "Invalid order data");
  return value as Record<string, unknown>;
}
function parseOrder(input: unknown) {
  const data = object(input);
  const supplierName = identifier(data.supplierName, "supplier name", 200);
  const siteId = identifier(data.siteId, "site code");
  if (!Array.isArray(data.lines) || data.lines.length < 1 || data.lines.length > 50) {
    throw new OrderError(400, "Provide between 1 and 50 order lines");
  }
  const seen = new Set<string>();
  const lines = data.lines.map((raw: unknown) => {
    const line = object(raw);
    const productId = identifier(line.productId, "product ID").toLowerCase();
    if (!UUID.test(productId) || seen.has(productId)) throw new OrderError(400, "Invalid or duplicate product ID");
    seen.add(productId);
    const unitCode = identifier(line.unitCode, "unit code");
    const quantity = line.quantity;
    if (typeof quantity !== "string" || !/^\d{1,18}(?:\.\d{1,12})?$/.test(quantity)) {
      throw new OrderError(400, "Quantity must be a positive decimal string");
    }
    return { productId, unitCode, quantity };
  });
  return { supplierName, siteId, lines };
}

type DecimalValue = { toFixed(places: number): string };
function serialize<T extends { lines: Array<{ orderedBaseQuantity: DecimalValue; receivedBaseQuantity: DecimalValue; numerator: bigint; denominator: bigint }> }>(order: T) {
  return {
    ...order,
    lines: order.lines.map(line => ({ ...line,
      numerator: line.numerator.toString(), denominator: line.denominator.toString(),
      orderedBaseQuantity: line.orderedBaseQuantity.toFixed(3), receivedBaseQuantity: line.receivedBaseQuantity.toFixed(3),
    })),
  };
}

router.post("/", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const input = parseOrder(req.body);
    const order = await prisma.$transaction(async tx => {
      const site = await tx.site.findFirst({ where: { companyId: user.companyId, code: input.siteId, isActive: true }, select: { id: true, code: true } });
      if (!site) throw new OrderError(404, "Site not found");
      const buyer = await tx.teamUser.findFirst({ where: {
        id: user.id, companyId: user.companyId, isActive: true,
        role: { in: ["ADMINISTRATOR", "PURCHASE"] }, siteAccess: { some: { siteId: site.id } },
      }, select: { id: true } });
      if (!buyer) throw new OrderError(403, "Purchase order access denied");
      const products = await tx.product.findMany({ where: {
        companyId: user.companyId, isActive: true, id: { in: input.lines.map(line => line.productId) },
      }, select: { id: true, baseUnit: true, tracksPieces: true, units: { select: { unitCode: true, numerator: true, denominator: true } } } });
      const byId = new Map(products.map(product => [product.id, product] as const));
      const lines = input.lines.map(line => {
        const product = byId.get(line.productId);
        if (!product) throw new OrderError(404, "Product not found");
        if (product.tracksPieces && (product.baseUnit !== "KG" || line.unitCode === "PCS")) {
          throw new OrderError(400, "Dual-tracked orders require a permitted weight unit");
        }
        const ratio = line.unitCode === product.baseUnit ? BASE_RATIO : product.units.find(unit => unit.unitCode === line.unitCode);
        if (!ratio) throw new OrderError(400, "Unit is not permitted for this product");
        const milli = toBaseMilli(line.quantity, ratio);
        if (milli <= 0n) throw new OrderError(400, "Ordered quantity must be positive");
        return { productId: product.id, unitCode: line.unitCode, enteredQuantity: line.quantity,
          baseUnit: product.baseUnit, numerator: ratio.numerator, denominator: ratio.denominator,
          orderedBaseQuantity: formatBaseMilli(milli) };
      });
      // No stock write. All order lines and the header are committed together.
      const header = await tx.purchaseOrder.create({ data: {
        companyId: user.companyId, createdById: buyer.id, destinationSiteId: site.id,
        siteId: site.code, supplierName: input.supplierName,
      } });
      await tx.purchaseOrderLine.createMany({ data: lines.map(line => ({ ...line, purchaseOrderId: header.id })) });
      return tx.purchaseOrder.findUniqueOrThrow({ where: { id: header.id }, include: { lines: { orderBy: { productId: "asc" } } } });
    }, { isolationLevel: "RepeatableRead", maxWait: 10000, timeout: 15000 });
    res.status(201).json({ purchaseOrder: serialize(order) });
  } catch (error) {
    if (error instanceof OrderError) { res.status(error.status).json({ error: error.message }); return; }
    if (error instanceof UnitConversionError) { res.status(400).json({ error: error.message }); return; }
    console.error("Purchase order creation failed");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/:id", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const id = req.params.id;
    if (typeof id !== "string" || !UUID.test(id)) { res.status(400).json({ error: "Invalid order ID" }); return; }
    const order = await prisma.purchaseOrder.findFirst({ where: { id: id.toLowerCase(), companyId: user.companyId }, include: { lines: { orderBy: { productId: "asc" } } } });
    if (!order) { res.status(404).json({ error: "Purchase order not found" }); return; }
    res.status(200).json({ purchaseOrder: serialize(order) });
  } catch {
    console.error("Purchase order lookup failed");
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
