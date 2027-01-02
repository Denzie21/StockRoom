
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { env } from "./env";

const user = encodeURIComponent(env.postgres.user);
const password = encodeURIComponent(env.postgres.password);
const database = encodeURIComponent(env.postgres.database);

const connectionString =
  `postgresql://${user}:${password}` +
  `@${env.postgres.host}:${env.postgres.port}/${database}`;

const adapter = new PrismaPg({
  connectionString,
});

export const prisma = new PrismaClient({
  adapter,
});
