
import { createClient } from "redis";
import { env } from "./env";

export const redisClient = createClient({
  url: env.redis.url,

  socket: {
    ...(env.redis.url
      ? {}
      : {
        host: env.redis.host,
        port: env.redis.port,
      }),

    connectTimeout: 10000,

    reconnectStrategy: (retries) => {
      if (retries >= 5) {
        return new Error(
          "Redis reconnection limit reached"
        );
      }

      return Math.min(
        retries * 200,
        2000
      );
    },
  },

  disableOfflineQueue: true,
});

redisClient.on("error", (error) => {
  console.error(
    "Redis error:",
    error.message
  );
});

export async function connectRedis():
  Promise<void> {
  if (!redisClient.isOpen) {
    await redisClient.connect();
  }
}

export async function checkRedisConnection():
  Promise<boolean> {
  try {
    if (!redisClient.isReady) {
      return false;
    }

    const response =
      await redisClient.ping();

    return response === "PONG";
  } catch (error) {
    console.error(
      "Redis connection failed:",
      error instanceof Error
        ? error.message
        : "Unknown connection error"
    );

    return false;
  }
}
