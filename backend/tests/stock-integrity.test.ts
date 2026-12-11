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

// Test-only safety guard: never seed development or cloud data.
assert.equal(env.NODE_ENV, "test");
assert.equal(env.postgres.database, "stockroom_auth_ledger_test");
assert.equal(env.postgres.host, "127.0.0.1");
assert.equal(env.redis.host, "127.0.0.1");
assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());
assert.ok(!process.env.REDIS_URL?.trim());

test("stock never becomes negative under 50 simultaneous issues", { timeout: 120_000 }, async () => {
  const runId = randomUUID();
  const email = `integrity-${runId}@stockroom.example`;
  const password = "StockRoom-Synthetic-Integrity-Test-2026!";
  const itemId = `INTEGRITY-${runId}`;
  const siteId = "SITE-TEST";
  let server: Server | undefined;
  let userId: string | undefined;

  try {
    const db = await prisma.$queryRaw<Array<{ database: string }>>`
      SELECT current_database() AS database
    `;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");

    const company = await prisma.company.create({
      data: { name: `Synthetic Integrity Company ${runId}` },
    });
    const user = await prisma.teamUser.create({
      data: {
        companyId: company.id,
        role: "YARD_SUPERVISOR",
        name: "Synthetic Test User",
        email,
        passwordHash: await hashPassword(password),
      },
    });
    userId = user.id;
    const site = await prisma.site.create({ data: { companyId: company.id, code: siteId, name: "Synthetic Site" } });
    await prisma.userSite.create({ data: { userId: user.id, siteId: site.id } });

    await connectRedis();
    assert.equal(redisClient.isReady, true);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const login = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(30000),
    });
    assert.equal(login.status, 200);
    const auth = await login.json();
    assert.equal(auth.user.id, user.id);
    assert.match(auth.token, /^[a-f0-9]{64}$/);
    const headers = {
      Authorization: `Bearer ${auth.token}`,
      "Content-Type": "application/json",
    };
    async function movement(quantity: number): Promise<number> {
      const response = await fetch(`${baseUrl}/movements`, {
        method: "POST", headers,
        body: JSON.stringify({ itemId, siteId, quantity, reasonCode: quantity < 0 ? "STOCK_ISSUED" : "STOCK_RECEIVED" }),
        signal: AbortSignal.timeout(60000),
      });
      await response.text();
      return response.status;
    }
    async function balance(): Promise<number> {
      const response = await fetch(`${baseUrl}/stock-on-hand?${new URLSearchParams({ itemId, siteId })}`, {
        headers, signal: AbortSignal.timeout(30000),
      });
      assert.equal(response.status, 200);
      return (await response.json()).quantity;
    }

    assert.equal(await movement(100), 201, "Opening stock must be accepted");
    assert.equal(await balance(), 100);

    // Fifty requests contend for the same company/item/site balance.
    // The proposed API contract uses 409 for insufficient stock.
    const statuses = await Promise.all(Array.from({ length: 50 }, () => movement(-3)));
    const accepted = statuses.filter(status => status === 201).length;
    const refused = statuses.filter(status => status === 409).length;
    const finalBalance = await balance();
    console.log(`Accepted: ${accepted}; refused: ${refused}; final stock: ${finalBalance}`);

    assert.ok(finalBalance >= 0, `Stock became negative: ${finalBalance}`);
    assert.equal(accepted, 33, "Exactly 33 issues of 3 units fit in 100 units");
    assert.equal(refused, 17, "Remaining requests must return 409");
    assert.equal(finalBalance, 100 - accepted * 3, "No accepted entry may be lost");
    assert.equal(finalBalance, 1);

    const rows = await prisma.stockMovement.findMany({
      where: { companyId: company.id, itemId, siteId },
    });
    assert.equal(rows.length, 1 + accepted, "No rejected issue may append a movement");
    assert.equal(rows.reduce((sum, row) => sum + Number(row.quantity), 0), finalBalance);
    // A direct single issue must also be refused without changing the balance.
    assert.equal(await movement(-2), 409);
    assert.equal(await balance(), 1);
    assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id, itemId, siteId } }), 34);
  } finally {
    try {
      if (userId) {
        await prisma.authSession.updateMany({
          where: { userId, revokedAt: null }, data: { revokedAt: new Date() },
        });
      }
    } finally {
      try {
        if (server?.listening) {
          const activeServer = server;
          await new Promise<void>((resolve, reject) => {
            activeServer.close(error => error ? reject(error) : resolve());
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
