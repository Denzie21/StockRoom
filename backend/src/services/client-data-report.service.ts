
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

import type {
  ClientDataLoadResult,
} from "../types/client-data.types";

function csvCell(value: unknown): string {
  let text = String(value ?? "");

  // Prevent spreadsheet formula interpretation.
  if (/^[\s]*[=+\-@\t\r\n]/.test(text)) {
    text = "'" + text;
  }

  return `"${text.replace(/"/g, '""')}"`;
}

export async function generateImportReports(
  report: ClientDataLoadResult,
  jobId: string,
  reportDirectory = path.resolve(
    process.cwd(),
    "reports"
  )
) {
  await mkdir(reportDirectory, {
    recursive: true,
  });

  const timestamp = new Date()
    .toISOString()
    .replace(/[:.]/g, "-");

  const filename =
    `client-data-import-${timestamp}-${randomUUID()}`;

  const jsonPath = path.join(
    reportDirectory,
    `${filename}.json`
  );

  const csvPath = path.join(
    reportDirectory,
    `${filename}.csv`
  );

  const fullReport = {
    jobId,
    generatedAt: new Date().toISOString(),
    ...report,
  };

  await writeFile(
    jsonPath,
    JSON.stringify(fullReport, null, 2),
    {
      encoding: "utf8",
      flag: "wx",
    }
  );

  const headers = [
    "rowNumber",
    "movementRef",
    "status",
    "reasons",
    "originalValues",
    "normalizedValues",
  ];

  const lines = [
    headers.map(csvCell).join(","),

    ...report.rows.map((row) =>
      [
        row.rowNumber,
        row.movementRef,
        row.status,
        JSON.stringify(row.reasons),
        JSON.stringify(row.original),
        JSON.stringify(row.normalized ?? null),
      ]
        .map(csvCell)
        .join(",")
    ),
  ];

  await writeFile(
    csvPath,
    lines.join("\r\n") + "\r\n",
    {
      encoding: "utf8",
      flag: "wx",
    }
  );

  return {
    jsonPath,
    csvPath,
  };
}
