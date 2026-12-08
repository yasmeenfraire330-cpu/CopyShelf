import { describe, expect, test } from "bun:test";

import { allowanceExhausted } from "../generation-allowance";

const base = { signedIn: true, isPro: false, used: 0, cap: 1 };

describe("allowanceExhausted (Generate stays disabled only when the allowance is certain to be gone)", () => {
  test("free account with its one free generation used → exhausted", () => {
    expect(allowanceExhausted({ ...base, used: 1, cap: 1 })).toBe(true);
  });

  test("free account that has not generated yet → not exhausted (button stays live)", () => {
    expect(allowanceExhausted({ ...base, used: 0, cap: 1 })).toBe(false);
  });

  test("Pro under the daily cap → not exhausted", () => {
    expect(allowanceExhausted({ signedIn: true, isPro: true, used: 99, cap: 100 })).toBe(false);
  });

  test("Pro at the daily cap → exhausted", () => {
    expect(allowanceExhausted({ signedIn: true, isPro: true, used: 100, cap: 100 })).toBe(true);
  });

  test("signed-out visitor → never exhausted (the server refuses and explains)", () => {
    expect(allowanceExhausted({ signedIn: false, isPro: false, used: 0, cap: 0 })).toBe(false);
  });

  test("signed-out with a stale counter → still not exhausted", () => {
    expect(allowanceExhausted({ signedIn: false, isPro: false, used: 5, cap: 5 })).toBe(false);
  });

  test("unknown usage (failed lookup) → never disabled on a guess", () => {
    expect(allowanceExhausted(null)).toBe(false);
    expect(allowanceExhausted(undefined)).toBe(false);
  });

  test("a zero or missing cap → not treated as exhausted", () => {
    expect(allowanceExhausted({ signedIn: true, isPro: false, used: 0, cap: 0 })).toBe(false);
  });

  test("a non-finite counter → not disabled", () => {
    expect(allowanceExhausted({ signedIn: true, isPro: false, used: Number.NaN, cap: 1 })).toBe(false);
  });
});
