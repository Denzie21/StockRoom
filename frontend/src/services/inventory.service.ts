
const API_URL = (
  import.meta.env.VITE_API_URL ||
  "http://localhost:5000"
).replace(/\/+$/, "");

export interface StockMovement {
  id: string;
  itemId: string;
  siteId: string;
  quantity: number;
  actorId: string;
  createdAt: string;
  movementType: string;
  reasonCode: string | null;
  reasonNote: string | null;
}

export interface StockOnHand {
  itemId: string;
  siteId: string;
  quantity: number;
}

export type MovementReasonCode =
  | "STOCK_RECEIVED"
  | "STOCK_ISSUED"
  | "OTHER";

export interface CreateMovementInput {
  itemId: string;
  siteId: string;
  quantity: number;
  reasonCode: MovementReasonCode;
  reasonNote?: string;
}

export class SessionExpiredError extends Error {
  constructor() {
    super("Your session is no longer valid.");
    this.name = "SessionExpiredError";
  }
}

async function requestInventory<T>(
  path: string,
  token: string
): Promise<T> {
  const response = await fetch(
    `${API_URL}${path}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(15000),
    }
  );

  if (response.status === 401) {
    throw new SessionExpiredError();
  }

  if (!response.ok) {
    throw new Error(
      `Inventory request failed (${response.status})`
    );
  }

  return response.json() as Promise<T>;
}

export async function fetchStockOnHand(
  token: string,
  itemId: string,
  siteId: string
): Promise<StockOnHand> {
  const query = new URLSearchParams({
    itemId,
    siteId,
  });

  return requestInventory<StockOnHand>(
    `/api/stock-on-hand?${query}`,
    token
  );
}

export async function fetchMovements(
  token: string,
  itemId: string,
  siteId: string
): Promise<StockMovement[]> {
  const query = new URLSearchParams({
    itemId,
    siteId,
  });

  const result = await requestInventory<{
    movements: StockMovement[];
  }>(
    `/api/movements?${query}`,
    token
  );

  return result.movements;
}

export async function recordStockMovement(
  token: string,
  input: CreateMovementInput
): Promise<void> {
  const response = await fetch(
    `${API_URL}/api/movements`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(15000),
    }
  );

  if (response.status === 401) {
    throw new SessionExpiredError();
  }

  if (response.status !== 201) {
    throw new Error(
      `Movement request failed (${response.status})`
    );
  }
}


export interface InventoryScope {
  itemId: string;
  siteId: string;
  quantity: number;
  movementCount: number;
}

export interface InventoryDirectoryResponse {
  items: InventoryScope[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export async function fetchInventoryDirectory(
  token: string,
  search: string,
  page = 1
): Promise<InventoryDirectoryResponse> {
  const query = new URLSearchParams({
    q: search.trim(),
    page: String(page),
  });

  return requestInventory<InventoryDirectoryResponse>(
    `/api/inventory/scopes?${query}`,
    token
  );
}

export interface WorkspaceSite {
  code: string;
  name: string;
  assigned: boolean;
  canRecord: boolean;
  movements: number;
  lastMovement: string | null;
}

export interface Workspace {
  company: string;
  role: string;
  products: number;
  sites: WorkspaceSite[];
}

export function fetchWorkspace(token: string) {
  return requestInventory<Workspace>("/api/auth/workspace", token);
}
