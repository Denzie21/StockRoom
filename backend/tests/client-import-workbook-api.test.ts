import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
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
assert.equal(env.redis.port, 6379);

assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());
assert.ok(!process.env.REDIS_URL?.trim());

assert.notEqual(process.env.CLIENT_IMPORT_ENABLED, "true");

test(
  "workbook HTTP inspection preview and approved registration preserve tenant authorization and inventory safety",
  {timeout:180000},
  async () => {
    const run = randomUUID();
    const password = "Synthetic-Workbook-HTTP-Only!";
    const tokens: string[] = [];

    let server: Server | undefined;
    let base = "";

    try {
      const db = await prisma.$queryRaw<
        Array<{database:string}>
      >`SELECT current_database() AS database`;

      assert.equal(db[0]?.database,
        "stockroom_auth_ledger_test");

      const fixture = /valid:\s*"([A-Za-z0-9+/=]+)"/
        .exec(readFileSync(
          "tests/client-import-workbook.test.ts",
          "utf8"
        ));

      assert.ok(fixture);

      const workbookBase64 = fixture[1]!;

      const workbook = {
        sheetName:"ITEMS",
        headers:[
          "PRODUCT_NAME",
          "CATEGORY",
          "BASE_UNIT",
          "QTY_A",
          "QTY_B",
          "HSN"
        ]
      };

      const company = await prisma.company.create({
        data:{name:`Synthetic workbook HTTP ${run}`}
      });

      const a = await prisma.site.create({
        data:{
          companyId:company.id,
          code:`A-${run}`,
          name:"Synthetic A"
        }
      });

      const b = await prisma.site.create({
        data:{
          companyId:company.id,
          code:`B-${run}`,
          name:"Synthetic B"
        }
      });

      const passwordHash = await hashPassword(password);

      async function staff(
        label:string,
        role:"ADMINISTRATOR"|"VIEWER",
        siteIds:string[]
      ) {
        const user = await prisma.teamUser.create({
          data:{
            companyId:company.id,
            name:`Synthetic ${label}`,
            email:`workbook-${label}-${run}@stockroom.example`,
            passwordHash,
            role
          }
        });

        await prisma.userSite.createMany({
          data:siteIds.map(siteId=>({
            userId:user.id,siteId
          }))
        });

        return user;
      }

      const admin = await staff(
        "admin","ADMINISTRATOR",[a.id,b.id]
      );

      const viewer = await staff(
        "viewer","VIEWER",[a.id,b.id]
      );

      const limited = await staff(
        "limited","ADMINISTRATOR",[a.id]
      );

      await connectRedis();

      server = app.listen(0,"127.0.0.1");

      await once(server,"listening");

      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

      async function request(
        path:string,
        token:string|null,
        body:unknown,
        contentType="application/vnd.stockroom.import+json"
      ) {
        const response = await fetch(`${base}${path}`,{
          method:"POST",
          headers:{
            "Content-Type":contentType,
            ...(token
              ? {Authorization:`Bearer ${token}`}
              : {})
          },
          body:JSON.stringify(body),
          signal:AbortSignal.timeout(30000)
        });

        return {
          status:response.status,
          cacheControl:response.headers.get("cache-control"),
          body:await response.json()
        };
      }

      async function login(user:{id:string;email:string}) {
        const result = await request(
          "/auth/login",null,
          {email:user.email,password},
          "application/json"
        );

        assert.equal(result.status,200);
        assert.equal(result.body.user.id,user.id);

        const token = result.body.token as string;

        tokens.push(token);

        return token;
      }

      const at = await login(admin);
      const vt = await login(viewer);
      const lt = await login(limited);

      const root = "/v1/imports";

      const upload = {workbookBase64,workbook};

      assert.equal(
        (await request(`${root}/inspect`,null,upload)).status,
        401
      );

      assert.equal(
        (await request(`${root}/inspect`,vt,upload)).status,
        403
      );

      assert.equal(
        (await request(
          `${root}/inspect`,at,upload,"application/json"
        )).status,
        415
      );

      assert.equal(
        (await request(`${root}/inspect`,at,{
          ...upload,
          workbookBase64:"invalid!"
        })).status,
        400
      );

      assert.equal(
        (await request(`${root}/inspect`,at,{
          ...upload,
          workbookBase64:"A".repeat(2_000_004)
        })).status,
        413
      );

      const inspected = await request(
        `${root}/inspect`,at,upload
      );

      assert.equal(inspected.status,200);
      assert.equal(inspected.cacheControl,"no-store");

      const source = inspected.body.source;

      assert.equal(source.rowCount,4);
      assert.equal(source.rows[0].cells.QTY_A,12.125);
      assert.equal(source.rows[0].cells.QTY_B,0);

      const mapping = {
        sourceSha256:source.sourceSha256,
        mappingVersion:"SYNTHETIC-HTTP-V1",
        sites:[
          {sourceColumn:"QTY_A",siteCode:a.code},
          {sourceColumn:"QTY_B",siteCode:b.code}
        ],
        decisions:[
          {
            rowNumber:2,
            action:"include",
            product:{
              code:`HTTP-${run}`,
              name:"Synthetic HTTP product",
              category:"Synthetic",
              baseUnit:"KG",
              tracksPieces:false,
              hsnCode:null,
              units:[]
            },
            balances:[
              {siteCode:a.code,unitCode:"KG"},
              {siteCode:b.code,unitCode:"KG"}
            ],
            corrections:[]
          },
          ...[3,4,5].map(rowNumber=>({
            rowNumber,
            action:"exclude",
            reason:"Synthetic explicit exclusion"
          }))
        ]
      };

      const input = {
        ...upload,
        mapping,
        maxRowsPerBatch:10
      };

      assert.equal(
        (await request(`${root}/preview`,lt,input)).status,
        403
      );

      assert.equal(
        (await request(`${root}/preview`,vt,input)).status,
        403
      );

      assert.equal(
        (await request(`${root}/preview`,at,{
          ...input,
          activeSiteCount:999
        })).status,
        400
      );

      const preview = await request(
        `${root}/preview`,at,input
      );

      assert.equal(preview.status,200);
      assert.equal(preview.body.totalBatches,1);
      assert.equal(preview.body.exclusions.length,3);

      assert.match(
        preview.body.planSha256,
        /^[a-f0-9]{64}$/
      );

      const repeated = await request(
        `${root}/preview`,at,input
      );

      assert.equal(repeated.status,200);

      assert.deepEqual(
        repeated.body,
        preview.body
      );

      assert.equal(
        await prisma.clientImportManifest.count({
          where:{companyId:company.id}
        }),
        0
      );

      const wrong = await request(
        `${root}/register`,at,{
          ...input,
          expectedPlanSha256:"b".repeat(64)
        }
      );

      assert.equal(wrong.status,409);

      assert.equal(
        await prisma.clientImportManifest.count({
          where:{companyId:company.id}
        }),
        0
      );

      const approved = {
        ...input,
        expectedPlanSha256:preview.body.planSha256
      };

      assert.equal(
        (await request(`${root}/register`,lt,approved)).status,
        403
      );

      const registered = await request(
        `${root}/register`,at,approved
      );

      assert.equal(registered.status,201);
      assert.equal(registered.body.registration.replayed,false);
      assert.equal(registered.body.registration.status,"PENDING");

      assert.equal(
        registered.body.registration.planSha256,
        preview.body.planSha256
      );

      const replay = await request(
        `${root}/register`,at,approved
      );

      assert.equal(replay.status,200);
      assert.equal(replay.body.registration.replayed,true);

      assert.equal(
        replay.body.registration.manifestId,
        registered.body.registration.manifestId
      );

      assert.equal(
        await prisma.clientImportManifest.count({
          where:{companyId:company.id}
        }),
        1
      );

      assert.equal(
        await prisma.product.count({
          where:{companyId:company.id}
        }),
        0
      );

      assert.equal(
        await prisma.stockMovement.count({
          where:{companyId:company.id}
        }),
        0
      );

      assert.equal(
        await prisma.clientImportBatch.count({
          where:{companyId:company.id}
        }),
        0
      );

      console.log("PASS: Workbook HTTP inspection");
      console.log("PASS: Authentication and site authorization");
      console.log("PASS: Request size and content type guards");
      console.log("PASS: Deterministic workbook preview");
      console.log("PASS: Server-owned planning policy");
      console.log("PASS: Incorrect fingerprint refused");
      console.log("PASS: Approved manifest registered");
      console.log("PASS: Registration replay verified");
      console.log("PASS: No inventory posted during approval");

    } finally {
      try {
        if(server) {
          for(const token of tokens) {
            try {
              const response = await fetch(
                `${base}/auth/logout`,{
                  method:"POST",
                  headers:{Authorization:`Bearer ${token}`},
                  signal:AbortSignal.timeout(5000)
                }
              );

              await response.text();
            } catch {
              // Continue isolated resource cleanup.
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
          if(redisClient.isOpen) await redisClient.quit();
        } finally {
          await prisma.$disconnect();
        }
      }
    }
  }
);