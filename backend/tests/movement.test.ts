
/// <reference types="node" />

import {
  redisClient,
  connectRedis,
} from "../src/config/redis";
import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { randomUUID, createHash } from "node:crypto";
import { once } from "node:events";

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import app from "../src/app";
import { env } from "../src/config/env";
import { prisma } from "../src/config/prisma";
import { hashPassword } from "../src/services/password.service";

// Prevent accidental testing against another database.
assert.equal(env.NODE_ENV, "test");
assert.equal(
  env.postgres.database,
  "stockroom_auth_ledger_test"
);

assert.equal(env.postgres.host, "127.0.0.1");
assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());

const TEST_PASSWORD = "StockRoom-Automated-Test-2026!";
const TEST_EMAIL =
  `ledger-${randomUUID()}@stockroom.example`;

let server: Server;
let baseUrl: string;
let userId: string;
let companyId: string;
let sessionToken: string;

interface Movement {
  id: string;
  itemId: string;
  siteId: string;
  quantity: number;
  actorId: string;
  createdAt: string;
}

async function createSession(): Promise<string> {
  const response = await fetch(
    `${baseUrl}/auth/login`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: TEST_EMAIL,
        password: TEST_PASSWORD,
      }),
    }
  );

  assert.equal(response.status, 200);

  const body = await response.json();

  assert.equal(body.user.id, userId);
  assert.match(body.token, /^[a-f0-9]{64}$/);

  return body.token;
}


before(async () => {
  const databases = await prisma.$queryRaw<
    Array<{ database: string }>
  >`
    SELECT current_database() AS database
  `;

  assert.equal(
    databases[0].database,
    "stockroom_auth_ledger_test"
  );

  // Initialize Redis inside the async function.
  await connectRedis();

  assert.equal(redisClient.isReady, true);

  const company = await prisma.company.create({
    data: { name: `Ledger regression ${randomUUID()}` },
  });
  companyId = company.id;

  const user = await prisma.teamUser.create({
    data: {
      companyId,
      role: "YARD_SUPERVISOR",
      name: "Automated Ledger Test User",
      email: TEST_EMAIL,
      passwordHash: await hashPassword(TEST_PASSWORD),
    },
    select: {
      id: true,
    },
  });

  userId = user.id;
  for (const code of ["SITE-TEST", "SITE-OTHER"]) {
    const site = await prisma.site.create({ data: { companyId, code, name: code } });
    await prisma.userSite.create({ data: { userId, siteId: site.id } });
  }

  server = app.listen(0, "127.0.0.1");

  await once(server, "listening");

  const address = server.address() as AddressInfo;

  baseUrl =
    `http://127.0.0.1:${address.port}/api`;

  sessionToken = await createSession();
});


after(async () => {
  try {
    if (userId) {
      await prisma.authSession.updateMany({
        where: {
          userId,
          revokedAt: null,
        },
        data: {
          revokedAt: new Date(),
        },
      });
    }
  } finally {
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
      try {
        if (redisClient.isOpen) {
          redisClient.destroy();
        }
      } finally {
        await prisma.$disconnect();
      }
    }
  }
});

function createScope() {
  return {
    itemId: `TEST-${randomUUID()}`,
    siteId: "SITE-TEST",
  };
}

function authHeaders(token = sessionToken) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

async function appendMovement(
  itemId: string,
  siteId: string,
  quantity: number,
  actorId?: string
): Promise<Movement> {
  const response = await fetch(
    `${baseUrl}/movements`,
    {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        itemId,
        siteId,
        quantity,
        actorId,
        reasonCode: quantity < 0
          ? "STOCK_ISSUED"
          : "STOCK_RECEIVED",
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
    `${baseUrl}/stock-on-hand?${query}`,
    {
      headers: authHeaders(),
    }
  );

  assert.equal(response.status, 200);

  const body = await response.json();

  return body.quantity;
}

// TEST 1
test("calculates stock on hand from movements", async () => {
  const { itemId, siteId } = createScope();

  await appendMovement(itemId, siteId, 100);
  await appendMovement(itemId, siteId, -25);
  await appendMovement(itemId, siteId, 50);

  assert.equal(
    await getStock(itemId, siteId),
    125
  );
});

// TEST 2
test("persists authenticated actor and timestamp", async () => {
  const { itemId, siteId } = createScope();

  const movement =
    await appendMovement(itemId, siteId, 20);

  assert.ok(movement.id);
  assert.equal(movement.actorId, userId);

  assert.ok(
    Number.isFinite(Date.parse(movement.createdAt))
  );

  const stored =
    await prisma.stockMovement.findUnique({
      where: { id: movement.id },
    });

  assert.ok(stored);
  assert.equal(stored.actorId, userId);

  assert.equal(
    stored.createdAt.toISOString(),
    movement.createdAt
  );
});

// TEST 3
test("isolates stock by item and site", async () => {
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

// TEST 4
test("returns zero when no movements exist", async () => {
  const { itemId, siteId } = createScope();

  assert.equal(
    await getStock(itemId, siteId),
    0
  );
});

// TEST 5
test("rejects zero and fractional quantities", async () => {
  const { itemId, siteId } = createScope();

  for (const quantity of [0, 1.5]) {
    const response = await fetch(
      `${baseUrl}/movements`,
      {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          itemId,
          siteId,
          quantity,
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

// TEST 6
test("ignores client-supplied actor identity", async () => {
  const { itemId, siteId } = createScope();

  const movement = await appendMovement(
    itemId,
    siteId,
    10,
    "FAKE-USER-999"
  );

  assert.equal(movement.actorId, userId);

  assert.notEqual(
    movement.actorId,
    "FAKE-USER-999"
  );

  const stored =
    await prisma.stockMovement.findUnique({
      where: { id: movement.id },
    });

  assert.ok(stored);
  assert.equal(stored.actorId, userId);
});

// TEST 7
test("rejects PUT, PATCH and DELETE requests", async () => {
  const { itemId, siteId } = createScope();

  const movement =
    await appendMovement(itemId, siteId, 75);

  for (const method of ["PUT", "PATCH", "DELETE"]) {
    const response = await fetch(
      `${baseUrl}/movements/${movement.id}`,
      {
        method,
        headers: authHeaders(),
        body: JSON.stringify({
          quantity: 999,
        }),
      }
    );

    assert.equal(response.status, 404);

    await response.text();
  }

  assert.equal(
    await getStock(itemId, siteId),
    75
  );
});

// TEST 8
test("database blocks direct updates and deletions", async () => {
  const { itemId, siteId } = createScope();

  const movement =
    await appendMovement(itemId, siteId, 40);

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
});

// TEST 9
test("rejects unauthorized inventory requests", async () => {
  const { itemId, siteId } = createScope();

  const query = new URLSearchParams({
    itemId,
    siteId,
  });

  for (const route of [
    `/movements?${query}`,
    `/movements/${randomUUID()}`,
    `/stock-on-hand?${query}`,
  ]) {
    const response = await fetch(
      `${baseUrl}${route}`
    );

    assert.equal(response.status, 401);

    await response.text();
  }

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
        quantity: 100,
      }),
    }
  );

  assert.equal(response.status, 401);

  await response.text();

  assert.equal(
    await getStock(itemId, siteId),
    0
  );
});

// TEST 10
test("rejects incorrect login credentials", async () => {
  for (const email of [
    TEST_EMAIL,
    "unknown@stockroom.example",
  ]) {
    const response = await fetch(
      `${baseUrl}/auth/login`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          email,
          password: "Incorrect-Test-Password",
        }),
      }
    );

    assert.equal(response.status, 401);

    const body = await response.json();

    assert.equal(
      body.error,
      "Invalid email or password"
    );

    assert.equal(body.token, undefined);
  }
});

// TEST 11
test("rejects revoked session tokens", async () => {
  const token = await createSession();

  const logoutResponse = await fetch(
    `${baseUrl}/auth/logout`,
    {
      method: "POST",
      headers: authHeaders(token),
    }
  );

  assert.equal(logoutResponse.status, 200);

  await logoutResponse.text();

  const response = await fetch(
    `${baseUrl}/auth/me`,
    {
      headers: authHeaders(token),
    }
  );

  assert.equal(response.status, 401);

  await response.text();
});

// TEST 12
test("rejects expired session tokens", async () => {
  const token = await createSession();

  const tokenHash = createHash("sha256")
    .update(token)
    .digest("hex");

  await prisma.authSession.update({
    where: { tokenHash },
    data: {
      expiresAt: new Date(Date.now() - 1000),
    },
  });

  const response = await fetch(
    `${baseUrl}/auth/me`,
    {
      headers: authHeaders(token),
    }
  );

  assert.equal(response.status, 401);

  await response.text();
});

// TEST 13
test("rejects sessions belonging to inactive users", async () => {
  await prisma.teamUser.update({
    where: { id: userId },
    data: { isActive: false },
  });

  try {
    const response = await fetch(
      `${baseUrl}/auth/me`,
      {
        headers: authHeaders(),
      }
    );

    assert.equal(response.status, 401);

    await response.text();
  } finally {
    await prisma.teamUser.update({
      where: { id: userId },
      data: { isActive: true },
    });
  }
});

// TEST 14
test("rate limits repeated login attempts", async () => {
  const email =
    `rate-limit-${randomUUID()}@stockroom.example`;

  async function attemptLogin(
    emailAddress: string
  ) {
    return fetch(
      `${baseUrl}/auth/login`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          email: emailAddress,
          password: "Incorrect-Test-Password",
        }),
      }
    );
  }

  // The first five requests should reach
  // the authentication service.
  for (let attempt = 1; attempt <= 5; attempt++) {
    const response =
      await attemptLogin(email);

    assert.equal(
      response.status,
      401,
      `Attempt ${attempt} should return 401`
    );

    await response.text();
  }

  // The sixth request should be blocked.
  // Uppercase email must use the same counter.
  const blocked = await attemptLogin(
    email.toUpperCase()
  );

  assert.equal(blocked.status, 429);

  const retryAfter = Number(
    blocked.headers.get("retry-after")
  );

  assert.ok(Number.isInteger(retryAfter));
  assert.ok(retryAfter > 0);
  assert.ok(retryAfter <= 60);

  const body = await blocked.json();

  assert.equal(
    body.error,
    "Too many login attempts"
  );

  assert.equal(
    body.retryAfter,
    retryAfter
  );

  assert.equal(body.token, undefined);

  // Another email should not inherit
  // the first email's account restriction.
  const other = await attemptLogin(
    `other-${randomUUID()}@stockroom.example`
  );

  assert.equal(other.status, 401);

  await other.text();
});

// TEST 15
test("protects inventory discovery", async () => {
  const response = await fetch(
    `${baseUrl}/inventory/scopes`
  );

  assert.equal(response.status, 401);
  await response.text();
});

// TEST 16
test("discovers inventory and calculates balances", async () => {
  const { itemId, siteId } = createScope();

  await appendMovement(itemId, siteId, 100);
  await appendMovement(itemId, siteId, -25);
  await appendMovement(itemId, siteId, 50);

  const query = new URLSearchParams({
    q: itemId.toLowerCase(),
  });

  const response = await fetch(
    `${baseUrl}/inventory/scopes?${query}`,
    { headers: authHeaders() }
  );

  assert.equal(response.status, 200);

  const body = await response.json();

  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].itemId, itemId);
  assert.equal(body.items[0].siteId, siteId);
  assert.equal(body.items[0].quantity, 125);
  assert.equal(body.items[0].movementCount, 3);
});

// TEST 17
test("validates and paginates inventory discovery", async () => {
  const prefix = `PAGE-${randomUUID()}`;

  await prisma.stockMovement.createMany({
    data: Array.from({ length: 26 }, (_, index) => ({
      itemId: `${prefix}-${String(index).padStart(2, "0")}`,
      siteId: "SITE-TEST",
      quantity: 10,
      actorId: userId,
      companyId,
    })),
  });

  for (const page of [1, 2]) {
    const response = await fetch(
      `${baseUrl}/inventory/scopes?q=${prefix}&page=${page}`,
      { headers: authHeaders() }
    );

    assert.equal(response.status, 200);

    const body = await response.json();

    assert.equal(body.page, page);
    assert.equal(body.items.length, page === 1 ? 25 : 1);
    assert.equal(body.hasMore, page === 1);
  }

  for (const page of ["0", "-1", "401", "abc"]) {
    const response = await fetch(
      `${baseUrl}/inventory/scopes?page=${page}`,
      { headers: authHeaders() }
    );

    assert.equal(response.status, 400);
    await response.text();
  }
});

// TEST 18
test("enforces CORS and request size restrictions", async () => {
  const allowed = await fetch(
    `${baseUrl}/auth/me`,
    {
      headers: {
        Origin: "http://localhost:5173",
      },
    }
  );

  assert.equal(allowed.status, 401);

  assert.equal(
    allowed.headers.get("access-control-allow-origin"),
    "http://localhost:5173"
  );

  assert.equal(
    allowed.headers.get("x-powered-by"),
    null
  );

  assert.match(
    allowed.headers.get("access-control-expose-headers") ?? "",
    /retry-after/i
  );

  await allowed.text();

  const denied = await fetch(
    `${baseUrl}/auth/me`,
    {
      headers: {
        Origin: "https://untrusted.example",
      },
    }
  );

  assert.equal(
    denied.headers.get("access-control-allow-origin"),
    null
  );

  await denied.text();

  const oversized = await fetch(
    `${baseUrl}/auth/login`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: "a".repeat(20000),
      }),
    }
  );

  assert.equal(oversized.status, 413);
  await oversized.text();
});

// R10: Legacy mandatory transaction reasons.
test("legacy movements require valid audit reasons and preserve the ledger", async () => {
  const { itemId, siteId } = createScope();

  const scope = {
    companyId,
    itemId,
    siteId
  };

  async function post(data: Record<string, unknown>) {
    const response = await fetch(`${baseUrl}/movements`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        itemId,
        siteId,
        quantity: 20,
        ...data
      })
    });

    return {
      status: response.status,
      body: await response.json()
    };
  }

  for (const invalid of [
    {},
    { reasonCode: null },
    { reasonCode: "" },
    { reasonCode: "INVALID_REASON" },
    { reasonCode: "OTHER" },
    { reasonCode: "STOCK_ISSUED" }
  ]) {
    const rejected = await post(invalid);

    assert.equal(
      rejected.status,
      400,
      "Legacy movements require a valid audit reason"
    );
  }

  assert.equal(
    await prisma.stockMovement.count({ where: scope }),
    0,
    "Rejected transactions must not modify inventory"
  );

  const addition = await post({
    reasonCode: "STOCK_RECEIVED"
  });

  assert.equal(addition.status, 201);

  const deduction = await post({
    quantity: -5,
    reasonCode: "STOCK_ISSUED"
  });

  assert.equal(deduction.status, 201);

  const correction = await post({
    quantity: -2,
    reasonCode: "OTHER",
    reasonNote: "Synthetic documented adjustment"
  });

  assert.equal(correction.status, 201);

  const stored = await prisma.stockMovement.findMany({
    where: scope
  });

  assert.equal(stored.length, 3);

  for (const entry of stored) {
    assert.equal(entry.companyId, companyId);
    assert.equal(entry.actorId, userId);

    assert.equal(
      entry.movementType,
      Number(entry.quantity) > 0
        ? "MANUAL_IN"
        : "MANUAL_OUT"
    );

    assert.ok(entry.reasonCode);
    assert.ok(entry.createdAt);
  }

  const other = stored.find(
    entry => entry.reasonCode === "OTHER"
  );

  assert.equal(
    other?.reasonNote,
    "Synthetic documented adjustment"
  );

  assert.equal(await getStock(itemId, siteId), 13);

  console.log("PASS: Legacy mandatory transaction reasons");
  console.log("PASS: Legacy rejected requests preserve ledger");
  console.log("PASS: Legacy audited closing balance 13");
});

// TEST 19
// Keep this test last because it disconnects
// the Redis client used by this test process.
test("rejects login when Redis is unavailable", async () => {
  if (redisClient.isOpen) {
    redisClient.destroy();
  }

  const response = await fetch(
    `${baseUrl}/auth/login`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: TEST_EMAIL,
        password: TEST_PASSWORD,
      }),
    }
  );

  assert.equal(response.status, 503);

  const body = await response.json();

  assert.equal(body.token, undefined);
});
