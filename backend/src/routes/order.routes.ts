import { timingSafeEqual } from "node:crypto";
import { Router, type RequestHandler } from "express";
import { reserveOrder } from "../services/reserve-order";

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

  const { sku, quantity } = req.body;
  if ((sku !== undefined && (typeof sku !== "string" || !sku.trim() ||
      sku.trim().length > 128 || /[\u0000-\u001f\u007f]/.test(sku))) ||
      (quantity !== undefined && (sku === undefined || quantity !== 1))) {
    res.status(400).json({ error: "Reservations require a valid SKU and one unit" });
    return;
  }
  const result = await reserveOrder(key.trim(), sku?.trim() ?? null);
  res.status(result.status).json(result.body);
};

router.post("/orders", requireToken("ORDER_API_TOKEN"), createOrder);
router.post("/webhooks/storefront", requireToken("STOREFRONT_WEBHOOK_TOKEN"), createOrder);

export default router;
