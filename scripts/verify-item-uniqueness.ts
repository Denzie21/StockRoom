import assert from "node:assert/strict";
import { PrismaClient, Prisma } from "../src/generated/prisma/client";

const prisma = new PrismaClient();

async function main() {
  const companyA = await prisma.company.create({ data: { name: "Test Company A" } });
  const companyB = await prisma.company.create({ data: { name: "Test Company B" } });

  try {
    // 1. First insert in Company A should succeed
    await prisma.itemVariant.create({
      data: { companyId: companyA.id, code: "SKU-001", name: "Widget A" },
    });

    // 2. Duplicate code in Company A should fail with P2002
    await assert.rejects(
      () =>
        prisma.itemVariant.create({
          data: { companyId: companyA.id, code: "SKU-001", name: "Widget A Duplicate" },
        }),
      (err: unknown) =>
        err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002",
      "Expected P2002 unique constraint error for duplicate code in the same company"
    );

    // 3. Same code in Company B should succeed
    const variantB = await prisma.itemVariant.create({
      data: { companyId: companyB.id, code: "SKU-001", name: "Widget B" },
    });
    assert.equal(variantB.code, "SKU-001");

    console.log("All item code uniqueness checks passed.");
  } finally {
    // Cascade delete cleans up associated ItemVariant rows
    await prisma.company.deleteMany({
      where: { id: { in: [companyA.id, companyB.id] } },
    });
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});