
import path from "node:path";
import { access } from "node:fs/promises";
import { QueueEvents } from "bullmq";
import {
  generateImportReports,
} from "../services/client-data-report.service";

import {
  CLIENT_DATA_QUEUE,
  createClientDataQueue,
  redisConnection,
} from "../queues/client-data.queue";

async function main() {
  const input = process.argv[2];

  if (!input) {
    throw new Error(
      "Please provide the client data file path"
    );
  }

  const filePath = path.resolve(input);

  await access(filePath);

  const queue = createClientDataQueue();

  const events = new QueueEvents(
    CLIENT_DATA_QUEUE,
    {
      connection: redisConnection,
    }
  );

  events.on("error", (error) => {
    console.error("[Queue Events]", error.message);
  });

  try {
    await events.waitUntilReady();

    const job = await queue.add(
      "preview-client-data",
      { filePath },
      {
        attempts: 1,
        removeOnComplete: 100,
        removeOnFail: 100,
      }
    );

    console.log(`Job submitted: ${job.id}`);

    const result = await job.waitUntilFinished(
      events,
      60000
    );

    const reports = await generateImportReports(
      result,
      String(job.id)
    );

    console.log("\nImport reports generated:");

    console.log(`JSON: ${reports.jsonPath}`);

    console.log(`CSV: ${reports.csvPath}`);

    console.log(
      "Job result:",
      JSON.stringify(result, null, 2)
    );
  } finally {
    await Promise.all([
      events.close(),
      queue.close(),
    ]);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
