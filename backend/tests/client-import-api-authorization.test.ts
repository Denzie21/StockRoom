import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import app from "../src/app";
import { env } from "../src/config/env";
import { prisma } from "../src/config/prisma";

import {
  connectRedis,
  redisClient
} from "../src/config/redis";

import {
  hashPassword
} from "../src/services/password.service";

import {
  registerClientImport
} from "../src/services/client-import-manifest.service";

import type {
  PreviewProduct
} from "../src/services/client-import-preview.service";

assert.equal(env.NODE_ENV, "test");
assert.equal(
  env.postgres.database,
  "stockroom_auth_ledger_test"
);

assert.equal(env.postgres.host, "127.0.0.1");
assert.equal(env.redis.host, "127.0.0.1");
assert.equal(env.redis.port, 6379);

assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());
assert.ok(!process.env.REDIS_URL?.trim());

assert.notEqual(
  process.env.CLIENT_IMPORT_ENABLED,
  "true"
);

test(
  "authenticated import API enforces administrator, site and tenant boundaries",
  {timeout:180000},
  async () => {
    const run = randomUUID();

    const password =
      "Synthetic-Import-Authorization-Only!";

    const tokens: string[] = [];

    let server: Server | undefined;
    let base = "";

    try {
      const db = await prisma.$queryRaw<
        Array<{database:string}>
      >`SELECT current_database() AS database`;

      assert.equal(
        db[0]?.database,
        "stockroom_auth_ledger_test"
      );

      const company = await prisma.company.create({
        data:{
          name:`Synthetic import API ${run}`
        }
      });

      const foreign = await prisma.company.create({
        data:{
          name:`Synthetic foreign import API ${run}`
        }
      });

      const a = await prisma.site.create({
        data:{
          companyId:company.id,
          code:`A-${run}`,
          name:"Synthetic Site A"
        }
      });

      const b = await prisma.site.create({
        data:{
          companyId:company.id,
          code:`B-${run}`,
          name:"Synthetic Site B"
        }
      });

      const f = await prisma.site.create({
        data:{
          companyId:foreign.id,
          code:a.code,
          name:"Synthetic foreign site"
        }
      });

      const passwordHash =
        await hashPassword(password);

      async function staff(
        label:string,
        companyId:string,
        siteIds:string[],
        role:"ADMINISTRATOR"|"VIEWER"
      ) {
        const user = await prisma.teamUser.create({
          data:{
            companyId,
            name:`Synthetic ${label}`,
            email:`import-${label}-${run}@stockroom.example`,
            passwordHash,
            role
          }
        });

        await prisma.userSite.createMany({
          data:siteIds.map(siteId=>({
            userId:user.id,
            siteId
          }))
        });

        return user;
      }

      const admin = await staff(
        "admin",
        company.id,
        [a.id,b.id],
        "ADMINISTRATOR"
      );

      const limited = await staff(
        "limited",
        company.id,
        [a.id],
        "ADMINISTRATOR"
      );

      const viewer = await staff(
        "viewer",
        company.id,
        [a.id,b.id],
        "VIEWER"
      );

      const outsider = await staff(
        "foreign",
        foreign.id,
        [f.id],
        "ADMINISTRATOR"
      );

      const product = (
        label:string
      ): PreviewProduct => ({
        code:`${label}-${run}`,
        name:`Synthetic ${label}`,
        category:"Synthetic import",
        baseUnit:"KG",
        tracksPieces:false,
        hsnCode:null,
        units:[]
      });

      const registered = await registerClientImport(
        {
          companyId:company.id,
          actorId:admin.id
        },
        {
          sourceSha256:createHash("sha256")
            .update(`synthetic HTTP import ${run}`)
            .digest("hex"),

          staging:{
            mappingVersion:"SYNTHETIC-HTTP-V1",
            siteCodes:[a.code,b.code],
            rows:[
              {
                rowNumber:2,
                product:product("FIRST"),
                balances:[
                  {
                    siteCode:a.code,
                    quantity:"12.500",
                    unitCode:"KG"
                  },
                  {
                    siteCode:b.code,
                    quantity:"0",
                    unitCode:"KG"
                  }
                ],
                corrections:[]
              },
              {
                rowNumber:3,
                product:product("SECOND"),
                balances:[
                  {
                    siteCode:a.code,
                    quantity:"0",
                    unitCode:"KG"
                  },
                  {
                    siteCode:b.code,
                    quantity:"7.500",
                    unitCode:"KG"
                  }
                ],
                corrections:[]
              }
            ]
          }
        },
        {
          maxRowsPerBatch:1
        }
      );

      assert.equal(registered.totalBatches,2);
      assert.equal(registered.completedBatches,0);

      await connectRedis();

      server = app.listen(0,"127.0.0.1");

      await once(server,"listening");

      base =
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

      async function request(
        path:string,
        token:string|null,
        method="GET",
        body?:Record<string,unknown>
      ) {
        const response = await fetch(
          `${base}${path}`,
          {
            method,
            headers:{
              ...(token
                ? {Authorization:`Bearer ${token}`}
                : {}),
              ...(body !== undefined
                ? {"Content-Type":"application/json"}
                : {})
            },
            ...(body !== undefined
              ? {body:JSON.stringify(body)}
              : {}),
            signal:AbortSignal.timeout(30000)
          }
        );

        return {
          status:response.status,
          cacheControl:
            response.headers.get("cache-control"),
          body:await response.json()
        };
      }

      async function login(
        user:{id:string;email:string}
      ):Promise<string> {
        const result = await request(
          "/auth/login",
          null,
          "POST",
          {
            email:user.email,
            password
          }
        );

        assert.equal(result.status,200);
        assert.equal(result.body.user.id,user.id);

        const token = result.body.token as string;

        assert.match(token,/^[a-f0-9]{64}$/);

        tokens.push(token);

        return token;
      }

      const at = await login(admin);
      const lt = await login(limited);
      const vt = await login(viewer);
      const ft = await login(outsider);

      const path =
        `/v1/imports/${registered.manifestId}`;

      const enqueue =
        `${path}/batches/0/enqueue`;

      // Authorized administrator can inspect the manifest.
      const status = await request(path,at);

      assert.equal(status.status,200);
      assert.equal(status.cacheControl,"no-store");

      assert.equal(
        status.body.import.manifestId,
        registered.manifestId
      );

      assert.equal(
        status.body.import.planSha256,
        registered.planSha256
      );

      assert.equal(
        status.body.import.status,
        "PENDING"
      );

      assert.equal(
        status.body.import.totalBatches,
        2
      );

      // Viewer cannot access or execute imports.
      assert.equal(
        (await request(path,vt)).status,
        403
      );

      assert.equal(
        (await request(enqueue,vt,"POST",{})).status,
        403
      );

      // Administrator must be assigned to every selected site.
      assert.equal(
        (await request(path,lt)).status,
        403
      );

      assert.equal(
        (await request(enqueue,lt,"POST",{})).status,
        403
      );

      // Foreign company cannot discover or execute the manifest.
      assert.equal(
        (await request(path,ft)).status,
        404
      );

      assert.equal(
        (await request(enqueue,ft,"POST",{})).status,
        404
      );

      // Anonymous access is refused.
      assert.equal(
        (await request(path,null)).status,
        401
      );

      assert.equal(
        (await request(enqueue,null,"POST",{})).status,
        401
      );

      // Invalid identifiers and invalid batch indexes.
      assert.equal(
        (await request(
          "/v1/imports/invalid",
          at
        )).status,
        400
      );

      for (const index of ["-1","1.5","abc","2"]) {
        assert.equal(
          (await request(
            `${path}/batches/${index}/enqueue`,
            at,
            "POST",
            {}
          )).status,
          400
        );
      }

      // Client cannot spoof authenticated identity.
      assert.equal(
        (await request(
          enqueue,
          at,
          "POST",
          {
            companyId:foreign.id,
            actorId:outsider.id
          }
        )).status,
        400
      );

      // Sequential batch execution is enforced.
      assert.equal(
        (await request(
          `${path}/batches/1/enqueue`,
          at,
          "POST",
          {}
        )).status,
        409
      );

      // A legitimate request must still respect the disabled guard.
      const disabled = await request(
        enqueue,
        at,
        "POST",
        {}
      );

      assert.equal(disabled.status,503);

      assert.equal(
        disabled.body.code,
        "IMPORT_DISABLED"
      );

      // Authorization is rechecked after site access changes.
      await prisma.userSite.deleteMany({
        where:{
          userId:admin.id,
          siteId:b.id
        }
      });

      assert.equal(
        (await request(path,at)).status,
        403
      );

      await prisma.userSite.create({
        data:{
          userId:admin.id,
          siteId:b.id
        }
      });

      // Authorization is rechecked after role changes.
      await prisma.teamUser.update({
        where:{id:admin.id},
        data:{role:"VIEWER"}
      });

      assert.equal(
        (await request(path,at)).status,
        403
      );

      await prisma.teamUser.update({
        where:{id:admin.id},
        data:{role:"ADMINISTRATOR"}
      });

      // No inventory or committed batch may result from refused requests.
      for (const companyId of [company.id,foreign.id]) {
        assert.equal(
          await prisma.stockMovement.count({
            where:{companyId}
          }),
          0
        );

        assert.equal(
          await prisma.product.count({
            where:{companyId}
          }),
          0
        );

        assert.equal(
          await prisma.clientImportBatch.count({
            where:{companyId}
          }),
          0
        );
      }

      const final = await request(path,at);

      assert.equal(final.status,200);

      assert.equal(
        final.body.import.completedBatches,
        0
      );

      console.log(
        "PASS: Authorized administrator status access"
      );

      console.log(
        "PASS: Viewer and restricted site access refused"
      );

      console.log(
        "PASS: Cross-tenant HTTP isolation verified"
      );

      console.log(
        "PASS: Invalid identifiers and spoofed identities refused"
      );

      console.log(
        "PASS: Batch ordering enforced"
      );

      console.log(
        "PASS: Disabled production execution refused"
      );

      console.log(
        "PASS: Site and role revocation rechecked"
      );

      console.log(
        "PASS: No inventory mutations from refused requests"
      );

    } finally {
      try {
        if (server) {
          for (const token of tokens) {
            try {
              const response = await fetch(
                `${base}/auth/logout`,
                {
                  method:"POST",
                  headers:{
                    Authorization:`Bearer ${token}`
                  },
                  signal:AbortSignal.timeout(5000)
                }
              );

              await response.text();
            } catch {
              // Continue cleanup of isolated test resources.
            }
          }

          await new Promise<void>((resolve,reject)=>{
            server!.close(error=>{
              if(error) reject(error);
              else resolve();
            });
          });
        }
      } finally {
        try {
          if(redisClient.isOpen) {
            await redisClient.quit();
          }
        } finally {
          await prisma.$disconnect();
        }
      }
    }
  }
);