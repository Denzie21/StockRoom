import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import {
  validateProductionImportJob,
  createProductionImportQueue,
  startProductionImportWorker
} from "../src/queues/client-import-production.queue";

assert.equal(process.env.NODE_ENV, "test");

function fixture() {
  return {
    companyId: randomUUID(),
    actorId: randomUUID(),
    manifestId: randomUUID(),
    batchIndex: 0
  };
}

test("production import accepts validated job identifiers", () => {
  const input = fixture();

  assert.deepEqual(
    validateProductionImportJob(input),
    input
  );
});

test("production import rejects malformed principal and manifest identifiers", () => {
  for (
    const field of [
      "companyId",
      "actorId",
      "manifestId"
    ] as const
  ) {
    assert.throws(
      () => validateProductionImportJob({
        ...fixture(),
        [field]: "invalid"
      }),
      {code: "INVALID_INPUT"}
    );
  }
});

test("production import rejects unsafe batch indexes", () => {
  for (
    const batchIndex of [
      -1,
      1.5,
      Infinity,
      NaN,
      "0",
      Number.MAX_SAFE_INTEGER + 1
    ]
  ) {
    assert.throws(
      () => validateProductionImportJob({
        ...fixture(),
        batchIndex
      }),
      {code: "INVALID_INPUT"}
    );
  }
});

test("production import rejects extra job fields and test hooks", () => {
  for (
    const extra of [
      {afterCommit: true},
      {password: "synthetic"},
      {staging: {}},
      {role: "ADMINISTRATOR"},
      {databaseUrl: "synthetic"}
    ]
  ) {
    assert.throws(
      () => validateProductionImportJob({
        ...fixture(),
        ...extra
      }),
      {code: "INVALID_INPUT"}
    );
  }
});

test("production queue cannot start in the test environment", async () => {
  await assert.rejects(
    createProductionImportQueue(),
    /production environment/
  );
});

test("production worker cannot start in the test environment", async () => {
  await assert.rejects(
    startProductionImportWorker(),
    /production environment/
  );

  console.log(
    "Production worker safety verified: " +
    "strict payload validation and test environment refusal"
  );
});