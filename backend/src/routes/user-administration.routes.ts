import { Router } from "express";
import type { Request, Response, NextFunction } from "express";
import { prisma } from "../config/prisma";
import { requireAuth, getAuthContext } from "../middleware/auth.middleware";
import { hashPassword } from "../services/password.service";

const router = Router();

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ROLES = [
  "ADMINISTRATOR",
  "YARD_SUPERVISOR",
  "PURCHASE",
  "SHOWROOM_MANAGER",
  "SHOWROOM_STAFF",
  "VIEWER"
] as const;

type Role = typeof ROLES[number];

const userSelect = {
  id: true,
  companyId: true,
  name: true,
  email: true,
  role: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
  siteAccess: {
    select: {
      siteId: true
    },
    orderBy: {
      siteId: "asc" as const
    }
  }
} as const;

class AdministrationError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}

function isRole(value: unknown): value is Role {
  return typeof value === "string" &&
    ROLES.includes(value as Role);
}

function parseAccess(body: unknown) {
  if (!body || typeof body !== "object") {
    throw new AdministrationError(400, "Invalid access details");
  }

  const { role, siteIds } =
    body as Record<string, unknown>;

  if (!isRole(role)) {
    throw new AdministrationError(400, "Invalid employee role");
  }

  if (
    !Array.isArray(siteIds) ||
    siteIds.length === 0 ||
    siteIds.length > 100 ||
    !siteIds.every(id =>
      typeof id === "string" && UUID_PATTERN.test(id)
    )
  ) {
    throw new AdministrationError(400, "Valid site assignments required");
  }

  const normalized = siteIds.map(
    (id: string) => id.toLowerCase()
  );

  if (new Set(normalized).size !== normalized.length) {
    throw new AdministrationError(400, "Duplicate site assignments");
  }

  return {
    role,
    siteIds: normalized
  };
}

function requireAdministrator(
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  const { user } = getAuthContext(res);

  if (user.role !== "ADMINISTRATOR") {
    res.status(403).json({
      error: "Administrator access required"
    });
    return;
  }

  next();
}

function isTransactionConflict(error: unknown): boolean {
  let current: unknown = error;

  const visited = new Set<object>();

  while (typeof current === "object" && current !== null) {
    if (visited.has(current)) {
      return false;
    }

    visited.add(current);

    const details = current as Record<string, unknown>;

    if (
      details.code === "P2034" ||
      details.code === "40001" ||
      details.code === "40P01" ||
      details.originalCode === "40001" ||
      details.originalCode === "40P01" ||
      details.kind === "TransactionWriteConflict"
    ) {
      return true;
    }

    current = details.cause;
  }

  return false;
}

function handleError(error: unknown, res: Response): void {
  if (isTransactionConflict(error)) {
    res.status(409).json({
      error: "Concurrent administration change; retry request"
    });

    return;
  }

  if (error instanceof AdministrationError) {
    res.status(error.status).json({
      error: error.message
    });
    return;
  }

  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error
  ) {
    if (error.code === "P2002") {
      res.status(409).json({
        error: "Employee account conflicts with existing data"
      });
      return;
    }

    if (error.code === "P2034") {
      res.status(409).json({
        error: "Concurrent administration change; retry request"
      });
      return;
    }
  }

  console.error("User administration request failed");

  res.status(500).json({
    error: "Internal server error"
  });
}

router.use(requireAuth);
router.use(requireAdministrator);

// List active company sites.

router.get("/sites", async (_req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);

    const sites = await prisma.site.findMany({
      where: {
        companyId: user.companyId,
        isActive: true
      },
      select: {
        id: true,
        code: true,
        name: true,
        isActive: true
      },
      orderBy: {
        code: "asc"
      }
    });

    res.status(200).json({ sites });
  } catch (error) {
    handleError(error, res);
  }
});

// List company employees without credentials.

router.get("/users", async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const pageInput = req.query.page ?? "1";

    if (
      typeof pageInput !== "string" ||
      !/^[1-9]\d{0,3}$/.test(pageInput)
    ) {
      throw new AdministrationError(400, "Invalid page");
    }

    const page = Number(pageInput);
    const pageSize = 100;

    const users = await prisma.teamUser.findMany({
      where: {
        companyId: user.companyId
      },
      select: userSelect,
      orderBy: [
        { name: "asc" },
        { id: "asc" }
      ],
      skip: (page - 1) * pageSize,
      take: pageSize + 1
    });

    res.status(200).json({
      users: users.slice(0, pageSize),
      page,
      pageSize,
      hasMore: users.length > pageSize
    });

  } catch (error) {
    handleError(error, res);
  }
});

// Provision an employee and site assignments atomically.

router.post("/users", async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);

    const { name, email, password } = req.body ?? {};

    if (
      typeof name !== "string" ||
      name.trim().length === 0 ||
      name.trim().length > 150 ||
      typeof email !== "string" ||
      email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ||
      typeof password !== "string" ||
      password.length < 15 ||
      Buffer.byteLength(password, "utf8") > 1024
    ) {
      throw new AdministrationError(
        400,
        "Valid name, email and password required"
      );
    }

    const { role, siteIds } = parseAccess(req.body);

    const passwordHash = await hashPassword(password);

    const employee = await prisma.$transaction(
      async tx => {
        const administrator = await tx.teamUser.findFirst({
          where: {
            id: user.id,
            companyId: user.companyId,
            isActive: true,
            role: "ADMINISTRATOR",
            siteAccess: {
              some: {
                site: {
                  companyId: user.companyId,
                  isActive: true
                }
              }
            }
          }
        });

        if (!administrator) {
          throw new AdministrationError(
            403,
            "Administrator access required"
          );
        }

        const sites = await tx.site.findMany({
          where: {
            id: { in: siteIds },
            companyId: user.companyId,
            isActive: true
          },
          select: { id: true }
        });

        if (sites.length !== siteIds.length) {
          throw new AdministrationError(404, "Site not found");
        }

        return tx.teamUser.create({
          data: {
            companyId: user.companyId,
            name: name.trim(),
            email: email.trim().toLowerCase(),
            passwordHash,
            role,
            isActive: true,
            siteAccess: {
              create: siteIds.map(siteId => ({
                siteId
              }))
            }
          },
          select: userSelect
        });
      },
      {
        isolationLevel: "Serializable",
        maxWait: 10000,
        timeout: 15000
      }
    );

    res.status(201).json({
      user: employee
    });

  } catch (error) {
    handleError(error, res);
  }
});

// Update an employee's role and site access.

router.patch("/users/:id/access", async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const id = req.params.id;

    if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
      throw new AdministrationError(400, "Invalid employee identifier");
    }

    if (id.toLowerCase() === user.id) {
      throw new AdministrationError(
        409,
        "Administrators cannot modify their own access"
      );
    }

    const { role, siteIds } = parseAccess(req.body);

    const employee = await prisma.$transaction(
      async tx => {
        const administrator = await tx.teamUser.findFirst({
          where: {
            id: user.id,
            companyId: user.companyId,
            isActive: true,
            role: "ADMINISTRATOR",
            siteAccess: {
              some: {
                site: {
                  companyId: user.companyId,
                  isActive: true
                }
              }
            }
          }
        });

        if (!administrator) {
          throw new AdministrationError(
            403,
            "Administrator access required"
          );
        }

        const target = await tx.teamUser.findFirst({
          where: {
            id: id.toLowerCase(),
            companyId: user.companyId
          }
        });

        if (!target) {
          throw new AdministrationError(404, "Employee not found");
        }

        if (!target.isActive) {
          throw new AdministrationError(409, "Employee is inactive");
        }

        const sites = await tx.site.findMany({
          where: {
            id: { in: siteIds },
            companyId: user.companyId,
            isActive: true
          },
          select: { id: true }
        });

        if (sites.length !== siteIds.length) {
          throw new AdministrationError(404, "Site not found");
        }

        await tx.userSite.deleteMany({
          where: {
            userId: target.id
          }
        });

        await tx.userSite.createMany({
          data: siteIds.map(siteId => ({
            userId: target.id,
            siteId
          }))
        });

        const updated = await tx.teamUser.update({
          where: {
            id: target.id
          },
          data: { role },
          select: userSelect
        });

        await tx.authSession.updateMany({
          where: {
            userId: target.id,
            revokedAt: null
          },
          data: {
            revokedAt: new Date()
          }
        });

        return updated;
      },
      {
        isolationLevel: "Serializable",
        maxWait: 10000,
        timeout: 15000
      }
    );

    res.status(200).json({
      user: employee
    });

  } catch (error) {
    handleError(error, res);
  }
});

// Deactivate an employee without deleting history.

router.patch("/users/:id/deactivate", async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const id = req.params.id;

    if (typeof id !== "string" || !UUID_PATTERN.test(id)) {
      throw new AdministrationError(400, "Invalid employee identifier");
    }

    if (id.toLowerCase() === user.id) {
      throw new AdministrationError(
        409,
        "Administrators cannot deactivate themselves"
      );
    }

    const employee = await prisma.$transaction(
      async tx => {
        const administrator = await tx.teamUser.findFirst({
          where: {
            id: user.id,
            companyId: user.companyId,
            isActive: true,
            role: "ADMINISTRATOR",
            siteAccess: {
              some: {
                site: {
                  companyId: user.companyId,
                  isActive: true
                }
              }
            }
          }
        });

        if (!administrator) {
          throw new AdministrationError(
            403,
            "Administrator access required"
          );
        }

        const target = await tx.teamUser.findFirst({
          where: {
            id: id.toLowerCase(),
            companyId: user.companyId
          }
        });

        if (!target) {
          throw new AdministrationError(404, "Employee not found");
        }

        const updated = await tx.teamUser.update({
          where: {
            id: target.id
          },
          data: {
            isActive: false
          },
          select: userSelect
        });

        await tx.authSession.updateMany({
          where: {
            userId: target.id,
            revokedAt: null
          },
          data: {
            revokedAt: new Date()
          }
        });

        return updated;
      },
      {
        isolationLevel: "Serializable",
        maxWait: 10000,
        timeout: 15000
      }
    );

    res.status(200).json({
      user: employee
    });

  } catch (error) {
    handleError(error, res);
  }
});

export default router;