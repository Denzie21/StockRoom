import {
  readProductionImportConfig
} from "../config/client-import-production";

async function main(): Promise<void> {
  // Validate before initializing infrastructure.
  readProductionImportConfig(process.env);

  const { prisma } = await import("../config/prisma.js");

  const {
    startProductionImportWorker
  } = await import(
    "../queues/client-import-production.queue.js"
  );

  let worker:
    Awaited<ReturnType<typeof startProductionImportWorker>>
    | undefined;

  let stopping = false;

  async function shutdown(): Promise<void> {
    if (stopping) return;

    stopping = true;

    try {
      if (worker) await worker.close();

      await prisma.$disconnect();

      console.log("Production import worker stopped");
    } catch {
      console.error("Production import shutdown failed");

      process.exitCode = 1;
    }
  }

  try {
    worker = await startProductionImportWorker();

    process.once("SIGINT", () => {
      void shutdown();
    });

    process.once("SIGTERM", () => {
      void shutdown();
    });

    console.log("Production import worker ready");
  } catch {
    await shutdown();

    throw new Error(
      "Production import worker startup failed"
    );
  }
}

void main().catch(() => {
  console.error(
    "Production import worker unavailable or disabled"
  );

  process.exitCode = 1;
});