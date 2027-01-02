
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { env } from "./env";

const connectionString =
  "connectionString" in env.postgres
    ? env.postgres.connectionString
    : `postgresql://${encodeURIComponent(env.postgres.user)}:${encodeURIComponent(env.postgres.password)}@${env.postgres.host}:${env.postgres.port}/${encodeURIComponent(env.postgres.database)}`;

const adapter = new PrismaPg({
  connectionString,
});

export const prisma = new PrismaClient({
  adapter,
});
