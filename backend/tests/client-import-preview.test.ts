import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

// Synthetic canonical staging records only. No client workbook data, DB or Redis.
// Raw XLSX parsing and client-approved mapping are separate milestones.
type Product = {
  code: string; name: string; category: string; baseUnit: string;
  tracksPieces: boolean; hsnCode: string | null;
  units: Array<{unitCode: string; numerator: string; denominator: string}>;
};
type Balance = {siteCode: string; quantity: string; unitCode: string; pieceCount?: string};
type Row = {rowNumber: number; product: Product | null; balances: Balance[]; corrections: string[]};
type PreviewInput = {mappingVersion: string; siteCodes: string[]; rows: Row[]};
type PreviewRow = {
  rowNumber: number; status: "loaded" | "corrected" | "excluded";
  reasons: string[];
  product: Product | null;
  openingBalances: Array<{siteCode: string; baseQuantity: string; pieceCount: string | null; shouldPost: boolean}>;
};
type Preview = {mappingVersion: string; rowCount: number; loaded: number; corrected: number; excluded: number; rows: PreviewRow[]};

function product(code: string, overrides: Partial<Product> = {}): Product {
  return {code, name: `Synthetic ${code}`, category: "Synthetic category", baseUnit: "KG", tracksPieces: false, hsnCode: "001234", units: [{unitCode: "BAG", numerator: "50", denominator: "1"}], ...overrides};
}
function balance(quantity: string, unitCode = "KG", siteCode = "SYNTH-A", pieceCount?: string): Balance {
  return {siteCode, quantity, unitCode, ...(pieceCount === undefined ? {} : {pieceCount})};
}
function row(rowNumber: number, p: Product | null, balances: Balance[], corrections: string[] = []): Row {
  return {rowNumber, product: p, balances, corrections};
}
const steel = (code: string) => product(code, {tracksPieces: true, units: [{unitCode: "TONNE", numerator: "1000", denominator: "1"}]});

const input: PreviewInput = {
  mappingVersion: "SYNTHETIC-V1",
  siteCodes: ["SYNTH-A", "SYNTH-B"],
  rows: [
    row(2, product("SYNTH-001"), [balance("12.125"), balance("0", "KG", "SYNTH-B")]),
    row(3, product("SYNTH-002"), [balance("2.001", "BAG")], ["Approved synthetic unit mapping: BAG to KG"]),
    row(4, steel("SYNTH-003"), [balance("0.1255", "TONNE", "SYNTH-A", "12")]),
    row(5, product("SYNTH-004"), [balance("-1")]),
    row(6, product("SYNTH-005"), [balance("1", "UNMAPPED")]),
    row(7, product("SYNTH-006", {units: [{unitCode: "THIRD", numerator: "1", denominator: "3"}]}), [balance("1", "THIRD")]),
    row(8, steel("SYNTH-007"), [balance("10")]),
    row(9, steel("SYNTH-008"), [balance("0", "KG", "SYNTH-A", "1")]),
    row(10, product("SYNTH-009"), [balance("5", "KG", "SYNTH-FOREIGN")]),
    row(11, null, [balance("5")]),
    row(12, product("SYNTH-DUP"), [balance("5")]),
    row(13, product("SYNTH-DUP"), [balance("7")]),
    // One invalid site balance must not partially accept this row.
    row(14, product("SYNTH-010"), [balance("10"), balance("-2", "KG", "SYNTH-B")]),
    row(15, product("SYNTH-011"), [balance("", "KG")]),
    row(16, product("SYNTH-012"), [balance("2"), balance("3")]),
    row(17, steel("SYNTH-013"), [balance("10", "KG", "SYNTH-A", "1.5")]),
    row(18, product("SYNTH-014"), [balance("10", "KG", "SYNTH-A", "1")]),
  ],
};

test("approved synthetic import preview accounts for every row and rejects ambiguous or unsafe opening balances without persistence", async () => {
  // Dynamic path intentionally allows test typechecking before the service exists.
  const target = resolve(process.cwd(), "src/services/client-import-preview.service.ts");
  assert.ok(existsSync(target), "Client import preview service must exist (TDD red phase)");
  const modulePath = "../src/services/client-import-preview.service.ts";
  const mod = await import(modulePath) as {previewClientImport?: (input: PreviewInput) => Preview | Promise<Preview>};
  assert.equal(typeof mod.previewClientImport, "function", "Preview function must exist");
  const before = structuredClone(input);
  const preview = await mod.previewClientImport!(input);
  assert.deepEqual(input, before, "Preview must not mutate input");
  assert.equal(preview.mappingVersion, "SYNTHETIC-V1");
  assert.equal(preview.rowCount, 17);
  assert.equal(preview.rows.length, 17);
  assert.equal(preview.loaded, 2);
  assert.equal(preview.corrected, 1);
  assert.equal(preview.excluded, 14);
  assert.equal(preview.loaded + preview.corrected + preview.excluded, preview.rowCount);
  assert.deepEqual(preview.rows.map(r => r.rowNumber), input.rows.map(r => r.rowNumber));
  const [first, second, third, ...excluded] = preview.rows;
  assert.ok(first && second && third);
  assert.equal(first.status, "loaded");
  assert.equal(first.product?.hsnCode, "001234", "Preserve approved HSN leading zeros");
  assert.deepEqual(first.openingBalances, [
    {siteCode: "SYNTH-A", baseQuantity: "12.125", pieceCount: null, shouldPost: true},
    {siteCode: "SYNTH-B", baseQuantity: "0.000", pieceCount: null, shouldPost: false},
  ]);
  assert.equal(second.status, "corrected");
  assert.ok(second.reasons.includes("Approved synthetic unit mapping: BAG to KG"));
  assert.deepEqual(second.openingBalances, [{siteCode: "SYNTH-A", baseQuantity: "100.050", pieceCount: null, shouldPost: true}]);
  assert.equal(third.status, "loaded");
  assert.deepEqual(third.openingBalances, [{siteCode: "SYNTH-A", baseQuantity: "125.500", pieceCount: "12", shouldPost: true}]);
  for (const r of excluded) {
    assert.equal(r.status, "excluded", `Row ${r.rowNumber} must be excluded`);
    assert.ok(r.reasons.length > 0, `Row ${r.rowNumber} requires an exclusion reason`);
    assert.equal(r.openingBalances.length, 0, `Row ${r.rowNumber} must not stage any stock`);
  }
  assert.deepEqual(await mod.previewClientImport!(structuredClone(input)), preview, "Same input must produce the same preview");
  console.log("Synthetic preview verified: 17 rows; 2 loaded, 1 corrected, 14 excluded; exact quantities and no partial staging");
});
