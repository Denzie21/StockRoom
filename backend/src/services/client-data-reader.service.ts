
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "csv-parse/sync";

export interface ClientDataPreview {
  columns: string[];
  rows: string[][];
  rowCount: number;
}

export async function readClientData(
  filePath: string
): Promise<ClientDataPreview> {
  const extension = path.extname(filePath).toLowerCase();

  if (extension !== ".csv") {
    throw new Error("Only CSV files are supported");
  }

  const content = await readFile(filePath, "utf8");

  const records: string[][] = parse(content, {
    bom: true,
    relax_column_count: true,
    skip_empty_lines: false,
    trim: false,
  });

  if (records.length === 0) {
    throw new Error("The client data file is empty");
  }

  const [columns, ...rows] = records;

  return {
    columns,
    rows,
    rowCount: rows.length,
  };
}
