
import dotenv from "dotenv";
import path from "node:path";

dotenv.config({
  path: path.resolve(__dirname, "../../../.env"),
});

function requireEnv(name: string): string {
  const value = process.env[name];

  if (!value) {
    throw new Error(
      `Missing required environment variable: ${name}`
    );
  }

  return value;
}

function parsePort(name: string, fallback: number): number {
  const value = Number(process.env[name] || fallback);

  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`Invalid port configuration: ${name}`);
  }

  return value;
}

export const env = {
  NODE_ENV: process.env.NODE_ENV || "development",
  PORT: parsePort("PORT", 5000),

  postgres: {
    host: process.env.POSTGRES_HOST || "127.0.0.1",
    port: parsePort("POSTGRES_PORT", 5432),
    database: requireEnv("POSTGRES_DB"),
    user: requireEnv("POSTGRES_USER"),
    password: requireEnv("POSTGRES_PASSWORD"),
  },

  redis: {
    host: process.env.REDIS_HOST || "127.0.0.1",
    port: parsePort("REDIS_PORT", 6379),
  },
};
