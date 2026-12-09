import { toBaseMilli, type UnitRatio } from "./unit-conversion";

export const BASE_RATIO: UnitRatio = { numerator: 1n, denominator: 1n };

// Only at the legacy JSON boundary. Reject numbers whose decimal text would
// lose thousandths. The next versioned stock API should use decimal strings.
export function legacyQuantity(value: string): number {
  const exact = toBaseMilli(value, BASE_RATIO);
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || toBaseMilli(String(numeric), BASE_RATIO) !== exact) {
    throw new RangeError("Quantity cannot be represented by legacy numeric API");
  }
  return numeric;
}
