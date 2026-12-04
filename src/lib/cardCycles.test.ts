import { describe, expect, it } from "vitest";
import { cardObligations, distributionAvailability } from "./cardCycles";
import { purchaseCardCharges } from "./cardCycles";
import type { Purchase } from "../types";

// #632 — ciclos nominales de la tarjeta compartida y disponibilidad para
// reparto. El pago de tarjeta reduce deuda y caja, jamás la utilidad; la
// diferencia sin clasificar del estado no se atribuye a nadie.

describe("cardObligations (#632)", () => {
  it("compra de octubre y gasto de noviembre viven en SU ciclo; el pago de diciembre cubre octubre primero (FIFO)", () => {
    const result = cardObligations({
      charges: [
        { date: "2026-10-15", cents: 50000, kind: "purchase", paymentMethod: "credit_card" },
        { date: "2026-11-20", cents: 10000, kind: "expense", paymentMethod: "credit_card" },
      ],
      cardPayments: [{ date: "2026-12-05", cents: 50000 }],
    });
    const octubre = result.cycles.find((cycle) => cycle.period === "2026-10")!;
    const noviembre = result.cycles.find((cycle) => cycle.period === "2026-11")!;
    expect(octubre.businessChargedCents).toBe(50000);
    expect(octubre.paymentsCents).toBe(50000);
    expect(octubre.pendingCents).toBe(0);
    expect(noviembre.businessChargedCents).toBe(10000);
    expect(noviembre.paymentsCents).toBe(0);
    expect(noviembre.pendingCents).toBe(10000);
    expect(result.pendingObligationCents).toBe(10000);
  });

  it("estado de NEGOCIO confirmado $2,000 con tickets $800: la reserva conserva $2,000 y $1,200 queda SIN CLASIFICAR (ni deuda oculta ni personal)", () => {
    // r2 (hallazgo Testing): con el negocio del estado confirmado en $2,000,
    // la reserva refleja $2,000 mientras los tickets faltantes se identifican;
    // la diferencia $1,200 queda visible sin clasificar — no se atribuye a
    // nadie y no se duplica al identificar después (ver prueba r2).
    const result = cardObligations({
      charges: [{ date: "2026-11-20", cents: 80000, kind: "purchase", paymentMethod: "credit_card" }],
      cardPayments: [],
      statementConfirmations: [{ period: "2026-11", businessCents: 200000 }],
    });
    const noviembre = result.cycles.find((cycle) => cycle.period === "2026-11")!;
    expect(noviembre.statementBusinessCents).toBe(200000);
    expect(noviembre.unclassifiedCents).toBe(120000);
    expect(result.unclassifiedTotalCents).toBe(120000);
    expect(noviembre.pendingCents).toBe(200000);
    expect(result.notes.some((note) => note.includes("se conserva la reserva") && note.includes("no se atribuye a gastos personales"))).toBe(true);
  });

  it("si Fer sólo confirma el negocio identificado ($800 de un estado compartido mayor), la reserva es ese $800 confirmado", () => {
    const result = cardObligations({
      charges: [{ date: "2026-11-20", cents: 80000, kind: "purchase", paymentMethod: "credit_card" }],
      cardPayments: [],
      statementConfirmations: [{ period: "2026-11", businessCents: 80000 }],
    });
    const noviembre = result.cycles.find((cycle) => cycle.period === "2026-11")!;
    expect(noviembre.pendingCents).toBe(80000);
    expect(noviembre.unclassifiedCents).toBe(0);
  });

  it("los cargos personales marcados quedan fuera del adeudo de negocio, en su ciclo", () => {
    const result = cardObligations({
      charges: [{ date: "2026-11-20", cents: 80000, kind: "purchase", paymentMethod: "credit_card" }],
      cardPayments: [],
      personalCharges: [{ date: "2026-11-22", cents: 45000 }],
    });
    const noviembre = result.cycles.find((cycle) => cycle.period === "2026-11")!;
    expect(noviembre.personalCents).toBe(45000);
    expect(noviembre.businessChargedCents).toBe(80000);
  });

  it("cargos sin tarjeta no entran a los ciclos", () => {
    const result = cardObligations({
      charges: [
        { date: "2026-11-01", cents: 30000, kind: "purchase", paymentMethod: "cash" },
        { date: "2026-11-02", cents: 20000, kind: "expense" },
      ],
      cardPayments: [],
    });
    expect(result.cycles).toHaveLength(0);
    expect(result.pendingObligationCents).toBe(0);
  });
});

describe("distributionAvailability (#632)", () => {
  it("saldo $1,000 con obligación $700: ambos visibles y el sugerido queda restringido (no $1,000 libres)", () => {
    const view = distributionAvailability({
      registeredCashCents: 100000,
      pendingCardObligationCents: 70000,
    });
    expect(view.availableBeforeObligationsCents).toBe(100000);
    expect(view.suggestedMaxDistributionCents).toBe(30000);
    expect(view.restrictions.some((note) => note.includes("Obligación de tarjeta pendiente"))).toBe(true);
  });

  it("sin obligaciones no hay restricciones y el sugerido es el saldo registrado", () => {
    const view = distributionAvailability({ registeredCashCents: 100000, pendingCardObligationCents: 0 });
    expect(view.suggestedMaxDistributionCents).toBe(100000);
    expect(view.restrictions).toHaveLength(0);
  });
});

describe("cardObligations r2 — obligación confirmada, discrepancias y orden (#632, hallazgos Testing)", () => {
  it("separa el saldo compartido de la parte de negocio: $2,000 contiene $800 del negocio y $1,200 desconocidos", () => {
    const resultado = cardObligations({
      charges: [{ date: "2026-11-05", cents: 80000, kind: "purchase", paymentMethod: "credit_card" }],
      cardPayments: [],
      statementConfirmations: [{ period: "2026-11", businessCents: 80000, sharedCents: 200000 }],
    });
    const noviembre = resultado.cycles.find((cycle) => cycle.period === "2026-11")!;

    expect(noviembre.pendingCents).toBe(80000);
    expect(noviembre.sharedStatementCents).toBe(200000);
    expect(noviembre.sharedUnclassifiedCents).toBe(120000);
    expect(noviembre.personalCents).toBe(0);
  });

  it("una confirmación agregada sin tickets crea un ciclo y reserva los $700 confirmados", () => {
    const resultado = cardObligations({
      charges: [],
      cardPayments: [],
      statementConfirmations: [{ period: "2026-10", businessCents: 70000 }],
    });

    expect(resultado.cycles).toEqual([
      expect.objectContaining({
        period: "2026-10",
        businessChargedCents: 0,
        statementBusinessCents: 70000,
        unclassifiedCents: 70000,
        pendingCents: 70000,
      }),
    ]);
    expect(resultado.pendingObligationCents).toBe(70000);
    const availability = distributionAvailability({ registeredCashCents: 100000, pendingCardObligationCents: resultado.pendingObligationCents });
    expect(availability.suggestedMaxDistributionCents).toBe(30000);
  });

  it("distingue corte nominal, fecha límite confirmada y fecha efectiva del pago", () => {
    const result = cardObligations({
      charges: [],
      cardPayments: [{ date: "2026-12-04", cents: 20000 }],
      statementConfirmations: [{ period: "2026-10", businessCents: 70000, dueDate: "2026-12-05" }],
    });
    expect(result.cycles[0]).toEqual(expect.objectContaining({
      period: "2026-10", dueDate: "2026-12-05", paymentDates: ["2026-12-04"], pendingCents: 50000,
    }));
  });

  it("respeta un ciclo explícito sustentado por evidencia y reserva FIFO solo sin asignación", () => {
    const result = cardObligations({
      charges: [
        { date: "2026-10-10", cents: 50000, kind: "purchase", paymentMethod: "credit_card" },
        { date: "2026-11-10", cents: 50000, kind: "purchase", paymentMethod: "credit_card" },
      ],
      cardPayments: [{ date: "2026-12-01", cents: 50000, cyclePeriod: "2026-11", cycleEvidence: "Estado de noviembre" }],
    });
    expect(result.cycles.find((cycle) => cycle.period === "2026-10")?.pendingCents).toBe(50000);
    expect(result.cycles.find((cycle) => cycle.period === "2026-11")?.pendingCents).toBe(0);
  });

  it("cargos $500 con estado de negocio confirmado $800: la reserva refleja $800 y pagar $500 deja $300 pendientes", () => {
    const antes = cardObligations({
      charges: [{ date: "2026-11-05", cents: 50000, kind: "purchase", paymentMethod: "credit_card" }],
      cardPayments: [],
      statementConfirmations: [{ period: "2026-11", businessCents: 80000 }],
    });
    expect(antes.cycles.find((c) => c.period === "2026-11")!.pendingCents).toBe(80000);
    expect(antes.pendingObligationCents).toBe(80000);
    const despues = cardObligations({
      charges: [{ date: "2026-11-05", cents: 50000, kind: "purchase", paymentMethod: "credit_card" }],
      cardPayments: [{ date: "2026-12-01", cents: 50000 }],
      statementConfirmations: [{ period: "2026-11", businessCents: 80000 }],
    });
    expect(despues.cycles.find((c) => c.period === "2026-11")!.pendingCents).toBe(30000);
    expect(despues.pendingObligationCents).toBe(30000);
  });

  it("identificar DESPUÉS los tickets del estado confirmado no duplica la reserva", () => {
    const resultado = cardObligations({
      charges: [
        { date: "2026-11-05", cents: 50000, kind: "purchase", paymentMethod: "credit_card" },
        { date: "2026-11-18", cents: 30000, kind: "expense", paymentMethod: "credit_card" },
      ],
      cardPayments: [],
      statementConfirmations: [{ period: "2026-11", businessCents: 80000 }],
    });
    const noviembre = resultado.cycles.find((c) => c.period === "2026-11")!;
    expect(noviembre.businessChargedCents).toBe(80000);
    expect(noviembre.pendingCents).toBe(80000); // no 160000
    expect(noviembre.unclassifiedCents).toBe(0);
  });

  it("discrepancia NEGATIVA visible: cargos $1,000 contra estado confirmado $800 dejan −$200 por revisar", () => {
    const resultado = cardObligations({
      charges: [{ date: "2026-11-05", cents: 100000, kind: "purchase", paymentMethod: "credit_card" }],
      cardPayments: [],
      statementConfirmations: [{ period: "2026-11", businessCents: 80000 }],
    });
    const noviembre = resultado.cycles.find((c) => c.period === "2026-11")!;
    expect(noviembre.unclassifiedCents).toBe(-20000);
    expect(resultado.unclassifiedTotalCents).toBe(-20000);
    expect(resultado.notes.some((note) => note.includes("supera"))).toBe(true);
    // Los tickets existen: la reserva conservadora sigue en los cargos.
    expect(noviembre.pendingCents).toBe(100000);
  });

  it("los ciclos se listan del más reciente al más antiguo (los recientes primero)", () => {
    const resultado = cardObligations({
      charges: [
        { date: "2026-10-15", cents: 50000, kind: "purchase", paymentMethod: "credit_card" },
        { date: "2026-11-20", cents: 10000, kind: "expense", paymentMethod: "credit_card" },
      ],
      cardPayments: [],
    });
    expect(resultado.cycles.map((c) => c.period)).toEqual(["2026-11", "2026-10"]);
  });

  it("la reserva conserva el importe confirmado: nota explícita mientras falten tickets", () => {
    const resultado = cardObligations({
      charges: [{ date: "2026-11-05", cents: 50000, kind: "purchase", paymentMethod: "credit_card" }],
      cardPayments: [],
      statementConfirmations: [{ period: "2026-11", businessCents: 80000 }],
    });
    expect(resultado.notes.some((note) => note.includes("no lo duplica") || note.includes("no duplicar"))).toBe(true);
  });
});

describe("distributionAvailability r2 — fondos comprometidos (#632)", () => {
  it("resta también los repartos comprometidos sin pagar: $1,000 de caja, $0 tarjeta, $700 comprometidos → $300", () => {
    const view = distributionAvailability({
      registeredCashCents: 100000,
      pendingCardObligationCents: 0,
      pendingDistributionCents: 70000,
    });
    expect(view.suggestedMaxDistributionCents).toBe(30000);
    expect(view.restrictions.some((note) => note.includes("comprometidos"))).toBe(true);
  });
});

describe("purchaseCardCharges — clasificación por ticket (#632 r3, dictamen M1)", () => {
  it("la sonda del dictamen: compra $1,000 mitad tarjeta/efectivo obliga $500, no desaparece", () => {
    // Con métodos mixtos (#558) la compra NO tiene método de nivel compra;
    // antes de r3 los ciclos la descartaban completa (obligación $0 y
    // sugerido de reparto inflado con la caja completa).
    const mixed: Purchase = {
      id: "p1", storeId: "s1", date: "2026-12-01", supplierId: "sup1",
      totalConfirmed: 1000,
      tickets: [
        { id: "t1", subtotal: 500, totalConfirmed: 500, paymentMethod: "credit_card" },
        { id: "t2", subtotal: 500, totalConfirmed: 500, paymentMethod: "cash" },
      ],
    } as unknown as Purchase;
    const result = cardObligations({
      charges: purchaseCardCharges(mixed),
      cardPayments: [],
    });
    expect(result.cycles).toHaveLength(1);
    expect(result.cycles[0].businessChargedCents).toBe(50000);
    expect(result.pendingObligationCents).toBe(50000);
  });

  it("el mapa por ticket MANDA sobre el método propio del ticket; sin tickets habla el nivel compra", () => {
    const overridden: Purchase = {
      id: "p2", storeId: "s1", date: "2026-12-02", supplierId: "sup1",
      totalConfirmed: 800,
      tickets: [
        { id: "t1", subtotal: 800, totalConfirmed: 800, paymentMethod: "cash" },
      ],
      ticketPaymentMethods: { t1: "credit_card" },
    } as unknown as Purchase;
    expect(purchaseCardCharges(overridden)).toEqual([
      { date: "2026-12-02", cents: 80000, kind: "purchase", paymentMethod: "credit_card" },
    ]);

    const simple: Purchase = {
      id: "p3", storeId: "s1", date: "2026-12-03", supplierId: "sup1",
      totalConfirmed: 300, paymentMethod: "credit_card",
    } as unknown as Purchase;
    expect(purchaseCardCharges(simple)).toEqual([
      { date: "2026-12-03", cents: 30000, kind: "purchase", paymentMethod: "credit_card" },
    ]);
  });

  it("usa el método histórico de compra cuando los tickets no guardan método", () => {
    const legacy: Purchase = {
      id: "p4", storeId: "s1", date: "2026-12-04", supplierId: "sup1",
      totalConfirmed: 1000, paymentMethod: "credit_card",
      tickets: [
        { id: "t1", subtotal: 500, totalConfirmed: 500 },
        { id: "t2", subtotal: 500, totalConfirmed: 500 },
      ],
    } as unknown as Purchase;
    const result = cardObligations({ charges: purchaseCardCharges(legacy), cardPayments: [] });
    expect(result.pendingObligationCents).toBe(100000);
  });

  it("calcula lo no clasificado del negocio sin restar cargos personales", () => {
    const result = cardObligations({
      charges: [{ date: "2026-12-04", cents: 80000, kind: "purchase", paymentMethod: "credit_card" }],
      personalCharges: [{ date: "2026-12-04", cents: 50000 }],
      cardPayments: [],
      statementConfirmations: [{ period: "2026-12", businessCents: 80000 }],
    });
    expect(result.cycles[0].unclassifiedCents).toBe(0);
  });
});
