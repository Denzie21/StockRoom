
import { Router } from "express";

import {
  createMovement,
  getMovement,
  getMovements,
  getStockOnHand,
} from "../controllers/movement.controller";

import {
  getInventoryScopes,
} from "../controllers/inventory.controller";

import {
  requireAuth,
} from "../middleware/auth.middleware";

const router = Router();

router.get(
  "/inventory/scopes",
  requireAuth,
  getInventoryScopes
);

router.post(
  "/movements",
  requireAuth,
  createMovement
);

router.get(
  "/movements",
  requireAuth,
  getMovements
);

router.get(
  "/movements/:id",
  requireAuth,
  getMovement
);

router.get(
  "/stock-on-hand",
  requireAuth,
  getStockOnHand
);

export default router;
