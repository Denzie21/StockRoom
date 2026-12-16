
import { prisma } from "../config/prisma";

import type {
  CreateMovementInput,
  StockScope,
} from "../types/movement.types";

export const movementRepository = {
  async create(data: CreateMovementInput) {
    return prisma.stockMovement.create({
      data: {
        itemId: data.itemId,
        siteId: data.siteId,
        quantity: data.quantity,
        actorId: data.actorId,
      },
    });
  },

  async findById(id: string) {
    return prisma.stockMovement.findUnique({
      where: { id },
    });
  },

  async findAll(scope: StockScope) {
    return prisma.stockMovement.findMany({
      where: {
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
