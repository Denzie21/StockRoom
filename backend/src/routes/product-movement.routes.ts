import { Router } from "express";
import { getAuthContext, requireAuth } from "../middleware/auth.middleware";
import { movementRepository, SiteAccessError, InsufficientStockError, ProductMovementError } from "../repositories/movement.repository";

const router = Router();
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 128;
}

router.post("/", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const { productId, siteId, quantity, unitCode, pieceDelta, measuredWeightKg } = req.body ?? {};
    if (typeof productId !== "string" || !UUID_PATTERN.test(productId) ||
        !isIdentifier(siteId) || !isIdentifier(unitCode) ||
        typeof quantity !== "string" || !/^-?\d{1,18}(?:\.\d{1,12})?$/.test(quantity)) {
      res.status(400).json({ error: "Valid product ID, site code, decimal quantity and unit code are required" });
      return;
    }
    // Ignore all caller-supplied company, actor, role and conversion overrides.
    const movement = await movementRepository.createProduct({
      companyId: user.companyId,
      actorId: user.id,
      productId: productId.toLowerCase(),
      siteId: siteId.trim(),
      quantity,
      unitCode: unitCode.trim(),
      pieceDelta,
      measuredWeightKg,
      reasonCode: req.body?.reasonCode,
      reasonNote: req.body?.reasonNote,
    });
    res.status(201).json({ message: "Stock movement created successfully", movement });
  } catch (error) {
    if (error instanceof ProductMovementError || error instanceof SiteAccessError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    if (error instanceof InsufficientStockError) {
      res.status(409).json({ error: error.message });
      return;
    }
    console.error("Product movement API error");
    res.status(500).json({ error: "Internal server error" });
  }
});


function isReversalConflict(error: unknown): boolean {
  const visited = new Set<object>();
  let current: unknown = error;

  while (
    typeof current === "object" &&
    current !== null
  ) {
    if (visited.has(current)) return false;

    visited.add(current);

    const details =
      current as Record<string, unknown>;

    const codes = [
      "P2002",
      "P2034",
      "23505",
      "40001",
      "40P01",
      "UniqueConstraintViolation",
      "TransactionWriteConflict"
    ];

    if (
      [
        details.code,
        details.originalCode,
        details.kind
      ].some(value =>
        typeof value === "string" &&
        codes.includes(value)
      )
    ) {
      return true;
    }

    current = details.cause;
  }

  return false;
}

router.post("/:id/reverse", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);

    if (user.role !== "ADMINISTRATOR") {
      res.status(403).json({
        error: "Administrator access required"
      });
      return;
    }

    const id = req.params.id;

    if (
      typeof id !== "string" ||
      !UUID_PATTERN.test(id)
    ) {
      res.status(400).json({
        error: "Invalid movement identifier"
      });
      return;
    }

    const movement =
      await movementRepository.reverseManualMovement({
        companyId: user.companyId,
        actorId: user.id,
        movementId: id.toLowerCase(),
        reasonCode: req.body?.reasonCode,
        reasonNote: req.body?.reasonNote
      });

    res.status(201).json({
      message: "Stock movement reversed successfully",
      movement
    });

  } catch (error) {

    if (
      error instanceof ProductMovementError ||
      error instanceof SiteAccessError
    ) {
      res.status(error.status).json({
        error: error.message
      });
      return;
    }

    if (error instanceof InsufficientStockError) {
      res.status(409).json({
        error: error.message
      });
      return;
    }

    if (isReversalConflict(error)) {
      res.status(409).json({
        error: "Concurrent reversal conflict"
      });
      return;
    }

    console.error("Movement reversal failed");

    res.status(500).json({
      error: "Internal server error"
    });
  }
});

export default router;
