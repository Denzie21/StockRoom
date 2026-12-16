
import type {
  ClientDataPreview,
} from "./client-data-reader.service";

import type {
  ClientDataReport,
  ImportRowResult,
  NormalizedMovement,
} from "../types/client-data.types";

const EXPECTED_COLUMNS = [
  "movementRef",
  "itemId",
  "siteId",
  "quantity",
  "actorId",
];

function normalizeIdentifier(value: string): string {
  return value.trim().toUpperCase();
}

export function validateClientData(
  input: ClientDataPreview
): ClientDataReport {
  const headersValid =
    input.columns.length === EXPECTED_COLUMNS.length &&
    EXPECTED_COLUMNS.every(
      (column, index) =>
        column === input.columns[index]
    );

  if (!headersValid) {
    throw new Error(
      "Unexpected client data column structure"
    );
  }

  const results: ImportRowResult[] = [];

  const seenReferences = new Set<string>();

  for (const [index, row] of input.rows.entries()) {
    const rowNumber = index + 1;

    const original = [...row];

    const movementRef = normalizeIdentifier(
      row[0] ?? ""
    );

    const skip = (reasons: string[]) => {
      results.push({
        rowNumber,
        movementRef,
        status: "skipped",
        reasons,
        original,
      });
    };

    if (row.length !== EXPECTED_COLUMNS.length) {
      skip(["Incorrect number of columns"]);
      continue;
    }

    const itemId = normalizeIdentifier(row[1]);
    const siteId = normalizeIdentifier(row[2]);
    const quantityText = row[3].trim();
    const actorId = normalizeIdentifier(row[4]);

    const errors: string[] = [];

    if (!movementRef) {
      errors.push("Missing movement reference");
    }

    if (!itemId) {
      errors.push("Missing item identifier");
    }

    if (!siteId) {
      errors.push("Missing site identifier");
    }

    if (!actorId) {
      errors.push("Missing actor identifier");
    }

    const identifiers = [
      movementRef,
      itemId,
      siteId,
      actorId,
    ];

    if (
      identifiers.some(
        (identifier) => identifier.length > 128
      )
    ) {
      errors.push(
        "Identifier exceeds 128 characters"
      );
    }

    const quantity = Number(quantityText);

    if (
      !/^[+-]?\d+$/.test(quantityText) ||
      !Number.isInteger(quantity) ||
      quantity < -2147483648 ||
      quantity > 2147483647
    ) {
      errors.push(
        "Quantity must be a 32-bit integer"
      );
    } else if (quantity === 0) {
      errors.push("Quantity cannot be zero");
    }

    if (seenReferences.has(movementRef)) {
      errors.push("Duplicate movement reference");
    }

    if (errors.length > 0) {
      skip(errors);
      continue;
    }

    const corrections: string[] = [];

    const normalized: NormalizedMovement = {
      movementRef,
      itemId,
      siteId,
      quantity,
      actorId,
    };

    const normalizedValues = [
      movementRef,
      itemId,
      siteId,
      String(quantity),
      actorId,
    ];

    EXPECTED_COLUMNS.forEach(
      (column, columnIndex) => {
        if (
          original[columnIndex] !==
          normalizedValues[columnIndex]
        ) {
          corrections.push(
            `${column}: value normalized`
          );
        }
      }
    );

    seenReferences.add(movementRef);

    results.push({
      rowNumber,
      movementRef,
      status:
        corrections.length > 0
          ? "corrected"
          : "loaded",
      reasons:
        corrections.length > 0
          ? corrections
          : ["Valid record"],
      original,
      normalized,
    });
  }

  return {
    columns: input.columns,
    rowCount: results.length,

    loaded: results.filter(
      (row) => row.status === "loaded"
    ).length,

    corrected: results.filter(
      (row) => row.status === "corrected"
    ).length,

    skipped: results.filter(
      (row) => row.status === "skipped"
    ).length,

    rows: results,
  };
}
