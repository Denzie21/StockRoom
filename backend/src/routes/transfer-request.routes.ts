import { Router } from "express";
import { prisma } from "../config/prisma";
import type { Prisma } from "../generated/prisma/client";
import { getAuthContext, requireAuth } from "../middleware/auth.middleware";
import { BASE_RATIO } from "../services/ledger-quantity";
import { formatBaseMilli, toBaseMilli } from "../services/unit-conversion";
import { TransferError, object, identifier, uuid, parseLines, stockKey, lock, authorize, appendChecked, loadTransfer, sendError } from "./transfer.routes";

const router = Router();
const options = { isolationLevel: "ReadCommitted" as const, maxWait: 10000, timeout: 25000 };
async function loadRequest(tx: Prisma.TransactionClient, id: string, companyId: string) {
  const result = await tx.transferRequest.findFirst({ where: { id, companyId }, include: { transfer: { select: { id: true } }, lines: { orderBy: { productId: "asc" } } } });
  if (!result) throw new TransferError(404, "Transfer request not found");
  const { transfer, ...request } = result;
  return { ...request, transferId: transfer?.id ?? null, status: transfer ? "DISPATCHED" : "REQUESTED", lines: request.lines.map(line => ({ ...line, numerator: line.numerator.toString(), denominator: line.denominator.toString(), requestedBaseQuantity: line.requestedBaseQuantity.toFixed(3) })) };
}
router.post("/", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const input = object(req.body);
    const sourceCode = identifier(input.sourceSiteId, "source site code");
    const destinationCode = identifier(input.destinationSiteId, "destination site code");
    if (sourceCode === destinationCode) throw new TransferError(400, "Sites must differ");
    const lines = parseLines(input.lines, "productId");
    const transferRequest = await prisma.$transaction(async tx => {
      const sites = await tx.site.findMany({ where: { companyId: user.companyId, isActive: true, code: { in: [sourceCode, destinationCode] } } });
      const source = sites.find(s => s.code === sourceCode), destination = sites.find(s => s.code === destinationCode);
      if (!source || !destination) throw new TransferError(404, "Site not found");
      const requester = await tx.teamUser.findFirst({ where: { id: user.id, companyId: user.companyId, isActive: true, role: { in: ["SHOWROOM_MANAGER", "SHOWROOM_STAFF"] }, siteAccess: { some: { siteId: destination.id } } }, select: { id: true } });
      if (!requester) throw new TransferError(403, "Request access denied");
      const products = await tx.product.findMany({ where: { companyId: user.companyId, isActive: true, id: { in: lines.map(l => l.id) } }, include: { units: true } });
      const prepared = lines.map(line => {
        const product = products.find(p => p.id === line.id);
        if (!product) throw new TransferError(404, "Product not found");
        if (product.tracksPieces) throw new TransferError(409, "Steel requests require a separate dual-quantity contract");
        if (line.pieceCount !== undefined || line.shortfallReason !== undefined || line.supervisorNote !== undefined) throw new TransferError(400, "Unexpected request line fields");
        const ratio = line.unitCode === product.baseUnit ? BASE_RATIO : product.units.find(u => u.unitCode === line.unitCode);
        if (!ratio) throw new TransferError(400, "Unit is not permitted for this product");
        const delta = toBaseMilli(line.quantity, ratio);
        if (delta <= 0n) throw new TransferError(400, "Quantity must be positive");
        return { productId: product.id, itemCode: product.code, baseUnit: product.baseUnit, unitCode: line.unitCode, enteredQuantity: line.quantity, numerator: ratio.numerator, denominator: ratio.denominator, requestedBaseQuantity: formatBaseMilli(delta) };
      });
      // A request is demand, not a reservation. Do not read or write stock here.
      const header = await tx.transferRequest.create({ data: { companyId: user.companyId, sourceSiteId: source.id, destinationSiteId: destination.id, sourceCode, destinationCode, requestedById: requester.id } });
      await tx.transferRequestLine.createMany({ data: prepared.map(line => ({ ...line, requestId: header.id })) });
      return loadRequest(tx, header.id, user.companyId);
    }, { ...options, isolationLevel: "RepeatableRead" });
    res.status(201).json({ transferRequest });
  } catch (error) { sendError(error, res); }
});
router.get("/:id", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const id = uuid(req.params.id);
    const transferRequest = await prisma.$transaction(tx => loadRequest(tx, id, user.companyId), { ...options, isolationLevel: "RepeatableRead" });
    res.status(200).json({ transferRequest });
  } catch (error) { sendError(error, res); }
});
router.post("/:id/dispatch", requireAuth, async (req, res): Promise<void> => {
  try {
    const { user } = getAuthContext(res);
    const id = uuid(req.params.id);
    // Full fulfillment only: ignore no client-supplied quantity, actor or company overrides.
    const input = object(req.body);
    if (Object.keys(input).length !== 0) throw new TransferError(400, "Dispatch uses the saved request; send an empty object");
    const result = await prisma.$transaction(async tx => {
      await lock(tx, JSON.stringify(["stockroom:transfer-request:v1", user.companyId, id]));
      const request = await tx.transferRequest.findFirst({ where: { id, companyId: user.companyId }, include: { transfer: { select: { id: true } }, lines: { include: { product: true } } } });
      if (!request) throw new TransferError(404, "Transfer request not found");
      const sites = await tx.site.findMany({ where: { companyId: user.companyId, isActive: true, id: { in: [request.sourceSiteId, request.destinationSiteId] } } });
      const source = sites.find(s => s.id === request.sourceSiteId && s.code === request.sourceCode), destination = sites.find(s => s.id === request.destinationSiteId && s.code === request.destinationCode);
      if (!source || !destination) throw new TransferError(409, "Request sites require reconciliation");
      await authorize(tx, user.companyId, user.id, source.id);
      if (request.transfer) throw new TransferError(409, "Request already dispatched");
      if (!request.lines.length) throw new TransferError(409, "Request has no lines");
      const prepared = request.lines.map(line => {
        const product = line.product;
        if (product.companyId !== user.companyId || !product.isActive || product.tracksPieces || product.code !== line.itemCode || product.baseUnit !== line.baseUnit) throw new TransferError(409, "Product configuration requires reconciliation");
        const delta = toBaseMilli(line.requestedBaseQuantity.toFixed(3), BASE_RATIO);
        if (delta <= 0n || delta !== toBaseMilli(line.enteredQuantity, line)) throw new TransferError(409, "Request quantity requires reconciliation");
        return { line, delta, key: stockKey(user.companyId, line.itemCode, source.code) };
      });
      for (const key of [...new Set(prepared.map(p => p.key))].sort()) await lock(tx, key);
      const header = await tx.transfer.create({ data: { requestId: request.id, companyId: user.companyId, sourceSiteId: source.id, destinationSiteId: destination.id, sourceCode: source.code, destinationCode: destination.code, dispatchedById: user.id, status: "DISPATCHED" } });
      for (const { line, delta } of prepared) {
        const movement = await appendChecked(tx, user.companyId, line.itemCode, source.code, user.id, -delta, null);
        await tx.transferLine.create({ data: { transferId: header.id, productId: line.productId, itemCode: line.itemCode, dispatchMovementId: movement.id, unitCode: line.unitCode, enteredQuantity: line.enteredQuantity, baseUnit: line.baseUnit, numerator: line.numerator, denominator: line.denominator, dispatchedBaseQuantity: formatBaseMilli(delta), dispatchedPieceCount: null } });
      }
      return { transferRequest: await loadRequest(tx, id, user.companyId), transfer: await loadTransfer(tx, header.id) };
    }, options);
    res.status(201).json(result);
  } catch (error) { sendError(error, res); }
});
export default router;
