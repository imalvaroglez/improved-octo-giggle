import { describe, expect, it } from "vitest";
import { cardObligations, distributionAvailability } from "./cardCycles";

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

  it("estado compartido $2,000 con negocio $800: la diferencia $1,200 queda SIN CLASIFICAR (ni deuda ni personal)", () => {
    const result = cardObligations({
      charges: [{ date: "2026-11-20", cents: 80000, kind: "purchase", paymentMethod: "credit_card" }],
      cardPayments: [],
      statementConfirmations: [{ period: "2026-11", businessCents: 200000 }],
    });
    const noviembre = result.cycles.find((cycle) => cycle.period === "2026-11")!;
    expect(noviembre.statementBusinessCents).toBe(200000);
    expect(noviembre.unclassifiedCents).toBe(120000);
    expect(result.unclassifiedTotalCents).toBe(120000);
    // La deuda de la tienda sigue siendo lo cargado a negocio, no el estado completo.
    expect(noviembre.pendingCents).toBe(80000);
    expect(result.notes.some((note) => note.includes("no es deuda de la tienda ni gasto personal"))).toBe(true);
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
