
import { prisma } from "../config/prisma";
import { formatBaseMilli, toBaseMilli } from "../services/unit-conversion";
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

export const movementRepository = {
  async create(data: CreateMovementInput) {
    // Lock all writers for this exact company/item/site scope.
    const lockKey = JSON.stringify([
      "stockroom:stock:v1", data.companyId, data.itemId, data.siteId,
    ]);

    return prisma.$transaction(async (tx) => {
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

      // Exact arithmetic in thousandths. No floating-point balance checks.
      const available = toBaseMilli(result._sum.quantity?.toFixed(3) ?? "0", BASE_RATIO);
      const projected = available + toBaseMilli(String(data.quantity), BASE_RATIO);
      if (projected < 0n) {
        throw new InsufficientStockError();
      }
      // Fail closed if the projected balance cannot be stored or represented
      // faithfully by the legacy numeric JSON contract.
      legacyQuantity(formatBaseMilli(projected));

      const movement = await tx.stockMovement.create({
        data: {
          companyId: data.companyId,
          itemId: data.itemId,
          siteId: data.siteId,
          quantity: data.quantity,
          actorId: data.actorId,
        },
      });
      return { ...movement, quantity: legacyQuantity(movement.quantity.toFixed(3)) };
    }, {
      isolationLevel: "ReadCommitted",
      maxWait: 30000,
      timeout: 30000,
    });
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
