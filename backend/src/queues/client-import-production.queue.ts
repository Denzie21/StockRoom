import { randomUUID } from "node:crypto";

import {
  Queue,
  Worker,
  UnrecoverableError
} from "bullmq";

import { env } from "../config/env";
import { prisma } from "../config/prisma";

import {
  readProductionImportConfig
} from "../config/client-import-production";

import {
  getClientImportStatus,
  processClientImportBatch,
  ClientImportManifestError
} from "../services/client-import-manifest.service";

import {
  ClientImportError
} from "../services/client-import-persistence.service";

import type {
  ClientImportJobResult
} from "./client-import.queue";

type Principal = {
  companyId: string;
  actorId: string;
};

export type ProductionImportJob = Principal & {
  manifestId: string;
  batchIndex: number;
};

const JOB_NAME = "process-batch" as const;

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateProductionImportJob(
  value: unknown
): ProductionImportJob {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw new ClientImportManifestError(
      "INVALID_INPUT",
      "Invalid import job"
    );
  }

  const input = value as Record<string, unknown>;

  if (
    Object.keys(input).sort().join(",") !==
      "actorId,batchIndex,companyId,manifestId"
  ) {
    throw new ClientImportManifestError(
      "INVALID_INPUT",
      "Unexpected import job fields"
    );
  }

  const {companyId, actorId, manifestId, batchIndex} = input;

  if (
    typeof companyId !== "string" ||
    typeof actorId !== "string" ||
    typeof manifestId !== "string" ||
    !UUID.test(companyId) ||
    !UUID.test(actorId) ||
    !UUID.test(manifestId) ||
    typeof batchIndex !== "number" ||
    !Number.isSafeInteger(batchIndex) ||
    batchIndex < 0
  ) {
    throw new ClientImportManifestError(
      "INVALID_INPUT",
      "Invalid import job identifiers"
    );
  }

  return {
    companyId,
    actorId,
    manifestId,
    batchIndex
  };
}

async function guard() {
  const config = readProductionImportConfig(
    process.env
  );

  if (
    env.NODE_ENV !== "production" ||
    env.postgres.connectionString !==
      process.env.DATABASE_URL?.trim() ||
    env.redis.url !== process.env.REDIS_URL?.trim()
  ) {
    throw new Error(
      "Runtime production configuration mismatch"
    );
  }

  const rows = await prisma.$queryRaw<
    Array<{
      database: string;
      ssl: boolean;
    }>
  >`
    SELECT
      current_database() AS database,
      COALESCE(
        (
          SELECT ssl
          FROM pg_stat_ssl
          WHERE pid = pg_backend_pid()
        ),
        false
      ) AS ssl
  `;

  const actual = rows[0];

  if (
    !actual ||
    actual.database !== config.expectedDatabase ||
    actual.ssl !== true
  ) {
    throw new Error(
      "Production database identity or TLS verification failed"
    );
  }

  return config;
}

function logConnectionError(): void {
  console.error(
    "Production inventory queue connection error"
  );
}

// Internal service only. The principal must originate
// from authenticated server-side authorization.
export async function createProductionImportQueue() {
  const config = await guard();

  const queue = new Queue<
    ProductionImportJob,
    ClientImportJobResult,
    typeof JOB_NAME
  >(config.queueName, {
    connection: {
      ...config.redis,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false
    }
  });

  queue.on("error", logConnectionError);

  try {
    await queue.waitUntilReady();
  } catch (error) {
    await queue.close();
    throw error;
  }

  return {
    async enqueue(
      principal: Principal,
      manifestId: string,
      batchIndex: number
    ): Promise<string> {
      await guard();

      const data = validateProductionImportJob({
        companyId: principal.companyId,
        actorId: principal.actorId,
        manifestId,
        batchIndex
      });

      const current = await getClientImportStatus(
        principal,
        manifestId
      );

      if (batchIndex >= current.totalBatches) {
        throw new ClientImportManifestError(
          "INVALID_INPUT",
          "Invalid batch index"
        );
      }

      if (batchIndex > current.completedBatches) {
        throw new ClientImportManifestError(
          "CONFLICT",
          "Earlier batch must commit first"
        );
      }

      const id = randomUUID();

      await queue.add(JOB_NAME, data, {
        jobId: id,
        attempts: 3,
        backoff: {
          type: "exponential",
          delay: 1000
        },
        removeOnComplete: {
          age: 86400,
          count: 1000
        },
        removeOnFail: {
          age: 86400,
          count: 1000
        }
      });

      return id;
    },

    async close(): Promise<void> {
      await queue.close();
    }
  };
}

export async function startProductionImportWorker() {
  const config = await guard();

  const worker = new Worker<
    ProductionImportJob,
    ClientImportJobResult,
    typeof JOB_NAME
  >(
    config.queueName,
    async job => {
      try {
        await guard();

        if (job.name !== JOB_NAME) {
          throw new ClientImportManifestError(
            "INVALID_INPUT",
            "Unexpected import job type"
          );
        }

        const data = validateProductionImportJob(
          job.data
        );

        const result = await processClientImportBatch(
          {
            companyId: data.companyId,
            actorId: data.actorId
          },
          data.manifestId,
          data.batchIndex
        );

        return {
          batchId: result.batchId,
          replayed: result.replayed,
          insertedProducts: result.insertedProducts,
          insertedMovements: result.insertedMovements
        };
      } catch (error) {
        if (
          error instanceof ClientImportManifestError ||
          error instanceof ClientImportError
        ) {
          throw new UnrecoverableError(
            `${error.code}: import request refused`
          );
        }

        throw new Error(
          "Production import processing unavailable"
        );
      }
    },
    {
      connection: {
        ...config.redis,
        maxRetriesPerRequest: null
      },
      concurrency: 1,
      maxStalledCount: 1
    }
  );

  worker.on("error", logConnectionError);

  worker.on("stalled", () => {
    console.error(
      "Production inventory import job stalled"
    );
  });

  try {
    await worker.waitUntilReady();
  } catch (error) {
    await worker.close();
    throw error;
  }

  return {
    async close(): Promise<void> {
      await worker.close();
    }
  };
}