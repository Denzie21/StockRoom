/// <reference types="node" />
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import app from "../src/app";
import { env } from "../src/config/env";
import { prisma } from "../src/config/prisma";
import { connectRedis, redisClient } from "../src/config/redis";
import { hashPassword } from "../src/services/password.service";

// Synthetic fixtures only; do not run against hosted or development data.
assert.equal(env.NODE_ENV, "test");
assert.equal(env.postgres.database, "stockroom_auth_ledger_test");
assert.equal(env.postgres.host, "127.0.0.1");
assert.equal(env.redis.host, "127.0.0.1");
assert.ok(!process.env.DATABASE_URL?.trim());
assert.ok(!process.env.DIRECT_DATABASE_URL?.trim());
assert.ok(!process.env.REDIS_URL?.trim());

interface SiteBalance { siteCode: string; baseQuantity: string; }
interface TransferLine { id: string; productId: string; dispatchedBaseQuantity: string; }
interface Transfer { id: string; status: string; lines: TransferLine[]; }

test("transfers reconcile source, in-transit and destination stock without duplicate receiving", { timeout: 180_000 }, async () => {
  const run = randomUUID();
  const password = "Synthetic-Transfer-Test-Only!";
  const userIds: string[] = [];
  let server: Server | undefined;
  try {
    const db = await prisma.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`;
    assert.equal(db[0]?.database, "stockroom_auth_ledger_test");
    const company = await prisma.company.create({ data: { name: `Synthetic transfer company ${run}` } });
    const foreign = await prisma.company.create({ data: { name: `Synthetic foreign transfer company ${run}` } });
    const a = await prisma.site.create({ data: { companyId: company.id, code: `A-${run}`, name: "Synthetic source yard" } });
    const b = await prisma.site.create({ data: { companyId: company.id, code: `B-${run}`, name: "Synthetic destination" } });
    const c = await prisma.site.create({ data: { companyId: company.id, code: `C-${run}`, name: "Synthetic other site" } });
    const f = await prisma.site.create({ data: { companyId: foreign.id, code: `F-${run}`, name: "Synthetic foreign site" } });
    const metadata = { code: `TRANSFER-${run}`, name: "Synthetic packaged material", category: "Synthetic test", baseUnit: "KG" };
    const product = await prisma.product.create({ data: { ...metadata, companyId: company.id } });
    const foreignProduct = await prisma.product.create({ data: { ...metadata, companyId: foreign.id } });
    await prisma.productUnit.create({ data: { productId: product.id, unitCode: "BAG", numerator: 50n, denominator: 1n } });
    const passwordHash = await hashPassword(password);
    async function staff(label: string, companyId: string, siteId: string, role: "YARD_SUPERVISOR" | "VIEWER") {
      const user = await prisma.teamUser.create({ data: { companyId, name: `Synthetic ${label}`, email: `transfer-${label}-${run}@stockroom.example`, passwordHash, role } });
      userIds.push(user.id);
      await prisma.userSite.create({ data: { userId: user.id, siteId } });
      return user;
    }
    const sender = await staff("sender", company.id, a.id, "YARD_SUPERVISOR");
    const receiver = await staff("receiver", company.id, b.id, "YARD_SUPERVISOR");
    const other = await staff("other", company.id, c.id, "YARD_SUPERVISOR");
    const viewer = await staff("viewer", company.id, a.id, "VIEWER");
    const outsider = await staff("foreign", foreign.id, f.id, "YARD_SUPERVISOR");
    await connectRedis();
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    async function request(path: string, token: string | null, data?: Record<string, unknown>) {
      const response = await fetch(`${base}${path}`, {
        method: data ? "POST" : "GET",
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { "Content-Type": "application/json" } : {}) },
        ...(data ? { body: JSON.stringify(data) } : {}), signal: AbortSignal.timeout(30000),
      });
      const raw = await response.text();
      return { status: response.status, body: response.headers.get("content-type")?.includes("application/json") ? JSON.parse(raw) : null };
    }
    async function login(user: { id: string; email: string }) {
      const result = await request("/auth/login", null, { email: user.email, password });
      assert.equal(result.status, 200);
      assert.equal(result.body.user.id, user.id);
      assert.match(result.body.token, /^[a-f0-9]{64}$/);
      return result.body.token as string;
    }
    const st = await login(sender), rt = await login(receiver), ot = await login(other), vt = await login(viewer), ft = await login(outsider);
    async function seed(token: string, productId: string, siteId: string, quantity: string) {
      const result = await request("/v1/movements", token, { productId, siteId, quantity, reasonCode: quantity.startsWith("-") ? "STOCK_ISSUED" : "STOCK_RECEIVED", unitCode: "KG" });
      assert.equal(result.status, 201, "Opening stock prerequisite must succeed");
    }
    await seed(st, product.id, a.code, "100");
    await seed(rt, product.id, b.code, "10");
    await seed(ft, foreignProduct.id, f.code, "999");
    const dispatchInput = (quantity: string, unitCode = "KG") => ({
      sourceSiteId: a.code, destinationSiteId: b.code,
      lines: [{ productId: product.id, quantity, unitCode }],
    });
    const dispatch = (quantity: string, unitCode = "KG", token: string | null = st) => request("/v1/transfers", token, dispatchInput(quantity, unitCode));
    const receive = (transfer: Transfer, quantity: string, token: string | null = rt) => request(`/v1/transfers/${transfer.id}/receive`, token, {
      lines: [{ transferLineId: transfer.lines[0].id, quantity, unitCode: "KG" }],
    });
    async function verify(source: string, destination: string, transit: string, totalOnHand: string, movementCount: number) {
      const stock = await request(`/v1/stock?${new URLSearchParams({ productId: product.id })}`, vt);
      assert.equal(stock.status, 200);
      assert.equal(stock.body.totalBaseQuantity, totalOnHand);
      const sites = stock.body.sites as SiteBalance[];
      assert.deepEqual(sites.map(s => s.siteCode).sort(), [a.code, b.code, c.code].sort());
      assert.equal(sites.find(s => s.siteCode === a.code)?.baseQuantity, source);
      assert.equal(sites.find(s => s.siteCode === b.code)?.baseQuantity, destination);
      assert.equal(sites.find(s => s.siteCode === c.code)?.baseQuantity, "0.000");
      assert.equal(stock.body.inTransit.baseQuantity, transit);
      assert.equal(stock.body.inTransit.quantity, transit);
      for (const [siteId, expected] of [[a.code, source], [b.code, destination]] as const) {
        const aggregate = await prisma.stockMovement.aggregate({ where: { companyId: company.id, itemId: product.code, siteId }, _sum: { quantity: true } });
        assert.equal(aggregate._sum.quantity?.toFixed(3) ?? "0.000", expected);
      }
      assert.equal(await prisma.stockMovement.count({ where: { companyId: company.id, itemId: product.code } }), movementCount);
    }
    // TDD red must fail here (404), not at a prerequisite.
    // Explicit transfer lifecycle acceptance.
    await verify("100.000", "10.000", "0.000", "110.000", 2);

    const draftResult = await request(
      "/v1/transfers/drafts",
      st,
      {
        sourceSiteId: a.code,
        destinationSiteId: b.code
      }
    );

    assert.equal(
      draftResult.status,
      201,
      "Transfer draft creation must succeed"
    );

    const draft = draftResult.body.transfer;

    assert.equal(draft.status, "DRAFT");
    assert.equal(draft.dispatchedById, null);

    const storedDraft = await prisma.transfer.findUniqueOrThrow({
      where: { id: draft.id }
    });

    assert.equal(storedDraft.status, "DRAFT");
    assert.equal(storedDraft.dispatchedById, null);

    const draftDetail = await request(
      `/v1/transfers/${draft.id}`,
      rt
    );

    assert.equal(draftDetail.status, 200);
    assert.equal(draftDetail.body.transfer.status, "DRAFT");

    await verify("100.000", "10.000", "0.000", "110.000", 2);

    const prematureReceipt = await request(
      `/v1/transfers/${draft.id}/receive`,
      rt,
      {
        lines: [{
          transferLineId: randomUUID(),
          quantity: "37.500",
          unitCode: "KG"
        }]
      }
    );

    assert.equal(prematureReceipt.status, 409);

    assert.match(
      prematureReceipt.body.error,
      /dispatch/i
    );

    await verify("100.000", "10.000", "0.000", "110.000", 2);

    console.log("PASS: Undispatched draft receipt rejected");
    console.log("PASS: Draft does not change inventory");

    const first = await request(
      `/v1/transfers/${draft.id}/dispatch`,
      st,
      {
        lines: dispatchInput("0.75", "BAG").lines
      }
    );

    assert.equal(first.status, 201);
    assert.equal(first.body.transfer.id, draft.id);
    assert.equal(first.body.transfer.status, "DISPATCHED");

    const storedDispatch = await prisma.transfer.findUniqueOrThrow({
      where: { id: draft.id }
    });

    assert.equal(storedDispatch.status, "DISPATCHED");
    assert.equal(storedDispatch.dispatchedById, sender.id);

    const duplicateDispatch = await request(
      `/v1/transfers/${draft.id}/dispatch`,
      st,
      {
        lines: dispatchInput("0.75", "BAG").lines
      }
    );

    assert.equal(duplicateDispatch.status, 409);

    console.log("PASS: Draft dispatched exactly once");
    assert.equal(first.status, 201, "Authorized transfer dispatch must exist and succeed");
    const transfer: Transfer = first.body.transfer;
    assert.equal(transfer.status, "DISPATCHED");
    assert.equal(transfer.lines[0].dispatchedBaseQuantity, "37.500");
    assert.equal(transfer.lines[0].productId, product.id);
    await verify("62.500", "10.000", "37.500", "72.500", 3);
    const bags = await request(`/v1/stock?${new URLSearchParams({ productId: product.id, unitCode: "BAG" })}`, vt);
    assert.equal(bags.status, 200);
    assert.equal(bags.body.inTransit.baseQuantity, "37.500");
    assert.equal(bags.body.inTransit.quantity, "0.750");
    assert.equal(bags.body.totalQuantity, "1.450");
    assert.equal((await dispatch("1", "KG", null)).status, 401);
    assert.equal((await dispatch("1", "KG", vt)).status, 403);
    assert.equal((await dispatch("1", "KG", ot)).status, 403);
    assert.equal((await dispatch("63")).status, 409);
    assert.equal((await dispatch("0")).status, 400);
    assert.equal((await dispatch("-1")).status, 400);
    assert.equal((await dispatch("1", "INVALID")).status, 400);
    assert.equal((await request("/v1/transfers", st, { ...dispatchInput("1"), destinationSiteId: a.code })).status, 400);
    assert.equal((await request("/v1/transfers", st, { ...dispatchInput("1"), destinationSiteId: f.code })).status, 404);
    assert.equal((await request("/v1/transfers", st, { ...dispatchInput("1"), lines: [{ productId: foreignProduct.id, quantity: "1", unitCode: "KG" }] })).status, 404);
    assert.equal((await receive(transfer, "37.5", null)).status, 401);
    assert.equal((await receive(transfer, "37.5", ft)).status, 404);
    assert.equal((await receive(transfer, "37.5", st)).status, 403);
    assert.equal((await receive(transfer, "37.5", vt)).status, 403);
    assert.equal((await receive(transfer, "38")).status, 409);
    // Shortfall handling is a subsequent workflow; refuse rather than silently lose stock.
    assert.equal((await receive(transfer, "37")).status, 409);
    await verify("62.500", "10.000", "37.500", "72.500", 3);
    const competing = await Promise.all([dispatch("50"), dispatch("50")]);
    assert.deepEqual(competing.map(r => r.status).sort(), [201, 409]);
    const second: Transfer = competing.find(r => r.status === 201)!.body.transfer;
    assert.equal(second.status, "DISPATCHED");
    await verify("12.500", "10.000", "87.500", "22.500", 4);
    const receipts = await Promise.all([receive(transfer, "37.5"), receive(transfer, "37.5")]);
    assert.deepEqual(receipts.map(r => r.status).sort(), [200, 409]);
    assert.equal(receipts.find(r => r.status === 200)!.body.transfer.status, "RECEIVED");
    await verify("12.500", "47.500", "50.000", "60.000", 5);

    const storedReceipt = await prisma.transfer.findUniqueOrThrow({
      where: { id: draft.id }
    });

    assert.equal(storedReceipt.status, "RECEIVED");

    const illegalRedispatch = await request(
      `/v1/transfers/${draft.id}/dispatch`,
      st,
      {
        lines: dispatchInput("0.75", "BAG").lines
      }
    );

    assert.equal(illegalRedispatch.status, 409);

    await verify("12.500", "47.500", "50.000", "60.000", 5);

    console.log("PASS: Persisted transfer lifecycle verified");
    console.log("PASS: Received transfer cannot be dispatched again");
    console.log("PASS: In-transit stock reduced by exactly 37.500 KG");
    assert.equal((await receive(second, "50")).status, 200);
    assert.equal((await receive(second, "50")).status, 409);
    await verify("12.500", "97.500", "0.000", "110.000", 6);
    const foreignStock = await request(`/v1/stock?${new URLSearchParams({ productId: foreignProduct.id })}`, ft);
    assert.equal(foreignStock.status, 200);
    assert.equal(foreignStock.body.totalBaseQuantity, "999.000");
    assert.equal(foreignStock.body.inTransit.baseQuantity, "0.000");
    console.log("Transfers reconciled: 12.500 KG source + 97.500 KG destination + 0.000 KG transit = 110.000 KG; duplicate receive refused");
  } finally {
    try {
      if (userIds.length) await prisma.authSession.updateMany({ where: { userId: { in: userIds }, revokedAt: null }, data: { revokedAt: new Date() } });
    } finally {
      try {
        if (server?.listening) {
          const running = server;
          await new Promise<void>((resolve, reject) => running.close(error => error ? reject(error) : resolve()));
        }
      } finally {
        try { if (redisClient.isOpen) redisClient.destroy(); }
        finally { await prisma.$disconnect(); }
      }
    }
  }
});
