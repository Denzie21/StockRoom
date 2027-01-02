import { Queue, Worker } from "bullmq";
import { env } from "../config/env";
import { postgresPool as db } from "../config/postgres";

type Hold = { id: string; releaseAt: Date | null; releaseVersion: number; status: string };
type Ticket = { id: string; version: number };
const name = "stockroom-v2-release-" + (process.env.RENDER_SERVICE_ID || env.NODE_ENV);
const connection = env.redisUrl ? { url: env.redisUrl } : env.redis;
export const releases = new Queue<Ticket>(name, {
  connection: { ...connection, maxRetriesPerRequest: 1 },
  defaultJobOptions: {
    attempts: 5, backoff: { type: "exponential", delay: 1000 },
    removeOnComplete: true, removeOnFail: true,
  },
});
releases.on("error", () => console.error("Order release queue unavailable"));
const jobId = (id: string, version: number) => id + "-v" + version;

export async function schedule(order: Hold) {
  if (!order.releaseAt || !["RESERVED", "PENDING", "CANCEL_PENDING"].includes(order.status)) return;
  const { id, releaseVersion: version } = order;
  const due = order.releaseAt.getTime();
  // Publish before retiring the previous job. A running stale job is harmless.
  await releases.add(order.status === "CANCEL_PENDING" ? "cancel" : "timeout",
    { id, version }, { jobId: jobId(id, version), delay: Math.max(0, due - Date.now()) });
  if (version > 1) await releases.remove(jobId(id, version - 1));
  // A concurrent edit may have finished while publishing.
  const current = await db.query(
    'SELECT 1 FROM "Order" WHERE id=$1 AND "releaseVersion"=$2 AND "releaseAt" IS NOT NULL',
    [id, version]);
  if (!current.rowCount) await releases.remove(jobId(id, version));
}

export async function release({ id, version }: Ticket) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows: [order] } = await client.query(`
      SELECT sku, status, "releaseAt" <= clock_timestamp() AS due FROM "Order"
      WHERE id=$1 AND "releaseVersion"=$2 AND "releaseAt" IS NOT NULL
      AND status IN ('PENDING','RESERVED','CANCEL_PENDING') FOR UPDATE`, [id, version]);
    if (order) {
      if (!order.due) throw new Error("Release deadline has not arrived");
      if (order.sku) {
        const changed = await client.query(
          'UPDATE "Stock" SET reserved=reserved-1 WHERE sku=$1 AND reserved>0', [order.sku]);
        if (!changed.rowCount) throw new Error("Reservation balance mismatch");
      }
      await client.query('UPDATE "Order" SET status=$1, "releaseAt"=NULL WHERE id=$2',
        [order.status === "CANCEL_PENDING" ? "CANCELLED" : "EXPIRED", id]);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export function startWorker() {
  const worker = new Worker<Ticket>(name, job => release(job.data), { connection });
  worker.on("error", () => console.error("Release worker connection error"));
  worker.on("failed", job => console.error("Release failed", job?.id));
  return worker;
}

// Durable deadlines survive an interrupted enqueue, a service restart or Redis eviction.
export async function reconcile() {
  const result = await db.query(`
    SELECT id, status, "releaseAt", "releaseVersion" FROM "Order"
    WHERE "releaseAt" IS NOT NULL AND status IN ('PENDING','RESERVED','CANCEL_PENDING')
    ORDER BY "releaseAt"`);
  for (const row of result.rows) {
    if (!(await releases.getJob(jobId(row.id, row.releaseVersion)))) await schedule(row);
  }
}

export async function editHold(id: string, minutes: number | null) {
  const result = await db.query(`
    UPDATE "Order" SET "releaseVersion"="releaseVersion"+1,
      status=CASE WHEN $2::int IS NULL THEN 'CANCEL_PENDING' ELSE status END,
      "releaseAt"=clock_timestamp()+CASE WHEN $2::int IS NULL THEN interval '1 second'
        ELSE make_interval(mins => $2::int) END
    WHERE id=$1 AND status IN ('PENDING','RESERVED') AND "releaseAt" > clock_timestamp()
    RETURNING *`, [id, minutes]);
  return result.rows[0];
}
