import dotenv from "dotenv";
import path from "node:path";
import { defineConfig } from "prisma/config";

dotenv.config({
  path: path.resolve(process.cwd(), "../.env"),
});

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

const databaseUrl =
  process.env.STOCKROOM_V2_STAGING === "true"
    ? requireEnv("DATABASE_URL")
    : `postgresql://${encodeURIComponent(requireEnv("POSTGRES_USER"))}:${encodeURIComponent(requireEnv("POSTGRES_PASSWORD"))}@${process.env.POSTGRES_HOST || "127.0.0.1"}:${process.env.POSTGRES_PORT || "5432"}/${encodeURIComponent(requireEnv("POSTGRES_DB"))}?schema=public`;

export default defineConfig({
  schema: "prisma/schema.prisma",

  migrations: {
    path: "prisma/migrations",
  },

  datasource: {
    url: databaseUrl,
  },
});
