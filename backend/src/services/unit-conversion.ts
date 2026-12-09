// Exact unit arithmetic. One alternate unit = numerator / denominator base units.
// All persisted quantities are represented here as integer thousandths of a base unit.
export interface UnitRatio {
  numerator: bigint;
  denominator: bigint;
}

const SCALE = BigInt(1000);
const MAX_BASE_MILLI = BigInt("999999999999999999"); // proposed NUMERIC(18,3)

export class UnitConversionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnitConversionError";
  }
}

function validateRatio(ratio: UnitRatio): void {
  if (typeof ratio.numerator !== "bigint" || typeof ratio.denominator !== "bigint" ||
      ratio.numerator <= BigInt(0) || ratio.denominator <= BigInt(0)) {
    throw new UnitConversionError("Conversion ratio must contain positive integers");
  }
}

function parseQuantity(value: string): { integer: bigint; scale: bigint } {
  if (typeof value !== "string" || !/^-?\d{1,18}(?:\.\d{1,12})?$/.test(value)) {
    throw new UnitConversionError("Quantity must be a decimal string with up to 12 fractional digits");
  }
  const negative = value.startsWith("-");
  const [whole, fraction = ""] = (negative ? value.slice(1) : value).split(".");
  const integer = BigInt(whole + fraction) * (negative ? BigInt(-1) : BigInt(1));
  return { integer, scale: BigInt(10) ** BigInt(fraction.length) };
}

function checkRange(value: bigint): void {
  if (value > MAX_BASE_MILLI || value < -MAX_BASE_MILLI) {
    throw new UnitConversionError("Base quantity exceeds proposed decimal storage range");
  }
}

// Reject unrepresentable quantities instead of silently creating or losing stock.
export function toBaseMilli(quantity: string, ratio: UnitRatio): bigint {
  validateRatio(ratio);
  const { integer, scale } = parseQuantity(quantity);
  const numerator = integer * ratio.numerator * SCALE;
  const denominator = scale * ratio.denominator;
  if (numerator % denominator !== BigInt(0)) {
    throw new UnitConversionError("Quantity cannot be represented exactly to three base-unit decimal places");
  }
  const result = numerator / denominator;
  checkRange(result);
  return result;
}

function formatMilli(value: bigint): string {
  const negative = value < BigInt(0);
  const magnitude = negative ? -value : value;
  return `${negative ? "-" : ""}${magnitude / SCALE}.${(magnitude % SCALE).toString().padStart(3, "0")}`;
}

export function formatBaseMilli(value: bigint): string {
  checkRange(value);
  return formatMilli(value);
}

// Display only: round to three decimal places, half away from zero.
// Never use the rounded display value as the source of a new ledger balance.
export function formatInUnit(baseMilli: bigint, ratio: UnitRatio): string {
  validateRatio(ratio);
  checkRange(baseMilli);
  const negative = baseMilli < BigInt(0);
  const magnitude = negative ? -baseMilli : baseMilli;
  const numerator = magnitude * ratio.denominator;
  const quotient = numerator / ratio.numerator;
  const remainder = numerator % ratio.numerator;
  const rounded = quotient + (remainder * BigInt(2) >= ratio.numerator ? BigInt(1) : BigInt(0));
  return formatMilli(negative ? -rounded : rounded);
}
