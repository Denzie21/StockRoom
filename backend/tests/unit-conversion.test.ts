/// <reference types="node" />

import assert from "node:assert/strict";
import { test } from "node:test";
import { toBaseMilli, formatBaseMilli, formatInUnit, UnitConversionError } from "../src/services/unit-conversion";

const ratio = (n: number, d = 1) => ({ numerator: BigInt(n), denominator: BigInt(d) });
const base = ratio(1);

test("converts bags and kilograms without losing stock", () => {
  const received = toBaseMilli("100", ratio(50));
  const issued = toBaseMilli("-250", base);
  assert.equal(formatBaseMilli(received + issued), "4750.000");
  assert.equal(formatInUnit(received + issued, ratio(50)), "95.000");
});

test("converts fractional tonnes to exact kilograms", () => {
  assert.equal(formatBaseMilli(toBaseMilli("2.345678", ratio(1000))), "2345.678");
});

test("converts exact fractional ratios and signed quantities", () => {
  assert.equal(formatBaseMilli(toBaseMilli("3", ratio(1, 8))), "0.375");
  assert.equal(formatBaseMilli(toBaseMilli("-3", ratio(1, 8))), "-0.375");
});

test("adds decimal quantities using exact integer arithmetic", () => {
  assert.equal(formatBaseMilli(toBaseMilli("0.1", base) + toBaseMilli("0.2", base)), "0.300");
});

test("rejects quantities that would require rounding stored stock", () => {
  assert.throws(() => toBaseMilli("0.0001", base), UnitConversionError);
  assert.throws(() => toBaseMilli("1", ratio(1, 3)), UnitConversionError);
});

test("rejects invalid conversion ratios and malformed quantities", () => {
  for (const invalid of [ratio(0), ratio(1, 0), ratio(-1), ratio(1, -1)]) {
    assert.throws(() => toBaseMilli("1", invalid), UnitConversionError);
  }
  for (const invalid of ["", "1e3", "NaN", "Infinity", "1,000", "1.2.3"]) {
    assert.throws(() => toBaseMilli(invalid, base), UnitConversionError);
  }
});

test("rounds display values only without changing base stock", () => {
  const stock = toBaseMilli("1", base);
  assert.equal(formatInUnit(stock, ratio(3)), "0.333");
  assert.equal(formatInUnit(toBaseMilli("-0.001", base), ratio(2)), "-0.001");
  assert.equal(formatBaseMilli(stock), "1.000");
});

test("rejects quantities outside proposed storage precision", () => {
  assert.equal(formatBaseMilli(toBaseMilli("999999999999999.999", base)), "999999999999999.999");
  assert.throws(() => toBaseMilli("1000000000000000", base), UnitConversionError);
});
