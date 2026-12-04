
import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import app from "../src/app";
import { env } from "../src/config/env";
import { prisma } from "../src/config/prisma";

// Prevent accidental testing against the development database.
assert.equal(
  env.postgres.database,
  "stockroom_ledger_test",
  "Tests must use the dedicated ledger test database"
);

assert.equal(
  env.NODE_ENV,
  "test",
  "NODE_ENV must be test"
);

let server: Server;
let baseUrl: string;

interface Movement {
  id: string;
  itemId: string;
  siteId: string;
  quantity: number;
  actorId: string;
  createdAt: string;
}

before(async () => {
  const databases = await prisma.$queryRaw<
    Array<{ database: string }>
  >`
    SELECT current_database() AS database
  `;

  assert.equal(
    databases[0].database,
    "stockroom_ledger_test"
  );

  server = app.listen(0, "127.0.0.1");

  await once(server, "listening");

  const address = server.address() as AddressInfo;

  baseUrl = `http://127.0.0.1:${address.port}/api`;
});

after(async () => {
  try {
    if (server?.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  } finally {
    await prisma.$disconnect();
  }
});

function createScope() {
  return {
    itemId: `TEST-${randomUUID()}`,
    siteId: "SITE-TEST",
  };
}

async function appendMovement(
  itemId: string,
  siteId: string,
  quantity: number,
  actorId = "TEST-USER"
): Promise<Movement> {
  const response = await fetch(
    `${baseUrl}/movements`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        itemId,
        siteId,
        quantity,
        actorId,
      }),
    }
  );

  const body = await response.json();

  assert.equal(
    response.status,
    201,
    JSON.stringify(body)
  );

  return body.movement;
}

async function getStock(
  itemId: string,
  siteId: string
): Promise<number> {
  const query = new URLSearchParams({
    itemId,
    siteId,
  });

  const response = await fetch(
    `${baseUrl}/stock-on-hand?${query}`
  );

  assert.equal(response.status, 200);

  const body = await response.json();

  return body.quantity;
}

// TEST 1: Stock balance is the sum of movements.
test("calculates stock on hand from all movements", async () => {
  const { itemId, siteId } = createScope();

  await appendMovement(itemId, siteId, 100);
  await appendMovement(itemId, siteId, -25);
  await appendMovement(itemId, siteId, 50);

  const quantity = await getStock(itemId, siteId);

  assert.equal(quantity, 125);
});

// TEST 2: Actor and timestamp are stored.
test("persists actor and creation timestamp", async () => {
  const { itemId, siteId } = createScope();

  const movement = await appendMovement(
    itemId,
    siteId,
    20,
    "AUDIT-USER-001"
  );

  assert.ok(movement.id);

  assert.equal(
    movement.actorId,
    "AUDIT-USER-001"
  );

  assert.ok(
    Number.isFinite(Date.parse(movement.createdAt))
  );

  const stored = await prisma.stockMovement.findUnique({
    where: { id: movement.id },
  });

  assert.ok(stored);

  assert.equal(stored.actorId, "AUDIT-USER-001");

  assert.equal(
    stored.createdAt.toISOString(),
    movement.createdAt
  );
});

// TEST 3: Items and sites are independent.
test("isolates stock balances by item and site", async () => {
  const { itemId, siteId } = createScope();

  await appendMovement(itemId, siteId, 100);

  await appendMovement(
    itemId,
    "SITE-OTHER",
    500
  );

  await appendMovement(
    `OTHER-${randomUUID()}`,
    siteId,
    300
  );

  assert.equal(
    await getStock(itemId, siteId),
    100
  );

  assert.equal(
    await getStock(itemId, "SITE-OTHER"),
    500
  );
});

// TEST 4: Items without movements have zero stock.
test("returns zero when no movements exist", async () => {
  const { itemId, siteId } = createScope();

  assert.equal(
    await getStock(itemId, siteId),
    0
  );
});

// TEST 5: Invalid quantities are rejected.
test("rejects zero and fractional quantities", async () => {
  const { itemId, siteId } = createScope();

  for (const quantity of [0, 1.5]) {
    const response = await fetch(
      `${baseUrl}/movements`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          itemId,
          siteId,
          quantity,
          actorId: "TEST-USER",
        }),
      }
    );

    assert.equal(response.status, 400);

    await response.text();
  }

  assert.equal(
    await getStock(itemId, siteId),
    0
  );
});

// TEST 6: Missing actor is rejected.
test("rejects movements without an actor", async () => {
  const { itemId, siteId } = createScope();

  const response = await fetch(
    `${baseUrl}/movements`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        itemId,
        siteId,
        quantity: 10,
      }),
    }
  );

  assert.equal(response.status, 400);

  await response.text();

  assert.equal(
    await getStock(itemId, siteId),
    0
  );
});

// TEST 7: Existing movements cannot be changed via API.
test("rejects PUT, PATCH and DELETE requests", async () => {
  const { itemId, siteId } = createScope();

  const movement = await appendMovement(
    itemId,
    siteId,
    75
  );

  for (const method of ["PUT", "PATCH", "DELETE"]) {
    const response = await fetch(
      `${baseUrl}/movements/${movement.id}`,
      {
        method,
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          quantity: 999,
        }),
      }
    );

    assert.equal(
      response.status,
      404,
      `${method} must be rejected`
    );

    await response.text();
  }

  assert.equal(
    await getStock(itemId, siteId),
    75
  );

  const stored = await prisma.stockMovement.findUnique({
    where: { id: movement.id },
  });

  assert.ok(stored);
  assert.equal(stored.quantity, 75);
});

// TEST 8: PostgreSQL triggers prevent direct mutations.
test("database blocks direct updates and deletions", async () => {
  const { itemId, siteId } = createScope();

  const movement = await appendMovement(
    itemId,
    siteId,
    40
  );

  await assert.rejects(
    async () => {
      await prisma.$executeRaw`
        UPDATE stock_movements
        SET quantity = 999
        WHERE id = ${movement.id}::uuid
      `;
    },
    /append-only|P0001/i
  );

  await assert.rejects(
    async () => {
      await prisma.$executeRaw`
        DELETE FROM stock_movements
        WHERE id = ${movement.id}::uuid
      `;
    },
    /append-only|P0001/i
  );

  assert.equal(
    await getStock(itemId, siteId),
    40
  );

  const stored = await prisma.stockMovement.findUnique({
    where: { id: movement.id },
  });

  assert.ok(stored);
  assert.equal(stored.quantity, 40);
});
