// #605 (H2) — Firestore write budget lockstep: the mjs figures the trusted
// callables refuse with must be the app's own. If they drift, the UI would
// accept (or refuse) a different volume than the server commits — the port
// must not ship.
import { describe, expect, it } from "vitest";
import {
  CUT_FIXED_WRITES,
  MAX_TRANSACTION_WRITES,
  WITHDRAW_FIXED_WRITES,
  withdrawTooLarge,
} from "./pointOfSale";
import {
  ANNUL_FIXED_WRITES,
  CORRECTION_FIXED_WRITES,
  MAX_TRANSACTION_WRITES as MAX_PORT,
  CUT_FIXED_WRITES as CUT_PORT,
  WITHDRAW_FIXED_WRITES as WITHDRAW_PORT,
  withdrawTooLarge as withdrawTooLargePort,
} from "../../functions/src/firestoreBudget.mjs";

describe("firestoreBudget TS ↔ mjs lockstep (#605 H2)", () => {
  it("mismos límites y cargas fijas", () => {
    expect(MAX_PORT).toBe(MAX_TRANSACTION_WRITES);
    expect(CUT_PORT).toBe(CUT_FIXED_WRITES);
    expect(WITHDRAW_PORT).toBe(WITHDRAW_FIXED_WRITES);
  });

  it.each([
    [0, 0],
    [1, 498],
    [249, 250],
    [250, 250],
    [240, 260],
    [496, 3],
    [497, 3],
  ])("withdrawTooLarge(%i productos, %i entradas) coincide", (products, entries) => {
    expect(withdrawTooLargePort(products, entries)).toBe(withdrawTooLarge(products, entries));
  });

  it("las cargas fijas de anulación y corrección también viajan juntas", () => {
    expect(ANNUL_FIXED_WRITES).toBeLessThanOrEqual(CUT_FIXED_WRITES);
    expect(CORRECTION_FIXED_WRITES).toBeLessThanOrEqual(CUT_FIXED_WRITES);
  });
});
