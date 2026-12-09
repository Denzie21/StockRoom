
import { prisma } from "../config/prisma";
import { env } from "../config/env";
import { hashPassword } from "../services/password.service";

class ProvisioningError extends Error { }

async function createTeamUser(): Promise<void> {
  if (
    env.NODE_ENV !== "development" ||
    env.postgres.database !== "stockroom_auth_test" ||
    env.postgres.host !== "127.0.0.1" ||
    process.env.DATABASE_URL?.trim() ||
    process.env.DIRECT_DATABASE_URL?.trim()
  ) {
    throw new ProvisioningError(
      "Account provisioning requires the local authentication test database"
    );
  }

  const name =
    process.env.STOCKROOM_ACCOUNT_NAME?.trim();

  const email =
    process.env.STOCKROOM_ACCOUNT_EMAIL
      ?.trim()
      .toLowerCase();

  const password =
    process.env.STOCKROOM_ACCOUNT_PASSWORD;

  delete process.env.STOCKROOM_ACCOUNT_PASSWORD;

  if (!name || name.length > 100) {
    throw new ProvisioningError(
      "A valid team member name is required"
    );
  }

  if (
    !email ||
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    throw new ProvisioningError(
      "A valid email address is required"
    );
  }

  if (
    !password ||
    password.length < 15 ||
    Buffer.byteLength(password, "utf8") > 1024
  ) {
    throw new ProvisioningError(
      "Password must contain at least 15 characters and not exceed 1024 bytes"
    );
  }

  const databases = await prisma.$queryRaw<
    Array<{ database: string }>
  >`
    SELECT current_database() AS database
  `;

  if (
    databases[0]?.database !==
    "stockroom_auth_test"
  ) {
    throw new ProvisioningError(
      "Unexpected database connection"
    );
  }

  const companyId = process.env.STOCKROOM_COMPANY_ID?.trim();
  if (!companyId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(companyId)) {
    throw new ProvisioningError("An existing local company UUID is required in STOCKROOM_COMPANY_ID");
  }
  const company = await prisma.company.findUnique({ where: { id: companyId } });
  if (!company) {
    throw new ProvisioningError("Company not found");
  }

  const roles = ["ADMINISTRATOR", "YARD_SUPERVISOR", "PURCHASE", "SHOWROOM_MANAGER", "SHOWROOM_STAFF", "VIEWER"] as const;
  const role = roles.find(value => value === process.env.STOCKROOM_ACCOUNT_ROLE?.trim());
  const siteCodes = [...new Set((process.env.STOCKROOM_SITE_CODES ?? "").split(",").map(code => code.trim()).filter(Boolean))];
  if (!role || !siteCodes.length) {
    throw new ProvisioningError("Set STOCKROOM_ACCOUNT_ROLE and STOCKROOM_SITE_CODES (comma-separated existing site codes)");
  }
  const sites = await prisma.site.findMany({
    where: { companyId, isActive: true, code: { in: siteCodes } },
    select: { id: true },
  });
  if (sites.length !== siteCodes.length) throw new ProvisioningError("An assigned site was not found or is inactive");

  const existingUser =
    await prisma.teamUser.findUnique({
      where: { email },
      select: { id: true },
    });

  if (existingUser) {
    throw new ProvisioningError(
      "A team account with this email already exists"
    );
  }

  const passwordHash =
    await hashPassword(password);

  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.teamUser.create({
    data: {
      name,
      email,
      passwordHash,
      companyId,
      role,
      isActive: true,
    },
    select: {
      id: true,
      name: true,
      email: true,
      isActive: true,
      createdAt: true,
      role: true,
    },
    });
    await tx.userSite.createMany({ data: sites.map(site => ({ userId: created.id, siteId: site.id })) });
    return created;
  });

  console.log("Team account created successfully");

  console.table([user]);
}

async function main(): Promise<void> {
  try {
    await createTeamUser();
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch((error: unknown) => {
  console.error(
    error instanceof ProvisioningError
      ? error.message
      : "Team account provisioning failed"
  );

  process.exitCode = 1;
});
