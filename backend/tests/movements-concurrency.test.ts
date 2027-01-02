import assert from "node:assert/strict";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const BASE_URL = process.env.API_BASE_URL ?? "http://localhost:5000";

async function run50ParallelMovementsTest() {
  const itemId = "ITEM-CONCURRENCY-001";
  const siteId = "SITE-UK";
  const quantities = Array.from({ length: 50 }, (_, i) => (i % 5 === 0 ? -2 : 5));
  const expectedDelta = quantities.reduce((acc, q) => acc + q, 0);

  const beforeAgg = await prisma.stockMovement.aggregate({
    where: { itemId, siteId },
    _sum: { quantity: true },
  });
  const beforeStock = Number(beforeAgg._sum.quantity ?? 0);

  const responses = await Promise.all(
    quantities.map((quantity, idx) =>
      fetch(`${BASE_URL}/api/movements`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          itemId,
          siteId,
          quantity,
          actorId: `TEST-USER-${idx}`,
        }),
      })
    )
  );

  for (const res of responses) {
    assert.equal(res.status, 201, `Expected 201, got ${res.status}`);
  }

  const afterAgg = await prisma.stockMovement.aggregate({
    where: { itemId, siteId },
    _sum: { quantity: true },
  });
  const afterStock = Number(afterAgg._sum.quantity ?? 0);

  assert.equal(afterStock, beforeStock + expectedDelta);

  const stockRes = await fetch(
    `${BASE_URL}/api/stock-on-hand?itemId=${encodeURIComponent(itemId)}&siteId=${encodeURIComponent(siteId)}`
  );
  const stockBody = (await stockRes.json()) as { stockOnHand?: number; quantity?: number };
  const reportedStock = stockBody.stockOnHand ?? stockBody.quantity;

  assert.equal(reportedStock, afterStock);
  await prisma.$disconnect();
}

run50ParallelMovementsTest().catch((err) => {
  console.error(err);
  process.exit(1);
});