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
  "classified manual movements support authorized immutable compensating reversals",
  { timeout: 180000 },
  async () => {
    const run = randomUUID();

    const password =
      "StockRoom-Synthetic-Reversal-Test-Only!";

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

      const companyA = await prisma.company.create({
        data: {
          name: `Synthetic reversal A ${run}`
        }
      });

      const companyB = await prisma.company.create({
        data: {
          name: `Synthetic reversal B ${run}`
        }
      });

      const siteA = await prisma.site.create({
        data: {
          companyId: companyA.id,
          code: `REV-A-${run}`,
          name: "Synthetic Site A"
        }
      });

      const siteB = await prisma.site.create({
        data: {
          companyId: companyB.id,
          code: `REV-B-${run}`,
          name: "Synthetic Site B"
        }
      });

      const otherSite = await prisma.site.create({
        data: {
          companyId: companyA.id,
          code: `REV-OTHER-${run}`,
          name: "Unassigned synthetic site"
        }
      });

      const passwordHash = await hashPassword(password);

      async function staff(
        label: string,
        companyId: string,
        siteId: string,
        role: "ADMINISTRATOR" | "YARD_SUPERVISOR" | "VIEWER"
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
          data: {
            userId: user.id,
            siteId
          }
        });

        return user;
      }

      const administrator = await staff(
        "reversal-admin",
        companyA.id,
        siteA.id,
        "ADMINISTRATOR"
      );

      const supervisor = await staff(
        "reversal-supervisor",
        companyA.id,
        siteA.id,
        "YARD_SUPERVISOR"
      );

      const viewer = await staff(
        "reversal-viewer",
        companyA.id,
        siteA.id,
        "VIEWER"
      );

      const unassigned = await staff(
        "reversal-unassigned",
        companyA.id,
        otherSite.id,
        "ADMINISTRATOR"
      );

      const foreign = await staff(
        "reversal-foreign",
        companyB.id,
        siteB.id,
        "ADMINISTRATOR"
      );

      const product = await prisma.product.create({
        data: {
          companyId: companyA.id,
          code: `REV-PRODUCT-${run}`,
          name: "Synthetic reversal material",
          category: "CEMENT",
          baseUnit: "KG"
        }
      });

      await connectRedis();

      server = app.listen(0, "127.0.0.1");

      await once(server, "listening");

      const port = (
        server.address() as AddressInfo
      ).port;

      const base =
        `http://127.0.0.1:${port}/api/v1`;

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

      const at = await login(administrator.email);
      const st = await login(supervisor.email);
      const vt = await login(viewer.email);
      const ut = await login(unassigned.email);
      const ft = await login(foreign.email);

      const movementPayload = {
        productId: product.id,
        siteId: siteA.code,
        quantity: "100.000",
        unitCode: "KG",
        reasonCode: "STOCK_RECEIVED"
      };

      const original = await request(
        "POST",
        "/movements",
        st,
        {
          ...movementPayload,
          companyId: companyB.id,
          actorId: foreign.id
        }
      );

      assert.equal(original.status, 201);

      const movement = original.body.movement;

      assert.equal(
        movement.movementType,
        "MANUAL_IN",
        "Movement classification must be implemented"
      );

      assert.equal(
        movement.reasonCode,
        "STOCK_RECEIVED"
      );

      assert.equal(movement.companyId, companyA.id);
      assert.equal(movement.actorId, supervisor.id);
      assert.equal(movement.quantity, "100.000");
      assert.equal(movement.reversalOfId, null);

      const originalId = movement.id as string;

      const originalBefore =
        await prisma.stockMovement.findUniqueOrThrow({
          where: { id: originalId }
        });

      assert.equal(
        (await request(
          "POST",
          "/movements",
          st,
          {
            ...movementPayload,
            reasonCode: "INVALID_REASON"
          }
        )).status,
        400
      );

      assert.equal(
        (await request(
          "POST",
          "/movements",
          st,
          {
            ...movementPayload,
            reasonCode: "OTHER"
          }
        )).status,
        400
      );

      console.log(
        "PASS: Movement classification and reason validation"
      );

      // R10: Mandatory transaction reason.
      const reasonScope = {
        companyId: companyA.id,
        itemId: product.code,
        siteId: siteA.code
      };

      const beforeMissingReason =
        await prisma.stockMovement.count({
          where: reasonScope
        });

      for (const invalidReason of [
        { reasonCode: undefined },
        { reasonCode: null },
        { reasonCode: "" },
        { reasonCode: "   " },
        {
          reasonCode: undefined,
          reasonNote: "Note without a reason code"
        }
      ]) {

        const rejected = await request(
          "POST",
          "/movements",
          st,
          {
            ...movementPayload,
            ...invalidReason
          }
        );

        assert.equal(
          rejected.status,
          400,
          "New stock movement without a valid reason must be refused"
        );
      }

      assert.equal(
        await prisma.stockMovement.count({
          where: reasonScope
        }),
        beforeMissingReason,
        "Rejected transactions must not modify the ledger"
      );

      console.log(
        "PASS: Mandatory transaction reasons enforced"
      );

      const reversalPath =
        `/movements/${originalId}/reverse`;

      const reversalPayload = {
        reasonCode: "ENTRY_ERROR",
        reasonNote: "Synthetic incorrect opening quantity"
      };

      assert.equal(
        (await request(
          "POST",
          reversalPath,
          null,
          reversalPayload
        )).status,
        401
      );

      assert.equal(
        (await request(
          "POST",
          reversalPath,
          vt,
          reversalPayload
        )).status,
        403
      );

      assert.equal(
        (await request(
          "POST",
          reversalPath,
          ut,
          reversalPayload
        )).status,
        403
      );

      assert.equal(
        (await request(
          "POST",
          reversalPath,
          ft,
          reversalPayload
        )).status,
        404
      );

      assert.equal(
        (await request(
          "POST",
          reversalPath,
          at,
          { reasonCode: "ENTRY_ERROR" }
        )).status,
        400
      );

      console.log(
        "PASS: Reversal role, company and site authorization"
      );

      const reversed = await request(
        "POST",
        reversalPath,
        at,
        {
          ...reversalPayload,
          quantity: "999.000",
          actorId: foreign.id,
          companyId: companyB.id
        }
      );

      assert.equal(reversed.status, 201);

      const reversal = reversed.body.movement;

      assert.equal(reversal.movementType, "REVERSAL");
      assert.equal(reversal.reversalOfId, originalId);
      assert.equal(reversal.quantity, "-100.000");
      assert.equal(reversal.actorId, administrator.id);
      assert.equal(reversal.companyId, companyA.id);
      assert.equal(reversal.itemId, product.code);
      assert.equal(reversal.siteId, siteA.code);
      assert.equal(reversal.reasonCode, "ENTRY_ERROR");
      assert.equal(
        reversal.reasonNote,
        reversalPayload.reasonNote
      );

      assert.notEqual(reversal.id, originalId);

      const originalAfter =
        await prisma.stockMovement.findUniqueOrThrow({
          where: { id: originalId }
        });

      assert.deepEqual(
        originalAfter,
        originalBefore
      );

      assert.equal(
        (await request(
          "POST",
          reversalPath,
          at,
          reversalPayload
        )).status,
        409
      );

      assert.equal(
        (await request(
          "POST",
          `/movements/${reversal.id}/reverse`,
          at,
          reversalPayload
        )).status,
        409
      );

      console.log(
        "PASS: Immutable compensation and duplicate prevention"
      );

      const corrected = await request(
        "POST",
        "/movements",
        st,
        {
          ...movementPayload,
          quantity: "80.000"
        }
      );

      assert.equal(corrected.status, 201);

      const stockPath =
        `/stock?productId=${product.id}`;

      const stock = await request(
        "GET", stockPath, vt
      );

      assert.equal(stock.status, 200);

      assert.equal(
        stock.body.totalBaseQuantity,
        "80.000"
      );

      const history =
        await prisma.stockMovement.findMany({
          where: {
            companyId: companyA.id,
            itemId: product.code
          }
        });

      assert.equal(history.length, 3);

      console.log(
        "PASS: Original, reversal and corrected movement preserved"
      );

      // Insufficient stock must prevent compensation.

      const issued = await request(
        "POST",
        "/movements",
        st,
        {
          ...movementPayload,
          quantity: "-60.000",
          reasonCode: "STOCK_ISSUED"
        }
      );

      assert.equal(issued.status, 201);
      assert.equal(
        issued.body.movement.movementType,
        "MANUAL_OUT"
      );

      const correctedId =
        corrected.body.movement.id;

      assert.equal(
        (await request(
          "POST",
          `/movements/${correctedId}/reverse`,
          at,
          reversalPayload
        )).status,
        409
      );

      const remaining = await request(
        "GET", stockPath, vt
      );

      assert.equal(
        remaining.body.totalBaseQuantity,
        "20.000"
      );

      console.log(
        "PASS: Reversal cannot create negative stock"
      );

      // Concurrent duplicate reversal requests.

      const concurrentOriginal = await request(
        "POST",
        "/movements",
        st,
        {
          ...movementPayload,
          quantity: "50.000"
        }
      );

      assert.equal(
        concurrentOriginal.status,
        201
      );

      const concurrentPath =
        `/movements/${concurrentOriginal.body.movement.id}/reverse`;

      const competing = await Promise.all([
        request(
          "POST",
          concurrentPath,
          at,
          reversalPayload
        ),
        request(
          "POST",
          concurrentPath,
          at,
          reversalPayload
        )
      ]);

      assert.deepEqual(
        competing.map(result => result.status).sort(),
        [201, 409]
      );

      const finalStock = await request(
        "GET", stockPath, vt
      );

      assert.equal(finalStock.status, 200);

      assert.equal(
        finalStock.body.totalBaseQuantity,
        "20.000"
      );

      const finalHistory =
        await prisma.stockMovement.findMany({
          where: {
            companyId: companyA.id,
            itemId: product.code
          }
        });

      assert.equal(finalHistory.length, 6);

      // Existing database immutability must remain active.

      await assert.rejects(() =>
        prisma.stockMovement.update({
          where: { id: originalId },
          data: { quantity: "999.000" }
        })
      );

      await assert.rejects(() =>
        prisma.stockMovement.delete({
          where: { id: originalId }
        })
      );

      console.log(
        "PASS: Concurrent duplicate reversal prevented"
      );

      console.log(
        "PASS: Database append-only protection preserved"
      );

      console.log(
        "PASS: Exact final stock balance 20.000 KG"
      );

      console.log(
        "PASS: R10 manual movement reversal acceptance"
      );

    } finally {
      try {
        if (userIds.length) {
          await prisma.authSession.updateMany({
            where: {
              userId: { in: userIds },
              revokedAt: null
            },
            data: {
              revokedAt: new Date()
            }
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
            if (redisClient.isOpen) redisClient.destroy();
          } finally {
            await prisma.$disconnect();
          }
        }
      }
    }
  }
);