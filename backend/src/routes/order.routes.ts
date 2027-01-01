import { timingSafeEqual } from "node:crypto";
import { Router, type RequestHandler } from "express";
import { postgresPool } from "../config/postgres";

const router = Router();

function requireToken(name: string): RequestHandler {
  return (req, res, next) => {
    const secret = process.env[name]?.trim();
    if (!secret) {
      res.status(503).json({ error: "Order integration is disabled" });
      return;
    }
    const expected = Buffer.from("Bearer " + secret);
    const actual = Buffer.from(req.get("authorization") ?? "");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      res.sendStatus(401);
      return;
    }
    next();
  };
}

export const createOrder: RequestHandler = async (req, res) => {
  const key: unknown = req.body?.orderKey;
  if (typeof key !== "string" || !key.trim() || key.trim().length > 128 ||
      /[\u0000-\u001f\u007f]/.test(key)) {
    res.status(400).json({ error: "Provide an orderKey of 1–128 characters" });
    return;
  }

  const params = [key.trim()];
  const inserted = await postgresPool.query(
    'INSERT INTO "Order" ("orderKey") VALUES ($1) ' +
    'ON CONFLICT ("orderKey") DO NOTHING RETURNING id, "orderKey", status',
    params
  );
  if (inserted.rowCount === 1) {
    res.status(201).json({ order: inserted.rows[0] });
    return;
  }

  // A separate statement sees a concurrent winner after its commit.
  // Replaying an event must never reset a progressed order's status.
  const existing = await postgresPool.query(
    'SELECT id, "orderKey", status FROM "Order" WHERE "orderKey" = $1',
    params
  );
  if (!existing.rows[0]) {
    res.status(409).json({ error: "Order changed during replay. Retry the request." });
    return;
  }
  res.status(200).json({ order: existing.rows[0] });
};

router.post("/orders", requireToken("ORDER_API_TOKEN"), createOrder);
router.post("/webhooks/storefront", requireToken("STOREFRONT_WEBHOOK_TOKEN"), createOrder);

export default router;
