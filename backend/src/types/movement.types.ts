
export interface CreateMovementInput {
  itemId: string;
  siteId: string;
  quantity: number;
  actorId: string;
}

export interface StockScope {
  itemId: string;
  siteId: string;
}

export interface StockOnHand {
  itemId: string;
  siteId: string;
  quantity: number;
}
