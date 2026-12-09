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
          id: true, code: true, baseUnit: true, isActive: true, tracksPieces: true,
          units: { select: { unitCode: true, numerator: true, denominator: true } },
        },
      });
      if (!product) return { status: 404 as const, body: { error: "Product not found" } };
      const displayUnit = requestedUnit ?? product.baseUnit;
      if (product.tracksPieces && product.baseUnit !== "KG") {
        return { status: 409 as const, body: { error: "Dual tracking requires KG base unit" } };
      }
      const pieceDisplay = product.tracksPieces && displayUnit === "PCS";
      const ratio = pieceDisplay || displayUnit === product.baseUnit ? BASE_RATIO : product.units.find(unit => unit.unitCode === displayUnit);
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
        _sum: { quantity: true, pieceDelta: true },
        _count: { _all: true, pieceDelta: true },
      });
      const codes = new Set(sites.map(site => site.code));
      if (groups.some(group => !codes.has(group.siteId))) {
        return { status: 409 as const, body: { error: "Stock contains unmapped site codes; reconciliation required" } };
      }
      if (groups.some(group => product.tracksPieces
        ? group._count._all !== group._count.pieceDelta
        : group._count.pieceDelta !== 0)) {
        return { status: 409 as const, body: { error: "Piece tracking history is incomplete or inconsistent; reconciliation required" } };
      }
      const balances = new Map(groups.map(group => [group.siteId, {
        base: toBaseMilli(group._sum.quantity?.toFixed(3) ?? "0", BASE_RATIO),
        pieces: group._sum.pieceDelta ?? 0n,
      }] as const));
      if (product.tracksPieces && Array.from(balances.values()).some(({ base, pieces }) =>
        base < 0n || pieces < 0n || ((base === 0n) !== (pieces === 0n)))) {
        return { status: 409 as const, body: { error: "Weight and piece balances require reconciliation" } };
      }
      const transitResult = await tx.transferLine.aggregate({
        where: { productId: product.id, transfer: { companyId: user.companyId, receipt: { is: null } } },
        _sum: { dispatchedBaseQuantity: true, dispatchedPieceCount: true },
        _count: { _all: true, dispatchedPieceCount: true },
      });
      const openLoss = await tx.transferReceiptLine.aggregate({
        where: { transferLine: { productId: product.id, transfer: { companyId: user.companyId, shortfallClosure: { is: null } } } },
        _sum: { shortfallBaseQuantity: true, shortfallPieceCount: true },
        _count: { _all: true, shortfallPieceCount: true },
      });
      const closedLoss = await tx.transferReceiptLine.aggregate({
        where: { transferLine: { productId: product.id, transfer: { companyId: user.companyId, shortfallClosure: { isNot: null } } } },
        _sum: { shortfallBaseQuantity: true, shortfallPieceCount: true },
        _count: { _all: true, shortfallPieceCount: true },
      });
      const counts = [[transitResult._count._all, transitResult._count.dispatchedPieceCount], [openLoss._count._all, openLoss._count.shortfallPieceCount], [closedLoss._count._all, closedLoss._count.shortfallPieceCount]];
      if (counts.some(([all, tracked]) => product.tracksPieces ? all !== tracked : tracked !== 0)) {
        return { status: 409 as const, body: { error: "Transfer history requires piece tracking reconciliation" } };
      }
      const bucket = (base: bigint, pieces: bigint) => ({
        baseQuantity: formatBaseMilli(base), quantity: pieceDisplay ? `${pieces}.000` : formatInUnit(base, ratio),
        ...(product.tracksPieces ? { pieceCount: pieces.toString() } : {}),
      });
      const inTransit = bucket(toBaseMilli(transitResult._sum.dispatchedBaseQuantity?.toFixed(3) ?? "0", BASE_RATIO), transitResult._sum.dispatchedPieceCount ?? 0n);
      const unresolvedShortfall = bucket(toBaseMilli(openLoss._sum.shortfallBaseQuantity?.toFixed(3) ?? "0", BASE_RATIO), openLoss._sum.shortfallPieceCount ?? 0n);
      const closedShortfall = bucket(toBaseMilli(closedLoss._sum.shortfallBaseQuantity?.toFixed(3) ?? "0", BASE_RATIO), closedLoss._sum.shortfallPieceCount ?? 0n);
      let total = 0n;
      let totalPieces = 0n;
      const rows = sites.map(site => {
        const { base, pieces } = balances.get(site.code) ?? { base: 0n, pieces: 0n };
        total += base;
        totalPieces += pieces;
        return {
          siteId: site.id, siteCode: site.code, siteName: site.name, isActive: site.isActive,
          baseQuantity: formatBaseMilli(base), quantity: pieceDisplay ? `${pieces}.000` : formatInUnit(base, ratio),
          ...(product.tracksPieces ? { pieceCount: pieces.toString() } : {}),
        };
      });
      return {
        status: 200 as const,
        body: {
          productId: product.id, isActive: product.isActive, baseUnit: product.baseUnit, unitCode: displayUnit,
          sites: rows, totalBaseQuantity: formatBaseMilli(total), totalQuantity: pieceDisplay ? `${totalPieces}.000` : formatInUnit(total, ratio),
          ...(product.tracksPieces ? { totalPieceCount: totalPieces.toString() } : {}),
          inTransit,
          unresolvedShortfall,
          closedShortfall,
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
