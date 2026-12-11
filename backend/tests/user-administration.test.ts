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
  "administrators provision and deactivate employees within their own company",
  { timeout: 180000 },
  async () => {
    const run = randomUUID();
    const password = "Synthetic-Administration-Test-Only!";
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

      const company = await prisma.company.create({
        data: {
          name: `Synthetic administration A ${run}`
        }
      });

      const foreignCompany = await prisma.company.create({
        data: {
          name: `Synthetic administration B ${run}`
        }
      });

      const siteA = await prisma.site.create({
        data: {
          companyId: company.id,
          code: `ADMIN-A-${run}`,
          name: "Synthetic Site A"
        }
      });

      const siteB = await prisma.site.create({
        data: {
          companyId: company.id,
          code: `ADMIN-B-${run}`,
          name: "Synthetic Site B"
        }
      });

      const foreignSite = await prisma.site.create({
        data: {
          companyId: foreignCompany.id,
          code: `ADMIN-F-${run}`,
          name: "Synthetic Foreign Site"
        }
      });

      const passwordHash = await hashPassword(password);

      async function staff(
        label: string,
        companyId: string,
        siteId: string,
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
          data: {
            userId: user.id,
            siteId
          }
        });

        return user;
      }

      const admin = await staff(
        "administrator",
        company.id,
        siteA.id,
        "ADMINISTRATOR"
      );

      const viewer = await staff(
        "viewer",
        company.id,
        siteA.id,
        "VIEWER"
      );

      const foreignAdmin = await staff(
        "foreign-administrator",
        foreignCompany.id,
        foreignSite.id,
        "ADMINISTRATOR"
      );

      await connectRedis();

      server = app.listen(0, "127.0.0.1");

      await once(server, "listening");

      const port = (server.address() as AddressInfo).port;

      const base = `http://127.0.0.1:${port}/api/v1`;

      async function request(
        method: string,
        path: string,
        token: string | null,
        data?: Record<string, unknown>
      ) {
        const response = await fetch(`${base}${path}`, {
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
        });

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
        return request(
          "POST",
          "/auth/login",
          null,
          { email, password }
        );
      }

      const adminLogin = await login(admin.email);
      const viewerLogin = await login(viewer.email);
      const foreignLogin = await login(foreignAdmin.email);

      assert.equal(adminLogin.status, 200);
      assert.equal(viewerLogin.status, 200);
      assert.equal(foreignLogin.status, 200);

      const at = adminLogin.body.token as string;
      const vt = viewerLogin.body.token as string;
      const ft = foreignLogin.body.token as string;

      const sites = await request("GET", "/sites", at);

      assert.equal(
        sites.status,
        200,
        "Administrator site listing must be implemented"
      );

      assert.deepEqual(
        sites.body.sites
          .map((site: { id: string }) => site.id)
          .sort(),
        [siteA.id, siteB.id].sort()
      );

      const payload = {
        name: "Synthetic New Employee",
        email: `employee-${run}@stockroom.example`,
        password,
        role: "SHOWROOM_STAFF",
        siteIds: [siteA.id, siteB.id]
      };

      assert.equal(
        (await request("POST", "/users", null, payload)).status,
        401
      );

      assert.equal(
        (await request("POST", "/users", vt, payload)).status,
        403
      );

      assert.equal(
        (await request("POST", "/users", at, {
          ...payload,
          siteIds: [foreignSite.id]
        })).status,
        404
      );

      assert.equal(
        (await request("POST", "/users", at, {
          ...payload,
          siteIds: []
        })).status,
        400
      );

      assert.equal(
        (await request("POST", "/users", at, {
          ...payload,
          role: "INVALID_ROLE"
        })).status,
        400
      );

      const created = await request(
        "POST",
        "/users",
        at,
        {
          ...payload,
          companyId: foreignCompany.id
        }
      );

      assert.equal(created.status, 201);

      const employee = created.body.user;

      userIds.push(employee.id);

      assert.equal(employee.companyId, company.id);
      assert.equal(employee.role, "SHOWROOM_STAFF");

      assert.ok(!("passwordHash" in employee));
      assert.ok(!("password" in employee));

      const saved = await prisma.teamUser.findUniqueOrThrow({
        where: { id: employee.id },
        include: { siteAccess: true }
      });

      assert.equal(saved.companyId, company.id);

      assert.notEqual(saved.passwordHash, password);

      assert.deepEqual(
        saved.siteAccess.map(s => s.siteId).sort(),
        [siteA.id, siteB.id].sort()
      );

      assert.equal(
        (await request("POST", "/users", at, payload)).status,
        409
      );

      const listing = await request("GET", "/users", at);

      assert.equal(listing.status, 200);

      assert.ok(
        listing.body.users.some(
          (u: { id: string }) => u.id === employee.id
        )
      );

      assert.ok(
        listing.body.users.every(
          (u: { companyId: string }) => u.companyId === company.id
        )
      );

      for (const user of listing.body.users) {
        assert.ok(!("passwordHash" in user));
        assert.ok(!("password" in user));
      }

      const employeeLogin = await login(payload.email);

      assert.equal(employeeLogin.status, 200);

      const et = employeeLogin.body.token as string;

      const accessPath = `/users/${employee.id}/access`;

      const access = {
        role: "YARD_SUPERVISOR",
        siteIds: [siteA.id]
      };

      assert.equal(
        (await request("PATCH", accessPath, ft, access)).status,
        404
      );

      assert.equal(
        (await request("PATCH", accessPath, vt, access)).status,
        403
      );

      assert.equal(
        (await request("PATCH", accessPath, at, access)).status,
        200
      );

      const updated = await prisma.teamUser.findUniqueOrThrow({
        where: { id: employee.id },
        include: { siteAccess: true }
      });

      assert.equal(updated.role, "YARD_SUPERVISOR");

      assert.deepEqual(
        updated.siteAccess.map(s => s.siteId),
        [siteA.id]
      );

      // Existing sessions must be revoked after access changes.
      assert.equal(
        (await request("GET", "/auth/me", et)).status,
        401
      );

      const updatedLogin = await login(payload.email);

      assert.equal(updatedLogin.status, 200);

      const newToken = updatedLogin.body.token as string;

      const deactivatePath = `/users/${employee.id}/deactivate`;

      assert.equal(
        (await request("PATCH", deactivatePath, ft, {})).status,
        404
      );

      assert.equal(
        (await request("PATCH", deactivatePath, vt, {})).status,
        403
      );

      assert.equal(
        (await request("PATCH", deactivatePath, at, {})).status,
        200
      );

      const inactive = await prisma.teamUser.findUniqueOrThrow({
        where: { id: employee.id }
      });

      assert.equal(inactive.isActive, false);

      assert.equal(
        (await login(payload.email)).status,
        401
      );

      assert.equal(
        (await request("GET", "/auth/me", newToken)).status,
        401
      );


      // Administrator self-lockout protection.
      assert.equal(
        (await request(
          "PATCH",
          `/users/${admin.id}/deactivate`,
          at,
          {}
        )).status,
        409
      );

      assert.equal(
        (await request(
          "PATCH",
          `/users/${admin.id}/access`,
          at,
          {
            role: "VIEWER",
            siteIds: [siteA.id]
          }
        )).status,
        409
      );

      assert.equal(
        (await request("GET", "/auth/me", at)).status,
        200
      );

      console.log("PASS: Administrator self-lockout prevented");

      // Existing employee cannot receive foreign site access.
      assert.equal(
        (await request(
          "PATCH",
          `/users/${viewer.id}/access`,
          at,
          {
            role: "VIEWER",
            siteIds: [foreignSite.id]
          }
        )).status,
        404
      );

      console.log("PASS: Foreign-site reassignment refused");

      // Concurrent duplicate employee provisioning.
      const competingPayload = {
        ...payload,
        email: `competing-${run}@stockroom.example`
      };

      const competing = await Promise.all([
        request("POST", "/users", at, competingPayload),
        request("POST", "/users", at, competingPayload)
      ]);

      for (const result of competing) {
        if (result.status === 201) {
          userIds.push(result.body.user.id);
        }
      }

      assert.deepEqual(
        competing.map(result => result.status).sort(),
        [201, 409]
      );

      assert.equal(
        await prisma.teamUser.count({
          where: {
            email: competingPayload.email
          }
        }),
        1
      );

      console.log("PASS: Concurrent duplicate account prevented");


      // Historical employee transaction preservation.
      const historyEmployee = await request(
        "POST",
        "/users",
        at,
        {
          ...payload,
          email: `history-${run}@stockroom.example`,
          role: "YARD_SUPERVISOR",
          siteIds: [siteA.id]
        }
      );

      assert.equal(historyEmployee.status, 201);

      const historyId = historyEmployee.body.user.id as string;

      userIds.push(historyId);

      const historyLogin = await login(
        `history-${run}@stockroom.example`
      );

      assert.equal(historyLogin.status, 200);

      const historyToken = historyLogin.body.token as string;

      const historyProduct = await prisma.product.create({
        data: {
          companyId: company.id,
          code: `HISTORY-${run}`,
          name: "Synthetic historical material",
          category: "Synthetic test",
          baseUnit: "KG"
        }
      });

      const historyMovement = {
        productId: historyProduct.id,
        siteId: siteA.code,
        quantity: "25.000",
        unitCode: "KG",
        reasonCode: "STOCK_RECEIVED"
      };

      assert.equal(
        (await request(
          "POST",
          "/movements",
          historyToken,
          historyMovement
        )).status,
        201
      );

      const historyBefore = await prisma.stockMovement.findMany({
        where: {
          companyId: company.id,
          itemId: historyProduct.code
        }
      });

      assert.equal(historyBefore.length, 1);

      assert.equal(
        (await request(
          "PATCH",
          `/users/${historyId}/deactivate`,
          at,
          {}
        )).status,
        200
      );

      const historyAfter = await prisma.stockMovement.findMany({
        where: {
          companyId: company.id,
          itemId: historyProduct.code
        }
      });

      assert.deepEqual(historyAfter, historyBefore);

      assert.equal(
        (await request(
          "POST",
          "/movements",
          historyToken,
          historyMovement
        )).status,
        401
      );

      const historyStock = await request(
        "GET",
        `/stock?productId=${historyProduct.id}`,
        at
      );

      assert.equal(historyStock.status, 200);
      assert.equal(historyStock.body.totalBaseQuantity, "25.000");

      console.log("PASS: Historical employee transactions preserved");

      // Competing administrator deactivation.
      // Run last because one administrator may lose access.
      const secondAdmin = await staff(
        "competing-administrator",
        company.id,
        siteA.id,
        "ADMINISTRATOR"
      );

      const secondAdminLogin = await login(secondAdmin.email);

      assert.equal(secondAdminLogin.status, 200);

      const secondToken =
        secondAdminLogin.body.token as string;

      const competingAdmins = await Promise.all([
        request(
          "PATCH",
          `/users/${secondAdmin.id}/deactivate`,
          at,
          {}
        ),
        request(
          "PATCH",
          `/users/${admin.id}/deactivate`,
          secondToken,
          {}
        )
      ]);

      const statuses = competingAdmins.map(r => r.status);

      assert.equal(
        statuses.filter(status => status === 200).length,
        1
      );

      assert.ok(
        statuses.every(status =>
          [200, 401, 403, 409].includes(status)
        )
      );

      const remainingAdmins = await prisma.teamUser.findMany({
        where: {
          companyId: company.id,
          role: "ADMINISTRATOR",
          isActive: true
        }
      });

      assert.equal(remainingAdmins.length, 1);

      const survivingToken =
        remainingAdmins[0].id === admin.id
          ? at
          : secondToken;

      assert.equal(
        (await request(
          "GET",
          "/auth/me",
          survivingToken
        )).status,
        200
      );

      console.log("PASS: Competing administrator lockout prevented");

      console.log("PASS: Individual employee provisioning");
      console.log("PASS: Company-owned role and site assignments");
      console.log("PASS: Password hash protection");
      console.log("PASS: Duplicate account prevention");
      console.log("PASS: Foreign-company administration refused");
      console.log("PASS: Access-change session revocation");
      console.log("PASS: Employee deactivation");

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