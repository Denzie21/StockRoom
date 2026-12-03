
import { prisma } from "../config/prisma";

import type {
  ClientDataReport,
  ClientDataLoadResult,
  ImportRowResult,
} from "../types/client-data.types";

// Isolate synthetic references from future client imports.
const SOURCE_NAMESPACE = "SAMPLE-V1";

function sourceReference(reference: string): string {
  return `${SOURCE_NAMESPACE}:${reference}`;
}

export async function persistClientData(
  report: ClientDataReport
): Promise<ClientDataLoadResult> {
  const accepted = report.rows.flatMap((row) => {
    if (row.status === "skipped") {
      return [];
    }

    if (!row.normalized) {
      throw new Error(
        `Missing normalized data for row ${row.rowNumber}`
      );
    }

    return [row.normalized];
  });

  return prisma.$transaction(async (tx) => {
    const data = accepted.map((movement) => ({
      sourceMovementRef: sourceReference(
        movement.movementRef
      ),
      itemId: movement.itemId,
      siteId: movement.siteId,
      quantity: movement.quantity,
      actorId: movement.actorId,
    }));

    const insertion = data.length > 0
      ? await tx.stockMovement.createMany({
        data,
        skipDuplicates: true,
      })
      : { count: 0 };

    const stored = await tx.stockMovement.findMany({
      where: {
        sourceMovementRef: {
          in: data.map(
            (movement) => movement.sourceMovementRef
          ),
        },
      },
    });

    const storedByReference = new Map(
      stored.map((movement) => [
        movement.sourceMovementRef,
        movement,
      ])
    );

    const rows: ImportRowResult[] =
      report.rows.map((row) => {
        if (
          row.status === "skipped" ||
          !row.normalized
        ) {
          return row;
        }

        const movement = row.normalized;

        const existing = storedByReference.get(
          sourceReference(movement.movementRef)
        );

        if (!existing) {
          throw new Error(
            `Movement was not persisted: ${movement.movementRef}`
          );
        }

        const matches =
          existing.itemId === movement.itemId &&
          existing.siteId === movement.siteId &&
          existing.quantity === movement.quantity &&
          existing.actorId === movement.actorId;

        if (!matches) {
          return {
            ...row,
            status: "skipped",
            reasons: [
              "Source reference already exists with different data",
            ],
          };
        }

        return row;
      });

    const loaded = rows.filter(
      (row) => row.status === "loaded"
    ).length;

    const corrected = rows.filter(
      (row) => row.status === "corrected"
    ).length;

    const skipped = rows.filter(
      (row) => row.status === "skipped"
    ).length;

    return {
      columns: report.columns,
      rowCount: rows.length,
      loaded,
      corrected,
      skipped,
      inserted: insertion.count,
      reused: loaded + corrected - insertion.count,
      rows,
    };
  }, {
    isolationLevel: "ReadCommitted",
  });
}
