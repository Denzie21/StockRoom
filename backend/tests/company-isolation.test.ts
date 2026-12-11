/// <reference types="node" />

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import app from "../src/app";
import { env } from "../src/config/env";
import { prisma } from "../src/config/prisma";
import { connectRedis, redisClient } from "../src/config/redis";
import { hashPassword } from "../src/services/password.service";

// Never run fixtures against development, staging or production data.
assert.equal(env.NODE_ENV, "test");
assert.equal(env.postgres.database, "stockroom_auth_ledger_test");
assert.equal(env.postgres.host, "127.0.0.1");
assert.equal(env.redis.host, "127.0.0.1");
assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());
assert.ok(!process.env.REDIS_URL?.trim());

const password = "StockRoom-Company-Test-Only-2026!";

// Proposed database contract for this milestone:
// companies(id UUID, name TEXT),
// team_users.company_id UUID, stock_movements.company_id UUID.
// SQL fixtures let this test compile before the Prisma models are updated.

test("a company A user cannot read company B stock", { timeout: 120_000 }, async () => {
  const runId = randomUUID();
  const companyA = randomUUID();
  const companyB = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();
  const emailA = `company-a-${runId}@stockroom.example`;
  const emailB = `company-b-${runId}@stockroom.example`;
  const itemA = `COMPANY-A-${runId}`;
  const itemB = `COMPANY-B-${runId}`;
  const siteId = `SITE-${runId}`;
  let server: Server | undefined;
  let fixturesCreated = false;

  try {
    const databases = await prisma.$queryRaw<Array<{ database: string }>>`
      SELECT current_database() AS database
    `;
    assert.equal(databases[0]?.database, "stockroom_auth_ledger_test");

    const schema = await prisma.$queryRaw<Array<{
      companies: boolean;
      users_company_id: boolean;
      movements_company_id: boolean;
    }>>`
      SELECT
        to_regclass('public.companies') IS NOT NULL AS companies,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'team_users'
            AND column_name = 'company_id'
        ) AS users_company_id,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'stock_movements'
            AND column_name = 'company_id'
        ) AS movements_company_id
    `;
    assert.ok(
      schema[0]?.companies && schema[0]?.users_company_id &&
      schema[0]?.movements_company_id,
      "Company schema not implemented: companies and both company_id columns are required"
    );

    const [hashA, hashB] = await Promise.all([
      hashPassword(password),
      hashPassword(password),
    ]);

    // Insert two actual company records, users and stock movements.
    // All fixtures are synthetic and unique to this test run.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO public.companies (id, name)
        VALUES (${companyA}::uuid, ${`Test Company A ${runId}`}),
               (${companyB}::uuid, ${`Test Company B ${runId}`})
      `;
      await tx.$executeRaw`
        INSERT INTO public.team_users
          (id, name, email, password_hash, is_active, updated_at, company_id, role)
        VALUES
          (${userA}::uuid, 'Company A Test User', ${emailA}, ${hashA}, true, NOW(), ${companyA}::uuid, 'YARD_SUPERVISOR'),
          (${userB}::uuid, 'Company B Test User', ${emailB}, ${hashB}, true, NOW(), ${companyB}::uuid, 'YARD_SUPERVISOR')
      `;
      for (const [companyId, userId] of [[companyA, userA], [companyB, userB]]) {
        const site = await tx.site.create({ data: { companyId, code: siteId, name: "Synthetic Site" } });
        await tx.userSite.create({ data: { userId, siteId: site.id } });
      }
      await tx.$executeRaw`
        INSERT INTO public.stock_movements
          (item_id, site_id, quantity, actor_id, company_id)
        VALUES
          (${itemA}, ${siteId}, 100, ${userA}, ${companyA}::uuid),
          (${itemB}, ${siteId}, 250, ${userB}, ${companyB}::uuid)
      `;
    });
    fixturesCreated = true;

    await connectRedis();
    assert.equal(redisClient.isReady, true);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}/api`;

    async function login(email: string, expectedUserId: string): Promise<string> {
      const response = await fetch(`${baseUrl}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
        signal: AbortSignal.timeout(15000),
      });
      assert.equal(response.status, 200, "Test user must successfully log in");
      const body = await response.json();
      assert.equal(body.user.id, expectedUserId);
      assert.match(body.token, /^[a-f0-9]{64}$/);
      return body.token;
    }

    function stock(token: string, itemId: string) {
      const query = new URLSearchParams({ itemId, siteId });
      return fetch(`${baseUrl}/stock-on-hand?${query}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15000),
      });
    }

    const tokenA = await login(emailA, userA);
    const tokenB = await login(emailB, userB);

    // Positive controls: both companies' records really exist and are readable
    // by their respective owners. Denying every request cannot pass this test.
    const ownA = await stock(tokenA, itemA);
    assert.equal(ownA.status, 200);
    assert.equal((await ownA.json()).quantity, 100);

    const ownB = await stock(tokenB, itemB);
    assert.equal(ownB.status, 200);
    assert.equal((await ownB.json()).quantity, 250);

    // The actual isolation assertion: A must never receive B's stock balance.
    const crossCompany = await stock(tokenA, itemB);
    if (crossCompany.status === 200) {
      const body = await crossCompany.json();
      assert.equal(body.quantity, 0, "Cross-company stock disclosure: Company A must see zero stock for Company B's item");
    } else {
      assert.ok(
        [403, 404].includes(crossCompany.status),
        `Expected 200 with zero stock, 403, or 404; got ${crossCompany.status}`
      );
      // Error responses must not expose stock details either.
      const body = await crossCompany.json();
      assert.equal(body.quantity, undefined);
      assert.equal(body.movement, undefined);
      assert.equal(body.movements, undefined);
      assert.equal(body.items, undefined);
    }

    // Other read paths must enforce the same company boundary.
    const foreignMovement = await prisma.stockMovement.findFirstOrThrow({
      where: { companyId: companyB, itemId: itemB, siteId },
    });
    const headersA = { Authorization: `Bearer ${tokenA}` };
    const foreignScope = new URLSearchParams({ itemId: itemB, siteId, companyId: companyB });
    const foreignHistory = await fetch(`${baseUrl}/movements?${foreignScope}`, { headers: headersA });
    assert.equal(foreignHistory.status, 200);
    assert.deepEqual((await foreignHistory.json()).movements, []);

    const foreignById = await fetch(`${baseUrl}/movements/${foreignMovement.id}`, { headers: headersA });
    assert.equal(foreignById.status, 404);
    assert.equal((await foreignById.json()).movement, undefined);

    const directory = await fetch(`${baseUrl}/inventory/scopes?${new URLSearchParams({ q: runId, companyId: companyB })}`, { headers: headersA });
    assert.equal(directory.status, 200);
    const directoryBody = await directory.json();
    assert.equal(directoryBody.items.length, 1);
    assert.equal(directoryBody.items[0].itemId, itemA);
    assert.equal(directoryBody.items[0].quantity, 100);

    const spoofedRead = await fetch(`${baseUrl}/stock-on-hand?${foreignScope}`, { headers: headersA });
    assert.equal(spoofedRead.status, 200);
    assert.equal((await spoofedRead.json()).quantity, 0);

    // Same item and site IDs can exist in both companies independently.
    // A forged company ID on write must not assign ownership to Company B.
    const write = await fetch(`${baseUrl}/movements`, {
      method: "POST",
      headers: { ...headersA, "Content-Type": "application/json" },
      body: JSON.stringify({ itemId: itemB, siteId, quantity: 7, reasonCode: "STOCK_RECEIVED", companyId: companyB, actorId: userB }),
    });
    assert.equal(write.status, 201);
    const written = await write.json();
    const stored = await prisma.stockMovement.findUniqueOrThrow({ where: { id: written.movement.id } });
    assert.equal(stored.companyId, companyA);
    assert.equal(stored.actorId, userA);
    const afterA = await stock(tokenA, itemB);
    assert.equal(afterA.status, 200);
    assert.equal((await afterA.json()).quantity, 7);
    const afterB = await stock(tokenB, itemB);
    assert.equal(afterB.status, 200);
    assert.equal((await afterB.json()).quantity, 250);

    // Unassigned historical rows must not enter any company's balance.
    await prisma.stockMovement.create({ data: { itemId: itemA, siteId, quantity: 999, actorId: userA } });
    const legacy = await stock(tokenA, itemA);
    assert.equal(legacy.status, 200);
    assert.equal((await legacy.json()).quantity, 100);

    // An account without a company cannot obtain a session.
    const unassignedEmail = `unassigned-${runId}@stockroom.example`;
    await prisma.teamUser.create({ data: { name: "Unassigned Test User", email: unassignedEmail, passwordHash: hashA } });
    const unassignedLogin = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: unassignedEmail, password }),
    });
    assert.equal(unassignedLogin.status, 401);
    assert.equal((await unassignedLogin.json()).token, undefined);
  } finally {
    try {
      if (fixturesCreated) {
        await prisma.authSession.updateMany({
          where: { userId: { in: [userA, userB] }, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
    } finally {
      try {
        if (server?.listening) {
          const activeServer = server;
          await new Promise<void>((resolve, reject) => {
            activeServer.close((error) => error ? reject(error) : resolve());
          });
        }
      } finally {
        try {
          if (redisClient.isOpen) redisClient.destroy();
        } finally {
          await prisma.$disconnect();
        }
      }
    }
  }
});
