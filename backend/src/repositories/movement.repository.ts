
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
  pieceDelta?: unknown;
  measuredWeightKg?: unknown;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_PIECES = 9223372036854775807n;

function parsePieceDelta(value: unknown): bigint {
  if (typeof value !== "string" || !/^-?[0-9]{1,19}$/.test(value)) {
    throw new ProductMovementError(400, "Piece count must be a signed whole-number string");
  }
  const count = BigInt(value);
  if (count === 0n || count > MAX_PIECES || count < -MAX_PIECES) {
    throw new ProductMovementError(400, "Piece count must be non-zero and within range");
  }
  return count;
}

// One transaction implementation and lock namespace for both API versions.
async function appendMovement(data: CreateMovementInput | ProductMovementInput) {
    return prisma.$transaction(async (tx) => {
      let itemId: string;
      let delta: bigint;
      let pieceDelta: bigint | null = null;
      if ("productId" in data) {
        const product = await tx.product.findFirst({
          where: { id: data.productId, companyId: data.companyId, isActive: true },
          select: { code: true, baseUnit: true, tracksPieces: true, units: { select: { unitCode: true, numerator: true, denominator: true } } },
        });
        if (!product) throw new ProductMovementError(404, "Product not found");
        itemId = product.code;
        if (product.tracksPieces) {
          if (product.baseUnit !== "KG") throw new ProductMovementError(409, "Dual tracking requires KG base unit");
          pieceDelta = parsePieceDelta(data.pieceDelta);
        } else if (data.pieceDelta !== undefined || data.measuredWeightKg !== undefined) {
          throw new ProductMovementError(400, "Piece fields are only permitted for dual-tracked products");
        }
        try {
          if (product.tracksPieces && data.unitCode === "PCS") {
            if (parsePieceDelta(data.quantity) !== pieceDelta || typeof data.measuredWeightKg !== "string") {
              throw new ProductMovementError(400, "Piece-based movement requires matching piece count and measured weight");
            }
            delta = toBaseMilli(data.measuredWeightKg, BASE_RATIO);
          } else {
            if (data.measuredWeightKg !== undefined) {
              throw new ProductMovementError(400, "Measured weight override is only permitted for piece-based movements");
            }
            const ratio = data.unitCode === product.baseUnit ? BASE_RATIO : product.units.find(unit => unit.unitCode === data.unitCode);
            if (!ratio) throw new ProductMovementError(400, "Unit is not permitted for this product");
            delta = toBaseMilli(data.quantity, ratio);
          }
        } catch (error) {
          if (error instanceof UnitConversionError) throw new ProductMovementError(400, error.message);
          throw error;
        }
        if (delta === 0n) throw new ProductMovementError(400, "Quantity must be non-zero");
        if (pieceDelta !== null && (pieceDelta > 0n) !== (delta > 0n)) {
          throw new ProductMovementError(400, "Weight and piece count must have the same movement direction");
        }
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
        _sum: { quantity: true, pieceDelta: true },
        _count: { _all: true, pieceDelta: true },
      });

      // Exact arithmetic in thousandths. No floating-point balance checks.
      const available = toBaseMilli(result._sum.quantity?.toFixed(3) ?? "0", BASE_RATIO);
      const projected = available + delta;
      if (projected < 0n) {
        throw new InsufficientStockError();
      }
      if (pieceDelta !== null) {
        if (result._count._all !== result._count.pieceDelta) {
          throw new ProductMovementError(409, "Historical piece counts are incomplete; reconciliation required");
        }
        const projectedPieces = (result._sum.pieceDelta ?? 0n) + pieceDelta;
        if (projectedPieces < 0n) throw new InsufficientStockError();
        if (projectedPieces > MAX_PIECES) throw new ProductMovementError(409, "Piece balance exceeds supported range");
        // Full-piece stock cannot retain weight without pieces or vice versa.
        // Cutting and offcuts will require their own atomic workflow.
        if ((projectedPieces === 0n) !== (projected === 0n)) {
          throw new ProductMovementError(409, "Weight and piece balances must be reconciled together");
        }
      } else if (result._count.pieceDelta !== 0) {
        throw new ProductMovementError(409, "Existing piece-tracked history requires dual tracking");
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
          pieceDelta,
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
    const { pieceDelta: _pieceDelta, ...legacy } = movement;
    return { ...legacy, quantity: legacyQuantity(movement.quantity.toFixed(3)) };
  },

  async createProduct(data: ProductMovementInput) {
    const movement = await appendMovement(data);
    return { ...movement, quantity: movement.quantity.toFixed(3), pieceDelta: movement.pieceDelta?.toString() ?? null };
  },

  async findById(id: string, companyId: string) {
    const movement = await prisma.stockMovement.findFirst({
      where: { id, companyId },
    });
    if (!movement) return null;
    const { pieceDelta: _pieceDelta, ...legacy } = movement;
    return { ...legacy, quantity: legacyQuantity(movement.quantity.toFixed(3)) };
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
    return movements.map(({ pieceDelta: _pieceDelta, ...movement }) => ({ ...movement, quantity: legacyQuantity(movement.quantity.toFixed(3)) }));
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
