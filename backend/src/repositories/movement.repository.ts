
import { prisma } from "../config/prisma";
import { formatBaseMilli, toBaseMilli, UnitConversionError } from "../services/unit-conversion";
import { legacyQuantity, BASE_RATIO } from "../services/ledger-quantity";

import type {
  CreateMovementInput,
  StockScope,
} from "../types/movement.types";

export class SiteAccessError extends Error {
  constructor(public readonly status: 403 | 404) {
    super(status === 404 ? "Site not found" : "Site access denied");
    this.name = "SiteAccessError";
  }
}

export class InsufficientStockError extends Error {
  constructor() {
    super("Insufficient stock");
    this.name = "InsufficientStockError";
  }
}

export class ProductMovementError extends Error {
  constructor(public readonly status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = "ProductMovementError";
  }
}

export interface ProductMovementInput {
  companyId: string;
  actorId: string;
  productId: string;
  siteId: string;
  quantity: string;
  unitCode: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// One transaction implementation and lock namespace for both API versions.
async function appendMovement(data: CreateMovementInput | ProductMovementInput) {
    return prisma.$transaction(async (tx) => {
      let itemId: string;
      let delta: bigint;
      if ("productId" in data) {
        const product = await tx.product.findFirst({
          where: { id: data.productId, companyId: data.companyId, isActive: true },
          select: { code: true, baseUnit: true, units: { select: { unitCode: true, numerator: true, denominator: true } } },
        });
        if (!product) throw new ProductMovementError(404, "Product not found");
        itemId = product.code;
        const ratio = data.unitCode === product.baseUnit ? BASE_RATIO : product.units.find(unit => unit.unitCode === data.unitCode);
        if (!ratio) throw new ProductMovementError(400, "Unit is not permitted for this product");
        try {
          delta = toBaseMilli(data.quantity, ratio);
        } catch (error) {
          if (error instanceof UnitConversionError) throw new ProductMovementError(400, error.message);
          throw error;
        }
        if (delta === 0n) throw new ProductMovementError(400, "Quantity must be non-zero");
      } else {
        itemId = data.itemId;
        delta = toBaseMilli(String(data.quantity), BASE_RATIO);
      }
      const lockKey = JSON.stringify([
        "stockroom:stock:v1", data.companyId, itemId, data.siteId,
      ]);
      // siteId in the existing ledger is a site CODE, scoped by company.
      const site = await tx.site.findFirst({
        where: { companyId: data.companyId, code: data.siteId, isActive: true },
        select: { id: true },
      });
      if (!site) throw new SiteAccessError(404);

      // Generic manual ledger writes are restricted to administrators and yard
      // supervisors. Other roles will use their specific workflow endpoints.
      const authorized = await tx.teamUser.findFirst({
        where: {
          id: data.actorId,
          companyId: data.companyId,
          isActive: true,
          role: { in: ["ADMINISTRATOR", "YARD_SUPERVISOR"] },
          siteAccess: { some: { siteId: site.id } },
        },
        select: { id: true },
      });
      if (!authorized) throw new SiteAccessError(403);

      // The lock is held until the transaction commits or rolls back.
      // Return an integer instead of PostgreSQL's unsupported void type.
      await tx.$queryRaw<Array<{ locked: number }>>`
        SELECT 1::integer AS locked
        FROM pg_advisory_xact_lock(hashtextextended(${lockKey}::text, 0::bigint))
      `;

      // Legacy whole-unit writes cannot bypass catalog conversions, even for
      // discontinued products or when the caller supplies a product UUID.
      if (!("productId" in data)) {
        const catalogued = await tx.product.findFirst({
          where: {
            companyId: data.companyId,
            OR: [{ code: itemId }, ...(UUID_PATTERN.test(itemId) ? [{ id: itemId }] : [])],
          },
          select: { id: true },
        });
        if (catalogued) throw new ProductMovementError(409, "Use the product-aware movement API");
      }

      // Use a separate statement after obtaining the lock. ReadCommitted
      // sees movements committed by the previous lock holder.
      const result = await tx.stockMovement.aggregate({
        where: {
          companyId: data.companyId,
          itemId,
          siteId: data.siteId,
        },
        _sum: { quantity: true },
      });

      // Exact arithmetic in thousandths. No floating-point balance checks.
      const available = toBaseMilli(result._sum.quantity?.toFixed(3) ?? "0", BASE_RATIO);
      const projected = available + delta;
      if (projected < 0n) {
        throw new InsufficientStockError();
      }
      // Fail closed if the projected balance cannot be stored or represented
      // faithfully by the legacy numeric JSON contract.
      // Preserve compatibility with existing numeric reads while v1 stock
      // reads are being developed. Fail before inserting any movement.
      const exactQuantity = formatBaseMilli(delta);
      try {
        legacyQuantity(formatBaseMilli(projected));
        legacyQuantity(exactQuantity);
      } catch (error) {
        if (error instanceof UnitConversionError || error instanceof RangeError) {
          throw new ProductMovementError(409, "Quantity exceeds the current ledger compatibility range");
        }
        throw error;
      }

      return tx.stockMovement.create({
        data: {
          companyId: data.companyId,
          itemId,
          siteId: data.siteId,
          quantity: exactQuantity,
          actorId: data.actorId,
        },
      });
    }, {
      isolationLevel: "ReadCommitted",
      maxWait: 30000,
      timeout: 30000,
    });
}

export const movementRepository = {
  async create(data: CreateMovementInput) {
    const movement = await appendMovement(data);
    return { ...movement, quantity: legacyQuantity(movement.quantity.toFixed(3)) };
  },

  async createProduct(data: ProductMovementInput) {
    const movement = await appendMovement(data);
    return { ...movement, quantity: movement.quantity.toFixed(3) };
  },

  async findById(id: string, companyId: string) {
    const movement = await prisma.stockMovement.findFirst({
      where: { id, companyId },
    });
    return movement ? { ...movement, quantity: legacyQuantity(movement.quantity.toFixed(3)) } : null;
  },

  async findAll(scope: StockScope) {
    const movements = await prisma.stockMovement.findMany({
      where: {
        companyId: scope.companyId,
        itemId: scope.itemId,
        siteId: scope.siteId,
      },
      orderBy: [
        { createdAt: "desc" },
        { id: "desc" },
      ],
      take: 100,
    });
    return movements.map(movement => ({ ...movement, quantity: legacyQuantity(movement.quantity.toFixed(3)) }));
  },

  async getStockOnHand(scope: StockScope) {
    const result = await prisma.stockMovement.aggregate({
      where: {
        companyId: scope.companyId,
        itemId: scope.itemId,
        siteId: scope.siteId,
      },
      _sum: {
        quantity: true,
      },
    });

    return legacyQuantity(result._sum.quantity?.toFixed(3) ?? "0");
  },
};
