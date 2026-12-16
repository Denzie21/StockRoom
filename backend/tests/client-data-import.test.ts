
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { randomUUID } from "node:crypto";

import {
  mkdtemp,
  readFile,
  writeFile,
  rm,
} from "node:fs/promises";

import os from "node:os";
import path from "node:path";

import { QueueEvents } from "bullmq";
import { parse } from "csv-parse/sync";

import { env } from "../src/config/env";
import { prisma } from "../src/config/prisma";

import {
  CLIENT_DATA_QUEUE,
  createClientDataQueue,
  redisConnection,
} from "../src/queues/client-data.queue";

import {
  validateClientData,
} from "../src/services/client-data-validator.service";

import {
  generateImportReports,
} from "../src/services/client-data-report.service";

import type {
  ClientDataLoadResult,
} from "../src/types/client-data.types";

// ========================================
// TEST CONFIGURATION
// ========================================

const columns: string[] = [
  "movementRef",
  "itemId",
  "siteId",
  "quantity",
  "actorId",
];

const expectedStatuses: string[] = [
  "loaded",
  "loaded",
  "loaded",
  "corrected",
  "corrected",
  "corrected",
  "skipped",
  "skipped",
  "skipped",
  "loaded",
  "skipped",
  "loaded",
];

interface SubmittedJob {
  jobId: string;
  report: ClientDataLoadResult;
}

interface CsvReportRow {
  rowNumber: string;
  movementRef: string;
  status: string;
  reasons: string;
  originalValues: string;
  normalizedValues: string;
}

// ========================================
// SYNTHETIC TEST FIXTURE
// ========================================

function createFixture(prefix: string): string[][] {
  return [
    [`${prefix}-001`, "ITEM-001", "SITE-001", "100", "USER-001"],
    [`${prefix}-002`, "ITEM-001", "SITE-001", "-25", "USER-002"],
    [`${prefix}-003`, "ITEM-002", "SITE-001", "40", "USER-001"],
    [`${prefix}-004`, " ITEM-001 ", "SITE-001", "50", "USER-001"],
    [`${prefix}-005`, "item-002", "site-002", "30", "user-002"],
    [`${prefix}-006`, "ITEM-001", "SITE-002", "005", "USER-001"],
    [`${prefix}-007`, "ITEM-003", "SITE-001", "20", ""],
    [`${prefix}-008`, "ITEM-003", "SITE-001", "0", "USER-001"],
    [`${prefix}-009`, "ITEM-003", "SITE-001", "2.5", "USER-001"],
    [`${prefix}-010`, "ITEM-002", "SITE-001", "-10", "USER-002"],
    [`${prefix}-001`, "ITEM-001", "SITE-001", "100", "USER-001"],
    [`${prefix}-012`, "ITEM-003", "SITE-002", "15", "USER-003"],
  ];
}

function toCsv(rows: string[][]): string {
  return [columns, ...rows]
    .map((row) =>
      row
        .map(
          (value) =>
            `"${value.replace(/"/g, '""')}"`
        )
        .join(",")
    )
    .join("\n");
}

function createValidationReport() {
  const rows = createFixture("TEST");

  return validateClientData({
    columns,
    rows,
    rowCount: rows.length,
  });
}

// Disconnect Prisma after the test suite.
after(async () => {
  await prisma.$disconnect();
});

// ========================================
// TEST 1: COMPLETE ROW CLASSIFICATION
// ========================================

test("classifies all twelve source rows correctly", () => {
  const rows = createFixture("TEST");
  const report = createValidationReport();

  assert.equal(report.rowCount, 12);
  assert.equal(report.loaded, 5);
  assert.equal(report.corrected, 3);
  assert.equal(report.skipped, 4);

  assert.deepEqual(
    report.rows.map((row) => row.status),
    expectedStatuses
  );

  assert.deepEqual(
    report.rows.map((row) => row.original),
    rows
  );

  assert.deepEqual(
    report.rows.map((row) => row.rowNumber),
    Array.from({ length: 12 }, (_, i) => i + 1)
  );
});

// ========================================
// TEST 2: NORMALIZATION AND VALIDATION
// ========================================

test("normalizes values and rejects invalid movements", () => {
  const report = createValidationReport();

  assert.equal(
    report.rows[3]?.normalized?.itemId,
    "ITEM-001"
  );

  assert.equal(
    report.rows[4]?.normalized?.siteId,
    "SITE-002"
  );

  assert.equal(
    report.rows[4]?.normalized?.actorId,
    "USER-002"
  );

  assert.equal(
    report.rows[5]?.normalized?.quantity,
    5
  );

  assert.match(
    report.rows[6]?.reasons.join(" ") ?? "",
    /missing actor/i
  );

  assert.match(
    report.rows[7]?.reasons.join(" ") ?? "",
    /zero/i
  );

  assert.match(
    report.rows[8]?.reasons.join(" ") ?? "",
    /integer/i
  );

  assert.match(
    report.rows[10]?.reasons.join(" ") ?? "",
    /duplicate/i
  );
});

// ========================================
// TEST 3: INVALID CSV HEADER STRUCTURE
// ========================================

test("rejects an unexpected header structure", () => {
  assert.throws(
    () => {
      validateClientData({
        columns: ["invalidColumn"],
        rows: [["value"]],
        rowCount: 1,
      });
    },
    /unexpected client data column structure/i
  );
});

// ========================================
// TEST 4: BULLMQ END-TO-END INTEGRATION
// ========================================

test(
  "BullMQ imports idempotently and generates complete reports",
  { timeout: 150000 },
  async () => {
    // Protect the development database.
    assert.equal(
      env.postgres.database,
      "stockroom_import_test",
      "Incorrect database for import testing"
    );

    assert.equal(
      process.env.NODE_ENV,
      "test"
    );

    const database = await prisma.$queryRaw<
      Array<{ database: string }>
    >`SELECT current_database() AS database`;

    assert.equal(
      database[0]?.database,
      "stockroom_import_test"
    );

    // Unique identifiers for every test execution.
    const prefix =
      `TEST-${randomUUID().toUpperCase()}`;

    const sourcePrefix = `SAMPLE-V1:${prefix}`;

    const fixture = createFixture(prefix);

    const temporaryDirectory = await mkdtemp(
      path.join(os.tmpdir(), "stockroom-import-")
    );

    const inputFile = path.join(
      temporaryDirectory,
      "client-data.csv"
    );

    const queue = createClientDataQueue();

    const events = new QueueEvents(
      CLIENT_DATA_QUEUE,
      {
        connection: redisConnection,
      }
    );

    queue.on("error", (error: Error) => {
      console.error("[Test Queue]", error.message);
    });

    events.on("error", (error: Error) => {
      console.error("[Test Events]", error.message);
    });

    async function submitJob(
      filePath: string
    ): Promise<SubmittedJob> {
      const job = await queue.add(
        "load-client-data",
        { filePath },
        {
          attempts: 1,
          removeOnComplete: 100,
          removeOnFail: 100,
        }
      );

      const report: ClientDataLoadResult =
        await job.waitUntilFinished(
          events,
          30000
        );

      assert.ok(report);
      assert.ok(Array.isArray(report.rows));

      return {
        jobId: String(job.id),
        report,
      };
    }

    async function snapshot() {
      return prisma.stockMovement.findMany({
        where: {
          sourceMovementRef: {
            startsWith: sourcePrefix,
          },
        },
        orderBy: {
          sourceMovementRef: "asc",
        },
      });
    }

    try {
      await queue.waitUntilReady();
      await events.waitUntilReady();

      await writeFile(
        inputFile,
        toCsv(fixture),
        "utf8"
      );

      // No previous records for this test.
      assert.equal(
        (await snapshot()).length,
        0
      );

      // --------------------------------
      // FIRST IMPORT
      // --------------------------------

      const first = await submitJob(inputFile);

      assert.equal(first.report.rowCount, 12);
      assert.equal(first.report.loaded, 5);
      assert.equal(first.report.corrected, 3);
      assert.equal(first.report.skipped, 4);
      assert.equal(first.report.inserted, 8);
      assert.equal(first.report.reused, 0);

      assert.deepEqual(
        first.report.rows.map((row) => row.status),
        expectedStatuses
      );

      const before = await snapshot();

      assert.equal(before.length, 8);

      const totalQuantity = before.reduce(
        (sum, movement) => sum + movement.quantity,
        0
      );

      assert.equal(totalQuantity, 205);

      // Verify each accepted movement.
      for (const row of first.report.rows) {
        if (row.status === "skipped") {
          continue;
        }

        const expected = row.normalized;

        if (!expected) {
          assert.fail(
            `Missing normalized data at row ${row.rowNumber}`
          );
        }

        const stored = before.find(
          (movement) =>
            movement.sourceMovementRef ===
            `SAMPLE-V1:${expected.movementRef}`
        );

        if (!stored) {
          assert.fail(
            `Missing stored movement: ${expected.movementRef}`
          );
        }

        assert.equal(stored.itemId, expected.itemId);
        assert.equal(stored.siteId, expected.siteId);
        assert.equal(stored.quantity, expected.quantity);
        assert.equal(stored.actorId, expected.actorId);

        assert.ok(stored.createdAt instanceof Date);
      }

      // --------------------------------
      // SECOND IMPORT
      // --------------------------------

      const second = await submitJob(inputFile);

      assert.equal(second.report.rowCount, 12);
      assert.equal(second.report.loaded, 5);
      assert.equal(second.report.corrected, 3);
      assert.equal(second.report.skipped, 4);
      assert.equal(second.report.inserted, 0);
      assert.equal(second.report.reused, 8);

      assert.deepEqual(
        first.report.rows,
        second.report.rows
      );

      const afterImport = await snapshot();

      assert.deepEqual(before, afterImport);

      // --------------------------------
      // JSON AND CSV REPORT VERIFICATION
      // --------------------------------

      const files = await generateImportReports(
        second.report,
        second.jobId,
        temporaryDirectory
      );

      const jsonContent = await readFile(
        files.jsonPath,
        "utf8"
      );

      const jsonReport: ClientDataLoadResult =
        JSON.parse(jsonContent);

      assert.equal(jsonReport.rowCount, 12);
      assert.equal(jsonReport.loaded, 5);
      assert.equal(jsonReport.corrected, 3);
      assert.equal(jsonReport.skipped, 4);

      assert.deepEqual(
        jsonReport.rows,
        second.report.rows
      );

      const csvContent = await readFile(
        files.csvPath,
        "utf8"
      );

      const csvReport: CsvReportRow[] = parse(
        csvContent,
        {
          columns: true,
          skip_empty_lines: true,
          bom: true,
        }
      );

      assert.equal(csvReport.length, 12);

      assert.deepEqual(
        csvReport.map((row) => row.status),
        expectedStatuses
      );

      assert.deepEqual(
        csvReport.map((row) =>
          Number(row.rowNumber)
        ),
        Array.from({ length: 12 }, (_, i) => i + 1)
      );

      assert.deepEqual(
        csvReport.map((row) =>
          JSON.parse(row.originalValues)
        ),
        fixture
      );

      // --------------------------------
      // CONFLICTING REFERENCE TEST
      // --------------------------------

      const originalRow = fixture[0];

      assert.ok(originalRow);

      const conflict = [...originalRow];

      conflict[3] = "999";

      const conflictFile = path.join(
        temporaryDirectory,
        "conflict.csv"
      );

      await writeFile(
        conflictFile,
        toCsv([conflict]),
        "utf8"
      );

      const conflicting =
        await submitJob(conflictFile);

      assert.equal(
        conflicting.report.skipped,
        1
      );

      assert.equal(
        conflicting.report.inserted,
        0
      );

      assert.match(
        conflicting.report.rows[0]
          ?.reasons.join(" ") ?? "",
        /different data/i
      );

      assert.deepEqual(
        await snapshot(),
        before
      );

      console.log(
        "PASS: All 12 source rows accounted for"
      );

      console.log(
        "PASS: 8 unique movements persisted"
      );

      console.log(
        "PASS: Repeated import preserved database values"
      );

      console.log(
        "PASS: Conflicting reference rejected"
      );

      console.log(
        "PASS: JSON and CSV reports verified"
      );
    } finally {
      try {
        await Promise.all([
          events.close(),
          queue.close(),
        ]);
      } finally {
        await rm(temporaryDirectory, {
          recursive: true,
          force: true,
        });
      }
    }
  }
);
