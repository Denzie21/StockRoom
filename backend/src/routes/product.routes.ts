import { Router } from "express";
import { prisma } from "../config/prisma";
import { getAuthContext, requireAuth } from "../middleware/auth.middleware";

const router = Router();
const PAGE_SIZE = 50;

router.get("/", requireAuth, async (req, res): Promise<void> => {
  try {
    const searchInput = req.query.search;
    if (searchInput !== undefined &&
        (typeof searchInput !== "string" || searchInput.length > 128)) {
      res.status(400).json({ error: "Search must be a string of up to 128 characters" });
      return;
    }
    const pageInput = req.query.page ?? "1";
    if (typeof pageInput !== "string" || !/^[1-9]\d{0,4}$/.test(pageInput) || Number(pageInput) > 10000) {
      res.status(400).json({ error: "Invalid page" });
      return;
    }
    const page = Number(pageInput);
    const search = (searchInput ?? "").trim().replace(/[\\%_]/g, "\\$&");
    const { user } = getAuthContext(res);
    const products = await prisma.product.findMany({
      where: {
        companyId: user.companyId,
        isActive: true,
        ...(search ? {
          OR: [
            { name: { contains: search, mode: "insensitive" as const } },
            { size: { contains: search, mode: "insensitive" as const } },
            { code: { contains: search, mode: "insensitive" as const } },
          ],
        } : {}),
      },
      select: {
        id: true, code: true, name: true, category: true, brand: true,
        grade: true, size: true, hsnCode: true, baseUnit: true, isActive: true, tracksPieces: true,
        units: {
          select: { unitCode: true, numerator: true, denominator: true },
          orderBy: { unitCode: "asc" },
        },
      },
      orderBy: [{ code: "asc" }, { id: "asc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE + 1,
    });
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      products: products.slice(0, PAGE_SIZE).map(product => ({
        ...product,
        // JSON does not support BigInt. Decimal strings preserve exact ratios.
        units: product.units.map(unit => ({
          unitCode: unit.unitCode,
          numerator: unit.numerator.toString(),
          denominator: unit.denominator.toString(),
        })),
      })),
      page,
      pageSize: PAGE_SIZE,
      hasMore: products.length > PAGE_SIZE,
    });
  } catch {
    console.error("Product search failed");
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
