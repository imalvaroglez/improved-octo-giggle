import { describe, expect, it } from "vitest";
import { annulSummary, corteRefusal } from "./corteEdits";

describe("#594 annulSummary — piezas que vuelve una anulación", () => {
  const line = (soldQty: number) => ({ productId: "p2", markedPriceCents: 68000, soldQty });
  const baja = (qty: number) => ({ productId: "p2", markedPriceCents: 68000, qty, reason: "Dañada" });

  it("venta y baja: cuenta ambas y dice cuántas piezas vuelven", () => {
    expect(annulSummary({ lines: [line(2)], writeOffs: [baja(1)] })).toEqual({
      detail: "2 vendidas + 1 de baja",
      returns: "Las 3 piezas vuelven exactamente como estaban y podrás capturar el corte de nuevo.",
    });
  });

  it("una sola pieza habla en singular; sólo venta y sólo baja se leen igual de claro", () => {
    expect(annulSummary({ lines: [line(1)], writeOffs: [] })).toEqual({
      detail: "1 vendida",
      returns: "La pieza vuelve exactamente como estaba y podrás capturar el corte de nuevo.",
    });
    expect(annulSummary({ lines: [line(2), line(1)], writeOffs: [] })?.detail).toBe("3 vendidas");
    expect(annulSummary({ lines: [], writeOffs: [baja(2)] })).toEqual({
      detail: "2 de baja",
      returns: "Las 2 piezas vuelven exactamente como estaban y podrás capturar el corte de nuevo.",
    });
  });

  it("sin renglones no hay resumen: el diálogo conserva su texto general", () => {
    expect(annulSummary({})).toBeNull();
    expect(annulSummary({ lines: [line(0)], writeOffs: [] })).toBeNull();
  });
});

describe("#594 corteRefusal — el motivo de un rechazo", () => {
  it("usa el motivo del callable cuando lo explica, y el texto de un error de red", () => {
    const refusal = Object.assign(new Error("Este corte ya está anulado."), { code: "functions/failed-precondition" });
    expect(corteRefusal(refusal, "genérico")).toBe("Este corte ya está anulado.");
    expect(corteRefusal(new Error("Network request failed"), "genérico")).toBe("Network request failed");
  });

  it("quita el sufijo de estado HTTP que el SDK de Functions pega al final del motivo", () => {
    const refusal = Object.assign(new Error("Este corte ya está anulado. [400]"), { code: "functions/failed-precondition" });
    expect(corteRefusal(refusal, "genérico")).toBe("Este corte ya está anulado.");
    // Only the SDK's own trailing suffix goes: brackets inside the reason stay.
    expect(corteRefusal(new Error("Revisa [400] piezas [403]"), "genérico")).toBe("Revisa [400] piezas");
  });

  it("un fallo interno opaco o sin mensaje cae en el texto genérico", () => {
    expect(corteRefusal(Object.assign(new Error("internal"), { code: "functions/internal" }), "genérico")).toBe("genérico");
    expect(corteRefusal(Object.assign(new Error(""), { code: "functions/failed-precondition" }), "genérico")).toBe("genérico");
    expect(corteRefusal(new Error("   "), "genérico")).toBe("genérico");
    expect(corteRefusal("boom", "genérico")).toBe("genérico");
    expect(corteRefusal(undefined, "genérico")).toBe("genérico");
  });
});
