import { Router } from "express";
import { prisma } from "../config/prisma";
import type { Prisma } from "../generated/prisma/client";
import { getAuthContext, requireAuth } from "../middleware/auth.middleware";
import { BASE_RATIO, legacyQuantity } from "../services/ledger-quantity";
import { formatBaseMilli, toBaseMilli, UnitConversionError } from "../services/unit-conversion";

const router = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
class TransferError extends Error {
  constructor(public readonly status: 400 | 403 | 404 | 409, message: string) { super(message); }
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TransferError(400, "Invalid transfer data");
  return value as Record<string, unknown>;
}
function identifier(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 128 || value.includes("\u0000")) throw new TransferError(400, `Invalid ${field}`);
  return value.trim();
}
function uuid(value: unknown): string {
  const id = identifier(value, "ID").toLowerCase();
  if (!UUID.test(id)) throw new TransferError(400, "Invalid ID");
  return id;
}
function parseLines(value: unknown, key: "productId" | "transferLineId") {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) throw new TransferError(400, "Provide between 1 and 50 lines");
  const seen = new Set<string>();
  return value.map((raw: unknown) => {
    const line = object(raw);
    const id = uuid(line[key]);
    if (seen.has(id)) throw new TransferError(400, "Duplicate line");
    seen.add(id);
    const quantity = line.quantity;
    if (typeof quantity !== "string" || !/^\d{1,18}(?:\.\d{1,12})?$/.test(quantity)) throw new TransferError(400, "Quantity must be a positive decimal string");
    return { id, quantity, unitCode: identifier(line.unitCode, "unit code"), shortfallReason: line.shortfallReason, pieceCount: line.pieceCount, supervisorNote: line.supervisorNote };
  });
}
const MAX_PIECES = 9223372036854775807n;
function parsePieces(value: unknown, tracked: boolean): bigint | null {
  if (!tracked) {
    if (value !== undefined) throw new TransferError(400, "Piece count requires a dual-tracked product");
    return null;
  }
  if (typeof value !== "string" || !/^[0-9]{1,19}$/.test(value)) throw new TransferError(400, "Piece count must be a positive whole-number string");
  const pieces = BigInt(value);
  if (pieces <= 0n || pieces > MAX_PIECES) throw new TransferError(400, "Piece count outside supported range");
  return pieces;
}
function stockKey(companyId: string, itemId: string, siteId: string) {
  return JSON.stringify(["stockroom:stock:v1", companyId, itemId, siteId]);
}
async function lock(tx: Prisma.TransactionClient, key: string) {
  await tx.$queryRaw<Array<{ locked: number }>>`
    SELECT 1::integer AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}::text, 0::bigint))
  `;
}
async function authorize(tx: Prisma.TransactionClient, companyId: string, actorId: string, siteId: string) {
  const actor = await tx.teamUser.findFirst({ where: {
    id: actorId, companyId, isActive: true, role: { in: ["ADMINISTRATOR", "YARD_SUPERVISOR"] },
    siteAccess: { some: { siteId } },
  }, select: { id: true } });
  if (!actor) throw new TransferError(403, "Transfer access denied");
}
async function appendChecked(tx: Prisma.TransactionClient, companyId: string, itemId: string, siteId: string, actorId: string, delta: bigint, pieceDelta: bigint | null) {
  // Caller holds the same stock lock used by manual movements and receiving.
  const stock = await tx.stockMovement.aggregate({ where: { companyId, itemId, siteId }, _sum: { quantity: true, pieceDelta: true }, _count: { _all: true, pieceDelta: true } });
  if (pieceDelta === null ? stock._count.pieceDelta !== 0 : stock._count._all !== stock._count.pieceDelta) throw new TransferError(409, "Piece history requires reconciliation");
  const available = toBaseMilli(stock._sum.quantity?.toFixed(3) ?? "0", BASE_RATIO);
  if (available < 0n || available + delta < 0n) throw new TransferError(409, "Insufficient stock or existing negative balance");
  if (pieceDelta !== null) {
    const pieces = stock._sum.pieceDelta ?? 0n;
    const next = pieces + pieceDelta;
    if (pieces < 0n || (available === 0n) !== (pieces === 0n) || next < 0n || next > MAX_PIECES || ((available + delta === 0n) !== (next === 0n))) throw new TransferError(409, "Insufficient pieces or inconsistent weight and pieces");
  }
  const quantity = formatBaseMilli(delta);
  try { legacyQuantity(quantity); legacyQuantity(formatBaseMilli(available + delta)); }
  catch (error) {
    if (error instanceof UnitConversionError || error instanceof RangeError) throw new TransferError(409, "Stock exceeds ledger compatibility range");
    throw error;
  }
  return tx.stockMovement.create({ data: { companyId, itemId, siteId, actorId, quantity, pieceDelta, movementType: delta < 0n ? "TRANSFER_OUT" : "TRANSFER_IN", reasonCode: delta < 0n ? "TRANSFER_DISPATCH" : "TRANSFER_RECEIPT" } });
}
const options = { isolationLevel: "ReadCommitted" as const, maxWait: 10000, timeout: 25000 };
async function loadTransfer(tx: Prisma.TransactionClient, id: string) {
  const result = await tx.transfer.findUniqueOrThrow({ where: { id }, include: { receipt: true, shortfallClosure: true, lines: { orderBy: { productId: "asc" }, include: { receiptLine: true } } } });
  const hasShortfall = result.lines.some(line => line.receiptLine?.shortfallBaseQuantity.gt(0) || (line.receiptLine?.shortfallPieceCount ?? 0n) > 0n);
  const status = result.status === "RECEIVED" && hasShortfall
    ? (result.shortfallClosure ? "SHORTFALL_CLOSED" : "SHORTFALL_OPEN")
    : result.status;

  return { ...result, lifecycleStatus: result.status, status, lines: result.lines.map(({ receiptLine, ...line }) => ({ ...line,
    numerator: line.numerator.toString(), denominator: line.denominator.toString(), dispatchedBaseQuantity: line.dispatchedBaseQuantity.toFixed(3),
    dispatchedPieceCount: line.dispatchedPieceCount?.toString() ?? null,
    receivedPieceCount: receiptLine?.receivedPieceCount?.toString() ?? null,
    shortfallPieceCount: receiptLine?.shortfallPieceCount?.toString() ?? null,
    weightVarianceFlag: receiptLine?.weightVarianceFlag ?? null,
    supervisorNote: receiptLine?.supervisorNote ?? null,
    receivedBaseQuantity: receiptLine?.receivedBaseQuantity.toFixed(3) ?? null,
    shortfallBaseQuantity: receiptLine?.shortfallBaseQuantity.toFixed(3) ?? null,
    shortfallReason: receiptLine?.shortfallReason ?? null,
  })) };
}
function sendError(error: unknown, res: import("express").Response) {
  if (error instanceof TransferError) { res.status(error.status).json({ error: error.message }); return; }
  if (error instanceof UnitConversionError) { res.status(400).json({ error: error.message }); return; }
  if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") { res.status(409).json({ error: "Transfer conflicts with an existing record" }); return; }
  console.error("Transfer operation failed");
  res.status(500).json({ error: "Internal server error" });
}

router.post("/drafts", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const input = object(req.body);

    const sourceCode = identifier(
      input.sourceSiteId,
      "source site code"
    );

    const destinationCode = identifier(
      input.destinationSiteId,
      "destination site code"
    );

    if (sourceCode === destinationCode) {
      throw new TransferError(400, "Sites must differ");
    }

    if (input.lines !== undefined) {
      throw new TransferError(
        400,
        "Provide item lines when dispatching the draft"
      );
    }

    const transfer = await prisma.$transaction(async tx => {
      const sites = await tx.site.findMany({
        where: {
          companyId: user.companyId,
          isActive: true,
          code: {
            in: [sourceCode, destinationCode]
          }
        }
      });

      const source = sites.find(s => s.code === sourceCode);
      const destination = sites.find(s => s.code === destinationCode);

      if (!source || !destination) {
        throw new TransferError(404, "Site not found");
      }

      await authorize(
        tx,
        user.companyId,
        user.id,
        source.id
      );

      const header = await tx.transfer.create({
        data: {
          companyId: user.companyId,
          sourceSiteId: source.id,
          destinationSiteId: destination.id,
          sourceCode,
          destinationCode,
          status: "DRAFT",
          dispatchedById: null
        }
      });

      return loadTransfer(tx, header.id);
    }, options);

    res.status(201).json({ transfer });

  } catch (error) {
    sendError(error, res);
  }
});

router.post(["/", "/:id/dispatch"], requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const input = object(req.body);
    const draftId = req.params.id === undefined
      ? null
      : uuid(req.params.id);

    const lines = parseLines(input.lines, "productId");

    const transfer = await prisma.$transaction(async tx => {
      if (draftId) {
        await lock(
          tx,
          JSON.stringify([
            "stockroom:transfer:v1",
            user.companyId,
            draftId
          ])
        );
      }

      const draft = draftId
        ? await tx.transfer.findFirst({
            where: {
              id: draftId,
              companyId: user.companyId
            }
          })
        : null;

      if (draftId && !draft) {
        throw new TransferError(404, "Transfer not found");
      }

      const sourceCode = draft
        ? draft.sourceCode
        : identifier(input.sourceSiteId, "source site code");

      const destinationCode = draft
        ? draft.destinationCode
        : identifier(input.destinationSiteId, "destination site code");

      if (sourceCode === destinationCode) {
        throw new TransferError(400, "Sites must differ");
      }
      const sites = await tx.site.findMany({ where: { companyId: user.companyId, isActive: true, code: { in: [sourceCode, destinationCode] } } });
      const source = sites.find(s => s.code === sourceCode), destination = sites.find(s => s.code === destinationCode);
      if (!source || !destination) throw new TransferError(404, "Site not found");
      await authorize(tx, user.companyId, user.id, source.id);

      if (draft) {
        if (
          draft.sourceSiteId !== source.id ||
          draft.destinationSiteId !== destination.id
        ) {
          throw new TransferError(
            409,
            "Draft site configuration requires reconciliation"
          );
        }

        if (draft.status !== "DRAFT") {
          throw new TransferError(
            409,
            "Only draft transfers may be dispatched"
          );
        }
      }

      const products = await tx.product.findMany({ where: { companyId: user.companyId, isActive: true, id: { in: lines.map(l => l.id) } }, include: { units: true } });
      const prepared = lines.map(line => {
        const product = products.find(p => p.id === line.id);
        if (!product) throw new TransferError(404, "Product not found");
        if (product.tracksPieces && (product.baseUnit !== "KG" || line.unitCode === "PCS")) throw new TransferError(400, "Steel transfers require a permitted weight unit");
        const pieces = parsePieces(line.pieceCount, product.tracksPieces);
        if (line.shortfallReason !== undefined || line.supervisorNote !== undefined) throw new TransferError(400, "Receipt fields are not permitted on dispatch");
        const ratio = line.unitCode === product.baseUnit ? BASE_RATIO : product.units.find(u => u.unitCode === line.unitCode);
        if (!ratio) throw new TransferError(400, "Unit is not permitted for this product");
        const delta = toBaseMilli(line.quantity, ratio);
        if (delta <= 0n) throw new TransferError(400, "Quantity must be positive");
        return { line, product, ratio, delta, pieces, key: stockKey(user.companyId, product.code, source.code) };
      });
      for (const key of [...new Set(prepared.map(l => l.key))].sort()) await lock(tx, key);
      const header = draft
        ? await tx.transfer.update({
            where: { id: draft.id },
            data: {
              status: "DISPATCHED",
              dispatchedById: user.id
            }
          })
        : await tx.transfer.create({
            data: {
              companyId: user.companyId,
              sourceSiteId: source.id,
              destinationSiteId: destination.id,
              sourceCode,
              destinationCode,
              dispatchedById: user.id,
              status: "DISPATCHED"
            }
          });
      for (const { line, product, ratio, delta, pieces } of prepared) {
        const movement = await appendChecked(tx, user.companyId, product.code, source.code, user.id, -delta, pieces === null ? null : -pieces);
        await tx.transferLine.create({ data: { transferId: header.id, productId: product.id, itemCode: product.code, dispatchMovementId: movement.id,
          unitCode: line.unitCode, enteredQuantity: line.quantity, baseUnit: product.baseUnit, numerator: ratio.numerator, denominator: ratio.denominator, dispatchedBaseQuantity: formatBaseMilli(delta), dispatchedPieceCount: pieces } });
      }
      return loadTransfer(tx, header.id);
    }, options);
    res.status(201).json({ transfer });
  } catch (error) { sendError(error, res); }
});

router.post("/:id/receive", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const id = uuid(req.params.id);
    const lines = parseLines(object(req.body).lines, "transferLineId");
    const transfer = await prisma.$transaction(async tx => {
      await lock(tx, JSON.stringify(["stockroom:transfer:v1", user.companyId, id]));
      const header = await tx.transfer.findFirst({ where: { id, companyId: user.companyId }, include: { receipt: true, lines: { include: { product: true } } } });
      if (!header) throw new TransferError(404, "Transfer not found");
      const destination = await tx.site.findFirst({ where: { id: header.destinationSiteId, companyId: user.companyId, code: header.destinationCode, isActive: true } });
      if (!destination) throw new TransferError(409, "Destination site requires reconciliation");
      await authorize(tx, user.companyId, user.id, destination.id);
      if (header.receipt) throw new TransferError(409, "Transfer already received");

      if (header.status !== "DISPATCHED") {
        throw new TransferError(
          409,
          "Transfer must be dispatched before receiving"
        );
      }
      if (lines.length !== header.lines.length) throw new TransferError(409, "All dispatched lines must be received together");
      const prepared = lines.map(line => {
        const original = header.lines.find(l => l.id === line.id);
        if (!original || original.product.companyId !== user.companyId) throw new TransferError(404, "Transfer line not found");
        // Permit receipt of in-flight discontinued products, but never silently reinterpret their units or codes.
        if ((original.dispatchedPieceCount !== null) !== original.product.tracksPieces || original.product.baseUnit !== original.baseUnit || original.product.code !== original.itemCode) throw new TransferError(409, "Product configuration changed; reconciliation required");
        const ratio = line.unitCode === original.unitCode ? original : line.unitCode === original.baseUnit ? BASE_RATIO : undefined;
        if (!ratio) throw new TransferError(400, "Receive using the dispatched unit or base unit");
        const delta = toBaseMilli(line.quantity, ratio);
        if (delta <= 0n) throw new TransferError(400, "Quantity must be positive");
        const dispatched = toBaseMilli(original.dispatchedBaseQuantity.toFixed(3), BASE_RATIO);
        if (delta > dispatched) throw new TransferError(409, "Received quantity exceeds dispatch");
        const shortage = dispatched - delta;
        const pieces = parsePieces(line.pieceCount, original.dispatchedPieceCount !== null);
        if (pieces !== null && (original.baseUnit !== "KG" || line.unitCode === "PCS")) throw new TransferError(400, "Steel receipts require a weight unit");
        if (pieces !== null && original.dispatchedPieceCount !== null && pieces > original.dispatchedPieceCount) throw new TransferError(409, "Received pieces exceed dispatch");
        const shortagePieces = pieces === null ? null : original.dispatchedPieceCount! - pieces;
        const varianceFlag = pieces === null ? null : shortage * 200n > dispatched;
        let supervisorNote: string | null = null;
        if (varianceFlag && (typeof line.supervisorNote !== "string" || !line.supervisorNote.trim())) throw new TransferError(409, "Supervisor note required above 0.5 percent weight variance");
        if (line.supervisorNote !== undefined) {
          if (pieces === null || typeof line.supervisorNote !== "string" || !line.supervisorNote.trim() || line.supervisorNote.trim().length > 500 || line.supervisorNote.includes("\u0000")) throw new TransferError(400, "Invalid supervisor note");
          supervisorNote = line.supervisorNote.trim();
        }
        let shortfallReason: string | null = null;
        if (shortage > 0n || (shortagePieces ?? 0n) > 0n) {
          if (typeof line.shortfallReason !== "string" || !line.shortfallReason.trim()) throw new TransferError(409, "Shortfall requires a documented reason");
          if (line.shortfallReason.trim().length > 500 || line.shortfallReason.includes("\u0000")) throw new TransferError(400, "Invalid shortfall reason");
          shortfallReason = line.shortfallReason.trim();
        } else if (line.shortfallReason !== undefined) {
          throw new TransferError(400, "Shortfall reason requires an actual shortage");
        }
        return { line, original, delta, shortage, shortfallReason, pieces, shortagePieces, varianceFlag, supervisorNote, key: stockKey(user.companyId, original.itemCode, destination.code) };
      });
      for (const key of [...new Set(prepared.map(l => l.key))].sort()) await lock(tx, key);
      if (prepared.some(line => line.supervisorNote !== null)) {
        const supervisor = await tx.teamUser.findFirst({ where: { id: user.id, companyId: user.companyId, isActive: true, role: "YARD_SUPERVISOR", siteAccess: { some: { siteId: destination.id } } }, select: { id: true } });
        if (!supervisor) throw new TransferError(403, "An assigned yard supervisor must record the note");
      }
      const receipt = await tx.transferReceipt.create({ data: { transferId: id, receivedById: user.id } });
      for (const { line, original, delta, shortage, shortfallReason, pieces, shortagePieces, varianceFlag, supervisorNote } of prepared) {
        const movement = await appendChecked(tx, user.companyId, original.itemCode, destination.code, user.id, delta, pieces);
        await tx.transferReceiptLine.create({ data: { transferReceiptId: receipt.id, transferLineId: original.id, movementId: movement.id,
          unitCode: line.unitCode, enteredQuantity: line.quantity, receivedBaseQuantity: formatBaseMilli(delta),
          shortfallBaseQuantity: formatBaseMilli(shortage), shortfallReason, receivedPieceCount: pieces, shortfallPieceCount: shortagePieces, weightVarianceFlag: varianceFlag, supervisorNote } });
      }

      await tx.transfer.update({
        where: { id },
        data: { status: "RECEIVED" }
      });

      return loadTransfer(tx, id);
    }, options);
    res.status(200).json({ transfer });
  } catch (error) { sendError(error, res); }
});
router.get("/:id", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const id = uuid(req.params.id);
    const transfer = await prisma.$transaction(async tx => {
      const header = await tx.transfer.findFirst({ where: { id, companyId: user.companyId }, select: { id: true } });
      if (!header) throw new TransferError(404, "Transfer not found");
      return loadTransfer(tx, header.id);
    }, { isolationLevel: "RepeatableRead", maxWait: 10000, timeout: 15000 });
    res.status(200).json({ transfer });
  } catch (error) { sendError(error, res); }
});

router.post("/:id/close-shortfall", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const id = uuid(req.params.id);
    const rawReason = object(req.body).reason;
    if (typeof rawReason !== "string" || !rawReason.trim() || rawReason.trim().length > 500 || rawReason.includes("\u0000")) throw new TransferError(400, "A valid closure reason is required");
    const reason = rawReason.trim();
    const transfer = await prisma.$transaction(async tx => {
      await lock(tx, JSON.stringify(["stockroom:transfer:v1", user.companyId, id]));
      const header = await tx.transfer.findFirst({ where: { id, companyId: user.companyId }, include: { receipt: { include: { lines: true } }, shortfallClosure: true } });
      if (!header) throw new TransferError(404, "Transfer not found");
      const destination = await tx.site.findFirst({ where: { id: header.destinationSiteId, companyId: user.companyId, code: header.destinationCode, isActive: true }, select: { id: true } });
      if (!destination) throw new TransferError(409, "Destination site requires reconciliation");
      const admin = await tx.teamUser.findFirst({ where: { id: user.id, companyId: user.companyId, isActive: true, role: "ADMINISTRATOR", siteAccess: { some: { siteId: destination.id } } }, select: { id: true } });
      if (!admin) throw new TransferError(403, "Shortfall closure requires an assigned administrator");
      if (header.shortfallClosure || !header.receipt?.lines.some(line => line.shortfallBaseQuantity.gt(0) || (line.shortfallPieceCount ?? 0n) > 0n)) throw new TransferError(409, "No open shortfall to close");
      // Confirmed loss only: never append or alter a stock movement on closure.
      await tx.transferShortfallClosure.create({ data: { transferId: id, closedById: admin.id, reason } });
      return loadTransfer(tx, id);
    }, options);
    res.status(200).json({ transfer });
  } catch (error) { sendError(error, res); }
});
export default router;

export { TransferError, object, identifier, uuid, parseLines, stockKey, lock, authorize, appendChecked, loadTransfer, sendError };
