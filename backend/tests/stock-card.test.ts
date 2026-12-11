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

assert.equal(env.NODE_ENV, "test");
assert.equal(env.postgres.database, "stockroom_auth_ledger_test");
assert.equal(env.postgres.host, "127.0.0.1");
assert.equal(env.redis.host, "127.0.0.1");
assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());
assert.ok(!process.env.REDIS_URL?.trim());

test(
  "stock card returns complete chronological tenant-scoped history with exact running balances",
  { timeout: 180000 },
  async () => {

    const run = randomUUID();
    const password = "StockRoom-Synthetic-Card-Test-Only!";
    const userIds: string[] = [];

    let server: Server | undefined;

    try {

      const db = await prisma.$queryRaw<
        Array<{ database: string }>
      >`SELECT current_database() AS database`;

      assert.equal(
        db[0]?.database,
        "stockroom_auth_ledger_test"
      );

      const a = await prisma.company.create({
        data: { name: `Synthetic stock card A ${run}` }
      });

      const b = await prisma.company.create({
        data: { name: `Synthetic stock card B ${run}` }
      });

      const sharedCode = `CARD-SITE-${run}`;

      const siteA = await prisma.site.create({
        data: {
          companyId: a.id,
          code: sharedCode,
          name: "Synthetic Yard A"
        }
      });

      const siteB = await prisma.site.create({
        data: {
          companyId: b.id,
          code: sharedCode,
          name: "Synthetic Yard B"
        }
      });

      const secondSite = await prisma.site.create({
        data: {
          companyId: a.id,
          code: `CARD-SECOND-${run}`,
          name: "Second company A site"
        }
      });

      const passwordHash = await hashPassword(password);

      async function createUser(
        companyId: string,
        siteId: string,
        label: string,
        role: "ADMINISTRATOR" | "VIEWER"
      ) {

        const user = await prisma.teamUser.create({
          data: {
            companyId,
            name: `Synthetic ${label}`,
            email: `${label}-${run}@stockroom.example`,
            passwordHash,
            role
          }
        });

        userIds.push(user.id);

        await prisma.userSite.create({
          data: { userId: user.id, siteId }
        });

        return user;
      }

      const admin = await createUser(
        a.id,
        siteA.id,
        "card-admin",
        "ADMINISTRATOR"
      );

      const viewer = await createUser(
        a.id,
        secondSite.id,
        "card-viewer",
        "VIEWER"
      );

      const foreign = await createUser(
        b.id,
        siteB.id,
        "card-foreign",
        "ADMINISTRATOR"
      );

      const productData = {
        code: `CARD-PRODUCT-${run}`,
        name: "Synthetic stock card cement",
        category: "CEMENT",
        baseUnit: "KG"
      };

      const product = await prisma.product.create({
        data: {
          ...productData,
          companyId: a.id
        }
      });

      const foreignProduct = await prisma.product.create({
        data: {
          ...productData,
          companyId: b.id
        }
      });

      await connectRedis();

      server = app.listen(0, "127.0.0.1");

      await once(server, "listening");

      const port = (
        server.address() as AddressInfo
      ).port;

      const base = `http://127.0.0.1:${port}/api/v1`;

      async function request(
        method: string,
        path: string,
        token: string | null,
        data?: Record<string, unknown>
      ) {

        const response = await fetch(
          `${base}${path}`,
          {
            method,
            headers: {
              ...(token
                ? { Authorization: `Bearer ${token}` }
                : {}),
              ...(data
                ? { "Content-Type": "application/json" }
                : {})
            },
            ...(data
              ? { body: JSON.stringify(data) }
              : {}),
            signal: AbortSignal.timeout(30000)
          }
        );

        const raw = await response.text();

        return {
          status: response.status,
          body: response.headers
            .get("content-type")
            ?.includes("application/json")
              ? JSON.parse(raw)
              : null
        };
      }

      async function login(email: string) {

        const result = await request(
          "POST",
          "/auth/login",
          null,
          { email, password }
        );

        assert.equal(result.status, 200);

        return result.body.token as string;
      }

      const at = await login(admin.email);
      const vt = await login(viewer.email);
      const ft = await login(foreign.email);

      async function post(
        token: string,
        productId: string,
        siteId: string,
        quantity: string,
        reasonCode: string
      ) {

        const result = await request(
          "POST",
          "/movements",
          token,
          {
            productId,
            siteId,
            quantity,
            unitCode: "KG",
            reasonCode
          }
        );

        assert.equal(result.status, 201);

        return result.body.movement;
      }

      const opening = await post(
        at,
        product.id,
        siteA.code,
        "100.125",
        "STOCK_RECEIVED"
      );

      await post(
        at,
        product.id,
        siteA.code,
        "50.250",
        "STOCK_RECEIVED"
      );

      const issued = await post(
        at,
        product.id,
        siteA.code,
        "-20.375",
        "STOCK_ISSUED"
      );

      await post(
        at,
        product.id,
        siteA.code,
        "-30.000",
        "STOCK_ISSUED"
      );

      const reversal = await request(
        "POST",
        `/movements/${issued.id}/reverse`,
        at,
        {
          reasonCode: "ENTRY_ERROR",
          reasonNote: "Synthetic stock card correction"
        }
      );

      assert.equal(reversal.status, 201);

      await post(
        ft,
        foreignProduct.id,
        siteB.code,
        "999.000",
        "STOCK_RECEIVED"
      );

      const ledgerBefore =
        await prisma.stockMovement.findMany({
          where: {
            companyId: a.id,
            itemId: product.code,
            siteId: siteA.code
          },
          orderBy: [
            { createdAt: "asc" },
            { id: "asc" }
          ]
        });

      assert.equal(ledgerBefore.length, 5);

      const cardPath =
        `/stock/card?productId=${product.id}&siteId=${siteA.id}`;

      const card = await request(
        "GET",
        `${cardPath}&page=1&limit=50`,
        vt
      );

      assert.equal(
        card.status,
        200,
        "Stock card API must be implemented"
      );

      const body = card.body;

      assert.equal(body.productId, product.id);
      assert.equal(body.siteId, siteA.id);
      assert.equal(body.baseUnit, "KG");
      assert.equal(body.openingBalance, "0.000");
      assert.equal(body.closingBalance, "120.375");
      assert.equal(body.totalEntries, 5);
      assert.equal(body.entries.length, 5);

      assert.equal(
        body.entries[0].id,
        opening.id
      );

      assert.deepEqual(
        body.entries.map(
          (entry: { runningBalance: string }) =>
            entry.runningBalance
        ),
        [
          "100.125",
          "150.375",
          "130.000",
          "100.000",
          "120.375"
        ]
      );

      assert.equal(
        body.entries[0].movementType,
        "MANUAL_IN"
      );

      assert.equal(
        body.entries[2].movementType,
        "MANUAL_OUT"
      );

      assert.equal(
        body.entries[4].movementType,
        "REVERSAL"
      );

      assert.equal(
        body.entries[4].reversalOfId,
        issued.id
      );

      assert.equal(
        body.entries[4].reasonCode,
        "ENTRY_ERROR"
      );

      assert.equal(
        body.entries[4].actorId,
        admin.id
      );

      console.log(
        "PASS: Chronological transaction audit and exact running balances"
      );

      // Pagination must retain preceding stock balances.

      const page1 = await request(
        "GET",
        `${cardPath}&page=1&limit=2`,
        vt
      );

      const page2 = await request(
        "GET",
        `${cardPath}&page=2&limit=2`,
        vt
      );

      const page3 = await request(
        "GET",
        `${cardPath}&page=3&limit=2`,
        vt
      );

      for (const page of [page1, page2, page3]) {
        assert.equal(page.status, 200);
        assert.equal(page.body.totalEntries, 5);
      }

      assert.equal(
        page1.body.openingBalance,
        "0.000"
      );

      assert.equal(
        page1.body.closingBalance,
        "150.375"
      );

      assert.equal(
        page2.body.openingBalance,
        "150.375"
      );

      assert.equal(
        page2.body.closingBalance,
        "100.000"
      );

      assert.equal(
        page3.body.openingBalance,
        "100.000"
      );

      assert.equal(
        page3.body.closingBalance,
        "120.375"
      );

      assert.equal(page1.body.hasMore, true);
      assert.equal(page2.body.hasMore, true);
      assert.equal(page3.body.hasMore, false);

      const allPages = [
        ...page1.body.entries,
        ...page2.body.entries,
        ...page3.body.entries
      ];

      assert.deepEqual(
        allPages,
        body.entries
      );

      console.log(
        "PASS: Pagination preserves preceding balances and all movements"
      );

      // Cross-company authorization.

      assert.equal(
        (await request(
          "GET", cardPath, null
        )).status,
        401
      );

      assert.equal(
        (await request(
          "GET", cardPath, ft
        )).status,
        404
      );

      assert.equal(
        (await request(
          "GET",
          `/stock/card?productId=${foreignProduct.id}&siteId=${siteB.id}`,
          vt
        )).status,
        404
      );

      assert.equal(
        (await request(
          "GET",
          `/stock/card?productId=${product.id}&siteId=${siteB.id}`,
          vt
        )).status,
        404
      );

      const spoofed = await request(
        "GET",
        `${cardPath}&companyId=${b.id}`,
        vt
      );

      assert.equal(spoofed.status, 200);

      assert.deepEqual(
        spoofed.body.entries,
        body.entries
      );

      console.log(
        "PASS: Company isolation and authenticated ownership"
      );

      // Validate request parameters.

      for (const query of [
        "page=0",
        "page=-1",
        "page=abc",
        "limit=0",
        "limit=101",
        "limit=1.5"
      ]) {

        assert.equal(
          (await request(
            "GET",
            `${cardPath}&${query}`,
            vt
          )).status,
          400
        );
      }

      // A valid empty site returns zero balance.

      const empty = await request(
        "GET",
        `/stock/card?productId=${product.id}&siteId=${secondSite.id}`,
        vt
      );

      assert.equal(empty.status, 200);
      assert.equal(empty.body.totalEntries, 0);
      assert.equal(empty.body.openingBalance, "0.000");
      assert.equal(empty.body.closingBalance, "0.000");
      assert.deepEqual(empty.body.entries, []);

      console.log(
        "PASS: Empty stock history and pagination validation"
      );

      // Discontinuing the product must not hide history.

      assert.equal(
        (await request(
          "PATCH",
          `/products/${product.id}/discontinue`,
          at,
          {}
        )).status,
        200
      );

      const inactive = await request(
        "GET",
        cardPath,
        vt
      );

      assert.equal(inactive.status, 200);
      assert.equal(inactive.body.isActive, false);

      assert.equal(
        inactive.body.closingBalance,
        "120.375"
      );

      assert.deepEqual(
        inactive.body.entries,
        body.entries
      );

      const ledgerAfter =
        await prisma.stockMovement.findMany({
          where: {
            companyId: a.id,
            itemId: product.code,
            siteId: siteA.code
          },
          orderBy: [
            { createdAt: "asc" },
            { id: "asc" }
          ]
        });

      assert.deepEqual(
        ledgerAfter,
        ledgerBefore
      );

      console.log(
        "PASS: Discontinued product history preserved"
      );

      console.log(
        "PASS: Stock card does not modify the ledger"
      );

      console.log(
        "PASS: Exact closing stock 120.375 KG"
      );

      console.log(
        "PASS: R12 stock card acceptance"
      );

    } finally {

      try {

        if (userIds.length) {
          await prisma.authSession.updateMany({
            where: {
              userId: { in: userIds },
              revokedAt: null
            },
            data: { revokedAt: new Date() }
          });
        }

      } finally {

        try {

          if (server?.listening) {
            const running = server;

            await new Promise<void>((resolve, reject) =>
              running.close(error =>
                error ? reject(error) : resolve()
              )
            );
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
    }
  }
);