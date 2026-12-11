import { createHash } from "node:crypto";
import { prisma } from "../config/prisma";
import type { Prisma } from "../generated/prisma/client";
import { previewClientImport, type ImportPreview } from "./client-import-preview.service";
import { legacyQuantity } from "./ledger-quantity";

type Principal = { companyId: string; actorId: string };
type Request = { sourceSha256: string; staging: unknown };
export type ClientImportResult = { batchId: string; replayed: boolean; insertedProducts: number; insertedMovements: number; preview: ImportPreview };
export class ClientImportError extends Error {
  constructor(public readonly code: "FORBIDDEN" | "CONFLICT" | "INVALID_INPUT", message: string) { super(message); }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ROWS = 200;
const MAX_LOCKS = 2000;
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ClientImportError("INVALID_INPUT", "Expected staging object");
  return value as Record<string, unknown>;
}
// Canonical JSON object key ordering; array order and source evidence are significant.
function canonical(value: unknown, depth = 0): string {
  if (depth > 20) throw new ClientImportError("INVALID_INPUT", "Staging nesting exceeds limit");
  if (value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(v => canonical(v, depth + 1)).join(",")}]`;
  if (typeof value === "object" && value !== null && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map(k => `${JSON.stringify(k)}:${canonical(o[k], depth + 1)}`).join(",")}}`;
  }
  throw new ClientImportError("INVALID_INPUT", "Staging must contain plain JSON values");
}
function json(value: unknown): Prisma.InputJsonValue { return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue; }

// Trusted internal entry point only. Never expose principal fields to a public caller.
// Run during controlled opening-stock provisioning, not on a live operational tenant.
export async function persistClientImport(principal: Principal, request: Request): Promise<ClientImportResult> {
  if (!principal || !UUID.test(principal.companyId) || !UUID.test(principal.actorId)) throw new ClientImportError("FORBIDDEN", "Authorized administrator required");
  if (!request || typeof request.sourceSha256 !== "string" || !/^[0-9a-f]{64}$/.test(request.sourceSha256)) throw new ClientImportError("INVALID_INPUT", "Expected lowercase SHA256 source fingerprint");
  const companyId = principal.companyId.toLowerCase(), actorId = principal.actorId.toLowerCase();
  const sourceSha256 = request.sourceSha256;
  const staging = object(request.staging);
  if (!Array.isArray(staging.rows) || staging.rows.length < 1 || staging.rows.length > MAX_ROWS) throw new ClientImportError("INVALID_INPUT", `Provide 1 to ${MAX_ROWS} staged rows for this pilot`);
  // Clone before asynchronous work so caller mutation cannot change the validated payload.
  const payload = canonical(staging);
  if (Buffer.byteLength(payload, "utf8") > 2_000_000) throw new ClientImportError("INVALID_INPUT", "Staging payload exceeds pilot size limit");
  const payloadSha256 = createHash("sha256").update(payload).digest("hex");
  const snapshot = JSON.parse(payload) as Record<string, unknown>;
  let preview: ImportPreview;
  try { preview = previewClientImport(snapshot); } catch (e) { throw new ClientImportError("INVALID_INPUT", e instanceof Error ? e.message : "Invalid staging"); }
  const siteCodes = snapshot.siteCodes as string[]; // Structural validation above establishes unique nonempty strings.
  const accepted = preview.rows.filter(r => r.product !== null && r.status !== "excluded");
  try {
    return await prisma.$transaction(async tx => {
      // Serialize imports per tenant; a separate statement after the lock sees the latest committed batch.
      const importKey = JSON.stringify(["stockroom:client-import:v1", companyId]);
      await tx.$queryRaw`SELECT 1::integer AS locked FROM pg_advisory_xact_lock(hashtextextended(${importKey}::text,0::bigint))`;
      // Hold authorization rows for the duration of the transaction, including replay.
      const actor = await tx.$queryRaw<Array<{id:string}>>`SELECT id::text FROM team_users WHERE id=${actorId}::uuid AND company_id=${companyId}::uuid AND is_active AND role='ADMINISTRATOR' FOR SHARE`;
      if (actor.length !== 1) throw new ClientImportError("FORBIDDEN", "Active company administrator required");
      const assigned = await tx.$queryRaw<Array<{code:string}>>`
        SELECT s.code FROM sites s JOIN user_sites us ON us.site_id=s.id AND us.user_id=${actorId}::uuid
        WHERE s.company_id=${companyId}::uuid AND s.is_active
          AND s.code IN (SELECT jsonb_array_elements_text(${JSON.stringify(siteCodes)}::jsonb))
        ORDER BY s.code FOR SHARE OF s,us`;
      if (assigned.length !== siteCodes.length) throw new ClientImportError("FORBIDDEN", "All selected sites must be active, assigned and in the company");
      const existing = await tx.clientImportBatch.findUnique({where:{companyId_sourceSha256:{companyId,sourceSha256}}});
      if (existing) {
        if (existing.payloadSha256 !== payloadSha256) throw new ClientImportError("CONFLICT", "Source already imported with different staging content");
        return {batchId:existing.id,replayed:true,insertedProducts:0,insertedMovements:0,preview:existing.report as unknown as ImportPreview};
      }
      for (const row of accepted) {
        if (row.openingBalances.length !== siteCodes.length || siteCodes.some(code => !row.openingBalances.some(b => b.siteCode === code))) throw new ClientImportError("INVALID_INPUT", "Accepted rows require explicit balances at every selected site");
        // Existing legacy read APIs must still represent each imported quantity exactly.
        try { for (const b of row.openingBalances) legacyQuantity(b.baseQuantity); } catch { throw new ClientImportError("INVALID_INPUT", "Opening quantity exceeds legacy compatibility range"); }
      }
      if (!accepted.length) throw new ClientImportError("INVALID_INPUT", "No eligible products to import; retain the preview separately");
      const codes = accepted.map(r => r.product!.code);
      // Include zero and unselected active sites in stock locks, since legacy writes use the same key.
      const sites = await tx.site.findMany({where:{companyId,isActive:true},select:{code:true}});
      if (codes.length * sites.length > MAX_LOCKS) throw new ClientImportError("INVALID_INPUT", "Pilot stock lock budget exceeded");
      const keys = codes.flatMap(code => sites.map(s => JSON.stringify(["stockroom:stock:v1",companyId,code,s.code]))).sort();
      for (const key of keys) await tx.$queryRaw`SELECT 1::integer AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}::text,0::bigint))`;
      // Reject existing catalog identities and any tenant-owned ledger history, not just positive stock.
      const collisions = await tx.$queryRaw<Array<{found:number}>>`
        WITH wanted AS (SELECT upper(jsonb_array_elements_text(${JSON.stringify(codes)}::jsonb)) AS code)
        SELECT 1::integer AS found FROM products p JOIN wanted w ON upper(p.code)=w.code WHERE p.company_id=${companyId}::uuid
        UNION ALL
        SELECT 1::integer AS found FROM stock_movements m JOIN wanted w ON upper(m.item_id)=w.code WHERE m.company_id=${companyId}::uuid
        LIMIT 1`;
      if (collisions.length) throw new ClientImportError("CONFLICT", "Existing catalog identity or ledger history requires reconciliation");
      let insertedMovements=0;
      const manifest: Array<{rowNumber:number;productId:string;movementIds:string[]}> = [];
      for (const row of accepted) {
        const {units,...product} = row.product!;
        const stored = await tx.product.create({data:{...product,companyId,units:{create:units.map(u=>({unitCode:u.unitCode,numerator:BigInt(u.numerator),denominator:BigInt(u.denominator)}))}},select:{id:true}});
        const movementIds:string[] = [];
        for (const b of row.openingBalances) {
          if (!b.shouldPost) continue;
          const m = await tx.stockMovement.create({data:{companyId,itemId:product.code,siteId:b.siteCode,quantity:b.baseQuantity,pieceDelta:b.pieceCount===null?null:BigInt(b.pieceCount),actorId,movementType:"OPENING_STOCK",reasonCode:"CLIENT_OPENING_IMPORT"},select:{id:true}});
          movementIds.push(m.id); insertedMovements++;
        }
        manifest.push({rowNumber:row.rowNumber,productId:stored.id,movementIds});
      }
      const batch = await tx.clientImportBatch.create({data:{companyId,sourceSha256,payloadSha256,mappingVersion:preview.mappingVersion,recordedById:actorId,siteCodes,report:json(preview),manifest:json(manifest),insertedProducts:accepted.length,insertedMovements},select:{id:true}});
      return {batchId:batch.id,replayed:false,insertedProducts:accepted.length,insertedMovements,preview};
    },{isolationLevel:"ReadCommitted",maxWait:30000,timeout:120000});
  } catch (e) {
    if (typeof e === "object" && e !== null && "code" in e && e.code === "P2002") throw new ClientImportError("CONFLICT", "Concurrent or existing import identity conflict");
    throw e;
  }
}
