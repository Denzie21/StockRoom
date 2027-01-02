import { CountStatus } from "../generated/prisma/client";
import { prisma } from "../config/prisma";

interface CreateCountInput {
  itemId: string;
  siteId: string;
  countedQuantity: number;
  actorId: string;
}

interface ApproveCountInput {
  countId: string;
  actorId: string;
  reason: string;
}

/**
 * 1 & 3. Record a physical count.
 * Calculates systemQuantity from the append-only ledger.
 */
export async function createStockCount(input: CreateCountInput) {
  const { itemId, siteId, countedQuantity, actorId } = input;

  if (countedQuantity < 0) {
    throw new Error('Counted quantity cannot be negative.');
  }

  // Sum all existing movements for this item and site to get current system stock
  const aggregation = await prisma.stockMovement.aggregate({
    where: { itemId, siteId },
    _sum: { quantity: true },
  });

  const systemQuantity = aggregation._sum.quantity ?? 0;
  const difference = countedQuantity - systemQuantity;

  // No difference -> no approval needed; otherwise -> PENDING
  const status =
    difference === 0 ? CountStatus.NO_DIFFERENCE : CountStatus.PENDING;

  return prisma.stockCount.create({
    data: {
      itemId,
      siteId,
      countedQuantity,
      systemQuantity,
      difference,
      status,
      countedBy: actorId,
    },
  });
}

/**
 * 2. Approve a pending count and post the adjustment to the ledger.
 */
export async function approveStockCount(input: ApproveCountInput) {
  const { countId, actorId, reason } = input;

  if (!reason?.trim()) {
    throw new Error('An adjustment reason is required for approval.');
  }

  return prisma.$transaction(async (tx) => {
    const count = await tx.stockCount.findUnique({
      where: { id: countId },
    });

    if (!count) {
      throw new Error('Stock count not found.');
    }

    if (count.status !== CountStatus.PENDING) {
      throw new Error(
        `Count cannot be approved because its status is ${count.status}.`
      );
    }

    // Create the adjustment movement in the append-only ledger
    const movement = await tx.stockMovement.create({
      data: {
        itemId: count.itemId,
        siteId: count.siteId,
        quantity: count.difference, // Positive for surplus, negative for shortage
        actorId,
      },
    });

    // Mark the count as approved and link the movement ID
    const updatedCount = await tx.stockCount.update({
      where: { id: countId },
      data: {
        status: CountStatus.APPROVED,
        approvedBy: actorId,
        approvedAt: new Date(),
        reason,
        adjustmentMovementId: movement.id,
      },
    });

    return { count: updatedCount, movement };
  });
}