import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { env } from "../src/config/env";
import { prisma } from "../src/config/prisma";

import {
  hashPassword
} from "../src/services/password.service";

import {
  readClientImportWorkbook
} from "../src/services/client-import-workbook.service";

import {
  planMappedClientImport,
  type ApprovedWorkbookMapping,
  type ApprovedRowDecision
} from "../src/services/client-import-mapping.service";

import {
  registerApprovedWorkbook
} from "../src/services/client-import-registration.service";

import {
  getClientImportStatus
} from "../src/services/client-import-manifest.service";

import {
  createClientImportQueue,
  startClientImportWorker
} from "../src/queues/client-import.queue";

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

test(
  "approved workbook registration verifies plan and executes inventory safely",
  {timeout:240000},
  async () => {
    let producer:
      Awaited<ReturnType<typeof createClientImportQueue>>
      | undefined;

    let worker:
      Awaited<ReturnType<typeof startClientImportWorker>>
      | undefined;

    try {
      const db = await prisma.$queryRaw<
        Array<{database:string}>
      >`SELECT current_database() AS database`;

      assert.equal(
        db[0]?.database,
        "stockroom_auth_ledger_test"
      );

      const run = randomUUID();

      const fixtureText = readFileSync(
        "tests/client-import-workbook.test.ts",
        "utf8"
      );

      const fixture = /valid:\s*"([A-Za-z0-9+/=]+)"/
        .exec(fixtureText);

      assert.ok(fixture, "Existing XLSX fixture required");

      const bytes = Buffer.from(fixture[1]!, "base64");

      const company = await prisma.company.create({
        data:{name:`Synthetic workbook registration ${run}`}
      });

      const foreign = await prisma.company.create({
        data:{name:`Synthetic foreign registration ${run}`}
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

      const passwordHash = await hashPassword(
        "Synthetic-Workbook-Registration-Only!"
      );

      const admin = await prisma.teamUser.create({
        data:{
          companyId:company.id,
          name:"Synthetic administrator",
          email:`registration-${run}@stockroom.example`,
          passwordHash,
          role:"ADMINISTRATOR"
        }
      });

      await prisma.userSite.createMany({
        data:[
          {userId:admin.id,siteId:a.id},
          {userId:admin.id,siteId:b.id}
        ]
      });

      const principal = {
        companyId:company.id,
        actorId:admin.id
      };

      // Discover the existing synthetic fixture schema
      // from explicit candidate test formats only.
      // Never use schema guessing for real client workbooks.
      const candidates = [
        {
          sheetName:"ITEMS",
          headers:[
            "ITEM_NAME","GRP","BRAND","UOM",
            "ALT_UOM","CONV","QTY_A","QTY_B",
            "QTY_C","QTY_D","QTY_E",
            "RATE","HSN","SUPP"
          ]
        },
        {
          sheetName:"ITEMS",
          headers:[
            "PRODUCT_NAME","CATEGORY","BASE_UNIT",
            "QTY_A","QTY_B","HSN"
          ]
        },
        {
          sheetName:"ITEMS",
          headers:["ITEM_NAME","QTY_A","QTY_B"]
        }
      ];

      let source:
        Awaited<ReturnType<typeof readClientImportWorkbook>>
        | undefined;

      let workbook:
        (typeof candidates)[number] | undefined;

      for (const candidate of candidates) {
        try {
          source = await readClientImportWorkbook(
            bytes,candidate
          );
          workbook = candidate;
          break;
        } catch {
          // Synthetic fixture schema candidate rejected.
        }
      }

      assert.ok(source, "Synthetic fixture schema mismatch");
      assert.ok(workbook);

      const quantityColumns = source.headers.filter(
        header => header.startsWith("QTY_")
      );

      assert.ok(
        quantityColumns.length >= 2,
        "Two synthetic quantity columns required"
      );

      const qa = quantityColumns[0]!;
      const qb = quantityColumns[1]!;

      const quantity = (
        row:typeof source.rows[number],
        column:string
      ): string => {
        const value = row.cells[column];
        if (typeof value === "number") {
          return row.numericText[column] ?? "";
        }
        return typeof value === "string" ? value : "";
      };

      const eligible = source.rows.find(row => {
        const first = quantity(row,qa);
        const second = quantity(row,qb);
        return /^\d+(?:\.\d{1,3})?$/.test(first) &&
          /^\d+(?:\.\d{1,3})?$/.test(second) &&
          Number(first) + Number(second) > 0;
      });

      assert.ok(
        eligible,
        "Synthetic fixture requires valid opening quantities"
      );

      const code = `WORKBOOK-${run}`;

      const decisions:ApprovedRowDecision[] =
        source.rows.map(row =>
          row.rowNumber === eligible.rowNumber
            ? {
                rowNumber:row.rowNumber,
                action:"include",
                product:{
                  code,
                  name:"Synthetic workbook product",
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
              }
            : {
                rowNumber:row.rowNumber,
                action:"exclude",
                reason:"Synthetic explicit row exclusion"
              }
        );

      const mapping:ApprovedWorkbookMapping = {
        sourceSha256:source.sourceSha256,
        mappingVersion:"SYNTHETIC-REGISTRATION-V1",
        sites:[
          {sourceColumn:qa,siteCode:a.code},
          {sourceColumn:qb,siteCode:b.code}
        ],
        decisions
      };

      const policy = {
        maxRowsPerBatch:10,
        activeSiteCount:2
      };

      const approved = planMappedClientImport(
        source,mapping,policy
      );

      const input = {
        bytes,
        workbook,
        mapping,
        policy,
        expectedPlanSha256:approved.plan.planSha256
      };

      await assert.rejects(
        registerApprovedWorkbook(principal,{
          ...input,
          expectedPlanSha256:"b".repeat(64)
        }),
        {code:"CONFLICT"}
      );

      assert.equal(
        await prisma.clientImportManifest.count({
          where:{companyId:company.id}
        }),
        0
      );

      const wrongPolicy = {...policy,activeSiteCount:3};

      const wrongApproval = planMappedClientImport(
        source,mapping,wrongPolicy
      );

      await assert.rejects(
        registerApprovedWorkbook(principal,{
          ...input,
          policy:wrongPolicy,
          expectedPlanSha256:wrongApproval.plan.planSha256
        }),
        {code:"CONFLICT"}
      );

      assert.equal(
        await prisma.clientImportManifest.count({
          where:{companyId:company.id}
        }),
        0
      );

      const result = await registerApprovedWorkbook(
        principal,input
      );

      const registered = result.registration;
      const id = registered.manifestId;

      assert.equal(registered.replayed,false);
      assert.equal(registered.totalBatches,1);
      assert.equal(registered.status,"PENDING");
      assert.equal(
        registered.planSha256,
        approved.plan.planSha256
      );

      assert.deepEqual(
        result.exclusions,
        approved.exclusions
      );

      const repeated = await registerApprovedWorkbook(
        principal,input
      );

      assert.equal(repeated.registration.replayed,true);
      assert.equal(
        repeated.registration.manifestId,id
      );

      await assert.rejects(
        getClientImportStatus(
          {companyId:foreign.id,actorId:admin.id},
          id
        ),
        {code:"NOT_FOUND"}
      );

      assert.equal(
        await prisma.stockMovement.count({
          where:{companyId:company.id}
        }),
        0
      );

      const queueName = `stockroom-import-test-${run}`;

      producer = await createClientImportQueue({queueName});

      let attempts = 0;

      worker = await startClientImportWorker({
        queueName,
        afterCommit:async () => {
          attempts++;
          if (attempts === 1) {
            throw new Error(
              "Synthetic interruption after inventory commit"
            );
          }
        }
      });

      const job = await producer.enqueue(principal,id,0);

      const recovered = await producer.wait(job,90000);

      assert.equal(recovered.replayed,true);
      assert.equal(attempts,2);

      const completed = await getClientImportStatus(
        principal,id
      );

      assert.equal(completed.status,"COMPLETED");
      assert.equal(completed.insertedProducts,1);

      const expected = approved.plan.preview.rows
        .flatMap(row => row.openingBalances)
        .filter(balance => balance.shouldPost);

      assert.equal(
        completed.insertedMovements,
        expected.length
      );

      assert.equal(
        await prisma.product.count({
          where:{companyId:company.id}
        }),
        1
      );

      const movements = await prisma.stockMovement.findMany({
        where:{companyId:company.id}
      });

      assert.equal(movements.length,expected.length);

      assert.deepEqual(
        movements.map(m=>m.quantity.toFixed(3)).sort(),
        expected.map(b=>b.baseQuantity).sort()
      );

      // Verify exclusion evidence survives durable manifest registration.
      for (const exclusion of approved.exclusions) {
        const persisted = completed.preview.rows.find(
          row => row.rowNumber === exclusion.rowNumber
        );

        assert.ok(persisted);
        assert.equal(persisted.status, "excluded");
        assert.deepEqual(persisted.reasons, [exclusion.reason]);
        assert.equal(persisted.product, null);
        assert.deepEqual(persisted.openingBalances, []);
      }

      // Verify exact product/site quantities, including absence of zero movements.
      const expectedInventory = approved.plan.preview.rows
        .filter(row => row.product !== null)
        .flatMap(row =>
          row.openingBalances
            .filter(balance => balance.shouldPost)
            .map(balance => JSON.stringify([
              row.product!.code,
              balance.siteCode,
              balance.baseQuantity,
              balance.pieceCount
            ]))
        )
        .sort();

      const actualInventory = movements.map(movement =>
        JSON.stringify([
          movement.itemId,
          movement.siteId,
          movement.quantity.toFixed(3),
          movement.pieceDelta === null
            ? null
            : movement.pieceDelta.toString()
        ])
      ).sort();

      assert.deepEqual(
        actualInventory,
        expectedInventory,
        "Persisted inventory must match approved product and site balances"
      );

      console.log(
        "Verified durable exclusion reasons and product/site reconciliation"
      );

      const duplicateJob = await producer.enqueue(
        principal,id,0
      );

      const duplicate = await producer.wait(
        duplicateJob,90000
      );

      assert.equal(duplicate.replayed,true);

      assert.equal(
        await prisma.stockMovement.count({
          where:{companyId:company.id}
        }),
        expected.length
      );

      assert.equal(
        await prisma.stockMovement.count({
          where:{companyId:foreign.id}
        }),
        0
      );

      console.log(
        "Workbook registration verified: approved plan, " +
        "server fingerprint, exclusions, manifest replay, " +
        "BullMQ retry and inventory reconciliation"
      );
    } finally {
      try {
        if(worker) await worker.close();
      } finally {
        try {
          if(producer) await producer.close();
        } finally {
          await prisma.$disconnect();
        }
      }
    }
  }
);