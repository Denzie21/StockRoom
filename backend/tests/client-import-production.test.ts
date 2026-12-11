import assert from "node:assert/strict";
import { test } from "node:test";

import {
  readProductionImportConfig,
  PRODUCTION_IMPORT_QUEUE
} from "../src/config/client-import-production";

function fixture(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "production",
    CLIENT_IMPORT_ENABLED: "true",
    CLIENT_IMPORT_EXPECTED_DATABASE: "stockroom_live",
    DATABASE_URL:
      "postgresql://synthetic:synthetic@db.example.invalid:5432/stockroom_live?sslmode=verify-full",
    REDIS_URL:
      "rediss://default:synthetic@redis.example.invalid:6380/0"
  };
}

test("production import is disabled unless explicitly enabled", () => {
  const input = fixture();

  delete input.CLIENT_IMPORT_ENABLED;

  assert.throws(
    () => readProductionImportConfig(input),
    /disabled/
  );

  input.CLIENT_IMPORT_ENABLED = "false";

  assert.throws(
    () => readProductionImportConfig(input),
    /disabled/
  );
});

test("production import rejects non-production environments", () => {
  for (const environment of ["test", "development"]) {
    assert.throws(
      () => readProductionImportConfig({
        ...fixture(),
        NODE_ENV: environment
      }),
      /production environment/
    );
  }
});

test("production import rejects insecure or unauthenticated connections", () => {
  const input = fixture();

  assert.throws(
    () => readProductionImportConfig({
      ...input,
      REDIS_URL:
        "redis://default:synthetic@redis.example.invalid:6379"
    }),
    /TLS-enabled Redis/
  );

  assert.throws(
    () => readProductionImportConfig({
      ...input,
      REDIS_URL:
        "rediss://redis.example.invalid:6380"
    }),
    /Authenticated production/
  );

  assert.throws(
    () => readProductionImportConfig({
      ...input,
      DATABASE_URL:
        input.DATABASE_URL!.replace(
          "verify-full",
          "disable"
        )
    }),
    /verified TLS/
  );
});

test("production import rejects unsafe database identities and local hosts", () => {
  const input = fixture();

  assert.throws(
    () => readProductionImportConfig({
      ...input,
      CLIENT_IMPORT_EXPECTED_DATABASE:
        "stockroom_auth_ledger_test"
    }),
    /Unsafe production database/
  );

  assert.throws(
    () => readProductionImportConfig({
      ...input,
      CLIENT_IMPORT_EXPECTED_DATABASE:
        "different_database"
    }),
    /identity mismatch/
  );

  assert.throws(
    () => readProductionImportConfig({
      ...input,
      REDIS_URL:
        "rediss://default:synthetic@127.0.0.1:6380"
    }),
    /local infrastructure/
  );
});

test("production import uses a separate queue and verified Redis TLS", () => {
  const config = readProductionImportConfig(fixture());

  assert.equal(
    config.queueName,
    PRODUCTION_IMPORT_QUEUE
  );

  assert.equal(
    config.queueName.startsWith("stockroom-import-test-"),
    false
  );

  assert.equal(
    config.expectedDatabase,
    "stockroom_live"
  );

  assert.equal(config.redis.port, 6380);
  assert.equal(config.redis.db, 0);

  assert.equal(
    config.redis.tls.rejectUnauthorized,
    true
  );

  assert.equal(
    config.redis.tls.servername,
    "redis.example.invalid"
  );

  console.log(
    "Production guard verified: explicit activation, " +
    "verified TLS, database identity and queue isolation"
  );
});