
import type { Request, Response } from "express";
import { checkPostgresConnection } from "../config/postgres";
import { checkRedisConnection } from "../config/redis";

export function getHealth(
  _req: Request,
  res: Response
): void {
  res.status(200).json({
    status: "ok",
    service: "stockroom-api",
    version: "0.1.0",
    environment: process.env.NODE_ENV || "development",
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
}

export async function getReadiness(
  _req: Request,
  res: Response
): Promise<void> {
  const [postgres, redis] = await Promise.all([
    checkPostgresConnection(),
    checkRedisConnection(),
  ]);

  const ready = postgres && redis;

  res.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "unavailable",
    service: "stockroom-api",
    dependencies: {
      postgres: postgres ? "connected" : "disconnected",
      redis: redis ? "connected" : "disconnected",
    },
    timestamp: new Date().toISOString(),
  });
}

