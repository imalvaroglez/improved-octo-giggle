import { describe, expect, it } from "vitest";
import {
  incidentClosedNoChange,
  incidentEvidenceError,
  incidentState,
  incidentsRefundPendingCents,
  incidentsSaleAdjustmentCents,
} from "./incidents";
import { incidentsRefundCommittedCents, incidentsRefundExecutedCents } from "../../lib/orderMoney";
import type { OrderIncident } from "../../types";

const ev = (kind: OrderIncident["events"][number]["kind"], id: string, detail?: Record<string, string | number>) => ({
  id, kind, at: `2026-11-0${id.length}T10:00:00Z`, by: "fer", ...(detail ? { detail } : {}),
});

const base = (extra: Partial<OrderIncident> = {}): OrderIncident => ({
  id: "inc1", productId: "p1", productName: "Anillo", quantity: 1,
  reason: "Piedra fallada", originalUnitPriceCents: 12000,
  events: [ev("opened", "e1")], ...extra,
});

describe("incidentState (hechos, no trámite)", () => {
  it("recién abierta: pieza con la clienta, sin resolución", () => {
    const state = incidentState(base());
    expect(state.opened).toBe(true);
    expect(state.resolution).toBeUndefined();
    expect(state.pieceLocation).toBe("with_customer");
    expect(state.confirmed).toBe(false);
  });

  it("resolución acordada sin confirmar sigue dejando la pieza con la clienta", () => {
    const state = incidentState(base({
      resolution: { kind: "replacement_equivalent" },
      events: [ev("opened", "e1"), ev("resolution_agreed", "e2")],
    }));
    expect(state.resolution?.kind).toBe("replacement_equivalent");
    expect(state.pieceLocation).toBe("with_customer");
    expect(state.confirmed).toBe(false);
  });

  it("confirmada: pieza dañada en cuarentena no vendible", () => {
    const state = incidentState(base({
      resolution: { kind: "replacement_equivalent" },
      events: [ev("opened", "e1"), ev("resolution_agreed", "e2"), ev("confirmed", "e33", { quarantined: 1, replacementOut: 1 })],
    }));
    expect(state.confirmed).toBe(true);
    expect(state.pieceLocation).toBe("quarantined");
    expect(state.quarantinedQuantity).toBe(1);
  });

  it("acciones posteriores: reparar NO libera; autorizar venta sí (r2)", () => {
    const repaired = incidentState(base({
      resolution: { kind: "replacement_equivalent" },
      events: [ev("opened", "e1"), ev("resolution_agreed", "e2"), ev("confirmed", "e33"), ev("repaired", "e4")],
    }));
    expect(repaired.pieceLocation).toBe("repaired_held");
    expect(repaired.quarantinedQuantity).toBeGreaterThan(0); // sigue retenida
    const released = incidentState(base({
      resolution: { kind: "replacement_equivalent" },
      events: [ev("opened", "e1"), ev("resolution_agreed", "e2"), ev("confirmed", "e33"), ev("repaired", "e4"), ev("returned_to_sale", "e5")],
    }));
    expect(released.pieceLocation).toBe("back_in_stock");
    const off = incidentState(base({
      resolution: { kind: "replacement_equivalent" },
      events: [ev("opened", "e1"), ev("resolution_agreed", "e2"), ev("confirmed", "e33"), ev("written_off", "e4")],
    }));
    expect(off.pieceLocation).toBe("written_off");
  });

  it("reparar no libera si antes no se confirmó la recepción", () => {
    const state = incidentState(base({ events: [ev("opened", "e1"), ev("repaired", "e2")] }));
    expect(state.pieceLocation).toBe("with_customer"); // el hecho no procedió
  });
});

describe("efectos de dinero derivados (#203 sin segundo saldo)", () => {
  const cents = (n: number) => n;

  it("reemplazo equivalente: cero ajuste a la venta", () => {
    const inc = base({ resolution: { kind: "replacement_equivalent" }, replacement: { productId: "p1", productName: "Anillo", unitPriceCents: cents(12000), unitCostCents: cents(5000), chargeDifference: false } });
    expect(incidentsSaleAdjustmentCents([inc])).toBe(0);
  });

  it("mejora $120 → $160 cobrando la diferencia: +$40 al total efectivo", () => {
    const inc = base({ resolution: { kind: "replacement_with_difference" }, replacement: { productId: "p2", productName: "Aro", unitPriceCents: cents(16000), unitCostCents: cents(6000), chargeDifference: true } });
    expect(incidentsSaleAdjustmentCents([inc])).toBe(4000);
  });

  it("mejora absorbida por la tienda: la venta no cambia", () => {
    const inc = base({ resolution: { kind: "replacement_with_difference" }, replacement: { productId: "p2", productName: "Aro", unitPriceCents: cents(16000), unitCostCents: cents(6000), chargeDifference: false } });
    expect(incidentsSaleAdjustmentCents([inc])).toBe(0);
  });

  it("cambio a menor precio $120 → $90: −$30 al total efectivo (excedente para la clienta)", () => {
    const inc = base({ resolution: { kind: "replacement_with_difference" }, replacement: { productId: "p2", productName: "Aro", unitPriceCents: cents(9000), unitCostCents: cents(4000), chargeDifference: true } });
    expect(incidentsSaleAdjustmentCents([inc])).toBe(-3000);
  });

  it("reembolso: −precio histórico de la pieza devuelta; el reembolso pendiente no es crédito", () => {
    // Pedido $300 (línea de $120 devuelta), pagado $200 → total efectivo $180.
    const inc = base({
      quantity: 1,
      resolution: { kind: "refund", refundUnitPriceCents: cents(12000) },
      events: [ev("opened", "e1"), ev("resolution_agreed", "e2")],
    });
    // Ajuste de venta: la pieza sale de la venta a su precio histórico.
    expect(incidentsSaleAdjustmentCents([inc])).toBe(-12000);
    // El reembolso pendiente bloquea ese excedente como crédito disponible.
    expect(incidentsRefundPendingCents([inc])).toBe(12000);
  });

  it("el reembolso ejecutado libera el bloqueo una sola vez", () => {
    const inc = base({
      resolution: { kind: "refund", refundUnitPriceCents: cents(12000) },
      events: [ev("opened", "e1"), ev("resolution_agreed", "e2"), ev("confirmed", "e33", { refundExecutedCents: cents(12000) })],
    });
    expect(incidentsRefundPendingCents([inc])).toBe(0);
    expect(incidentsRefundExecutedCents([inc])).toBe(cents(12000));
  });

  it("suma solo los reembolsos de incidencia ya ejecutados", () => {
    const inc = base({
      resolution: { kind: "refund", saleAdjustmentUnitCents: cents(2500), refundOwedCents: cents(2500), destination: "refund_pending" },
      events: [
        ev("opened", "e1"),
        ev("resolution_agreed", "e2"),
        ev("confirmed", "e33", { refundExecutedCents: cents(1000) }),
        ev("refund_executed", "e444", { refundExecutedCents: cents(500) }),
      ],
    });
    expect(incidentsRefundCommittedCents([inc])).toBe(cents(2500));
    expect(incidentsRefundPendingCents([inc])).toBe(cents(1000));
    expect(incidentsRefundExecutedCents([inc])).toBe(cents(1500));
  });

  it("incidencias sin resolución no mueven dinero", () => {
    expect(incidentsSaleAdjustmentCents([base()])).toBe(0);
    expect(incidentsRefundPendingCents([base()])).toBe(0);
  });
});

// ── #368: la línea que sostiene una incidencia es evidencia, no editable ────
describe("incidentEvidenceError (#368)", () => {
  const prevItems = [{ lineId: "l1", productId: "p1", productName: "Aro Sol", quantity: 2, unitPrice: 1000, subtotal: 2000 }];
  const withIncident = {
    items: prevItems,
    incidents: [base({ lineId: "l1", quantity: 1, originalUnitPriceCents: 100000 })],
  } as any;

  it("sin incidencias no restringe nada", () => {
    expect(incidentEvidenceError({ items: prevItems } as any, [])).toBeNull();
    expect(incidentEvidenceError(undefined, [])).toBeNull();
  });

  it("rechaza quitar la línea que sostiene la incidencia", () => {
    expect(incidentEvidenceError(withIncident, [])).toMatch(/incidencia.*no se puede quitar|no se puede quitar.*incidencia/is);
  });

  it("rechaza reducir la cantidad de esa línea (la pieza devuelta ya salió por la incidencia)", () => {
    const next = [{ ...prevItems[0], quantity: 1 }];
    expect(incidentEvidenceError(withIncident, next)).toMatch(/cantidad/);
  });

  it("rechaza cambiar el precio de esa línea", () => {
    const next = [{ ...prevItems[0], unitPrice: 900, subtotal: 1800 }];
    expect(incidentEvidenceError(withIncident, next)).toMatch(/precio/);
  });

  it("rechaza cambiar la pieza de esa línea (misma línea, otra ficha/color)", () => {
    const next = [{ ...prevItems[0], productId: "p2", productName: "Otra" }];
    expect(incidentEvidenceError(withIncident, next)).toMatch(/pieza|ficha|color/);
  });

  it("permite la edición cuando la línea queda intacta (nota, otras líneas)", () => {
    expect(incidentEvidenceError(withIncident, prevItems)).toBeNull();
    const withNote = [...prevItems, { lineId: "l2", productId: "p9", productName: "Otra pieza", quantity: 1, unitPrice: 10, subtotal: 10 }];
    expect(incidentEvidenceError(withIncident, withNote)).toBeNull();
  });

  it("legado sin lineId: empareja por ficha y color exactos", () => {
    const legacy = {
      items: [{ lineId: "old", productId: "p1", variantId: "v1", productName: "Aro Sol", quantity: 1, unitPrice: 1000, subtotal: 1000 }],
      incidents: [base({ quantity: 1, originalUnitPriceCents: 100000, variantId: "v1", variantColor: "Dorado" })],
    } as any;
    expect(incidentEvidenceError(legacy, [])).toMatch(/no se puede quitar/);
    const intact = [{ lineId: "old", productId: "p1", variantId: "v1", productName: "Aro Sol", quantity: 1, unitPrice: 1000, subtotal: 1000 }];
    expect(incidentEvidenceError(legacy, intact)).toBeNull();
    // otra variedad de la misma ficha NO sostiene la incidencia
    const otherColor = [{ lineId: "old", productId: "p1", variantId: "v2", productName: "Aro Sol", quantity: 1, unitPrice: 1000, subtotal: 1000 }];
    expect(incidentEvidenceError(legacy, otherColor)).toBeTruthy();
  });
});

// ── #560: cierre «Sin cambio» — la clienta desistió antes de cualquier hecho ─
describe("cierre «Sin cambio» (#560)", () => {
  const closed = (extra: Partial<OrderIncident> = {}): OrderIncident => base({
    events: [ev("opened", "e1"), ev("closed_no_change", "e22", { reason: "La clienta ya no quiere el cambio" })],
    ...extra,
  });

  it("queda en el historial como hecho derivado, sin efectos de pieza ni dinero", () => {
    const state = incidentState(closed());
    expect(state.closedNoChange).toBe(true);
    expect(state.confirmed).toBe(false);
    expect(state.pieceLocation).toBe("with_customer");
    expect(state.quarantinedQuantity).toBe(0);
    expect(state.replacementOutQuantity).toBe(0);
    expect(incidentClosedNoChange(closed())).toBe(true);
    expect(incidentClosedNoChange(base())).toBe(false);
  });

  it("anula el ajuste de venta de la resolución acordada que nunca se ejecutó", () => {
    const agreed = base({
      resolution: { kind: "replacement_with_difference", saleAdjustmentUnitCents: 12000 },
      replacement: { productId: "p2", productName: "Aro", unitPriceCents: 16000, unitCostCents: 6000, chargeDifference: true },
      events: [ev("opened", "e1"), ev("resolution_agreed", "e2")],
    });
    expect(incidentsSaleAdjustmentCents([agreed])).toBe(4000);
    const closedAgreed = closed({ resolution: agreed.resolution, replacement: agreed.replacement, events: [...agreed.events, ev("closed_no_change", "e33", { reason: "Desistió" })] });
    expect(incidentsSaleAdjustmentCents([closedAgreed])).toBe(0);
  });

  it("anula el compromiso de reembolso acordado pero nunca confirmado ni entregado", () => {
    const agreedRefund = base({
      resolution: { kind: "refund", saleAdjustmentUnitCents: 12000, refundOwedCents: 12000, destination: "refund_pending" },
      events: [ev("opened", "e1"), ev("resolution_agreed", "e2")],
    });
    expect(incidentsRefundPendingCents([agreedRefund])).toBe(12000);
    expect(incidentsRefundCommittedCents([agreedRefund])).toBe(12000);
    const closedRefund = closed({ resolution: agreedRefund.resolution, events: [...agreedRefund.events, ev("closed_no_change", "e33", { reason: "Desistió" })] });
    expect(incidentsRefundPendingCents([closedRefund])).toBe(0);
    expect(incidentsRefundCommittedCents([closedRefund])).toBe(0);
  });

  it("permite retirar el renglón que sostenía la incidencia (regresión $790 → $760)", () => {
    // Pedido de $790 con un renglón de $30 agregado solo para el cambio.
    const line30 = { lineId: "l30", productId: "p30", productName: "Aro cambio", quantity: 1, unitPrice: 30, subtotal: 30 };
    const other = { lineId: "l1", productId: "p1", productName: "Collar", quantity: 1, unitPrice: 760, subtotal: 760 };
    const before = {
      items: [other, line30],
      incidents: [closed({ lineId: "l30", quantity: 1, originalUnitPriceCents: 3000 })],
    } as any;
    // Aún abierta (sin cierre), la línea es evidencia protegida.
    const open = { ...before, incidents: [base({ lineId: "l30", quantity: 1, originalUnitPriceCents: 3000 })] } as any;
    expect(incidentEvidenceError(open, [other])).toMatch(/no se puede quitar/);
    // Cerrada sin cambio: el editor ya puede retirar el renglón.
    expect(incidentEvidenceError(before, [other])).toBeNull();
    // Y también puede editar otras cosas conservando la línea (venta válida).
    expect(incidentEvidenceError(before, [other, line30])).toBeNull();
  });

  it("una incidencia con efectos ejecutados nunca se considera cerrada sin cambio", () => {
    const drift = base({
      resolution: { kind: "replacement_equivalent" },
      // Drift imposible por la transacción: cierre registrado DESPUÉS de una
      // confirmación. La lectura sigue protegiendo la evidencia (fail closed).
      events: [ev("opened", "e1"), ev("resolution_agreed", "e2"), ev("confirmed", "e33"), ev("closed_no_change", "e4")],
    });
    expect(incidentState(drift).confirmed).toBe(true);
    expect(incidentState(drift).closedNoChange).toBe(true);
    const items = [{ lineId: "l1", productId: "p1", productName: "Aro Sol", quantity: 2, unitPrice: 1000, subtotal: 2000 }];
    expect(incidentEvidenceError({ items, incidents: [drift] } as any, [])).toMatch(/no se puede quitar/);
  });
});
