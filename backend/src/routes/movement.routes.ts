
import { Router } from "express";

import {
  createMovement,
  getMovement,
  getMovements,
  getStockOnHand,
} from "../controllers/movement.controller";

const router = Router();

router.post("/movements", createMovement);

router.get("/movements", getMovements);

router.get("/movements/:id", getMovement);

router.get("/stock-on-hand", getStockOnHand);

export default router;
