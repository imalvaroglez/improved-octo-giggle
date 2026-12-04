import { describe, expect, it } from "vitest";
import {
  INHERITED_DEPOSIT_PAYMENT_ID,
  buildAdjustmentRecord,
  buildPaymentRecord,
  docReceivedCents,
  inheritedDepositRecord,
  maxAdjustmentSubtractCents,
  mergePayments,
  orderMoneyAfterPayments,
  orderPaymentsFor,
  paymentSummary,
  paymentOperationErrorMessage,
  paymentsCents,
  signedAmountCents,
  todayIsoMexicoCity,
} from "./payments";
import type { Order, OrderPayment } from "../../types";
import { orderTotals } from "../../lib/orders";

const order = (overrides: Partial<Order> = {}): Order => ({
  id: "o1",
  storeId: "s1",
  customerId: "c1",
  items: [{ lineId: "l1", productName: "Arracada", quantity: 1, unitPrice: 1000, subtotal: 1000 }],
  deposit: 0,
  orderStatus: "confirmed",
  paymentStatus: "unpaid",
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  ...overrides,
});

const payment = (overrides: Partial<OrderPayment> = {}): OrderPayment => ({
  id: "p1",
  orderId: "o1",
  storeId: "s1",
  date: "2026-11-01",
  method: "cash",
  kind: "payment",
  amount: 200,
  createdAt: "2026-11-01T12:00:00.000Z",
  createdBy: "u1",
  ...overrides,
});

describe("building a payment record from the form", () => {
  it("coerces the raw amount through parseAmount and keeps the stable intent id", () => {
    const record = buildPaymentRecord(
      order(),
      { kind: "payment", id: "pay_a", method: "cash", amountText: " $1,010 " },
      "u1",
      "2026-11-02T10:00:00.000Z"
    );
    expect(record).toMatchObject({
      id: "pay_a",
      orderId: "o1",
      storeId: "s1",
      method: "cash",
      kind: "payment",
      amount: 1010,
      date: "2026-11-02",
      createdBy: "u1",
    });
  });

  it("accepts transfer with an explicit reception date and an optional note", () => {
    const record = buildPaymentRecord(
      order(),
      { kind: "payment", id: "pay_b", method: "transfer", date: "2026-10-31", amountText: "1010", note: " SPEI " },
      "u1",
      "2026-11-02T10:00:00.000Z"
    );
    expect(record.amount).toBe(1010);
    expect(record.date).toBe("2026-10-31");
    expect(record.note).toBe("SPEI");
  });

  it("rejects an empty or unparseable amount", () => {
    for (const bad of ["", "  ", "abc"]) {
      expect(() =>
        buildPaymentRecord(order(), { kind: "payment", id: "p", method: "cash", amountText: bad }, "u1")
      ).toThrow(/monto/i);
    }
  });

  it("rejects zero and negative payment amounts (those are adjustments, not cobros)", () => {
    for (const bad of ["0", "-50"]) {
      expect(() =>
        buildPaymentRecord(order(), { kind: "payment", id: "p", method: "cash", amountText: bad }, "u1")
      ).toThrow(/mayor a cero/i);
    }
  });

  it("rejects an invalid method and a malformed date without inventing data", () => {
    expect(() =>
      buildPaymentRecord(
        order(),
        { kind: "payment", id: "p", method: "unknown" as unknown as "cash", amountText: "10" },
        "u1"
      )
    ).toThrow(/método/i);
    expect(() =>
      buildPaymentRecord(order(), { kind: "payment", id: "p", method: "cash", date: "31-12-2026", amountText: "10" }, "u1")
    ).toThrow(/fecha/i);
  });
});

describe("received and balance (issue #123 case)", () => {
  it("$1,010 transfer + $200 cash keeps $1,210 received and the exact balance", () => {
    const o = order(); // total $1,000
    const payments = [
      payment({ id: "p1", method: "transfer", amount: 1010, date: "2026-10-31", createdAt: "2026-10-31T12:00:00.000Z" }),
      payment({ id: "p2", method: "cash", amount: 200, date: "2026-11-01" }),
    ];
    const summary = paymentSummary({ ...o, items: [{ lineId: "l1", productName: "Caja adviento", quantity: 1, unitPrice: 1500, subtotal: 1500 }] }, payments);
    expect(summary.totalCents).toBe(150000);
    expect(summary.receivedCents).toBe(121000);
    expect(summary.balanceCents).toBe(29000);
  });

  it("$400 over a $1,000 order leaves a $600 balance", () => {
    const summary = paymentSummary(order(), [payment({ amount: 400 })]);
    expect(summary.totalCents).toBe(100000);
    expect(summary.receivedCents).toBe(40000);
    expect(summary.balanceCents).toBe(60000);
  });

  it("sums in exact cents — never floating point", () => {
    const payments = [payment({ amount: 0.1 }), payment({ amount: 0.2 })];
    expect(paymentsCents(payments)).toBe(30);
  });

  it("ignores corrupt non-finite amounts instead of writing NaN", () => {
    const payments = [payment({ amount: Number.NaN }), payment({ amount: 5 })];
    expect(paymentsCents(payments)).toBe(500);
  });

  it("treats an amount beyond safe cents precision as corrupt (excluded, no RangeError)", () => {
    // #168 F5: a garbage stored amount must never crash the render with the
    // RangeError orderAmountCents throws — it is excluded, like any corrupt data.
    const payments = [payment({ amount: 9.5e13 }), payment({ amount: 5 })];
    expect(paymentsCents(payments)).toBe(500);
  });
});

describe("doc-level money truth (#168: the accumulator on the order document)", () => {
  it("docReceivedCents reads the accumulator — no session records involved", () => {
    expect(docReceivedCents(order({ paymentsReceivedCents: 150000 }))).toBe(150000);
  });

  it("an unmaterialized legacy deposit still counts on top of the accumulator", () => {
    expect(docReceivedCents(order({ deposit: 400, paymentsReceivedCents: 10000 }))).toBe(50000);
  });

  it("once materialized (marker set) the deposit is never counted twice", () => {
    // The accumulator already contains the inherited record's cents.
    expect(docReceivedCents(order({ deposit: 400, paymentsReceivedCents: 50000, inheritedDepositMaterialized: true }))).toBe(50000);
  });

  it("absent accumulator + zero deposit reads as zero; corrupt fields read as zero, never NaN", () => {
    expect(docReceivedCents(order())).toBe(0);
    expect(docReceivedCents(order({ paymentsReceivedCents: Number.NaN, deposit: Number.NaN }))).toBe(0);
  });

  it("orderMoneyAfterPayments adds the saved cents and flips the materialization marker once", () => {
    const money = orderMoneyAfterPayments(order({ deposit: 400 }), 20000, true);
    expect(money).toEqual({ paymentsReceivedCents: 20000, inheritedDepositMaterialized: true });
    // A later abono adds on top; the marker stays set.
    const later = orderMoneyAfterPayments({ paymentsReceivedCents: 20000, inheritedDepositMaterialized: true }, 10000, false);
    expect(later).toEqual({ paymentsReceivedCents: 30000, inheritedDepositMaterialized: true });
    // No inherited materialization → the marker is not invented.
    expect(orderMoneyAfterPayments(order(), 10000, false)).toEqual({ paymentsReceivedCents: 10000 });
  });
});

describe("total changes with registered payments (decision iv)", () => {
  it("keeps the payments intact and recomputes the balance against the new total", () => {
    const payments = [payment({ amount: 400 })];
    // The total drops to $300 after the edit; the $400 stays as evidence.
    const lowered = paymentSummary(
      order({ items: [{ lineId: "l1", productName: "Arracada", quantity: 1, unitPrice: 300, subtotal: 300 }] }),
      payments
    );
    expect(lowered.receivedCents).toBe(40000);
    expect(lowered.balanceCents).toBe(-10000); // a favor de la clienta
    expect(lowered.records).toHaveLength(1);
  });
});

describe("favor side nets like the customer card (#357: stale «A favor» in Cobros)", () => {
  const incident = (refundOwedCents: number) =>
    [{
      id: "inc1",
      productName: "Arracada",
      quantity: 1,
      reason: "Defecto de fábrica",
      originalUnitPriceCents: 100000,
      resolution: { kind: "refund", refundOwedCents },
      events: [],
    }] as Order["incidents"];

  it("a surplus fully consumed by a sister order reads $0 — the real Fernanda case", () => {
    // Total $1,460, paid $1,550 ($90 extra) and the sister order consumed
    // those $90: the customer card and ticket show $0 available; Cobros must
    // agree (orderTotals parity is asserted at the bottom of this block).
    const o = order({
      items: [{ lineId: "l1", productName: "Reloj", quantity: 1, unitPrice: 1460, subtotal: 1460 }],
      paymentsReceivedCents: 155000,
      creditConsumedCents: 9000,
    });
    const summary = paymentSummary(o, []);
    expect(summary.balanceCents).toBe(0);
    expect(orderTotals(o).availableCredit).toBe(0);
  });

  it("partial consumption keeps only the unconsumed surplus as favor", () => {
    const summary = paymentSummary(order({ paymentsReceivedCents: 120000, creditConsumedCents: 5000 }), []);
    expect(summary.balanceCents).toBe(-15000);
  });

  it("a refund committed to the clienta is not available credit either", () => {
    const summary = paymentSummary(order({ paymentsReceivedCents: 120000, incidents: incident(2500) }), []);
    expect(summary.balanceCents).toBe(-17500);
  });

  it("consumption never touches the owed side", () => {
    const summary = paymentSummary(order({ paymentsReceivedCents: 40000, creditAppliedCents: 20000, creditConsumedCents: 30000 }), []);
    expect(summary.balanceCents).toBe(40000);
  });

  it("an applied-credit overshoot mints no favor here (its ledger lives on the sister order)", () => {
    // $1,000 total, $600 received, $500 applied: the applied-credit overshoot
    // does NOT mint favor on THIS order.
    const summary = paymentSummary(order({ paymentsReceivedCents: 60000, creditAppliedCents: 50000 }), []);
    expect(summary.balanceCents).toBe(0);
  });

  it("corrupt consumption fields (floats, negatives) are ignored — never NaN nor phantom debts", () => {
    const corrupt = paymentSummary(order({ paymentsReceivedCents: 120000, creditConsumedCents: Number.NaN }), []);
    expect(corrupt.balanceCents).toBe(-20000);
    const negative = paymentSummary(order({ paymentsReceivedCents: 120000, creditConsumedCents: -5000 }), []);
    expect(negative.balanceCents).toBe(-20000);
  });

  it("exact payment (received == total) reads a neutral $0 — and the favor side equals orderTotals().availableCredit across the matrix", () => {
    // Exact payment: neither owed nor favor.
    const exact = paymentSummary(order({ paymentsReceivedCents: 100000 }), []);
    expect(exact.balanceCents).toBe(0);

    // Direct equivalence contract (#357): every netting input combination
    // produces the SAME available figure as the card/ticket read model.
    const surplus = (received: number, consumed: number, refundOwed: number) =>
      order({
        paymentsReceivedCents: received,
        ...(consumed ? { creditConsumedCents: consumed } : {}),
        ...(refundOwed
          ? {
              incidents: [{
                id: "inc1", productName: "Arracada", quantity: 1, reason: "Defecto",
                originalUnitPriceCents: 100000,
                resolution: { kind: "refund", refundOwedCents: refundOwed },
                events: [],
              }] as Order["incidents"],
            }
          : {}),
      });
    const cases: Array<[number, number, number]> = [
      [120000, 0, 0], [120000, 5000, 0], [155000, 9000, 0],
      [120000, 0, 2500], [120000, 5000, 2500], [120000, 30000, 0],
    ];
    for (const [received, consumed, refundOwed] of cases) {
      const doc = surplus(received, consumed, refundOwed);
      const summary = paymentSummary(doc, []);
      const totals = orderTotals(doc);
      expect(Math.max(0, -summary.balanceCents)).toBe(totals.availableCredit * 100);
    }
  });
});

describe("adjustments keep the evidence (decision iii)", () => {
  it("builds a refund with the operator-supplied method, effective date and required note", () => {
    const record = buildAdjustmentRecord(order(), { kind: "adjustment", id: "adj1", direction: "subtract", amountText: "150", method: "transfer", date: "2026-11-01", note: " Devolución por transferencia " }, "u1", "2026-11-02T10:00:00.000Z");
    expect(record).toMatchObject({ id: "adj1", kind: "adjustment", method: "transfer", amount: -150, note: "Devolución por transferencia", date: "2026-11-01" });
  });

  it("rejects a zero adjustment or one without a note", () => {
    const refund = { kind: "adjustment" as const, id: "a", direction: "subtract" as const, amountText: "10", method: "cash" as const, date: "2026-11-02", note: "motivo" };
    expect(() => buildAdjustmentRecord(order(), { ...refund, amountText: "0" }, "u1")).toThrow(/cero/i);
    expect(() => buildAdjustmentRecord(order(), { ...refund, note: "  " }, "u1")).toThrow(/motivo/i);
  });

  it("rejects a refund without an explicit method or effective date", () => {
    const missingMethod = { kind: "adjustment" as const, id: "a", direction: "subtract" as const, amountText: "10", date: "2026-11-02", note: "Devolución" };
    const missingDate = { ...missingMethod, method: "cash" as const, date: "" };
    expect(() => buildAdjustmentRecord(order(), missingMethod as never, "u1", "2026-11-02T10:00:00.000Z")).toThrow(/método/i);
    expect(() => buildAdjustmentRecord(order(), missingDate, "u1", "2026-11-02T10:00:00.000Z")).toThrow(/fecha/i);
  });

  it("rejects an impossible or future refund date", () => {
    const refund = { kind: "adjustment" as const, id: "a", direction: "subtract" as const, amountText: "10", method: "cash" as const, date: "2026-02-30", note: "Devolución" };
    expect(() => buildAdjustmentRecord(order(), refund, "u1", "2026-11-02T10:00:00.000Z")).toThrow(/fecha/i);
    expect(() => buildAdjustmentRecord(order(), { ...refund, date: "2026-11-03" }, "u1", "2026-11-02T10:00:00.000Z")).toThrow(/futura/i);
  });

  it("compares a refund date with the operator's local calendar day near midnight UTC", () => {
    const previousTimeZone = process.env.TZ;
    process.env.TZ = "America/Mexico_City";
    try {
      const tomorrowInMexico = { kind: "adjustment" as const, id: "a", direction: "subtract" as const, amountText: "10", method: "cash" as const, date: "2026-12-04", note: "Devolución" };
      expect(() => buildAdjustmentRecord(order(), tomorrowInMexico, "u1", "2026-12-04T01:00:00.000Z")).toThrow(/futura/i);
    } finally {
      if (previousTimeZone === undefined) delete process.env.TZ;
      else process.env.TZ = previousTimeZone;
    }
  });

  it("keeps the historical unknown method for positive adjustments", () => {
    const record = buildAdjustmentRecord(order(), { kind: "adjustment", id: "adj2", direction: "add", amountText: "10", note: "Corrección" }, "u1", "2026-11-02T10:00:00.000Z");
    expect(record).toMatchObject({ kind: "adjustment", method: "unknown", amount: 10, date: "2026-11-02" });
  });

  it("a refund subtracts from received without deleting any record", () => {
    const payments = [payment({ amount: 400 }), payment({ id: "adj", kind: "adjustment", amount: -150, note: "Devolución", method: "unknown", date: undefined, createdAt: "2026-11-03T12:00:00.000Z" })];
    const summary = paymentSummary(order(), payments);
    expect(summary.receivedCents).toBe(25000);
    expect(summary.balanceCents).toBe(75000);
    expect(summary.records).toHaveLength(2);
    expect(summary.records.map((p) => p.id)).toEqual(["p1", "adj"]);
  });
});

describe("inherited deposit (decision i)", () => {
  it("an unmaterialized legacy deposit counts as received, flagged as pending", () => {
    const summary = paymentSummary(order({ deposit: 400 }), []);
    expect(summary.receivedCents).toBe(40000);
    expect(summary.inheritedPendingCents).toBe(40000);
    expect(summary.records).toHaveLength(0);
  });

  it("builds the inherited record with the operator-supplied date/method (PO 2026-11-03)", () => {
    const record = inheritedDepositRecord("o1", "s1", 400, "u1", { method: "cash", date: "2026-10-20" }, "2026-11-02T10:00:00.000Z");
    expect(record).toMatchObject({
      id: INHERITED_DEPOSIT_PAYMENT_ID,
      orderId: "o1",
      storeId: "s1",
      date: "2026-10-20",
      method: "cash",
      kind: "payment",
      amount: 400,
    });
  });

  it("rejects materialization without a real method or a valid date", () => {
    expect(() => inheritedDepositRecord("o1", "s1", 400, "u1", { method: "unknown" as unknown as "cash", date: "2026-10-20" })).toThrow(/método del anticipo/i);
    expect(() => inheritedDepositRecord("o1", "s1", 400, "u1", { method: "cash", date: "" })).toThrow(/fecha del anticipo/i);
    expect(() => inheritedDepositRecord("o1", "s1", 400, "u1", { method: "cash", date: "20-10-2026" })).toThrow(/fecha del anticipo/i);
  });

  it("rejects a future effective date for an already received inherited deposit", () => {
    expect(() => inheritedDepositRecord(
      "o1", "s1", 400, "u1", { method: "cash", date: "2026-11-03" }, "2026-11-02T12:00:00.000Z"
    )).toThrow(/fecha del anticipo no puede ser futura/i);
  });

  it("uses Mexico City calendar date for the future-date boundary", () => {
    expect(todayIsoMexicoCity(new Date("2026-12-05T05:30:00.000Z"))).toBe("2026-12-04");
    expect(() => inheritedDepositRecord(
      "o1", "s1", 400, "u1", { method: "cash", date: "2026-99-99" }, "2026-11-02T12:00:00.000Z"
    )).toThrow(/Captura la fecha del anticipo/i);
  });

  it("returns null for a zero deposit so nothing phantom is registered", () => {
    expect(inheritedDepositRecord("o1", "s1", 0, "u1", { method: "cash", date: "2026-10-20" })).toBeNull();
  });

  it("once materialized, the deposit counts once — never twice", () => {
    const inherited = payment({
      id: INHERITED_DEPOSIT_PAYMENT_ID,
      method: "unknown",
      amount: 400,
      date: undefined,
      createdAt: "2026-11-01T00:00:00.000Z",
    });
    const more = payment({ id: "p2", amount: 100, createdAt: "2026-11-02T00:00:00.000Z" });
    const summary = paymentSummary(order({ deposit: 400 }), [inherited, more]);
    expect(summary.inheritedPendingCents).toBe(0);
    expect(summary.receivedCents).toBe(50000); // 400 inherited + 100, not 900
  });
});

describe("mensajes de error de movimientos de dinero", () => {
  it("traduce una respuesta perdida a una comprobación del historial antes de reintentar", () => {
    const error = Object.assign(new Error("internal [0]"), { code: "functions/internal" });
    expect(paymentOperationErrorMessage(error)).toMatch(/No pudimos confirmar el resultado.*revisa los cobros guardados antes de reintentar/i);
  });

  it("conserva los errores de negocio claros que ya orientan a la operadora", () => {
    expect(paymentOperationErrorMessage(new Error("La fecha del anticipo no puede ser futura.")))
      .toBe("La fecha del anticipo no puede ser futura.");
  });

  it("traduce una denegación sin filtrar el mensaje técnico del SDK", () => {
    const error = Object.assign(new Error("PERMISSION_DENIED [7]"), { code: "functions/permission-denied" });
    expect(paymentOperationErrorMessage(error)).toBe("No tienes permiso para completar esta operación.");
  });
});

describe("store isolation", () => {
  it("payments never cross stores or orders", () => {
    const mine = payment({ id: "mine", orderId: "o1", storeId: "s1", amount: 100 });
    const foreignStore = payment({ id: "f1", orderId: "o1", storeId: "s2", amount: 999 });
    const foreignOrder = payment({ id: "f2", orderId: "o2", storeId: "s1", amount: 888 });
    const scoped = orderPaymentsFor([mine, foreignStore, foreignOrder], "o1", "s1");
    expect(scoped.map((p) => p.id)).toEqual(["mine"]);
  });

  it("a foreign payment never reaches another order's summary", () => {
    const summary = paymentSummary(order(), [payment({ orderId: "o2", storeId: "s1", amount: 999 })]);
    expect(summary.receivedCents).toBe(0);
  });
});

describe("merging loaded payments", () => {
  it("dedupes by id, replacing instead of duplicating", () => {
    const a = payment({ id: "p1", amount: 100 });
    const b = payment({ id: "p2", amount: 200 });
    const replaced = payment({ id: "p1", amount: 150 });
    expect(mergePayments([a, b], [replaced, b])).toEqual([replaced, b]);
    const fresh = payment({ id: "p3", amount: 300 });
    expect(mergePayments([a, b], [fresh])).toHaveLength(3);
  });
});


describe("safe transactional payment totals (#171)", () => {
  it("normalizes sub-cent negative amounts to integer zero for Firestore", () => {
    expect(Object.is(signedAmountCents(-1e-7), -0)).toBe(false);
  });
  it("rejects overflow rather than persisting an imprecise balance", () => {
    expect(() => orderMoneyAfterPayments({ paymentsReceivedCents: Number.MAX_SAFE_INTEGER }, 1, false)).toThrow(RangeError);
  });
  it("rejects corrupt accumulated cents and fractional deltas instead of silently repairing money", () => {
    for (const acc of [Number.NaN, Number.POSITIVE_INFINITY, 0.5]) {
      expect(() => orderMoneyAfterPayments({ paymentsReceivedCents: acc }, 100, false)).toThrow(RangeError);
    }
    expect(() => orderMoneyAfterPayments({}, 0.5, false)).toThrow(RangeError);
  });
});


describe("canonical balance while receipt details load", () => {
  it("keeps received money from the order instead of showing zero for an empty session", () => {
    expect(paymentSummary(order({ paymentsReceivedCents: 40000 }), []).receivedCents).toBe(40000);
  });
});


describe("explicit adjustment direction (#218)", () => {
  it("subtracts a positive amount", () => {
    expect(buildAdjustmentRecord(order(), { kind: "adjustment", id: "a", direction: "subtract", amountText: "150", method: "cash", date: "2026-11-02", note: "Devolución" }, "u1", "2026-11-02T10:00:00.000Z").amount).toBe(-150);
  });
  it("adds a positive amount", () => {
    expect(buildAdjustmentRecord(order(), { kind: "adjustment", id: "a", direction: "add", amountText: "80", note: "Corrección" }, "u1").amount).toBe(80);
  });
  it.each(["-150", "+80", "0", "-0", "1-2"])("rejects signed or nonpositive input %s", (amountText) => {
    expect(() => buildAdjustmentRecord(order(), { kind: "adjustment", id: "a", direction: "subtract", amountText, method: "cash", date: "2026-11-02", note: "Corrección" }, "u1", "2026-11-02T10:00:00.000Z")).toThrow();
  });
});


describe("#270 subtract cap bound", () => {
  it("the cap is the accumulator clamped at zero, never the pending deposit", () => {
    expect(maxAdjustmentSubtractCents({ paymentsReceivedCents: 10000 })).toBe(10000);
    expect(maxAdjustmentSubtractCents({ paymentsReceivedCents: 0 })).toBe(0);
    expect(maxAdjustmentSubtractCents({ paymentsReceivedCents: -50000 })).toBe(0);
    expect(maxAdjustmentSubtractCents({})).toBe(0);
    // The unmaterialized deposit is received money but NOT in the accumulator:
    // its repair path is the deposit flow, so it does not widen the cap.
    expect(maxAdjustmentSubtractCents({ deposit: 500 })).toBe(0);
    expect(maxAdjustmentSubtractCents({ deposit: 500, paymentsReceivedCents: 30000 })).toBe(30000);
  });
  it("corrupt accumulator values read as zero, never NaN", () => {
    expect(maxAdjustmentSubtractCents({ paymentsReceivedCents: Number.NaN })).toBe(0);
    expect(maxAdjustmentSubtractCents({ paymentsReceivedCents: Number.POSITIVE_INFINITY })).toBe(0);
    expect(maxAdjustmentSubtractCents({ paymentsReceivedCents: "20000" as unknown as number })).toBe(0);
  });

  it("keeps committed incident refunds and consumed credit unavailable on a cancelled order", () => {
    const incident: NonNullable<Order["incidents"]>[number] = {
      id: "incident-refund-25",
      productName: "Anillo",
      quantity: 1,
      reason: "Pieza dañada",
      originalUnitPriceCents: 2500,
      resolution: { kind: "refund", saleAdjustmentUnitCents: 2500, refundOwedCents: 2500, destination: "refund_pending" },
      events: [{ id: "incident-confirmed", at: "2026-11-02T12:00:00.000Z", by: "u1", kind: "confirmed", detail: { refundExecutedCents: 2500 } }],
    };
    expect(maxAdjustmentSubtractCents(order({ orderStatus: "cancelled", paymentsReceivedCents: 10000, incidents: [incident] }))).toBe(7500);
    expect(maxAdjustmentSubtractCents(order({ orderStatus: "cancelled", paymentsReceivedCents: 10000, creditConsumedCents: 3000, incidents: [incident] }))).toBe(4500);
  });
});

describe("#455/#458 r4 — materializar el anticipo ES el cobro (una sola entrada)", () => {
  it("pedido con deposit 1500: registrar un cobro de 1500 cuenta UNA vez (marcador evita el doble conteo)", () => {
    // After the tx: one record of $1,500 (the caller's, now the deposit's
    // materialization) + inheritedDepositMaterialized=true → docReceivedCents
    // must NOT add the deposit again.
    const after = order({
      deposit: 1500,
      paymentsReceivedCents: 150000,
      inheritedDepositMaterialized: true,
    });
    expect(docReceivedCents(after)).toBe(150000);
  });

  it("sin el marcador, el depósito sigue sumándose (comportamiento legado intacto)", () => {
    const legacy = order({ deposit: 1500, paymentsReceivedCents: 0 });
    expect(docReceivedCents(legacy)).toBe(150000);
  });

  it("orderMoneyAfterPayments marca materializado cuando la llamada lo dice", () => {
    const money = orderMoneyAfterPayments(order({ deposit: 1500, paymentsReceivedCents: 0 }), 150000, true);
    expect(money.paymentsReceivedCents).toBe(150000);
    expect(money.inheritedDepositMaterialized).toBe(true);
  });
});

describe("#219 Cobros — contratos de captura (auditoría del flujo)", () => {
  const FUTURE = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

  it("rechaza una fecha de recepción futura (el dinero ya fue recibido)", () => {
    expect(() =>
      buildPaymentRecord(order(), { kind: "payment", id: "pay_f", method: "cash", date: FUTURE, amountText: "100" }, "u1")
    ).toThrow(/futura/);
  });

  it("acecha la fecha de HOY sin ambigüedad (borde exacto)", () => {
    const now = new Date().toISOString();
    const record = buildPaymentRecord(order(), { kind: "payment", id: "pay_h", method: "cash", date: now.slice(0, 10), amountText: "100" }, "u1", now);
    expect(record.date).toBe(now.slice(0, 10));
  });

  it("acepta montos grandes VÁLIDOS de dos decimales (regresión H1 del dictamen: 131072.02 / 262144.10)", () => {
    for (const amountText of ["131072.02", "262144.10", "1000000.99"]) {
      expect(() =>
        buildPaymentRecord(order(), { kind: "payment", id: `pay_big_${amountText}`, method: "cash", amountText }, "u1")
      ).not.toThrow();
    }
    expect(() =>
      buildAdjustmentRecord(order(), { kind: "adjustment", id: "adj_big", direction: "subtract", amountText: "131072.02", method: "cash", date: "2026-11-02", note: "x" }, "u1", "2026-11-02T10:00:00.000Z")
    ).not.toThrow();
  });

  it("rechaza precisión menor al centavo (0.001) con mensaje claro, también en ajustes", () => {
    expect(() =>
      buildPaymentRecord(order(), { kind: "payment", id: "pay_p", method: "cash", amountText: "0.001" }, "u1")
    ).toThrow(/centavos|decimales/);
    expect(() =>
      buildAdjustmentRecord(order(), { kind: "adjustment", id: "adj_p", direction: "subtract", amountText: "0.001", method: "cash", date: "2026-11-02", note: "x" }, "u1", "2026-11-02T10:00:00.000Z")
    ).toThrow(/centavos|decimales/);
  });
});
