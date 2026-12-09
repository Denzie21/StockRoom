
export interface CreateMovementInput {
  companyId: string;
  itemId: string;
  siteId: string;
  quantity: number;
  actorId: string;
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
