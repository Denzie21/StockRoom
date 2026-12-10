import assert from "node:assert/strict";
import { test } from "node:test";

import type {
  WorkbookSource
} from "../src/services/client-import-workbook.service";

import {
  mapClientImportWorkbook,
  planMappedClientImport,
  type ApprovedWorkbookMapping
} from "../src/services/client-import-mapping.service";

function fixture(): {
  source: WorkbookSource;
  mapping: ApprovedWorkbookMapping;
} {
  const source: WorkbookSource = {
    sourceSha256: "a".repeat(64),
    sheetName: "ITEMS",
    headers: ["ITEM_NAME", "QTY_A", "QTY_B"],
    rowCount: 3,
    rows: [
      {
        rowNumber: 2,
        cells: {
          ITEM_NAME: "Synthetic product",
          QTY_A: 12.5,
          QTY_B: 0
        },
        numericText: {
          QTY_A: "12.500",
          QTY_B: "0"
        }
      },
      {
        rowNumber: 3,
        cells: {
          ITEM_NAME: "Negative quantity",
          QTY_A: -5,
          QTY_B: 0
        },
        numericText: {
          QTY_A: "-5",
          QTY_B: "0"
        }
      },
      {
        rowNumber: 4,
        cells: {
          ITEM_NAME: "Unknown quantity",
          QTY_A: null,
          QTY_B: 0
        },
        numericText: {
          QTY_B: "0"
        }
      }
    ]
  };

  const mapping: ApprovedWorkbookMapping = {
    sourceSha256: source.sourceSha256,
    mappingVersion: "synthetic-v1",
    sites: [
      { sourceColumn: "QTY_A", siteCode: "SITE-A" },
      { sourceColumn: "QTY_B", siteCode: "SITE-B" }
    ],
    decisions: [
      {
        rowNumber: 2,
        action: "include",
        product: {
          code: "SYNTHETIC-001",
          name: "Synthetic product",
          category: "SYNTHETIC",
          baseUnit: "KG",
          tracksPieces: false,
          hsnCode: null,
          units: []
        },
        balances: [
          { siteCode: "SITE-A", unitCode: "KG" },
          { siteCode: "SITE-B", unitCode: "KG" }
        ],
        corrections: []
      },
      {
        rowNumber: 3,
        action: "exclude",
        reason: "Negative source quantity"
      },
      {
        rowNumber: 4,
        action: "exclude",
        reason: "Missing verified quantity"
      }
    ]
  };

  return { source, mapping };
}

const options = {
  maxRowsPerBatch: 10,
  activeSiteCount: 2
};

test("approved workbook maps into a deterministic import plan", () => {
  const { source, mapping } = fixture();

  const before = JSON.stringify({ source, mapping });

  const first = planMappedClientImport(source, mapping, options);
  const second = planMappedClientImport(source, mapping, options);

  assert.deepEqual(first, second);
  assert.equal(first.plan.sourceSha256, source.sourceSha256);
  assert.equal(first.plan.preview.rowCount, 3);
  assert.equal(first.plan.preview.loaded, 1);
  assert.equal(first.plan.preview.excluded, 2);
  assert.equal(first.plan.batches.length, 1);
  assert.equal(first.plan.batches[0]!.staging.rows.length, 1);

  assert.equal(
    first.plan.batches[0]!.staging.rows[0]!.rowNumber,
    2
  );

  assert.deepEqual(first.exclusions, [
    { rowNumber: 3, reason: "Negative source quantity" },
    { rowNumber: 4, reason: "Missing verified quantity" }
  ]);

  const balances = first.plan.preview.rows[0]!.openingBalances;

  assert.equal(balances[0]!.baseQuantity, "12.500");
  assert.equal(balances[1]!.baseQuantity, "0.000");
  assert.equal(balances[1]!.shouldPost, false);

  assert.deepEqual(
    first.plan.batches[0]!.staging.rows[0]!.sourceEvidence,
    {
      sheetName: source.sheetName,
      cells: source.rows[0]!.cells,
      numericText: source.rows[0]!.numericText
    }
  );

  assert.equal(JSON.stringify({ source, mapping }), before);

  const changed = structuredClone(mapping);
  changed.mappingVersion = "synthetic-v2";

  assert.notEqual(
    planMappedClientImport(source, changed, options).plan.planSha256,
    first.plan.planSha256
  );
});

test("mapping rejects fingerprint mismatches and incomplete decisions", () => {
  const { source, mapping } = fixture();

  assert.throws(
    () => mapClientImportWorkbook(source, {
      ...mapping,
      sourceSha256: "b".repeat(64)
    }),
    /fingerprint mismatch/
  );

  assert.throws(
    () => mapClientImportWorkbook(source, {
      ...mapping,
      decisions: mapping.decisions.slice(0, 2)
    }),
    /Every source row/
  );

  assert.throws(
    () => mapClientImportWorkbook(source, {
      ...mapping,
      decisions: [...mapping.decisions, mapping.decisions[0]!]
    }),
    /duplicate row decision/
  );
});

test("mapping rejects ambiguous sites and invalid approved quantities", () => {
  const { source, mapping } = fixture();

  assert.throws(
    () => mapClientImportWorkbook(source, {
      ...mapping,
      sites: [...mapping.sites, mapping.sites[0]!]
    }),
    /ambiguous site mapping/
  );

  const negative = structuredClone(source);
  negative.rows[0]!.cells.QTY_A = -1;
  negative.rows[0]!.numericText.QTY_A = "-1";

  assert.throws(
    () => mapClientImportWorkbook(negative, mapping),
    /Unapproved quantity/
  );

  const blank = structuredClone(source);
  blank.rows[0]!.cells.QTY_A = null;

  assert.throws(
    () => mapClientImportWorkbook(blank, mapping),
    /Blank quantity/
  );

  const missingEvidence = structuredClone(source);
  delete missingEvidence.rows[0]!.numericText.QTY_A;

  assert.throws(
    () => mapClientImportWorkbook(missingEvidence, mapping),
    /Missing numeric evidence/
  );
});

test("approved rows cannot silently fail existing preview validation", () => {
  const { source, mapping } = fixture();

  const decision = mapping.decisions[0]!;

  if (decision.action !== "include") {
    throw new Error("Invalid synthetic fixture");
  }

  decision.product.baseUnit = "";

  assert.throws(
    () => planMappedClientImport(source, mapping, options),
    /failed preview/
  );
});