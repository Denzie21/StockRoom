
import { movementRepository } from "../repositories/movement.repository";

import type {
  CreateMovementInput,
  StockScope,
  StockOnHand,
} from "../types/movement.types";

export class MovementValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MovementValidationError";
  }
}

function validateIdentifier(
  value: unknown,
  field: string
): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.trim().length > 128
  ) {
    throw new MovementValidationError(
      `${field} must be a non-empty string of up to 128 characters`
    );
  }

  return value.trim();
}

export const movementService = {
  async createMovement(input: unknown, companyId: string) {
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input)
    ) {
      throw new MovementValidationError(
        "Movement data is required"
      );
    }

    const data = input as Record<string, unknown>;

    const itemId = validateIdentifier(
      data.itemId,
      "itemId"
    );

    const siteId = validateIdentifier(
      data.siteId,
      "siteId"
    );

    const actorId = validateIdentifier(
      data.actorId,
      "actorId"
    );

    if (
      typeof data.quantity !== "number" ||
      !Number.isInteger(data.quantity) ||
      data.quantity === 0 ||
      data.quantity < -2147483648 ||
      data.quantity > 2147483647
    ) {
      throw new MovementValidationError(
        "Quantity must be a non-zero 32-bit integer"
      );
    }

    const movement: CreateMovementInput = {
      companyId,
      itemId,
      siteId,
      actorId,
      quantity: data.quantity,
      reasonCode: data.reasonCode,
      reasonNote: data.reasonNote,
    };

    return movementRepository.create(movement);
  },

  async getMovement(id: unknown, companyId: string) {
    const movementId = validateIdentifier(id, "id");

    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (!uuidPattern.test(movementId)) {
      throw new MovementValidationError(
        "Invalid movement ID"
      );
    }

    return movementRepository.findById(movementId, companyId);
  },

  async getMovements(
    itemId: unknown,
    siteId: unknown,
    companyId: string
  ) {
    const scope: StockScope = {
      companyId,
      itemId: validateIdentifier(itemId, "itemId"),
      siteId: validateIdentifier(siteId, "siteId"),
    };

    return movementRepository.findAll(scope);
  },

  async getStockOnHand(
    itemId: unknown,
    siteId: unknown,
    companyId: string
  ): Promise<StockOnHand> {
    const scope: StockScope = {
      companyId,
      itemId: validateIdentifier(itemId, "itemId"),
      siteId: validateIdentifier(siteId, "siteId"),
    };

    const quantity =
      await movementRepository.getStockOnHand(scope);

    return {
      itemId: scope.itemId,
      siteId: scope.siteId,
      quantity,
    };
  },
};
