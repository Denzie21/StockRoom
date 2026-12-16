
export type ImportRowStatus =
  | "loaded"
  | "corrected"
  | "skipped";

export interface NormalizedMovement {
  movementRef: string;
  itemId: string;
  siteId: string;
  quantity: number;
  actorId: string;
}

export interface ImportRowResult {
  rowNumber: number;
  movementRef: string;
  status: ImportRowStatus;
  reasons: string[];
  original: string[];
  normalized?: NormalizedMovement;
}

export interface ClientDataReport {
  columns: string[];
  rowCount: number;
  loaded: number;
  corrected: number;
  skipped: number;
  rows: ImportRowResult[];
}
export interface ClientDataLoadResult
  extends ClientDataReport {
  inserted: number;
  reused: number;
}