
export interface CreateMovementInput {
  companyId: string;
  itemId: string;
  siteId: string;
  quantity: number;
  actorId: string;
  reasonCode?: unknown;
  reasonNote?: unknown;
}

export interface StockScope {
  companyId: string;
  itemId: string;
  siteId: string;
}

export interface StockOnHand {
  itemId: string;
  siteId: string;
  quantity: number;
}
