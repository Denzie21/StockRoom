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
  "company item administration preserves inventory history and prevents foreign access",
  { timeout: 180000 },
  async () => {
    const run = randomUUID();

    const password =
      "StockRoom-Synthetic-Item-Administration!";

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
          name: `Synthetic item administration A ${run}`
        }
      });

      const companyB = await prisma.company.create({
        data: {
          name: `Synthetic item administration B ${run}`
        }
      });

      const siteA = await prisma.site.create({
        data: {
          companyId: companyA.id,
          code: `ITEM-A-${run}`,
          name: "Synthetic Site A"
        }
      });

      const siteB = await prisma.site.create({
        data: {
          companyId: companyB.id,
          code: `ITEM-B-${run}`,
          name: "Synthetic Site B"
        }
      });

      const passwordHash = await hashPassword(password);

      async function createUser(
        label: string,
        companyId: string,
        siteId: string,
        role:
          | "ADMINISTRATOR"
          | "PURCHASE"
          | "YARD_SUPERVISOR"
          | "VIEWER"
      ) {
        const user = await prisma.teamUser.create({
          data: {
            name: `Synthetic ${label}`,
            email: `${label}-${run}@stockroom.example`,
            companyId,
            role,
            passwordHash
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

      const admin = await createUser(
        "item-admin",
        companyA.id,
        siteA.id,
        "ADMINISTRATOR"
      );

      const purchase = await createUser(
        "item-purchase",
        companyA.id,
        siteA.id,
        "PURCHASE"
      );

      const supervisor = await createUser(
        "item-supervisor",
        companyA.id,
        siteA.id,
        "YARD_SUPERVISOR"
      );

      const viewer = await createUser(
        "item-viewer",
        companyA.id,
        siteA.id,
        "VIEWER"
      );

      const foreignAdmin = await createUser(
        "item-foreign-admin",
        companyB.id,
        siteB.id,
        "ADMINISTRATOR"
      );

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

      const at = await login(admin.email);
      const pt = await login(purchase.email);
      const st = await login(supervisor.email);
      const vt = await login(viewer.email);
      const ft = await login(foreignAdmin.email);

      const payload = {
        code: `ITEM-${run}`,
        name: "Synthetic Cement",
        category: "CEMENT",
        brand: "Synthetic Brand",
        grade: "OPC",
        size: "50KG",
        hsnCode: "002523",
        baseUnit: "KG",
        tracksPieces: false
      };

      // R5: authenticated product provisioning.

      const created = await request(
        "POST",
        "/products",
        pt,
        {
          ...payload,
          companyId: companyB.id
        }
      );

      assert.equal(
        created.status,
        201,
        "Product creation API must be implemented"
      );

      const product = created.body.product;

      assert.equal(product.companyId, companyA.id);
      assert.equal(product.isActive, true);

      for (const key of [
        "code",
        "name",
        "category",
        "brand",
        "grade",
        "size",
        "hsnCode",
        "baseUnit",
        "tracksPieces"
      ] as const) {
        assert.equal(product[key], payload[key]);
      }

      const productId = product.id as string;

      const saved =
        await prisma.product.findUniqueOrThrow({
          where: { id: productId }
        });

      assert.equal(saved.companyId, companyA.id);
      assert.equal(saved.hsnCode, "002523");

      console.log(
        "PASS: Company-owned item provisioning"
      );

      // Authorization and validation.

      assert.equal(
        (await request(
          "POST", "/products", null, payload
        )).status,
        401
      );

      for (const token of [vt, st]) {
        assert.equal(
          (await request(
            "POST", "/products", token, payload
          )).status,
          403
        );
      }

      assert.equal(
        (await request(
          "POST", "/products", at, payload
        )).status,
        409
      );

      assert.equal(
        (await request(
          "POST",
          "/products",
          at,
          {
            ...payload,
            code: `INVALID-${run}`,
            name: ""
          }
        )).status,
        400
      );

      const foreignProduct = await request(
        "POST",
        "/products",
        ft,
        payload
      );

      assert.equal(foreignProduct.status, 201);

      assert.equal(
        foreignProduct.body.product.companyId,
        companyB.id
      );

      assert.notEqual(
        foreignProduct.body.product.id,
        productId
      );

      console.log(
        "PASS: Product authorization and tenant-specific uniqueness"
      );

      // Post stock before modifying product details.

      const movement = {
        productId,
        siteId: siteA.code,
        quantity: "100.000",
        unitCode: "KG",
        reasonCode: "STOCK_RECEIVED"
      };

      assert.equal(
        (await request(
          "POST",
          "/movements",
          st,
          movement
        )).status,
        201
      );

      const ledgerBefore =
        await prisma.stockMovement.findMany({
          where: {
            companyId: companyA.id,
            itemId: payload.code
          }
        });

      assert.equal(ledgerBefore.length, 1);

      // Metadata editing.

      const productPath = `/products/${productId}`;

      const changes = {
        name: "Updated Synthetic Cement",
        brand: "Updated Brand",
        grade: "PPC",
        size: "50 KG",
        hsnCode: "002524"
      };

      assert.equal(
        (await request(
          "PATCH", productPath, vt, changes
        )).status,
        403
      );

      assert.equal(
        (await request(
          "PATCH", productPath, ft, changes
        )).status,
        404
      );

      const updated = await request(
        "PATCH",
        productPath,
        pt,
        changes
      );

      assert.equal(updated.status, 200);

      for (const key of [
        "name",
        "brand",
        "grade",
        "size",
        "hsnCode"
      ] as const) {
        assert.equal(
          updated.body.product[key],
          changes[key]
        );
      }

      // Protected inventory identity.

      const protectedChanges = [
        { code: `REPLACED-${run}` },
        { companyId: companyB.id },
        { baseUnit: "PCS" },
        { tracksPieces: true },
        { category: "TMT" },
        { isActive: false }
      ];

      for (const invalid of protectedChanges) {
        assert.equal(
          (await request(
            "PATCH",
            productPath,
            at,
            invalid
          )).status,
          400
        );
      }

      const edited =
        await prisma.product.findUniqueOrThrow({
          where: { id: productId }
        });

      assert.equal(edited.code, payload.code);
      assert.equal(edited.baseUnit, "KG");
      assert.equal(edited.category, "CEMENT");
      assert.equal(edited.companyId, companyA.id);
      assert.equal(edited.tracksPieces, false);
      assert.equal(edited.isActive, true);

      console.log(
        "PASS: Metadata editing preserves inventory identity"
      );

      const ledgerAfterEdit =
        await prisma.stockMovement.findMany({
          where: {
            companyId: companyA.id,
            itemId: payload.code
          }
        });

      assert.deepEqual(
        ledgerAfterEdit,
        ledgerBefore
      );

      const stockPath =
        `/stock?productId=${productId}`;

      const stockBefore = await request(
        "GET", stockPath, vt
      );

      assert.equal(stockBefore.status, 200);
      assert.equal(
        stockBefore.body.totalBaseQuantity,
        "100.000"
      );

      // R8: discontinue without deleting historical data.

      const discontinuePath =
        `${productPath}/discontinue`;

      assert.equal(
        (await request(
          "PATCH", discontinuePath, vt, {}
        )).status,
        403
      );

      assert.equal(
        (await request(
          "PATCH", discontinuePath, ft, {}
        )).status,
        404
      );

      assert.equal(
        (await request(
          "PATCH", discontinuePath, at, {}
        )).status,
        200
      );

      const discontinued =
        await prisma.product.findUniqueOrThrow({
          where: { id: productId }
        });

      assert.equal(discontinued.isActive, false);
      assert.equal(discontinued.code, payload.code);

      const catalog = await request(
        "GET",
        `/products?search=${encodeURIComponent(payload.code)}`,
        vt
      );

      assert.equal(catalog.status, 200);
      assert.deepEqual(catalog.body.products, []);

      const stockAfter = await request(
        "GET", stockPath, vt
      );

      assert.equal(stockAfter.status, 200);
      assert.equal(stockAfter.body.isActive, false);

      assert.equal(
        stockAfter.body.totalBaseQuantity,
        "100.000"
      );

      const ledgerAfterDiscontinue =
        await prisma.stockMovement.findMany({
          where: {
            companyId: companyA.id,
            itemId: payload.code
          }
        });

      assert.deepEqual(
        ledgerAfterDiscontinue,
        ledgerBefore
      );

      assert.equal(
        (await request(
          "GET", stockPath, ft
        )).status,
        404
      );

      console.log(
        "PASS: Discontinued item excluded from active catalog"
      );

      console.log(
        "PASS: Historical stock and ledger preserved"
      );

      console.log(
        "PASS: Foreign-company item administration refused"
      );

      console.log(
        "PASS: R5/R8 item administration acceptance"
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