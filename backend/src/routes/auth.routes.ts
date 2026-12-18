
import { prisma } from "../config/prisma";
import { Router } from "express";

import type {
  Request,
  Response,
  NextFunction,
} from "express";

import {
  loginRateLimit,
} from "../middleware/login-rate-limit.middleware";

import {
  login,
  logout,
} from "../services/auth.service";

import {
  requireAuth,
  getAuthContext,
} from "../middleware/auth.middleware";

const router = Router();

router.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

// Public login endpoint
router.post("/login", loginRateLimit, async (req, res) => {
  const result = await login(
    req.body?.email,
    req.body?.password
  );

  if (!result) {
    res.status(401).json({
      error: "Invalid email or password",
    });

    return;
  }

  res.status(200).json({
    message: "Login successful",
    ...result,
  });
});

// Protected user profile endpoint
router.get("/me", requireAuth, (_req, res) => {
  const { user } = getAuthContext(res);

  res.status(200).json({
    user,
  });
});

// Company-wide reading, assignment-scoped manual movements.
// The movement repository independently rechecks each write.
router.get("/workspace", requireAuth, async (_req, res): Promise<void> => {
  const { user } = getAuthContext(res);
  const company = await prisma.company.findUnique({
    where: { id: user.companyId },
    select: {
      name: true,
      _count: { select: { products: true } },
      sites: {
        where: { isActive: true },
        orderBy: { code: "asc" },
        select: {
          code: true, name: true,
          users: { where: { userId: user.id }, select: { userId: true } }
        }
      }
    }
  });
  if (!company) {
    res.status(403).json({ error: "Company unavailable" });
    return;
  }
  const activity = await prisma.stockMovement.groupBy({
    by: ["siteId"],
    where: {
      companyId: user.companyId,
      siteId: { in: company.sites.map(site => site.code) }
    },
    _count: { _all: true },
    _max: { createdAt: true }
  });
  const byCode = new Map(activity.map(row => [row.siteId, row]));
  const manualRole = user.role === "ADMINISTRATOR" || user.role === "YARD_SUPERVISOR";
  res.json({
    company: company.name,
    role: user.role,
    products: company._count.products,
    sites: company.sites.map(site => {
      const entry = byCode.get(site.code);
      return {
        code: site.code,
        name: site.name,
        assigned: site.users.length > 0,
        canRecord: manualRole && site.users.length > 0,
        movements: entry?._count._all ?? 0,
        lastMovement: entry?._max.createdAt ?? null
      };
    })
  });
});

// Protected logout endpoint
router.post(
  "/logout",
  requireAuth,
  async (_req, res) => {
    const { token } = getAuthContext(res);

    await logout(token);

    res.status(200).json({
      message: "Logout successful",
    });
  }
);

// Authentication error handler
router.use(
  (
    error: unknown,
    _req: Request,
    res: Response,
    next: NextFunction
  ) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    console.error(
      "Authentication request failed"
    );

    res.status(500).json({
      error: "Internal server error",
    });
  }
);

export default router;
