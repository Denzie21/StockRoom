
import { prisma } from "../config/prisma";

import type {
  CreateMovementInput,
  StockScope,
} from "../types/movement.types";

export class InsufficientStockError extends Error {
  constructor() {
    super("Insufficient stock");
    this.name = "InsufficientStockError";
  }
}

export const movementRepository = {
  async create(data: CreateMovementInput) {
    // Lock all writers for this exact company/item/site scope.
    const lockKey = JSON.stringify([
      "stockroom:stock:v1", data.companyId, data.itemId, data.siteId,
    ]);

    return prisma.$transaction(async (tx) => {
      // The lock is held until the transaction commits or rolls back.
      // Return an integer instead of PostgreSQL's unsupported void type.
      await tx.$queryRaw<Array<{ locked: number }>>`
        SELECT 1::integer AS locked
        FROM pg_advisory_xact_lock(hashtextextended(${lockKey}::text, 0::bigint))
      `;

      // Use a separate statement after obtaining the lock. ReadCommitted
      // sees movements committed by the previous lock holder.
      const result = await tx.stockMovement.aggregate({
        where: {
          companyId: data.companyId,
          itemId: data.itemId,
          siteId: data.siteId,
        },
        _sum: { quantity: true },
      });

      const available = result._sum.quantity ?? 0;
      const projected = available + data.quantity;
      if (!Number.isSafeInteger(available) || !Number.isSafeInteger(projected)) {
        throw new Error("Stock balance outside safe integer range");
      }
      if (projected < 0) {
        throw new InsufficientStockError();
      }

      return tx.stockMovement.create({
        data: {
          companyId: data.companyId,
          itemId: data.itemId,
          siteId: data.siteId,
          quantity: data.quantity,
          actorId: data.actorId,
        },
      });
    }, {
      isolationLevel: "ReadCommitted",
      maxWait: 30000,
      timeout: 30000,
    });
  },

  async findById(id: string, companyId: string) {
    return prisma.stockMovement.findFirst({
      where: { id, companyId },
    });
  },

  async findAll(scope: StockScope) {
    return prisma.stockMovement.findMany({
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

    return result._sum.quantity ?? 0;
  },
};
