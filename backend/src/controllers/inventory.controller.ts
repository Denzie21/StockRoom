
import type {
  Request,
  Response,
} from "express";

import { prisma } from "../config/prisma";
import { legacyQuantity } from "../services/ledger-quantity";
import { getAuthContext } from "../middleware/auth.middleware";

const PAGE_SIZE = 25;
const MAX_PAGE = 400;

export async function getInventoryScopes(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const { companyId } = getAuthContext(res).user;
    const rawQuery = req.query.q ?? "";
    const rawPage = req.query.page ?? "1";

    if (
      typeof rawQuery !== "string" ||
      rawQuery.length > 128 ||
      typeof rawPage !== "string" ||
      !/^\d+$/.test(rawPage)
    ) {
      res.status(400).json({
        error: "Invalid inventory search parameters",
      });

      return;
    }

    const query = rawQuery.trim();
    const page = Number(rawPage);

    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > MAX_PAGE
    ) {
      res.status(400).json({
        error: "Invalid page number",
      });

      return;
    }

    const groups =
      await prisma.stockMovement.groupBy({
        by: ["itemId", "siteId"],

        where: {
          companyId,
          ...(query ? {
            OR: [
              {
                itemId: {
                  contains: query,
                  mode: "insensitive" as const,
                },
              },
              {
                siteId: {
                  contains: query,
                  mode: "insensitive" as const,
                },
              },
            ],
          }
          : {}),
        },

        _sum: {
          quantity: true,
        },

        _count: {
          _all: true,
        },

        orderBy: [
          { itemId: "asc" },
          { siteId: "asc" },
        ],

        skip: (page - 1) * PAGE_SIZE,

        take: PAGE_SIZE + 1,
      });

    const items = groups
      .slice(0, PAGE_SIZE)
      .map((group) => ({
        itemId: group.itemId,
        siteId: group.siteId,
        quantity: legacyQuantity(group._sum.quantity?.toFixed(3) ?? "0"),
        movementCount: group._count._all,
      }));

    res.status(200).json({
      items,
      page,
      pageSize: PAGE_SIZE,
      hasMore:
        groups.length > PAGE_SIZE &&
        page < MAX_PAGE,
    });

  } catch {
    console.error(
      "Inventory discovery request failed"
    );

    res.status(500).json({
      error: "Unable to retrieve inventory",
    });
  }
}
