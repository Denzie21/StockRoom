import { randomUUID } from "node:crypto";
import { Queue, QueueEvents, Worker, UnrecoverableError } from "bullmq";
import { env } from "../config/env";
import { prisma } from "../config/prisma";
import { getClientImportStatus, processClientImportBatch, ClientImportManifestError } from "../services/client-import-manifest.service";
import { ClientImportError, type ClientImportResult } from "../services/client-import-persistence.service";

type Principal = { companyId: string; actorId: string };
type ImportJob = Principal & { manifestId: string; batchIndex: number };
export type ClientImportJobResult = Pick<ClientImportResult, "batchId" | "replayed" | "insertedProducts" | "insertedMovements">;
type QueueOptions = { queueName: string };
type WorkerOptions = QueueOptions & { afterCommit?: (result: ClientImportJobResult) => Promise<void> };
const JOB_NAME = "process-batch" as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEST_QUEUE = /^stockroom-import-test-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Test-only adapter. Do not expose as a public endpoint or point at a live tenant.
async function guard(options: QueueOptions): Promise<void> {
  if (!options || typeof options.queueName !== "string" || !TEST_QUEUE.test(options.queueName)) {
    throw new Error("Expected isolated synthetic import test queue name");
  }
  if (env.NODE_ENV !== "test" || env.postgres.database !== "stockroom_auth_ledger_test" ||
      env.postgres.host !== "127.0.0.1" || env.redis.host !== "127.0.0.1" || env.redis.port !== 6379 ||
      process.env.DATABASE_URL?.trim() || process.env.DIRECT_DATABASE_URL?.trim() || env.redis.url || process.env.REDIS_URL?.trim()) {
    throw new Error("Import queue requires dedicated local test database and Redis");
  }
  const actual = await prisma.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`;
  if (actual[0]?.database !== "stockroom_auth_ledger_test") throw new Error("Unexpected connected database");
}
const connection = { host: "127.0.0.1", port: 6379, db: 0, connectTimeout: 5000 };
function principal(value: unknown): Principal {
  if (!value || typeof value !== "object") throw new ClientImportManifestError("FORBIDDEN", "Authorized administrator required");
  const p = value as Partial<Principal>;
  if (typeof p.companyId !== "string" || typeof p.actorId !== "string" || !UUID.test(p.companyId) || !UUID.test(p.actorId)) {
    throw new ClientImportManifestError("FORBIDDEN", "Authorized administrator required");
  }
  return { companyId: p.companyId, actorId: p.actorId };
}
function jobData(value: unknown): ImportJob {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ClientImportManifestError("INVALID_INPUT", "Invalid job data");
  const v = value as Partial<ImportJob>;
  const p = principal(v);
  if (Object.keys(v).sort().join(",") !== "actorId,batchIndex,companyId,manifestId" ||
      typeof v.manifestId !== "string" || !UUID.test(v.manifestId) ||
      typeof v.batchIndex !== "number" || !Number.isSafeInteger(v.batchIndex) || v.batchIndex < 0) {
    throw new ClientImportManifestError("INVALID_INPUT", "Invalid job identifiers");
  }
  return { ...p, manifestId: v.manifestId, batchIndex: v.batchIndex };
}
function minimal(result: ClientImportResult): ClientImportJobResult {
  return { batchId: result.batchId, replayed: result.replayed, insertedProducts: result.insertedProducts, insertedMovements: result.insertedMovements };
}
function logConnectionError(): void { console.error("Import queue connection error"); }

// A trusted caller supplies the authenticated principal; Redis itself is not an auth boundary.
export async function createClientImportQueue(options: QueueOptions) {
  await guard(options);
  const queue = new Queue<ImportJob, ClientImportJobResult, typeof JOB_NAME>(options.queueName, {
    connection: { ...connection, maxRetriesPerRequest: 1 },
  });
  queue.on("error", logConnectionError);
  const events = new QueueEvents(options.queueName, { connection: { ...connection, maxRetriesPerRequest: null } });
  events.on("error", logConnectionError);
  async function close(): Promise<void> {
    try { await events.close(); } finally { await queue.close(); }
  }
  try { await Promise.all([queue.waitUntilReady(), events.waitUntilReady()]); }
  catch (error) { await close(); throw error; }
  return {
    async enqueue(p: Principal, manifestId: string, index: number): Promise<string> {
      const data = jobData({ ...principal(p), manifestId, batchIndex: index });
      const current = await getClientImportStatus(p, manifestId);
      if (index >= current.totalBatches) throw new ClientImportManifestError("INVALID_INPUT", "Invalid batch index");
      if (index > current.completedBatches) throw new ClientImportManifestError("CONFLICT", "Earlier batch must commit first");
      // Independent delivery IDs: deduplication is enforced in the immutable SQL audit.
      const id = randomUUID();
      await queue.add(JOB_NAME, data, {
        jobId: id, attempts: 3, backoff: { type: "exponential", delay: 500 },
        // Retain results long enough for wait() and test evidence, with bounded retention.
        removeOnComplete: { age: 86400, count: 1000 }, removeOnFail: { age: 86400, count: 1000 },
      });
      return id;
    },
    async wait(jobId: string, timeoutMs: number): Promise<ClientImportJobResult> {
      if (typeof jobId !== "string" || !UUID.test(jobId) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 240000) {
        throw new ClientImportManifestError("INVALID_INPUT", "Invalid job wait request");
      }
      const job = await queue.getJob(jobId);
      if (!job) throw new ClientImportManifestError("NOT_FOUND", "Import job not found");
      return job.waitUntilFinished(events, timeoutMs);
    },
    close,
  };
}

export async function startClientImportWorker(options: WorkerOptions) {
  await guard(options);
  if (options.afterCommit !== undefined && typeof options.afterCommit !== "function") throw new Error("Invalid test hook");
  const afterCommit = options.afterCommit;
  const worker = new Worker<ImportJob, ClientImportJobResult, typeof JOB_NAME>(options.queueName, async job => {
    let result: ClientImportJobResult;
    try {
      if (job.name !== JOB_NAME) throw new ClientImportManifestError("INVALID_INPUT", "Unexpected import job type");
      const data = jobData(job.data);
      // Reauthorizes operator, site scope and ordering on every delivery.
      result = minimal(await processClientImportBatch(principal(data), data.manifestId, data.batchIndex));
    } catch (error) {
      if (error instanceof ClientImportManifestError || error instanceof ClientImportError) {
        throw new UnrecoverableError(`${error.code}: import request refused`);
      }
      // Do not expose confidential request contents, DB details or credentials in Redis.
      throw new Error("Retryable import processing failure");
    }
    // Deliberate test-only post-commit failure seam. Never taken from Redis payloads.
    if (afterCommit) await afterCommit({ ...result });
    return result;
  }, { connection: { ...connection, maxRetriesPerRequest: null }, concurrency: 1, maxStalledCount: 1 });
  worker.on("error", logConnectionError);
  worker.on("stalled", () => console.error("Import queue job stalled"));
  try { await worker.waitUntilReady(); }
  catch (error) { await worker.close(); throw error; }
  return { close: async (): Promise<void> => { await worker.close(); } };
}
