
import { Queue } from "bullmq";
import { env } from "../config/env";

import type {
  ClientDataLoadResult,
} from "../types/client-data.types";

export const CLIENT_DATA_QUEUE =
  "stockroom-client-data-load";

export const redisConnection = {
  host: env.redis.host,
  port: env.redis.port,
};

export interface ClientDataJob {
  filePath: string;
}

export type ClientDataJobResult =
  ClientDataLoadResult;

export function createClientDataQueue() {
  return new Queue<
    ClientDataJob,
    ClientDataJobResult,
    string
  >(CLIENT_DATA_QUEUE, {
    connection: redisConnection,
  });
}
