import http from "http";
import { prisma } from "./config/prisma";
import { env } from "./config/env";
import { startWorker, reconcile, releases } from "./services/release";
import app from "./app";
import {
  postgresPool,
  checkPostgresConnection,
} from "./config/postgres";
import {
  redisClient,
  connectRedis,
  checkRedisConnection,
} from "./config/redis";
import { initSocketServer } from "./realtime/socket";

async function startServer(): Promise<void> {
  try {
    console.log("Initializing StockRoom services...");

    const postgresConnected =
      await checkPostgresConnection();

    if (!postgresConnected) {
      throw new Error("PostgreSQL is unavailable");
    }

    console.log("PostgreSQL connected successfully");

    await connectRedis();

    const redisConnected =
      await checkRedisConnection();

    if (!redisConnected) {
      throw new Error("Redis is unavailable");
    }

    console.log("Redis connected successfully");

    if (env.staging) {
      const { rows } = await postgresPool.query("SELECT current_schema() AS schema");
      if (rows[0].schema !== "stockroom_v2") throw new Error("Incorrect staging schema");
    }
    const worker = startWorker();
    await worker.waitUntilReady();
    await reconcile();
    let syncing = false;
    const timer = setInterval(async () => {
      if (syncing) return;
      syncing = true;
      try { await reconcile(); }
      catch { console.error("Release reconciliation failed"); }
      finally { syncing = false; }
    }, 60000);
    const server = app.listen(
      env.PORT,
      env.staging ? "0.0.0.0" : "127.0.0.1",
      () => {
        console.log("==============================");
        console.log("StockRoom API is running");
        console.log(`Environment: ${env.NODE_ENV}`);
        console.log(`Server: http://localhost:${env.PORT}`);
        console.log(`Health: http://localhost:${env.PORT}/api/health`);
        console.log(`Readiness: http://localhost:${env.PORT}/api/health/ready`);
        console.log("==============================");
      }
    );

    let shuttingDown = false;

    function shutdown(): void {
      if (shuttingDown) return;

      shuttingDown = true;

      console.log("Shutting down StockRoom...");

      server.close(async () => {
        try {
          clearInterval(timer);
          await worker.close();
          await releases.close();
          await postgresPool.end();

          if (redisClient.isOpen) {
            await redisClient.close();
          }

          console.log("Database connections closed");
          process.exit(0);
        } catch (error) {
          console.error("Shutdown failed:", error);
          process.exit(1);
        }
      });
    }

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } catch (error) {
    console.error("StockRoom startup failed:", error);

    if (redisClient.isOpen) {
      redisClient.destroy();
    }
    await prisma.$disconnect();
    await postgresPool.end();
    process.exit(1);
  }
}

void startServer();

const PORT = Number(process.env.PORT ?? 5000);
const CORS_ORIGIN = process.env.CORS_ORIGIN ?? "http://localhost:5173";

const httpServer = http.createServer(app);
initSocketServer(httpServer, CORS_ORIGIN);

httpServer.listen(PORT, () => {
  console.log(`StockRoom API + Socket.io listening on http://localhost:${PORT}`);
});
