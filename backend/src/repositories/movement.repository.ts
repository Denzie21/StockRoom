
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
  reasonCode?: unknown;
  reasonNote?: unknown;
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


const MANUAL_REASON_CODES = [
  "STOCK_RECEIVED",
  "STOCK_ISSUED",
  "ENTRY_ERROR",
  "OTHER"
] as const;

function parseMovementAudit(
  data: CreateMovementInput | ProductMovementInput,
  delta: bigint
) {
  const legacy = {
    movementType: "LEGACY_UNCLASSIFIED",
    reasonCode: null,
    reasonNote: null
  };

  if (!("productId" in data)) {
    return legacy;
  }

  if (
    data.reasonCode === undefined
  ) {
    throw new ProductMovementError(
      400,
      "Movement reason is required"
    );
  }

  if (
    typeof data.reasonCode !== "string" ||
    !(MANUAL_REASON_CODES as readonly string[])
      .includes(data.reasonCode)
  ) {
    throw new ProductMovementError(
      400,
      "Invalid movement reason"
    );
  }

  if (
    data.reasonNote !== undefined &&
    (
      typeof data.reasonNote !== "string" ||
      data.reasonNote.trim().length > 1000
    )
  ) {
    throw new ProductMovementError(
      400,
      "Invalid movement reason note"
    );
  }

  const reasonNote =
    typeof data.reasonNote === "string"
      ? data.reasonNote.trim() || null
      : null;

  if (data.reasonCode === "OTHER" && !reasonNote) {
    throw new ProductMovementError(
      400,
      "OTHER reason requires an explanatory note"
    );
  }

  if (
    (data.reasonCode === "STOCK_RECEIVED" && delta < 0n) ||
    (data.reasonCode === "STOCK_ISSUED" && delta > 0n)
  ) {
    throw new ProductMovementError(
      400,
      "Movement reason does not match quantity direction"
    );
  }

  return {
    movementType: delta > 0n
      ? "MANUAL_IN"
      : "MANUAL_OUT",
    reasonCode: data.reasonCode,
    reasonNote
  };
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
          ...parseMovementAudit(data, delta),
        },
      });
    }, {
      isolationLevel: "ReadCommitted",
      maxWait: 30000,
      timeout: 30000,
    });
}

export const movementRepository = {

  async reverseManualMovement(data: {
    companyId: string;
    actorId: string;
    movementId: string;
    reasonCode: unknown;
    reasonNote: unknown;
  }) {

    if (
      data.reasonCode !== "ENTRY_ERROR" ||
      typeof data.reasonNote !== "string" ||
      data.reasonNote.trim().length === 0 ||
      data.reasonNote.trim().length > 1000
    ) {
      throw new ProductMovementError(
        400,
        "Reversal requires ENTRY_ERROR and an explanatory note"
      );
    }

    const reasonNote = data.reasonNote.trim();

    const movement = await prisma.$transaction(
      async tx => {

        const original = await tx.stockMovement.findFirst({
          where: {
            id: data.movementId,
            companyId: data.companyId
          },
          include: {
            receiptLine: { select: { id: true } },
            transferDispatchLine: { select: { id: true } },
            transferReceiptLine: { select: { id: true } },
            stockCountAdjustment: true,
            steelCut: true,
            stockRegrade: true,
            steelStockRegrade: true
          }
        });

        if (!original) {
          throw new ProductMovementError(
            404,
            "Stock movement not found"
          );
        }

        if (
          !["MANUAL_IN", "MANUAL_OUT"]
            .includes(original.movementType) ||
          original.pieceDelta !== null ||
          original.reversalOfId !== null ||
          original.receiptLine ||
          original.transferDispatchLine ||
          original.transferReceiptLine ||
          original.stockCountAdjustment ||
          original.steelCut ||
          original.stockRegrade ||
          original.steelStockRegrade
        ) {
          throw new ProductMovementError(
            409,
            "Movement requires a dedicated correction workflow"
          );
        }

        const lockKey = JSON.stringify([
          "stockroom:stock:v1",
          data.companyId,
          original.itemId,
          original.siteId
        ]);

        await tx.$queryRaw<Array<{ locked: number }>>`
          SELECT 1::integer AS locked
          FROM pg_advisory_xact_lock(
            hashtextextended(${lockKey}::text, 0::bigint)
          )
        `;

        // Recheck authorization after obtaining the stock lock.

        const site = await tx.site.findFirst({
          where: {
            companyId: data.companyId,
            code: original.siteId,
            isActive: true
          },
          select: { id: true }
        });

        if (!site) {
          throw new SiteAccessError(404);
        }

        const actor = await tx.teamUser.findFirst({
          where: {
            id: data.actorId,
            companyId: data.companyId,
            isActive: true,
            role: "ADMINISTRATOR",
            siteAccess: {
              some: { siteId: site.id }
            }
          },
          select: { id: true }
        });

        if (!actor) {
          throw new SiteAccessError(403);
        }

        const previous = await tx.stockMovement.findUnique({
          where: {
            reversalOfId: original.id
          },
          select: { id: true }
        });

        if (previous) {
          throw new ProductMovementError(
            409,
            "Movement has already been reversed"
          );
        }

        const product = await tx.product.findFirst({
          where: {
            companyId: data.companyId,
            code: original.itemId
          },
          select: {
            id: true,
            tracksPieces: true,
            category: true
          }
        });

        if (!product || product.tracksPieces) {
          throw new ProductMovementError(
            409,
            "Product requires a dedicated correction workflow"
          );
        }

        const gradeHistory = await tx.stockRegrade.count({
          where: {
            companyId: data.companyId,
            productId: product.id
          }
        });

        if (gradeHistory > 0) {
          throw new ProductMovementError(
            409,
            "Graded stock requires a dedicated correction workflow"
          );
        }

        const balance = await tx.stockMovement.aggregate({
          where: {
            companyId: data.companyId,
            itemId: original.itemId,
            siteId: original.siteId
          },
          _sum: {
            quantity: true
          },
          _count: {
            pieceDelta: true
          }
        });

        if (balance._count.pieceDelta !== 0) {
          throw new ProductMovementError(
            409,
            "Piece-tracked history requires reconciliation"
          );
        }

        const available = toBaseMilli(
          balance._sum.quantity?.toFixed(3) ?? "0",
          BASE_RATIO
        );

        const delta = -toBaseMilli(
          original.quantity.toFixed(3),
          BASE_RATIO
        );

        const projected = available + delta;

        if (projected < 0n) {
          throw new InsufficientStockError();
        }

        const exactQuantity = formatBaseMilli(delta);

        try {
          legacyQuantity(exactQuantity);
          legacyQuantity(formatBaseMilli(projected));
        } catch {
          throw new ProductMovementError(
            409,
            "Reversal exceeds supported ledger precision"
          );
        }

        return tx.stockMovement.create({
          data: {
            companyId: data.companyId,
            itemId: original.itemId,
            siteId: original.siteId,
            actorId: actor.id,
            quantity: exactQuantity,
            pieceDelta: null,
            movementType: "REVERSAL",
            reasonCode: "ENTRY_ERROR",
            reasonNote,
            reversalOfId: original.id
          }
        });

      },
      {
        isolationLevel: "ReadCommitted",
        maxWait: 30000,
        timeout: 30000
      }
    );

    return {
      ...movement,
      quantity: movement.quantity.toFixed(3),
      pieceDelta: movement.pieceDelta?.toString() ?? null
    };
  },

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
