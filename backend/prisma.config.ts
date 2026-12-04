
import dotenv from "dotenv";
import path from "node:path";
import { defineConfig } from "prisma/config";

dotenv.config({
  path: path.resolve(process.cwd(), "../.env"),
});

function requireEnv(name: string): string {
  const value = process.env[name];

  if (!value) {
    throw new Error(
      `Missing environment variable: ${name}`
    );
  }

  return value;
}

function localDatabaseUrl(): string {
  const user = encodeURIComponent(
    requireEnv("POSTGRES_USER")
  );

  const password = encodeURIComponent(
    requireEnv("POSTGRES_PASSWORD")
  );

  const database = encodeURIComponent(
    requireEnv("POSTGRES_DB")
  );

  const host =
    process.env.POSTGRES_HOST || "127.0.0.1";

  const port =
    process.env.POSTGRES_PORT || "5432";

  return (
    `postgresql://${user}:${password}` +
    `@${host}:${port}/${database}?schema=public`
  );
}

const cloudDatabaseUrl =
  process.env.DIRECT_DATABASE_URL?.trim() ||
  process.env.DATABASE_URL?.trim();

if (
  process.env.NODE_ENV === "production" &&
  !cloudDatabaseUrl
) {
  throw new Error(
    "Missing cloud database connection URL"
  );
}

const databaseUrl =
  cloudDatabaseUrl || localDatabaseUrl();

export default defineConfig({
  schema: "prisma/schema.prisma",

  migrations: {
    path: "prisma/migrations",
  },

  datasource: {
    url: databaseUrl,
  },
});
