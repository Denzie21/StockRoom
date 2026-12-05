/// <reference types="node" />

import assert from "node:assert/strict";
import { test } from "node:test";


import {
  hashPassword,
  verifyPassword,
} from "../src/services/password.service";

const PASSWORD = "StockRoom-Test-Password-2026!";

test("hashes passwords without storing plaintext", async () => {
  const hash = await hashPassword(PASSWORD);

  assert.notEqual(hash, PASSWORD);

  assert.equal(hash.includes(PASSWORD), false);

  assert.ok(hash.startsWith("scrypt$v1$"));
});

test("accepts the correct password", async () => {
  const hash = await hashPassword(PASSWORD);

  assert.equal(
    await verifyPassword(PASSWORD, hash),
    true
  );
});

test("rejects incorrect passwords", async () => {
  const hash = await hashPassword(PASSWORD);

  assert.equal(
    await verifyPassword("Incorrect-Password", hash),
    false
  );
});

test("generates unique hashes for identical passwords", async () => {
  const firstHash = await hashPassword(PASSWORD);

  const secondHash = await hashPassword(PASSWORD);

  assert.notEqual(firstHash, secondHash);

  assert.equal(
    await verifyPassword(PASSWORD, firstHash),
    true
  );

  assert.equal(
    await verifyPassword(PASSWORD, secondHash),
    true
  );
});

test("rejects malformed stored hashes", async () => {
  assert.equal(
    await verifyPassword(PASSWORD, "invalid-hash"),
    false
  );
});

test("rejects passwords below minimum length", async () => {
  await assert.rejects(
    hashPassword("short"),
    /at least 15 characters/
  );
});

test("rejects excessively large passwords", async () => {
  await assert.rejects(
    hashPassword("a".repeat(1025)),
    /1024 bytes/
  );
});
