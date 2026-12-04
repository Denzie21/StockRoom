
import { PrismaPg } from "@prisma/adapter-pg";

import {
  PrismaClient,
} from "../generated/prisma/client";

import { env } from "./env";

const adapter = new PrismaPg({
  ...env.postgres,

  enableChannelBinding: true,

  max: 5,

  connectionTimeoutMillis: 30000,

  idleTimeoutMillis: 30000,
});

export const prisma = new PrismaClient({
  adapter,
});
