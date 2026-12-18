
import type {
  Request,
  Response,
  NextFunction,
} from "express";

import {
  createHash,
  randomUUID,
} from "node:crypto";

import { redisClient } from "../config/redis";
import { env } from "../config/env";

const WINDOW_SECONDS = 60;

const EMAIL_LIMIT = 5;
const IP_LIMIT = 20;
const GLOBAL_LIMIT = 60;

// Separate Render service login counters.
const serviceId = process.env.RENDER_SERVICE_ID?.trim();
const namespace =
  env.NODE_ENV === "test"
    ? `stockroom:auth:test:${randomUUID()}`
    : `stockroom:auth:${env.NODE_ENV}${serviceId ? ":" + serviceId : ""}`;

const RATE_LIMIT_SCRIPT = `
  local window = tonumber(ARGV[1])

  for i = 1, #KEYS do
    local key = KEYS[i]
    local limit = tonumber(ARGV[i + 1])

    local count = tonumber(
      redis.call("GET", key) or "0"
    )

    if count >= limit then
      local ttl = redis.call("TTL", key)

      if ttl < 0 then
        redis.call("EXPIRE", key, window)
        ttl = window
      end

      return math.max(1, ttl)
    end

    redis.call("INCR", key)

    if redis.call("TTL", key) < 0 then
      redis.call("EXPIRE", key, window)
    end
  end

  return 0
`;

function hashIdentifier(
  value: string
): string {
  return createHash("sha256")
    .update(value)
    .digest("hex");
}

export async function loginRateLimit(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");

  const rawEmail = req.body?.email;

  const email =
    typeof rawEmail === "string" &&
      rawEmail.length <= 254
      ? rawEmail.trim().toLowerCase()
      : "";

  const ip =
    req.ip ??
    req.socket.remoteAddress ??
    "unknown";

  const keys = [
    `${namespace}:global`,
    `${namespace}:ip:${hashIdentifier(ip)}`,
    `${namespace}:email:${hashIdentifier(email)}`,
  ];

  try {
    if (!redisClient.isReady) {
      throw new Error("Redis unavailable");
    }

    const result = await redisClient.eval(
      RATE_LIMIT_SCRIPT,
      {
        keys,
        arguments: [
          String(WINDOW_SECONDS),
          String(GLOBAL_LIMIT),
          String(IP_LIMIT),
          String(EMAIL_LIMIT),
        ],
      }
    );

    if (
      typeof result !== "number" ||
      !Number.isInteger(result) ||
      result < 0
    ) {
      throw new Error(
        "Invalid rate limit response"
      );
    }

    if (result > 0) {
      res.setHeader(
        "Retry-After",
        String(result)
      );

      res.status(429).json({
        error: "Too many login attempts",
        retryAfter: result,
      });

      return;
    }
  } catch {
    console.error(
      "Login rate limiting unavailable"
    );

    res.status(503).json({
      error: "Login temporarily unavailable",
    });

    return;
  }

  next();
}
