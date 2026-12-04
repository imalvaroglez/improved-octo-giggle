import { describe, expect, it } from "vitest";
import type { PointEntry, PointOperation } from "../types";
import { corteDetail, corteHistoryPeriods, cortePieceSummary, periodLabel, visibleCortes } from "./pointCutHistory";

// #599 — historial por periodo, anulados y reemplazados ocultos por defecto,
// y el detalle de un corte por pieza y por lote, leído sólo de lo guardado.

const NOW = "2026-11-21T12:00:00.000Z";

function corte(id: string, extra: Partial<PointOperation> = {}): PointOperation {
  return {
    id, storeId: "s1", pointId: "p1", kind: "corte", confirmedBy: "u1", confirmedAt: NOW,
    status: "pendiente_de_cobro", effectiveDate: "2026-11-26", ...extra,
  };
}

describe("historial por periodo (#599)", () => {
  const octubre = corte("c-oct", { effectiveDate: "2026-10-30", status: "cobrado" });
  const noviembre = corte("c-nov", { effectiveDate: "2026-11-26" });
  const diciembre = corte("c-dic", { effectiveDate: "2026-12-05" });
  const cortes = [diciembre, noviembre, octubre];

  it("enumera los periodos que tienen cortes, el más reciente primero, sin repetir", () => {
    expect(corteHistoryPeriods(cortes)).toEqual(["2026-12", "2026-11", "2026-10"]);
    expect(corteHistoryPeriods([noviembre, corte("c-nov-2", { effectiveDate: "2026-11-27" })])).toEqual(["2026-11"]);
    expect(corteHistoryPeriods([])).toEqual([]);
  });

  it("cada periodo se nombra en el lenguaje de la operadora", () => {
    expect(periodLabel("2026-11")).toBe("noviembre 2026");
    expect(periodLabel("2027-01")).toBe("enero 2027");
  });

  it("el periodo elegido acota el historial; «Todos los periodos» no acota", () => {
    expect(visibleCortes(cortes, "2026-11", false).map((c) => c.id)).toEqual(["c-nov"]);
    expect(visibleCortes(cortes, "", false).map((c) => c.id)).toEqual(["c-dic", "c-nov", "c-oct"]);
  });

  it("anulados y reemplazados quedan ocultos por defecto y el filtro los trae de vuelta", () => {
    const anulado = corte("c-anu", { effectiveDate: "2026-11-20", status: "anulado" });
    const reemplazado = corte("c-rep", { effectiveDate: "2026-12-01", status: "anulado", replacedByCorteId: "c-dic" });
    const todo = [diciembre, reemplazado, anulado, noviembre, octubre];

    expect(visibleCortes(todo, "", false).map((c) => c.id)).toEqual(["c-dic", "c-nov", "c-oct"]);
    expect(visibleCortes(todo, "", true).map((c) => c.id)).toEqual(["c-dic", "c-rep", "c-anu", "c-nov", "c-oct"]);
    // El filtro y el periodo se combinan.
    expect(visibleCortes(todo, "2026-11", false).map((c) => c.id)).toEqual(["c-nov"]);
    expect(visibleCortes(todo, "2026-11", true).map((c) => c.id)).toEqual(["c-anu", "c-nov"]);
    expect(visibleCortes(todo, "2026-10", true).map((c) => c.id)).toEqual(["c-oct"]);
  });

  // #599 — UX-01: la tarea frecuente es cobrar lo pendiente. «Por cobrar» acota
  // a los cortes que siguen pendientes y se combina con el periodo elegido; los
  // anulados siguen ocultos por defecto (nunca están pendientes).
  it("«Por cobrar» deja sólo los pendientes del periodo y conserva el periodo; los anulados no cuentan", () => {
    const cobradoNov = corte("c-pag-nov", { effectiveDate: "2026-11-27", status: "cobrado" });
    const sinCobro = corte("c-gratis", { effectiveDate: "2026-11-28", status: "sin_cobro" });
    const anulado = corte("c-anu", { effectiveDate: "2026-11-20", status: "anulado" });
    const todo = [sinCobro, cobradoNov, anulado, noviembre, diciembre, octubre];

    // Sin tocar nada (cuarto argumento omitido): el historial de siempre.
    expect(visibleCortes(todo, "2026-11", false).map((c) => c.id)).toEqual(["c-gratis", "c-pag-nov", "c-nov"]);
    // «Por cobrar» + noviembre: sólo el pendiente de noviembre.
    expect(visibleCortes(todo, "2026-11", false, true).map((c) => c.id)).toEqual(["c-nov"]);
    // «Por cobrar» + todos los periodos: los dos pendientes, en el orden del historial.
    expect(visibleCortes(todo, "", false, true).map((c) => c.id)).toEqual(["c-nov", "c-dic"]);
    // Con anulados a la vista tampoco aparecen: un corte anulado no se cobra.
    expect(visibleCortes(todo, "", true, true).map((c) => c.id)).toEqual(["c-nov", "c-dic"]);
    // Un periodo sin pendientes queda vacío.
    expect(visibleCortes(todo, "2026-10", false, true)).toEqual([]);
  });

  it("un corte sin fecha efectiva sólo aparece bajo «Todos los periodos»", () => {
    const sinFecha = corte("c-sin", { effectiveDate: undefined });
    expect(visibleCortes([sinFecha, noviembre], "", false).map((c) => c.id)).toEqual(["c-sin", "c-nov"]);
    expect(visibleCortes([sinFecha, noviembre], "2026-11", false).map((c) => c.id)).toEqual(["c-nov"]);
    // Y no inventa un periodo vacío en la lista.
    expect(corteHistoryPeriods([sinFecha, noviembre])).toEqual(["2026-11"]);
  });
});

describe("resumen de piezas de un corte (#599)", () => {
  it("cuenta vendidas y bajas en el lenguaje de la ficha", () => {
    expect(cortePieceSummary(corte("c", { lines: [{ productId: "p", markedPriceCents: 1, soldQty: 3 }] }))).toBe("3 piezas");
    expect(cortePieceSummary(corte("c", { lines: [{ productId: "p", markedPriceCents: 1, soldQty: 1 }] }))).toBe("1 pieza");
    expect(cortePieceSummary(corte("c", {
      lines: [{ productId: "p", markedPriceCents: 1, soldQty: 3 }],
      writeOffs: [{ productId: "p", markedPriceCents: 1, qty: 1, reason: "Rayada" }],
    }))).toBe("3 piezas + 1 de baja");
    expect(cortePieceSummary(corte("c", {
      lines: [{ productId: "p", markedPriceCents: 1, soldQty: 3 }],
      writeOffs: [{ productId: "p", markedPriceCents: 1, qty: 2, reason: "Rayada" }],
    }))).toBe("3 piezas + 2 de bajas");
    expect(cortePieceSummary(corte("c", {
      lines: [],
      writeOffs: [{ productId: "p", markedPriceCents: 1, qty: 2, reason: "Robo" }],
    }))).toBe("2 de bajas");
    expect(cortePieceSummary(corte("c"))).toBe("");
  });
});

describe("detalle del corte por pieza y por lote (#599)", () => {
  const entry = (id: string, extra: Partial<PointEntry> = {}): PointEntry =>
    ({
      id, storeId: "s1", pointId: "p1", productId: "p-cartera", productName: "Cartera de piel", variantColor: "Café",
      entryDate: "2026-11-12", quantity: 5, consumedQty: 0, markedPriceCents: 68000, unitCostCents: 30000,
      createdAt: NOW, updatedAt: NOW, ...extra,
    } as PointEntry);
  const entries = new Map([
    ["pe-1", entry("pe-1")],
    ["pe-2", entry("pe-2", { entryDate: "2026-11-20", unitCostCents: 32000 })],
    ["pe-3", entry("pe-3", { variantColor: "Negra", variantId: "v-negra" })],
    ["pe-4", entry("pe-4", { variantColor: "Dorada", variantId: "v-dorada", unitCostCents: undefined })],
  ].map(([id, value]) => [id as string, value as PointEntry]));
  const productNameOf = (productId: string) => (productId === "p-reloj" ? "Reloj Citizen" : undefined);

  const CORTE = corte("c-det", {
    lines: [
      { productId: "p-cartera", variantId: "v-cafe", markedPriceCents: 68000, soldQty: 3 },
      { productId: "p-reloj", markedPriceCents: 15000, soldQty: 1 },
    ],
    writeOffs: [{ productId: "p-cartera", variantId: "v-negra", markedPriceCents: 68000, qty: 1, reason: "Rayada en mostrador" }],
    saleAllocations: [
      { lineIndex: 0, allocations: [{ entryId: "pe-1", quantity: 2 }, { entryId: "pe-2", quantity: 1 }] },
      { lineIndex: 1, allocations: [{ entryId: "pe-x", quantity: 1 }] },
    ],
    writeOffAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-3", quantity: 1 }] }],
  });

  it("cada pieza nombra su bruto y lista sus lotes con fecha y costo, en el orden en que se consumieron", () => {
    const { sold, bajas } = corteDetail(CORTE, entries, productNameOf);
    expect(sold).toEqual([
      {
        key: "sold-0", name: "Cartera de piel · Café", quantity: 3, unitPriceCents: 68000, grossCents: 204000,
        lots: [
          { entryId: "pe-1", quantity: 2, entryDate: "2026-11-12", unitCostCents: 30000 },
          { entryId: "pe-2", quantity: 1, entryDate: "2026-11-20", unitCostCents: 32000 },
        ],
      },
      {
        key: "sold-1", name: "Reloj Citizen", quantity: 1, unitPriceCents: 15000, grossCents: 15000,
        lots: [{ entryId: "pe-x", quantity: 1 }],
      },
    ]);
    expect(bajas).toEqual([
      {
        key: "baja-0", name: "Cartera de piel · Negra", quantity: 1, reason: "Rayada en mostrador",
        lots: [{ entryId: "pe-3", quantity: 1, entryDate: "2026-11-12", unitCostCents: 30000 }],
      },
    ]);
  });

  it("el bruto de una pieza es cantidad × precio marcado; nunca se reparte la comisión por línea", () => {
    const { sold } = corteDetail(CORTE, entries, productNameOf);
    expect(sold.map((line) => line.grossCents)).toEqual([204000, 15000]);
    expect(sold.reduce((sum, line) => sum + line.grossCents, 0)).toBe(219000);
  });

  it("un lote sin costo se nombra como costo pendiente: nunca cero ni inventado", () => {
    const sinCosto = corte("c-sc", {
      lines: [{ productId: "p-cartera", variantId: "v-dorada", markedPriceCents: 68000, soldQty: 1 }],
      writeOffs: [],
      saleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-4", quantity: 1 }] }],
    });
    const { sold } = corteDetail(sinCosto, entries, productNameOf);
    expect(sold[0].lots).toEqual([{ entryId: "pe-4", quantity: 1, entryDate: "2026-11-12", unitCostCents: undefined }]);
    expect(sold[0].name).toBe("Cartera de piel · Dorada");
  });

  it("si la entrega ya no está a la vista, el lote se nombra sin datos y la pieza por su producto", () => {
    const { sold } = corteDetail(CORTE, entries, productNameOf);
    // pe-x is gone (withdrawn/emptied): the line keeps its saved evidence.
    expect(sold[1].lots).toEqual([{ entryId: "pe-x", quantity: 1 }]);
    expect(sold[1].name).toBe("Reloj Citizen");
    // Without entry nor product catalog the piece still gets a readable name.
    const perdido = corte("c-perdido", {
      lines: [{ productId: "p-nada", markedPriceCents: 100, soldQty: 1 }],
      writeOffs: [],
      saleAllocations: [{ lineIndex: 0, allocations: [{ entryId: "pe-nada", quantity: 1 }] }],
    });
    expect(corteDetail(perdido, entries, () => undefined).sold[0].name).toBe("Producto");
  });

  it("un corte sin evidencia por lote lista sus piezas igual", () => {
    const viejo = corte("c-viejo", { lines: [{ productId: "p-reloj", markedPriceCents: 15000, soldQty: 2 }] });
    const { sold, bajas } = corteDetail(viejo, entries, productNameOf);
    expect(sold).toEqual([{ key: "sold-0", name: "Reloj Citizen", quantity: 2, unitPriceCents: 15000, grossCents: 30000, lots: [] }]);
    expect(bajas).toEqual([]);
  });
});
