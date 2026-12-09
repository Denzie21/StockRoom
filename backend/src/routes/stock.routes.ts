import { Router } from "express";
import { prisma } from "../config/prisma";
import { getAuthContext, requireAuth } from "../middleware/auth.middleware";
import { BASE_RATIO } from "../services/ledger-quantity";
import { formatBaseMilli, formatInUnit, toBaseMilli, UnitConversionError } from "../services/unit-conversion";

const router = Router();
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.get("/", requireAuth, async (req, res): Promise<void> => {
  try {
    const { productId, unitCode } = req.query;
    if (typeof productId !== "string" || !UUID_PATTERN.test(productId) ||
        (unitCode !== undefined && (typeof unitCode !== "string" || unitCode.trim().length === 0 || unitCode.length > 128))) {
      res.status(400).json({ error: "Valid product ID and optional unit code are required" });
      return;
    }
    const requestedUnit = typeof unitCode === "string" ? unitCode.trim() : undefined;
    const { user } = getAuthContext(res);

    // All reads share a consistent snapshot. No writes or locks on stock rows.
    const result = await prisma.$transaction(async (tx) => {
      const product = await tx.product.findFirst({
        where: { id: productId.toLowerCase(), companyId: user.companyId },
        select: {
          id: true, code: true, baseUnit: true, isActive: true,
          units: { select: { unitCode: true, numerator: true, denominator: true } },
        },
      });
      if (!product) return { status: 404 as const, body: { error: "Product not found" } };
      const displayUnit = requestedUnit ?? product.baseUnit;
      const ratio = displayUnit === product.baseUnit ? BASE_RATIO : product.units.find(unit => unit.unitCode === displayUnit);
      if (!ratio) return { status: 400 as const, body: { error: "Unit is not permitted for this product" } };

      // Include inactive sites so their remaining inventory does not disappear.
      const sites = await tx.site.findMany({
        where: { companyId: user.companyId },
        select: { id: true, code: true, name: true, isActive: true },
        orderBy: [{ code: "asc" }, { id: "asc" }],
      });
      // Ledger identifiers are company-scoped product and site codes, not UUIDs.
      const groups = await tx.stockMovement.groupBy({
        by: ["siteId"],
        where: { companyId: user.companyId, itemId: product.code },
        _sum: { quantity: true },
      });
      const codes = new Set(sites.map(site => site.code));
      if (groups.some(group => !codes.has(group.siteId))) {
        return { status: 409 as const, body: { error: "Stock contains unmapped site codes; reconciliation required" } };
      }
      const balances = new Map(groups.map(group => [group.siteId, toBaseMilli(group._sum.quantity?.toFixed(3) ?? "0", BASE_RATIO)] as const));
      let total = 0n;
      const rows = sites.map(site => {
        const base = balances.get(site.code) ?? 0n;
        total += base;
        return {
          siteId: site.id, siteCode: site.code, siteName: site.name, isActive: site.isActive,
          baseQuantity: formatBaseMilli(base), quantity: formatInUnit(base, ratio),
        };
      });
      return {
        status: 200 as const,
        body: {
          productId: product.id, isActive: product.isActive, baseUnit: product.baseUnit, unitCode: displayUnit,
          sites: rows, totalBaseQuantity: formatBaseMilli(total), totalQuantity: formatInUnit(total, ratio),
          // Unknown until the transfer workflow exists; never fabricate zero.
          inTransit: null,
        },
      };
    }, { isolationLevel: "RepeatableRead", maxWait: 10000, timeout: 10000 });
    res.status(result.status).json(result.body);
  } catch (error) {
    if (error instanceof UnitConversionError) {
      res.status(409).json({ error: "Stock or conversion exceeds the supported precision; reconciliation required" });
      return;
    }
    console.error("Stock lookup failed");
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
