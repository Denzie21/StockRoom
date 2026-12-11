
import type {
  Request,
  Response,
} from "express";

import {
  movementService,
  MovementValidationError,
} from "../services/movement.service";

import { InsufficientStockError, SiteAccessError, ProductMovementError } from "../repositories/movement.repository";

import {
  getAuthContext,
} from "../middleware/auth.middleware";

function handleError(
  error: unknown,
  res: Response
): void {
  if (error instanceof SiteAccessError || error instanceof ProductMovementError) {
    res.status(error.status).json({ error: error.message });
    return;
  }

  if (error instanceof InsufficientStockError) {
    res.status(409).json({ error: error.message });
    return;
  }

  if (error instanceof MovementValidationError) {
    res.status(400).json({
      error: error.message,
    });

    return;
  }

  console.error("Movement API error");

  res.status(500).json({
    error: "Internal server error",
  });
}

export async function createMovement(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const { user } = getAuthContext(res);

    const movement =
      await movementService.createMovement({
        itemId: req.body?.itemId,
        siteId: req.body?.siteId,
        quantity: req.body?.quantity,
        reasonCode: req.body?.reasonCode,
        reasonNote: req.body?.reasonNote,

        // Never trust a client-supplied actor ID.
        actorId: user.id,
      }, user.companyId);

    res.status(201).json({
      message: "Stock movement created successfully",
      movement,
    });

  } catch (error) {
    handleError(error, res);
  }
}

export async function getMovement(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const movement =
      await movementService.getMovement(
        req.params.id,
        getAuthContext(res).user.companyId
      );

    if (!movement) {
      res.status(404).json({
        error: "Stock movement not found",
      });

      return;
    }

    res.status(200).json({ movement });

  } catch (error) {
    handleError(error, res);
  }
}

export async function getMovements(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const movements =
      await movementService.getMovements(
        req.query.itemId,
        req.query.siteId,
        getAuthContext(res).user.companyId
      );

    res.status(200).json({ movements });

  } catch (error) {
    handleError(error, res);
  }
}

export async function getStockOnHand(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const stock =
      await movementService.getStockOnHand(
        req.query.itemId,
        req.query.siteId,
        getAuthContext(res).user.companyId
      );

    res.status(200).json(stock);

  } catch (error) {
    handleError(error, res);
  }
}
