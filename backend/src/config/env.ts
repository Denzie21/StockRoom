
import dotenv from "dotenv";
import path from "node:path";

dotenv.config({
  path: path.resolve(__dirname, "../../../.env"),
});

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();

  if (!value) {
    throw new Error(
      `Missing required environment variable: ${name}`
    );
  }

  return value;
}

function parsePort(
  name: string,
  fallback: number
): number {
  const value = Number(
    process.env[name] || fallback
  );

  if (
    !Number.isInteger(value) ||
    value < 1 ||
    value > 65535
  ) {
    throw new Error(
      `Invalid port configuration: ${name}`
    );
  }

  return value;
}

const nodeEnv =
  process.env.NODE_ENV || "development";

const databaseUrl =
  process.env.DATABASE_URL?.trim();

const redisUrl =
  process.env.REDIS_URL?.trim();

// Prevent accidental localhost connections on Render.
if (nodeEnv === "production") {
  requireEnv("DATABASE_URL");
  requireEnv("REDIS_URL");
}

export const env = {
  NODE_ENV: nodeEnv,

  PORT: parsePort("PORT", 5000),

  postgres: databaseUrl
    ? {
      connectionString: databaseUrl,
    }
    : {
      host:
        process.env.POSTGRES_HOST ||
        "127.0.0.1",

      port: parsePort(
        "POSTGRES_PORT",
        5432
      ),

      database: requireEnv("POSTGRES_DB"),
      user: requireEnv("POSTGRES_USER"),
      password: requireEnv("POSTGRES_PASSWORD"),
    },

  redis: {
    url: redisUrl,

    host:
      process.env.REDIS_HOST ||
      "127.0.0.1",

    port: parsePort("REDIS_PORT", 6379),
  },
};
