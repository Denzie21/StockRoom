import { editHold, schedule } from "../services/release";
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
  if ("order" in result.body) await schedule(result.body.order);
  res.status(result.status).json(result.body);
};

router.post("/orders", requireToken("ORDER_API_TOKEN"), createOrder);
router.post("/webhooks/storefront", requireToken("STOREFRONT_WEBHOOK_TOKEN"), createOrder);

function change(cancel: boolean): RequestHandler {
  return async (req, res) => {
    const id = String(req.params.id);
    const minutes = cancel ? null : req.body?.holdMinutes;
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id) ||
        (!cancel && (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440))) {
      res.status(400).json({ error: "Invalid ID or holdMinutes" });
      return;
    }
    const order = await editHold(id, minutes);
    if (!order) {
      res.status(409).json({ error: "NO_ACTIVE_HOLD" });
      return;
    }
    await schedule(order);
    res.status(cancel ? 202 : 200).json({ order });
  };
}
router.patch("/orders/:id", requireToken("ORDER_API_TOKEN"), change(false));
router.post("/orders/:id/cancel", requireToken("ORDER_API_TOKEN"), change(true));
export default router;
