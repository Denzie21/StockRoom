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
        where: { productId: product.id, transfer: { companyId: user.companyId, status: "DISPATCHED", receipt: { is: null } } },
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


function parseCardInteger(
  value: unknown,
  fallback: number,
  maximum: number
): number | null {
  if (value === undefined) return fallback;

  if (
    typeof value !== "string" ||
    !/^[1-9][0-9]{0,8}$/.test(value)
  ) {
    return null;
  }

  const result = Number(value);

  return Number.isSafeInteger(result) &&
    result <= maximum
      ? result
      : null;
}

router.get("/card", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);

    const { productId, siteId } = req.query;

    const page = parseCardInteger(
      req.query.page,
      1,
      1000000
    );

    const limit = parseCardInteger(
      req.query.limit,
      50,
      100
    );

    if (
      typeof productId !== "string" ||
      !UUID_PATTERN.test(productId) ||
      typeof siteId !== "string" ||
      !UUID_PATTERN.test(siteId) ||
      page === null ||
      limit === null
    ) {
      res.status(400).json({
        error: "Valid product, site and pagination parameters are required"
      });
      return;
    }

    const offset = (page - 1) * limit;

    const result = await prisma.$transaction(
      async tx => {

        // Company-wide read access.
        // Never trust caller-supplied company identifiers.

        const product = await tx.product.findFirst({
          where: {
            id: productId.toLowerCase(),
            companyId: user.companyId
          },
          select: {
            id: true,
            code: true,
            name: true,
            baseUnit: true,
            tracksPieces: true,
            isActive: true
          }
        });

        if (!product) {
          return {
            status: 404 as const,
            body: { error: "Product not found" }
          };
        }

        const site = await tx.site.findFirst({
          where: {
            id: siteId.toLowerCase(),
            companyId: user.companyId
          },
          select: {
            id: true,
            code: true,
            name: true,
            isActive: true
          }
        });

        if (!site) {
          return {
            status: 404 as const,
            body: { error: "Site not found" }
          };
        }

        if (
          product.tracksPieces &&
          product.baseUnit !== "KG"
        ) {
          return {
            status: 409 as const,
            body: {
              error: "Dual-tracked product requires reconciliation"
            }
          };
        }

        // Existing ledger uses company-scoped codes.

        const scope = {
          companyId: user.companyId,
          itemId: product.code,
          siteId: site.code
        };

        const summary = await tx.stockMovement.aggregate({
          where: scope,
          _sum: {
            quantity: true,
            pieceDelta: true
          },
          _count: {
            _all: true,
            pieceDelta: true
          }
        });

        const totalEntries = summary._count._all;

        const trackedEntries =
          summary._count.pieceDelta;

        if (
          product.tracksPieces
            ? totalEntries !== trackedEntries
            : trackedEntries !== 0
        ) {
          return {
            status: 409 as const,
            body: {
              error: "Piece tracking history requires reconciliation"
            }
          };
        }

        // Deterministic chronological ordering.
        // Fetch only the requested page.

        const rows = await tx.stockMovement.findMany({
          where: scope,
          orderBy: [
            { createdAt: "asc" },
            { id: "asc" }
          ],
          skip: offset,
          take: limit
        });

        let runningBase = 0n;
        let runningPieces = 0n;

        if (offset > 0) {

          if (rows.length > 0) {

            const first = rows[0];

            // Sum every movement preceding this page,
            // including movements sharing its timestamp.

            const preceding =
              await tx.stockMovement.aggregate({
                where: {
                  ...scope,
                  OR: [
                    {
                      createdAt: {
                        lt: first.createdAt
                      }
                    },
                    {
                      createdAt: first.createdAt,
                      id: {
                        lt: first.id
                      }
                    }
                  ]
                },
                _sum: {
                  quantity: true,
                  pieceDelta: true
                }
              });

            runningBase = toBaseMilli(
              preceding._sum.quantity?.toFixed(3) ?? "0",
              BASE_RATIO
            );

            runningPieces =
              preceding._sum.pieceDelta ?? 0n;

          } else {

            // Pages beyond the end retain the closing balance.

            runningBase = toBaseMilli(
              summary._sum.quantity?.toFixed(3) ?? "0",
              BASE_RATIO
            );

            runningPieces =
              summary._sum.pieceDelta ?? 0n;
          }
        }

        const openingBalance =
          formatBaseMilli(runningBase);

        const openingPieceBalance =
          runningPieces.toString();

        const entries = rows.map(row => {

          const delta = toBaseMilli(
            row.quantity.toFixed(3),
            BASE_RATIO
          );

          runningBase += delta;

          if (product.tracksPieces) {
            runningPieces += row.pieceDelta ?? 0n;
          }

          return {
            id: row.id,
            itemId: row.itemId,
            siteCode: row.siteId,
            createdAt: row.createdAt.toISOString(),

            movementType: row.movementType,
            reasonCode: row.reasonCode,
            reasonNote: row.reasonNote,

            actorId: row.actorId,
            reversalOfId: row.reversalOfId,

            quantity: formatBaseMilli(delta),

            quantityIn: formatBaseMilli(
              delta > 0n ? delta : 0n
            ),

            quantityOut: formatBaseMilli(
              delta < 0n ? -delta : 0n
            ),

            runningBalance:
              formatBaseMilli(runningBase),

            ...(product.tracksPieces
              ? {
                  pieceDelta:
                    (row.pieceDelta ?? 0n).toString(),

                  runningPieceBalance:
                    runningPieces.toString()
                }
              : {})
          };
        });

        return {
          status: 200 as const,
          body: {

            productId: product.id,
            productCode: product.code,
            productName: product.name,

            isActive: product.isActive,
            baseUnit: product.baseUnit,
            tracksPieces: product.tracksPieces,

            siteId: site.id,
            siteCode: site.code,
            siteName: site.name,
            siteIsActive: site.isActive,

            page,
            limit,
            totalEntries,

            totalPages:
              Math.ceil(totalEntries / limit),

            hasMore:
              offset + entries.length < totalEntries,

            openingBalance,

            closingBalance:
              formatBaseMilli(runningBase),

            totalBalance:
              summary._sum.quantity?.toFixed(3) ??
              "0.000",

            ...(product.tracksPieces
              ? {
                  openingPieceBalance,

                  closingPieceBalance:
                    runningPieces.toString(),

                  totalPieceBalance:
                    (summary._sum.pieceDelta ?? 0n)
                      .toString()
                }
              : {}),

            entries
          }
        };

      },
      {
        isolationLevel: "RepeatableRead",
        maxWait: 10000,
        timeout: 15000
      }
    );

    res.status(result.status).json(result.body);

  } catch (error) {

    if (error instanceof UnitConversionError) {
      res.status(409).json({
        error: "Stock history exceeds supported precision; reconciliation required"
      });
      return;
    }

    console.error("Stock card lookup failed");

    res.status(500).json({
      error: "Internal server error"
    });
  }
});

export default router;
