export const PRODUCTION_IMPORT_QUEUE =
  "stockroom-client-import-production-v1";

export function readProductionImportConfig(
  variables: NodeJS.ProcessEnv
) {
  if (variables.NODE_ENV !== "production") {
    throw new Error(
      "Production import requires production environment"
    );
  }

  if (variables.CLIENT_IMPORT_ENABLED !== "true") {
    throw new Error(
      "Production inventory import is disabled"
    );
  }

  const databaseUrl = variables.DATABASE_URL?.trim();
  const redisUrl = variables.REDIS_URL?.trim();
  const expectedDatabase =
    variables.CLIENT_IMPORT_EXPECTED_DATABASE?.trim();

  if (!databaseUrl || !redisUrl || !expectedDatabase) {
    throw new Error(
      "Explicit production import configuration required"
    );
  }

  let database: URL;
  let redis: URL;

  try {
    database = new URL(databaseUrl);
    redis = new URL(redisUrl);
  } catch {
    throw new Error(
      "Invalid production import connection configuration"
    );
  }

  if (!["postgres:", "postgresql:"].includes(database.protocol)) {
    throw new Error("Invalid PostgreSQL protocol");
  }

  if (redis.protocol !== "rediss:") {
    throw new Error(
      "Production import requires TLS-enabled Redis"
    );
  }

  if (
    !redis.hostname ||
    !redis.password ||
    !database.hostname ||
    !database.username ||
    !database.password
  ) {
    throw new Error(
      "Authenticated production connections required"
    );
  }

  const localHosts = new Set([
    "localhost",
    "127.0.0.1",
    "0.0.0.0",
    "::1",
    "[::1]"
  ]);

  if (
    localHosts.has(database.hostname.toLowerCase()) ||
    localHosts.has(redis.hostname.toLowerCase())
  ) {
    throw new Error(
      "Production import cannot use local infrastructure"
    );
  }

  const sslMode = database.searchParams.get("sslmode");

  if (
    sslMode !== "verify-full"
  ) {
    throw new Error(
      "Production PostgreSQL requires verified TLS"
    );
  }

  if (
    !/^[A-Za-z0-9_-]{1,63}$/.test(expectedDatabase) ||
    /test|synthetic/i.test(expectedDatabase)
  ) {
    throw new Error(
      "Unsafe production database identity"
    );
  }

  if (
    decodeURIComponent(database.pathname.slice(1)) !==
      expectedDatabase
  ) {
    throw new Error(
      "Production database identity mismatch"
    );
  }

  const redisDatabase = redis.pathname.slice(1);

  if (redisDatabase !== "" && redisDatabase !== "0") {
    throw new Error(
      "Production queue requires Redis database zero"
    );
  }

  if (redis.search || redis.hash) {
    throw new Error(
      "Unsupported Redis connection options"
    );
  }

  return {
    queueName: PRODUCTION_IMPORT_QUEUE,
    expectedDatabase,
    redis: {
      host: redis.hostname,
      port: redis.port ? Number(redis.port) : 6379,
      username: redis.username
        ? decodeURIComponent(redis.username)
        : "default",
      password: decodeURIComponent(redis.password),
      db: 0,
      connectTimeout: 5000,
      tls: {
        servername: redis.hostname,
        rejectUnauthorized: true
      }
    }
  };
}