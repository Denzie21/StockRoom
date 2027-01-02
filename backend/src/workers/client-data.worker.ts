
import { Worker } from "bullmq";
import { env } from "../config/env";
import { prisma } from "../config/prisma";

import {
  CLIENT_DATA_QUEUE,
  redisConnection,
} from "../queues/client-data.queue";

import type {
  ClientDataJob,
  ClientDataJobResult,
} from "../queues/client-data.queue";

import {
  readClientData,
} from "../services/client-data-reader.service";

import {
  validateClientData,
} from "../services/client-data-validator.service";

import {
  persistClientData,
} from "../services/client-data-persistence.service";

// Protect the development ledger during import testing.
if (env.postgres.database !== "stockroom_import_test") {
  throw new Error(
    "Import worker must use stockroom_import_test"
  );
}

const worker = new Worker<
  ClientDataJob,
  ClientDataJobResult,
  string
>(
  CLIENT_DATA_QUEUE,
  async (job) => {
    console.log(
      `[Client Data] Processing job: ${job.id}`
    );

    const source = await readClientData(
      job.data.filePath
    );

    const validationReport =
      validateClientData(source);

    const report = await persistClientData(
      validationReport
    );

    console.log(
      `[Client Data] Total rows: ${report.rowCount}`
    );

    console.log(
      `[Client Data] Loaded: ${report.loaded}`
    );

    console.log(
      `[Client Data] Corrected: ${report.corrected}`
    );

    console.log(
      `[Client Data] Skipped: ${report.skipped}`
    );

    console.log(
      `[Client Data] Newly inserted: ${report.inserted}`
    );

    console.log(
      `[Client Data] Existing records reused: ${report.reused}`
    );

    console.table(
      report.rows.map((row) => ({
        row: row.rowNumber,
        reference: row.movementRef,
        status: row.status,
        reason: row.reasons.join("; "),
      }))
    );

    return report;
  },
  {
    connection: redisConnection,
    concurrency: 1,
  }
);

worker.on("ready", () => {
  console.log("[Client Data] Worker ready");
});

worker.on("completed", (job) => {
  console.log(
    `[Client Data] Job ${job.id} completed successfully`
  );
});

worker.on("failed", (job, error) => {
  console.error(
    `[Client Data] Job ${job?.id} failed:`,
    error.message
  );
});

worker.on("error", (error) => {
  console.error(
    "[Client Data] Worker error:",
    error.message
  );
});

async function shutdown() {
  console.log("[Client Data] Closing worker...");

  try {
    await worker.close();
  } finally {
    await prisma.$disconnect();
  }
}

process.once("SIGINT", () => {
  void shutdown().catch(console.error);
});

process.once("SIGTERM", () => {
  void shutdown().catch(console.error);
});
