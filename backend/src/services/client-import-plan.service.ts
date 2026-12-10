import { createHash } from "node:crypto";
import { previewClientImport, type ImportPreview } from "./client-import-preview.service";

// Pure planner. Registration and authorization belong to the durable orchestrator.
type JsonRecord = Record<string, unknown>;
export type ImportPlanRequest = { sourceSha256: string; staging: unknown };
export type ImportPlanOptions = { maxRowsPerBatch: number; activeSiteCount: number };
export type ImportPlanStaging = { mappingVersion: string; siteCodes: string[]; rows: JsonRecord[] };
export type ImportPlanBatch = { index: number; sourceSha256: string; payloadSha256: string; staging: ImportPlanStaging };
export type ClientImportPlan = { sourceSha256: string; planSha256: string; preview: ImportPreview; batches: ImportPlanBatch[] };
const MAX_ROWS = 200, MAX_LOCKS = 2000, MAX_PAYLOAD_BYTES = 2_000_000;
const MAX_DATASET_BYTES = 64_000_000;
const HEX = /^[0-9a-f]{64}$/;
const hash = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

function object(value: unknown): JsonRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value) || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) throw new Error("Expected plain staging object");
  return value as JsonRecord;
}
// Match the existing persistence service's canonical JSON algorithm for plain JSON.
// Reject sparse arrays rather than permitting ambiguous serialization.
function canonical(value: unknown, depth = 0): string {
  if (depth > 20) throw new Error("Staging nesting exceeds limit");
  if (value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let i = 0; i < value.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(value, i)) throw new Error("Sparse staging arrays are not supported");
      items.push(canonical(value[i], depth + 1));
    }
    return `[${items.join(",")}]`;
  }
  const o = object(value);
  return `{${Object.keys(o).sort().map(k => `${JSON.stringify(k)}:${canonical(o[k], depth + 1)}`).join(",")}}`;
}

export function planClientImport(request: ImportPlanRequest, options: ImportPlanOptions): ClientImportPlan {
  if (!request || typeof request.sourceSha256 !== "string" || !HEX.test(request.sourceSha256)) throw new Error("Expected lowercase SHA256 source fingerprint");
  if (!options || !Number.isSafeInteger(options.maxRowsPerBatch) || options.maxRowsPerBatch < 1 || options.maxRowsPerBatch > MAX_ROWS || !Number.isSafeInteger(options.activeSiteCount) || options.activeSiteCount < 1 || options.activeSiteCount > MAX_LOCKS) throw new Error("Invalid batch policy");
  const raw = object(request.staging);
  if (!Array.isArray(raw.rows) || raw.rows.length > 100000) throw new Error("Invalid source row count");
  const sourceSha256 = request.sourceSha256;
  const encoded = canonical(raw);
  if (Buffer.byteLength(encoded, "utf8") > MAX_DATASET_BYTES) throw new Error("Dataset exceeds planning size limit");
  // Clone before processing; input references never escape into the resulting plan.
  const snapshot = JSON.parse(encoded) as JsonRecord;
  const preview = previewClientImport(snapshot);
  const siteCodes = snapshot.siteCodes as string[];
  const rows = snapshot.rows as JsonRecord[];
  if (options.activeSiteCount < siteCodes.length) throw new Error("Active site count cannot be smaller than selected site count");
  const effective = Math.min(options.maxRowsPerBatch, Math.floor(MAX_LOCKS / options.activeSiteCount));
  const selected = new Set(siteCodes);
  const eligible: JsonRecord[] = [];
  // Crucial: use whole-dataset preview, not independent chunk previews.
  for (let i = 0; i < preview.rows.length; i++) {
    const row = preview.rows[i]!;
    if (row.status === "excluded") continue;
    if (!row.product || row.openingBalances.length !== selected.size || row.openingBalances.some(b => !selected.has(b.siteCode))) throw new Error(`Row ${row.rowNumber}: accepted row requires a balance at every selected site`);
    eligible.push(rows[i]!);
  }
  const batches: ImportPlanBatch[] = [];
  const makeStaging = (batchRows: JsonRecord[]): ImportPlanStaging => ({mappingVersion:preview.mappingVersion, siteCodes:[...siteCodes], rows:batchRows});
  const overhead = Buffer.byteLength(canonical(makeStaging([])), "utf8");
  let pending: JsonRecord[] = [], bytes = overhead;
  function flush(): void {
    if (pending.length === 0) return;
    const index = batches.length;
    const staging = makeStaging(pending);
    const payload = canonical(staging);
    if (Buffer.byteLength(payload, "utf8") > MAX_PAYLOAD_BYTES) throw new Error("Batch payload exceeds persistence limit");
    batches.push({index, sourceSha256:hash(canonical(["stockroom:client-import-batch:v1",sourceSha256,index])),payloadSha256:hash(payload),staging});
    pending = []; bytes = overhead;
  }
  for (const row of eligible) {
    const rowBytes = Buffer.byteLength(canonical(row), "utf8");
    if (overhead + rowBytes > MAX_PAYLOAD_BYTES) throw new Error("One eligible source row exceeds batch payload limit");
    if (pending.length >= effective || bytes + (pending.length ? 1 : 0) + rowBytes > MAX_PAYLOAD_BYTES) flush();
    bytes += (pending.length ? 1 : 0) + rowBytes;
    pending.push(row);
  }
  flush();
  // Bind the complete source evidence (including excluded rows), validation result,
  // requested policy, and ordered batch identities. A changed plan requires review.
  const planSha256 = hash(canonical({version:"stockroom:client-import-plan:v1",sourceSha256,stagingSha256:hash(encoded),previewSha256:hash(canonical(preview)),policy:{maxRowsPerBatch:options.maxRowsPerBatch,activeSiteCount:options.activeSiteCount},batches:batches.map(({index,sourceSha256,payloadSha256})=>({index,sourceSha256,payloadSha256}))}));
  return {sourceSha256,planSha256,preview,batches};
}
