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

test("steel transfers reconcile measured weight and pieces and require a supervisor note above tolerance", { timeout: 180_000 }, async () => {
  const run = randomUUID();
  const password = "Synthetic-Steel-Transfer-Only!";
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
    const metadata = { code: `TRANSFER-${run}`, name: "Synthetic steel", category: "Synthetic test", baseUnit: "KG", tracksPieces: true };
    const product = await prisma.product.create({ data: { ...metadata, companyId: company.id } });
    const foreignProduct = await prisma.product.create({ data: { ...metadata, companyId: foreign.id } });
    await prisma.productUnit.create({ data: { productId: product.id, unitCode: "TONNE", numerator: 1000n, denominator: 1n } });
    const passwordHash = await hashPassword(password);
    async function staff(label: string, companyId: string, siteId: string, role: "YARD_SUPERVISOR" | "VIEWER" | "ADMINISTRATOR") {
      const user = await prisma.teamUser.create({ data: { companyId, name: `Synthetic ${label}`, email: `transfer-${label}-${run}@stockroom.example`, passwordHash, role } });
      userIds.push(user.id);
      await prisma.userSite.create({ data: { userId: user.id, siteId } });
      return user;
    }
    const sender = await staff("sender", company.id, a.id, "YARD_SUPERVISOR");
    const receiver = await staff("receiver", company.id, b.id, "YARD_SUPERVISOR");
    const other = await staff("other", company.id, c.id, "YARD_SUPERVISOR");
    const viewer = await staff("viewer", company.id, a.id, "VIEWER");
    const admin = await staff("admin", company.id, b.id, "ADMINISTRATOR");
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
    const st = await login(sender), rt = await login(receiver), ot = await login(other), vt = await login(viewer), ft = await login(outsider), at = await login(admin);
    async function seed(token: string, productId: string, siteId: string, quantity: string, pieceDelta: string) {
      const result = await request("/v1/movements", token, { productId, siteId, quantity, reasonCode: quantity.startsWith("-") ? "STOCK_ISSUED" : "STOCK_RECEIVED", unitCode: "KG", pieceDelta });
      assert.equal(result.status, 201, "Opening stock prerequisite must succeed");
    }
    await seed(st, product.id, a.code, "2000", "201");
    await seed(ft, foreignProduct.id, f.code, "999", "99");
    const scope = { companyId: company.id, itemId: product.code };
    const dispatchInput = {
      sourceSiteId: a.code, destinationSiteId: b.code,
      lines: [{ productId: product.id, quantity: "1", unitCode: "TONNE", pieceCount: "100" }]
    };
    // RED: existing transfer route deliberately refuses steel.
    const first = await request("/v1/transfers", st, dispatchInput);
    assert.equal(first.status, 201, "Authorized steel dispatch must exist and succeed");
    assert.equal(first.body.transfer.status, "DISPATCHED");
    assert.equal(first.body.transfer.lines[0].dispatchedBaseQuantity, "1000.000");
    assert.equal(first.body.transfer.lines[0].dispatchedPieceCount, "100");
    async function verifyStock(aKg: string, aPieces: string, bKg: string, bPieces: string,
      transitKg: string, transitPieces: string, openKg: string, openPieces: string,
      closedKg: string, closedPieces: string, count: number) {
      const stock = await request(`/v1/stock?${new URLSearchParams({ productId: product.id, unitCode: "KG" })}`, vt);
      assert.equal(stock.status, 200);
      for (const [siteCode, kg, pcs] of [[a.code, aKg, aPieces], [b.code, bKg, bPieces]] as const) {
        const site = stock.body.sites.find((row: { siteCode: string }) => row.siteCode === siteCode);
        assert.equal(site?.baseQuantity, kg);
        assert.equal(site?.pieceCount, pcs);
        const ledger = await prisma.stockMovement.aggregate({ where: { ...scope, siteId: siteCode }, _sum: { quantity: true, pieceDelta: true } });
        assert.equal(ledger._sum.quantity?.toFixed(3) ?? "0.000", kg);
        assert.equal((ledger._sum.pieceDelta ?? 0n).toString(), pcs);
      }
      for (const [field, kg, pcs] of [["inTransit", transitKg, transitPieces], ["unresolvedShortfall", openKg, openPieces], ["closedShortfall", closedKg, closedPieces]] as const) {
        assert.equal(stock.body[field].baseQuantity, kg);
        assert.equal(stock.body[field].pieceCount, pcs);
      }
      const pieces = await request(`/v1/stock?${new URLSearchParams({ productId: product.id, unitCode: "PCS" })}`, vt);
      assert.equal(pieces.status, 200);
      assert.equal(pieces.body.totalPieceCount, (BigInt(aPieces) + BigInt(bPieces)).toString());
      assert.equal(pieces.body.inTransit.quantity, `${transitPieces}.000`);
      assert.equal(pieces.body.unresolvedShortfall.quantity, `${openPieces}.000`);
      assert.equal(pieces.body.closedShortfall.quantity, `${closedPieces}.000`);
      assert.equal(await prisma.stockMovement.count({ where: scope }), count);
    }
    await verifyStock("1000.000", "101", "0.000", "0", "1000.000", "100", "0.000", "0", "0.000", "0", 2);
    function dispatch(quantity: string, pieceCount: unknown, token: string | null = st, productId = product.id) {
      return request("/v1/transfers", token, {
        sourceSiteId: a.code, destinationSiteId: b.code,
        lines: [{ productId, quantity, unitCode: "KG", pieceCount }]
      });
    }
    assert.equal((await dispatch("1", undefined)).status, 400);
    assert.equal((await dispatch("1", "1.5")).status, 400);
    assert.equal((await dispatch("1", "0")).status, 400);
    assert.equal((await dispatch("1", "-1")).status, 400);
    assert.equal((await dispatch("1001", "1")).status, 409);
    assert.equal((await dispatch("1", "102")).status, 409);
    assert.equal((await dispatch("1", "1", vt)).status, 403);
    assert.equal((await dispatch("1", "1", rt)).status, 403);
    assert.equal((await dispatch("1", "1", st, foreignProduct.id)).status, 404);
    const attempts = await Promise.all([dispatch("500", "60"), dispatch("500", "60")]);
    assert.deepEqual(attempts.map(x => x.status).sort(), [201, 409], "Competing dispatches cannot oversell pieces");
    const second = attempts.find(x => x.status === 201)!.body.transfer;
    await verifyStock("500.000", "41", "0.000", "0", "1500.000", "160", "0.000", "0", "0.000", "0", 3);
    const reason = "Synthetic receiving discrepancy";
    const note = "Synthetic yard supervisor verified incoming measured weight";
    function receive(transfer: { id: string; lines: Array<{ id: string }> }, quantity: string, pieceCount: unknown, extras: Record<string, unknown> = {}, token: string | null = rt) {
      return request(`/v1/transfers/${transfer.id}/receive`, token, { lines: [{ transferLineId: transfer.lines[0].id, quantity, unitCode: "KG", pieceCount, ...extras }] });
    }
    const t1 = first.body.transfer;
    assert.equal((await receive(t1, "995", "100")).status, 409, "A shortfall requires a reason even at the tolerance boundary");
    assert.equal((await receive(t1, "995", "101", { shortfallReason: reason })).status, 409);
    assert.equal((await receive(t1, "1001", "100", { shortfallReason: reason, supervisorNote: note })).status, 409);
    assert.equal((await receive(t1, "995", undefined, { shortfallReason: reason })).status, 400);
    assert.equal((await receive(t1, "995", "100", { shortfallReason: reason }, ft)).status, 404);
    assert.equal((await receive(t1, "995", "100", { shortfallReason: reason }, st)).status, 403);
    assert.equal((await receive(t1, "995", "100", { shortfallReason: reason }, ot)).status, 403);
    assert.equal((await receive(t1, "995", "100", { shortfallReason: reason }, null)).status, 401);
    const r1 = await receive(t1, "995", "100", { shortfallReason: reason });
    assert.equal(r1.status, 200, "Exactly 0.5 percent requires no additional supervisor note");
    assert.equal(r1.body.transfer.status, "SHORTFALL_OPEN");
    assert.equal(r1.body.transfer.lines[0].receivedPieceCount, "100");
    assert.equal(r1.body.transfer.lines[0].shortfallPieceCount, "0");
    assert.equal(r1.body.transfer.lines[0].shortfallBaseQuantity, "5.000");
    assert.equal(r1.body.transfer.lines[0].weightVarianceFlag, false);
    await verifyStock("500.000", "41", "995.000", "100", "500.000", "60", "5.000", "0", "0.000", "0", 4);
    assert.equal((await receive(second, "497.499", "59", { shortfallReason: reason })).status, 409, "Above 0.5 percent requires a supervisor note under the proposed policy");
    const competing = await Promise.all([receive(second, "497.499", "59", { shortfallReason: reason, supervisorNote: note }), receive(second, "497.499", "59", { shortfallReason: reason, supervisorNote: note })]);
    assert.deepEqual(competing.map(x => x.status).sort(), [200, 409]);
    const r2 = competing.find(x => x.status === 200)!.body.transfer;
    assert.equal(r2.status, "SHORTFALL_OPEN");
    assert.equal(r2.lines[0].receivedBaseQuantity, "497.499");
    assert.equal(r2.lines[0].receivedPieceCount, "59");
    assert.equal(r2.lines[0].shortfallBaseQuantity, "2.501");
    assert.equal(r2.lines[0].shortfallPieceCount, "1");
    assert.equal(r2.lines[0].weightVarianceFlag, true);
    assert.equal(r2.lines[0].supervisorNote, note);
    await verifyStock("500.000", "41", "1492.499", "159", "0.000", "0", "7.501", "1", "0.000", "0", 5);
    for (const transfer of [t1, second]) {
      const path = `/v1/transfers/${transfer.id}`;
      assert.equal((await request(`${path}/close-shortfall`, rt, { reason: "Synthetic confirmed loss" })).status, 403);
      const closed = await request(`${path}/close-shortfall`, at, { reason: "Synthetic confirmed loss" });
      assert.equal(closed.status, 200);
      assert.equal(closed.body.transfer.status, "SHORTFALL_CLOSED");
      assert.equal((await request(`${path}/close-shortfall`, at, { reason: "Synthetic duplicate closure" })).status, 409);
      assert.equal((await request(path, ft)).status, 404);
    }
    await verifyStock("500.000", "41", "1492.499", "159", "0.000", "0", "0.000", "0", "7.501", "1", 5);
    const foreignStock = await request(`/v1/stock?${new URLSearchParams({ productId: foreignProduct.id, unitCode: "KG" })}`, ft);
    assert.equal(foreignStock.status, 200);
    assert.equal(foreignStock.body.totalBaseQuantity, "999.000");
    assert.equal(foreignStock.body.totalPieceCount, "99");
    assert.equal(foreignStock.body.closedShortfall.baseQuantity, "0.000");
    console.log("Steel transfers reconciled: 1992.499 KG / 200 PCS on hand + 7.501 KG / 1 PCS closed loss = 2000.000 KG / 201 PCS accounted");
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
