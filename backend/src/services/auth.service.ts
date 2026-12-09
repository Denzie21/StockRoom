
import {
  randomBytes,
  createHash,
} from "node:crypto";

import { prisma } from "../config/prisma";
import { verifyPassword } from "./password.service";

const SESSION_DURATION_MS =
  8 * 60 * 60 * 1000;

const DUMMY_HASH = [
  "scrypt$v1$32768$8$3",
  "0".repeat(32),
  "0".repeat(128),
].join("$");

function hashToken(token: string): string {
  return createHash("sha256")
    .update(token)
    .digest("hex");
}

function hasActiveCompanySite(user: {
  companyId: string | null;
  siteAccess: Array<{ site: { companyId: string; isActive: boolean } }>;
}): boolean {
  return !!user.companyId && user.siteAccess.some(({ site }) =>
    site.isActive && site.companyId === user.companyId
  );
}

export async function login(
  emailInput: unknown,
  password: unknown
) {
  if (
    typeof emailInput !== "string" ||
    typeof password !== "string" ||
    emailInput.length > 254 ||
    Buffer.byteLength(password, "utf8") > 1024
  ) {
    return null;
  }

  const email = emailInput
    .trim()
    .toLowerCase();

  const user = await prisma.teamUser.findUnique({
    where: { email },
    include: {
      siteAccess: { select: { site: { select: { companyId: true, isActive: true } } } },
    },
  });

  const passwordValid = await verifyPassword(
    password,
    user?.passwordHash ?? DUMMY_HASH
  );

  if (
    !user ||
    !user.isActive ||
    !user.companyId ||
    !user.role ||
    !hasActiveCompanySite(user) ||
    !passwordValid
  ) {
    return null;
  }

  const token =
    randomBytes(32).toString("hex");

  const expiresAt = new Date(
    Date.now() + SESSION_DURATION_MS
  );

  await prisma.authSession.create({
    data: {
      userId: user.id,
      tokenHash: hashToken(token),
      expiresAt,
    },
  });

  return {
    token,
    expiresAt,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      companyId: user.companyId,
      role: user.role,
    },
  };
}

export async function getAuthenticatedUser(
  token: string
) {
  const session =
    await prisma.authSession.findFirst({
      where: {
        tokenHash: hashToken(token),
        revokedAt: null,
        expiresAt: {
          gt: new Date(),
        },
        user: {
          isActive: true,
        },
      },
      select: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            companyId: true,
            role: true,
            siteAccess: { select: { site: { select: { companyId: true, isActive: true } } } },
          },
        },
      },
    });

  const user = session?.user;
  if (!user?.companyId || !user.role || !hasActiveCompanySite(user)) return null;

  return {
    id: user.id, name: user.name, email: user.email,
    companyId: user.companyId, role: user.role,
  };
}

export async function logout(
  token: string
): Promise<void> {
  await prisma.authSession.updateMany({
    where: {
      tokenHash: hashToken(token),
      revokedAt: null,
    },
    data: {
      revokedAt: new Date(),
    },
  });
}
