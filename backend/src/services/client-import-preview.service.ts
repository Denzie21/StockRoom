import { formatBaseMilli, toBaseMilli, UnitConversionError } from "./unit-conversion";
import type { UnitRatio } from "./unit-conversion";

// Only approved canonical staging input. No workbook parsing, database or Redis I/O.
export type PreviewProduct = {
  code: string; name: string; category: string; baseUnit: string;
  tracksPieces: boolean; hsnCode: string | null;
  brand?: string | null; grade?: string | null; size?: string | null;
  units: Array<{unitCode: string; numerator: string; denominator: string}>;
};
export type OpeningBalance = {siteCode: string; baseQuantity: string; pieceCount: string | null; shouldPost: boolean};
export type PreviewRow = {rowNumber: number; status: "loaded" | "corrected" | "excluded"; reasons: string[]; product: PreviewProduct | null; openingBalances: OpeningBalance[]};
export type ImportPreview = {mappingVersion: string; rowCount: number; loaded: number; corrected: number; excluded: number; rows: PreviewRow[]};
const MAX_INT64 = 9223372036854775807n;
const BASE_RATIO: UnitRatio = {numerator: 1n, denominator: 1n};
class PreviewError extends Error {}
function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PreviewError(`Invalid ${label}`);
  return value as Record<string, unknown>;
}
function text(value: unknown, label: string, max = 128): string {
  if (typeof value !== "string" || !value.trim() || value !== value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) throw new PreviewError(`Invalid ${label}`);
  return value;
}
function list(value: unknown, label: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new PreviewError(`Invalid ${label}`);
  return value;
}
function integer(value: unknown, label: string, allowZero = false): bigint {
  if (typeof value !== "string" || !/^\d{1,19}$/.test(value)) throw new PreviewError(`Invalid ${label}: whole-number string required`);
  const n = BigInt(value);
  if (n > MAX_INT64 || (!allowZero && n === 0n)) throw new PreviewError(`Invalid ${label}: outside supported range`);
  return n;
}
function readProduct(value: unknown): {product: PreviewProduct; ratios: Map<string, UnitRatio>} {
  const p = record(value, "approved product mapping");
  const code = text(p.code, "product code"), name = text(p.name, "product name", 500), category = text(p.category, "category", 200), baseUnit = text(p.baseUnit, "base unit");
  if (typeof p.tracksPieces !== "boolean") throw new PreviewError("Explicit piece tracking decision required");
  if (p.tracksPieces && baseUnit !== "KG") throw new PreviewError("Dual-tracked products require KG base unit");
  const hsnCode = p.hsnCode === null ? null : text(p.hsnCode, "HSN code");
  const ratios = new Map<string, UnitRatio>([[baseUnit, BASE_RATIO]]);
  const units: PreviewProduct["units"] = [];
  for (const entry of list(p.units, "approved alternate units", 100)) {
    const u = record(entry, "alternate unit");
    const unitCode = text(u.unitCode, "alternate unit code");
    if (ratios.has(unitCode) || (p.tracksPieces && unitCode === "PCS")) throw new PreviewError("Duplicate or piece-based alternate unit; verified weight required");
    const numerator = integer(u.numerator, "conversion numerator"), denominator = integer(u.denominator, "conversion denominator");
    ratios.set(unitCode, {numerator, denominator});
    units.push({unitCode, numerator: numerator.toString(), denominator: denominator.toString()});
  }
  const product: PreviewProduct = {code, name, category, baseUnit, tracksPieces: p.tracksPieces, hsnCode, units};
  for (const key of ["brand", "grade", "size"] as const) {
    if (p[key] !== undefined) product[key] = p[key] === null ? null : text(p[key], key, 200);
  }
  return {product, ratios};
}
function readBalance(value: unknown, sites: Set<string>, seen: Set<string>, product: PreviewProduct, ratios: Map<string, UnitRatio>): OpeningBalance {
  const b = record(value, "opening balance");
  const siteCode = text(b.siteCode, "site code");
  if (!sites.has(siteCode)) throw new PreviewError(`Unapproved site: ${siteCode}`);
  if (seen.has(siteCode)) throw new PreviewError(`Duplicate opening balance at site: ${siteCode}`);
  seen.add(siteCode);
  const unitCode = text(b.unitCode, "quantity unit");
  const ratio = ratios.get(unitCode);
  if (!ratio) throw new PreviewError(`Unapproved quantity unit: ${unitCode}`);
  // Nonnegative decimal strings only; do not interpret blank or missing as zero.
  if (typeof b.quantity !== "string" || !/^\d{1,18}(?:\.\d{1,12})?$/.test(b.quantity)) throw new PreviewError("Opening quantity must be a nonnegative decimal string");
  const milli = toBaseMilli(b.quantity, ratio);
  const baseQuantity = formatBaseMilli(milli);
  let pieceCount: string | null = null;
  if (product.tracksPieces) {
    const pieces = integer(b.pieceCount, "steel piece count", true);
    if ((milli === 0n) !== (pieces === 0n)) throw new PreviewError("Steel weight and piece count must both be zero or both positive");
    pieceCount = pieces.toString();
  } else if (b.pieceCount !== undefined) throw new PreviewError("Ordinary products must not have piece counts");
  return {siteCode, baseQuantity, pieceCount, shouldPost: milli > 0n};
}

export function previewClientImport(value: unknown): ImportPreview {
  const input = record(value, "preview input");
  const mappingVersion = text(input.mappingVersion, "mapping version", 200);
  const siteList = list(input.siteCodes, "approved sites", 1000).map(s => text(s, "approved site code"));
  const sites = new Set(siteList);
  if (!sites.size || sites.size !== siteList.length) throw new PreviewError("Approved sites must be nonempty and unique");
  const rows = list(input.rows, "source rows", 100000).map(raw => record(raw, "source row"));
  // Structural errors prevent unambiguous row accounting, so reject the whole input.
  const numbers = new Set<number>();
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (typeof row.rowNumber !== "number" || !Number.isSafeInteger(row.rowNumber) || row.rowNumber < 1 || numbers.has(row.rowNumber)) throw new PreviewError("Source row numbers must be unique positive integers");
    numbers.add(row.rowNumber);
    if (row.product && typeof row.product === "object" && !Array.isArray(row.product)) {
      const code = (row.product as Record<string, unknown>).code;
      if (typeof code === "string" && code.trim()) {
        // Conservatively flag case/space variants rather than silently merge products.
        const key = code.trim().toUpperCase();
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  }
  const result: PreviewRow[] = rows.map(row => {
    const rowNumber = row.rowNumber as number;
    try {
      // Preserve explicit approved exclusions in the durable manifest preview.
      if (row.exclusionReason !== undefined) {
        const reason = text(
          row.exclusionReason,
          "explicit exclusion reason",
          1000
        );

        if (
          row.product !== null ||
          !Array.isArray(row.balances) ||
          row.balances.length !== 0 ||
          !Array.isArray(row.corrections) ||
          row.corrections.length !== 0
        ) {
          throw new PreviewError(
            "Explicit exclusion cannot contain importable data"
          );
        }

        return {
          rowNumber,
          status: "excluded",
          reasons: [reason],
          product: null,
          openingBalances: []
        };
      }

      const {product, ratios} = readProduct(row.product);
      if ((counts.get(product.code.toUpperCase()) ?? 0) > 1) throw new PreviewError("Duplicate approved product identity; resolve all occurrences");
      const corrections = list(row.corrections, "correction evidence", 100).map(c => text(c, "correction evidence", 1000));
      const balances = list(row.balances, "opening balances", 1000);
      if (!balances.length) throw new PreviewError("No approved site balances supplied");
      const seen = new Set<string>();
      const openingBalances = balances.map(b => readBalance(b, sites, seen, product, ratios));
      return {rowNumber, status: corrections.length ? "corrected" : "loaded", reasons: corrections.length ? corrections : ["Approved staging row passed validation"], product, openingBalances};
    } catch (error) {
      if (!(error instanceof PreviewError) && !(error instanceof UnitConversionError)) throw error;
      return {rowNumber, status: "excluded", reasons: [error.message], product: null, openingBalances: []};
    }
  });
  return {mappingVersion, rowCount: result.length, loaded: result.filter(r => r.status === "loaded").length, corrected: result.filter(r => r.status === "corrected").length, excluded: result.filter(r => r.status === "excluded").length, rows: result};
}
