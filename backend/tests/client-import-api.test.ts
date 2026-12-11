import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import type { AddressInfo } from "node:net";

import app from "../src/app";

import { env } from "../src/config/env";
import { prisma } from "../src/config/prisma";

assert.equal(env.NODE_ENV, "test");

assert.equal(
  env.postgres.database,
  "stockroom_auth_ledger_test"
);

assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());

test(
  "import HTTP endpoints reject unauthenticated access and execution",
  { timeout: 30000 },
  async () => {
    const server = app.listen(0, "127.0.0.1");

    try {
      await once(server, "listening");

      const address = server.address() as AddressInfo;

      const base =
        `http://127.0.0.1:${address.port}/api/v1/imports`;

      const id = randomUUID();

      const endpoints = [
        {
          url: `${base}/${id}`,
          method: "GET"
        },
        {
          url: `${base}/${id}/batches/0/enqueue`,
          method: "POST"
        }
      ];

      for (const endpoint of endpoints) {
        const response = await fetch(endpoint.url, {
          method: endpoint.method
        });

        assert.equal(response.status, 401);

        assert.equal(
          response.headers.get("cache-control"),
          "no-store"
        );

        assert.deepEqual(
          await response.json(),
          {error: "Authentication required"}
        );
      }

      const malformed = await fetch(`${base}/${id}`, {
        headers: {
          Authorization: "Bearer invalid-token"
        }
      });

      assert.equal(malformed.status, 401);

      await malformed.json();

      const unknown = await fetch(`${base}/${id}`, {
        headers: {
          Authorization:
            `Bearer ${randomUUID().replace(/-/g, "").repeat(2)}`
        }
      });

      assert.equal(unknown.status, 401);

      await unknown.json();

      console.log(
        "Import HTTP security verified: " +
        "anonymous requests, malformed tokens and unknown tokens refused"
      );

    } finally {
      try {
        await new Promise<void>((resolve, reject) => {
          server.close(error => {
            if (error) reject(error);
            else resolve();
          });
        });
      } finally {
        await prisma.$disconnect();
      }
    }
  }
);