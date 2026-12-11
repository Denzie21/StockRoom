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


const ITEM_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ITEM_EDIT_FIELDS = [
  "name",
  "brand",
  "grade",
  "size",
  "hsnCode"
] as const;

const itemSelection = {
  id: true,
  companyId: true,
  code: true,
  name: true,
  category: true,
  brand: true,
  grade: true,
  size: true,
  hsnCode: true,
  baseUnit: true,
  tracksPieces: true,
  isActive: true,
  createdAt: true
} as const;

const itemTransactionOptions = {
  isolationLevel: "Serializable" as const,
  maxWait: 10000,
  timeout: 15000
};

class ItemAdministrationError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}

function itemBody(
  input: unknown
): Record<string, unknown> {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input)
  ) {
    throw new ItemAdministrationError(
      400,
      "Invalid product details"
    );
  }

  return input as Record<string, unknown>;
}

function itemRequiredText(
  value: unknown,
  field: string,
  max = 128
): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.trim().length > max
  ) {
    throw new ItemAdministrationError(
      400,
      `Invalid ${field}`
    );
  }

  return value.trim();
}

function itemOptionalText(
  value: unknown,
  field: string,
  max = 128
): string | null {
  if (value === undefined || value === null) {
    return null;
  }

  return itemRequiredText(value, field, max);
}

function itemIdentifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !ITEM_UUID_PATTERN.test(value)
  ) {
    throw new ItemAdministrationError(
      400,
      "Invalid product identifier"
    );
  }

  return value.toLowerCase();
}

function itemCanManage(role: string): boolean {
  return role === "ADMINISTRATOR" ||
    role === "PURCHASE";
}

function itemRequireManager(role: string): void {
  if (!itemCanManage(role)) {
    throw new ItemAdministrationError(
      403,
      "Item administration access required"
    );
  }
}

function itemErrorMatches(
  error: unknown,
  codes: string[]
): boolean {
  const visited = new Set<object>();

  let current: unknown = error;

  while (
    typeof current === "object" &&
    current !== null
  ) {
    if (visited.has(current)) {
      return false;
    }

    visited.add(current);

    const details =
      current as Record<string, unknown>;

    for (const value of [
      details.code,
      details.originalCode,
      details.kind
    ]) {
      if (
        typeof value === "string" &&
        codes.includes(value)
      ) {
        return true;
      }
    }

    current = details.cause;
  }

  return false;
}

function sendItemAdministrationError(
  error: unknown,
  res: import("express").Response
): void {
  if (error instanceof ItemAdministrationError) {
    res.status(error.status).json({
      error: error.message
    });

    return;
  }

  if (
    itemErrorMatches(error, [
      "P2002",
      "23505",
      "UniqueConstraintViolation"
    ])
  ) {
    res.status(409).json({
      error: "Product code already exists"
    });

    return;
  }

  if (
    itemErrorMatches(error, [
      "P2034",
      "40001",
      "40P01",
      "TransactionWriteConflict"
    ])
  ) {
    res.status(409).json({
      error: "Concurrent item change; retry request"
    });

    return;
  }

  console.error("Item administration request failed");

  res.status(500).json({
    error: "Internal server error"
  });
}

// R5: Create company-owned inventory products.

router.post("/", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);

    itemRequireManager(user.role);

    const body = itemBody(req.body);

    const code = itemRequiredText(
      body.code, "product code"
    );

    const name = itemRequiredText(
      body.name, "product name", 200
    );

    const category = itemRequiredText(
      body.category, "category"
    );

    const brand = itemOptionalText(
      body.brand, "brand"
    );

    const grade = itemOptionalText(
      body.grade, "grade"
    );

    const size = itemOptionalText(
      body.size, "size"
    );

    const hsnCode = itemOptionalText(
      body.hsnCode, "HSN code", 32
    );

    const baseUnit = itemRequiredText(
      body.baseUnit, "base unit"
    ).toUpperCase();

    if (
      body.tracksPieces !== undefined &&
      typeof body.tracksPieces !== "boolean"
    ) {
      throw new ItemAdministrationError(
        400,
        "Invalid piece-tracking configuration"
      );
    }

    const tracksPieces = body.tracksPieces === true;

    if (tracksPieces && baseUnit !== "KG") {
      throw new ItemAdministrationError(
        400,
        "Piece tracking requires KG base unit"
      );
    }

    const product = await prisma.$transaction(
      async tx => {
        const actor = await tx.teamUser.findFirst({
          where: {
            id: user.id,
            companyId: user.companyId,
            isActive: true,
            role: {
              in: ["ADMINISTRATOR", "PURCHASE"]
            },
            siteAccess: {
              some: {
                site: {
                  companyId: user.companyId,
                  isActive: true
                }
              }
            }
          },
          select: { id: true }
        });

        if (!actor) {
          throw new ItemAdministrationError(
            403,
            "Item administration access required"
          );
        }

        // Company ownership is derived from authentication.
        // Caller-supplied company IDs are never trusted.

        return tx.product.create({
          data: {
            companyId: user.companyId,
            code,
            name,
            category,
            brand,
            grade,
            size,
            hsnCode,
            baseUnit,
            tracksPieces,
            isActive: true
          },
          select: itemSelection
        });
      },
      itemTransactionOptions
    );

    res.setHeader("Cache-Control", "no-store");

    res.status(201).json({ product });

  } catch (error) {
    sendItemAdministrationError(error, res);
  }
});

// R5: Edit permitted metadata without changing ledger identity.

router.patch("/:id", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);

    itemRequireManager(user.role);

    const id = itemIdentifier(req.params.id);
    const body = itemBody(req.body);

    const keys = Object.keys(body);

    if (
      keys.length === 0 ||
      keys.some(key =>
        !(ITEM_EDIT_FIELDS as readonly string[])
          .includes(key)
      )
    ) {
      throw new ItemAdministrationError(
        400,
        "Only permitted metadata fields may be updated"
      );
    }

    const changes: {
      name?: string;
      brand?: string | null;
      grade?: string | null;
      size?: string | null;
      hsnCode?: string | null;
    } = {};

    if ("name" in body) {
      changes.name = itemRequiredText(
        body.name, "product name", 200
      );
    }

    if ("brand" in body) {
      changes.brand = itemOptionalText(
        body.brand, "brand"
      );
    }

    if ("grade" in body) {
      changes.grade = itemOptionalText(
        body.grade, "grade"
      );
    }

    if ("size" in body) {
      changes.size = itemOptionalText(
        body.size, "size"
      );
    }

    if ("hsnCode" in body) {
      changes.hsnCode = itemOptionalText(
        body.hsnCode, "HSN code", 32
      );
    }

    const product = await prisma.$transaction(
      async tx => {
        const actor = await tx.teamUser.findFirst({
          where: {
            id: user.id,
            companyId: user.companyId,
            isActive: true,
            role: {
              in: ["ADMINISTRATOR", "PURCHASE"]
            },
            siteAccess: {
              some: {
                site: {
                  companyId: user.companyId,
                  isActive: true
                }
              }
            }
          },
          select: { id: true }
        });

        if (!actor) {
          throw new ItemAdministrationError(
            403,
            "Item administration access required"
          );
        }

        const target = await tx.product.findFirst({
          where: {
            id,
            companyId: user.companyId
          },
          select: {
            id: true,
            isActive: true
          }
        });

        if (!target) {
          throw new ItemAdministrationError(
            404,
            "Product not found"
          );
        }

        if (!target.isActive) {
          throw new ItemAdministrationError(
            409,
            "Product is discontinued"
          );
        }

        return tx.product.update({
          where: {
            id: target.id
          },
          data: changes,
          select: itemSelection
        });
      },
      itemTransactionOptions
    );

    res.setHeader("Cache-Control", "no-store");

    res.status(200).json({ product });

  } catch (error) {
    sendItemAdministrationError(error, res);
  }
});

// R8: Discontinue a product without deleting inventory history.

router.patch("/:id/discontinue", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);

    itemRequireManager(user.role);

    const id = itemIdentifier(req.params.id);

    const product = await prisma.$transaction(
      async tx => {
        const actor = await tx.teamUser.findFirst({
          where: {
            id: user.id,
            companyId: user.companyId,
            isActive: true,
            role: {
              in: ["ADMINISTRATOR", "PURCHASE"]
            },
            siteAccess: {
              some: {
                site: {
                  companyId: user.companyId,
                  isActive: true
                }
              }
            }
          },
          select: { id: true }
        });

        if (!actor) {
          throw new ItemAdministrationError(
            403,
            "Item administration access required"
          );
        }

        const target = await tx.product.findFirst({
          where: {
            id,
            companyId: user.companyId
          },
          select: {
            id: true
          }
        });

        if (!target) {
          throw new ItemAdministrationError(
            404,
            "Product not found"
          );
        }

        return tx.product.update({
          where: {
            id: target.id
          },
          data: {
            isActive: false
          },
          select: itemSelection
        });
      },
      itemTransactionOptions
    );

    res.setHeader("Cache-Control", "no-store");

    res.status(200).json({ product });

  } catch (error) {
    sendItemAdministrationError(error, res);
  }
});

export default router;
