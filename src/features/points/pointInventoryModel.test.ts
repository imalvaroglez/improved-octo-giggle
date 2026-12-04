// #597 — pure model behind the consolidated point inventory: one row per
// product + variant (lots retained), sold quantities from ACTIVE cortes only,
// compact ranges and selection resolution (per-price split, FIFO validation).
import { describe, it, expect } from "vitest";
import {
  availableAtPrice,
  buildInventoryRows,
  compactDateRange,
  costSummaryText,
  moneyRangeText,
  resolveSelection,
  soldInCorte,
  splitPricesOf,
} from "./pointInventoryModel";
import type { PointEntry, PointOperation } from "../../types";

const BASE = {
  storeId: "store_olivia",
  pointId: "point_vitrina",
  productId: "p_cartera",
  productName: "Cartera de piel",
  markedPriceCents: 21500,
  createdAt: "2026-11-03T10:00:00.000Z",
  updatedAt: "2026-11-03T10:00:00.000Z",
};

function entry(id: string, over: Partial<PointEntry> = {}): PointEntry {
  return {
    id,
    entryDate: "2026-11-03",
    quantity: 2,
    consumedQty: 0,
    ...BASE,
    ...over,
  } as PointEntry;
}

function corte(id: string, lines: Array<{ productId: string; variantId?: string; markedPriceCents: number; soldQty: number }>, over: Partial<PointOperation> = {}): PointOperation {
  return {
    id,
    kind: "corte",
    storeId: "store_olivia",
    pointId: "point_vitrina",
    confirmedBy: "u1",
    confirmedAt: "2026-11-20T12:00:00.000Z",
    lines,
    status: "pendiente_de_cobro",
    ...over,
  } as PointOperation;
}

describe("buildInventoryRows · #597 consolidación por variante", () => {
  it("consolida dos entregas del mismo producto y variante en una fila con 5 disponibles", () => {
    const rows = buildInventoryRows(
      [
        entry("e1", { quantity: 2, entryDate: "2026-11-03" }),
        entry("e2", { quantity: 3, entryDate: "2026-11-24" }),
      ],
      []
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].available).toBe(5);
    expect(rows[0].label).toBe("Cartera de piel");
    // Lot details survive the consolidation, FIFO (oldest first).
    expect(rows[0].lots.map((lot) => lot.entryId)).toEqual(["e1", "e2"]);
    expect(rows[0].lots.map((lot) => lot.left)).toEqual([2, 3]);
  });

  it("consolida respetando el consumo por lote y deja variantes separadas", () => {
    const rows = buildInventoryRows(
      [
        entry("e1", { variantId: "v-cafe", variantColor: "Café", quantity: 3, consumedQty: 1 }),
        entry("e2", { variantId: "v-negro", variantColor: "Negro", quantity: 2 }),
      ],
      []
    );
    expect(rows).toHaveLength(2);
    const cafe = rows.find((row) => row.variantId === "v-cafe")!;
    expect(cafe.available).toBe(2);
    expect(cafe.lots[0].left).toBe(2);
    expect(cafe.lots[0].quantity).toBe(3);
    expect(rows.find((row) => row.variantId === "v-negro")!.available).toBe(2);
  });

  it("con dos cortes activos de la misma variedad, «Vendidas» apunta al más reciente", () => {
    const dim = { productId: "p_cartera", variantId: "v-cafe" } as const;
    const line = [{ ...dim, markedPriceCents: 21500, soldQty: 2 }];
    const rows = buildInventoryRows([entry("e1", { ...dim, variantColor: "Café", quantity: 5, consumedQty: 4 })], [
      corte("c_viejo", line, { effectiveDate: "2026-11-12", confirmedAt: "2026-11-12T10:00:00.000Z" }),
      corte("c_reciente", line, { effectiveDate: "2026-11-20", confirmedAt: "2026-11-20T10:00:00.000Z" }),
    ]);
    expect(rows[0].soldQty).toBe(4);
    expect(rows[0].lastSoldCorteId).toBe("c_reciente");
    expect(rows[0].lastSoldDate).toBe("2026-11-20");
  });

  it("deriva Vendidas sólo de cortes activos y apunta al corte más reciente que la vendió", () => {
    const dim = { productId: "p_cartera", variantId: "v-cafe" } as const;
    const rows = buildInventoryRows(
      [entry("e1", { ...dim, variantColor: "Café", quantity: 5, consumedQty: 5 })],
      [
        corte("c_anulado", [{ ...dim, markedPriceCents: 21500, soldQty: 3 }], {
          status: "anulado",
          confirmedAt: "2026-11-18T10:00:00.000Z",
        }),
        corte("c_activo_1", [{ ...dim, markedPriceCents: 21500, soldQty: 2 }], {
          confirmedAt: "2026-11-19T10:00:00.000Z",
        }),
        corte("c_activo_2", [{ productId: "otro", markedPriceCents: 10000, soldQty: 4 }], {
          confirmedAt: "2026-11-21T10:00:00.000Z",
        }),
      ]
    );
    const row = rows[0];
    // The annulled corte's 3 pieces NEVER count; only the active same-dimension sale.
    expect(row.soldQty).toBe(2);
    expect(row.lastSoldCorteId).toBe("c_activo_1");
  });
});

describe("soldInCorte · lo que un corte vendió de una variedad (#597)", () => {
  const cafe = { productId: "p_cartera", variantId: "v-cafe" } as const;

  it("suma las líneas de la misma variedad a cualquier precio; las demás variedades no cuentan", () => {
    const mixto = corte("c_mixto", [
      { ...cafe, markedPriceCents: 21500, soldQty: 1 },
      { productId: "p_cartera", variantId: "v-negro", markedPriceCents: 21500, soldQty: 2 },
      { ...cafe, markedPriceCents: 22000, soldQty: 2 },
    ]);
    expect(soldInCorte(mixto, "p_cartera", "v-cafe")).toBe(3);
    expect(soldInCorte(mixto, "p_cartera", "v-negro")).toBe(2);
    expect(soldInCorte(mixto, "p_cartera", "v-azul")).toBe(0);
    expect(soldInCorte(mixto, "otro_producto", "v-cafe")).toBe(0);
  });

  it("un corte anulado no vendió nada: sus piezas volvieron", () => {
    const anulado = corte("c_anulado", [{ ...cafe, markedPriceCents: 21500, soldQty: 3 }], { status: "anulado" });
    expect(soldInCorte(anulado, "p_cartera", "v-cafe")).toBe(0);
  });

  it("un producto sin variantes se identifica sólo por su producto", () => {
    const simple = corte("c_simple", [{ productId: "p_bolsa", markedPriceCents: 32000, soldQty: 1 }]);
    expect(soldInCorte(simple, "p_bolsa")).toBe(1);
    expect(soldInCorte(simple, "p_bolsa", "v-alguna")).toBe(0);
    expect(soldInCorte(corte("c_sin_lineas", []), "p_bolsa")).toBe(0);
  });
});

describe("availableAtPrice · precios coexistentes", () => {
  it("cuenta la disponibilidad de cada precio por separado", () => {
    const rows = buildInventoryRows(
      [
        entry("e1", { quantity: 2, markedPriceCents: 21500 }),
        entry("e2", { quantity: 3, markedPriceCents: 22000 }),
      ],
      []
    );
    expect(rows[0].distinctPrices).toEqual([21500, 22000]);
    expect(availableAtPrice(rows[0], 21500)).toBe(2);
    expect(availableAtPrice(rows[0], 22000)).toBe(3);
  });

  it("splitPricesOf: los precios de la fila y, al final, los capturados que ya no tienen piezas", () => {
    const rows = buildInventoryRows(
      [entry("e1", { quantity: 2, consumedQty: 2, markedPriceCents: 21000 }), entry("e2", { quantity: 3, markedPriceCents: 22000 })],
      []
    );
    // Nothing captured: just the row's prices.
    expect(splitPricesOf(rows[0], undefined)).toEqual([22000]);
    expect(splitPricesOf(rows[0], { "22000": "1" })).toEqual([22000]);
    // A captured price with no pieces left stays listed, ascending.
    expect(splitPricesOf(rows[0], { "21000": "1", "22000": "1" })).toEqual([22000, 21000]);
    // Ascending among the ran-out ones; only real prices; one corrected to
    // zero leaves by itself, but an invalid quantity stays so it can be fixed.
    expect(splitPricesOf(rows[0], { "23000": "1", "21000": "0", "abc": "1", "0": "2" })).toEqual([22000, 23000]);
    expect(splitPricesOf(rows[0], { "21000": "" })).toEqual([22000]);
    expect(splitPricesOf(rows[0], { "21000": "1.5" })).toEqual([22000, 21000]);
  });
});

describe("resolveSelection · selección contextual", () => {
  const multi = buildInventoryRows(
    [
      entry("e1", { quantity: 2, markedPriceCents: 21500 }),
      entry("e2", { quantity: 3, markedPriceCents: 22000 }),
    ],
    []
  );
  const single = buildInventoryRows(
    [entry("e3", { productId: "p_arete", productName: "Aretes", quantity: 4, markedPriceCents: 12000 })],
    []
  );

  it("precio único: la fila se resuelve directa con importe bruto", () => {
    const selection = resolveSelection(single, { qty: { [single[0].key]: "3" }, byPrice: {} });
    expect(selection.products).toBe(1);
    expect(selection.units).toBe(3);
    expect(selection.lines).toEqual([{ productId: "p_arete", markedPriceCents: 12000, quantity: 3 }]);
    expect(selection.dimensions).toEqual([{ productId: "p_arete", quantity: 3 }]);
    expect(selection.grossCents).toBe(36000);
    expect(selection.unpricedUnits).toBe(0);
    expect(selection.problems).toEqual([]);
  });

  it("precio de venta $0 queda sin precio, bloquea el corte y conserva una ruta para retirarlo de la selección", () => {
    const noPrice = buildInventoryRows(
      [entry("e-free", { productId: "p_muestra", productName: "Muestra", quantity: 1, markedPriceCents: 0 })],
      []
    );
    const selection = resolveSelection(noPrice, { qty: { [noPrice[0].key]: "1" }, byPrice: {} });
    expect(selection.unpricedUnits).toBe(1);
    expect(selection.grossCents).toBeNull();
    expect(selection.lines).toEqual([]);

    const mixedPrice = buildInventoryRows([
      entry("e-free-mixed", { productId: "p_muestra", productName: "Muestra", quantity: 1, markedPriceCents: 0 }),
      entry("e-priced-mixed", { productId: "p_muestra", productName: "Muestra", quantity: 1, markedPriceCents: 12000 }),
    ], []);
    const mixed = resolveSelection(mixedPrice, {
      qty: { [mixedPrice[0].key]: "2" },
      byPrice: { [mixedPrice[0].key]: { "12000": "1" } },
    });
    expect(mixed.lines).toEqual([{ productId: "p_muestra", markedPriceCents: 12000, quantity: 1 }]);
    expect(mixed.unpricedUnits).toBe(1);
  });

  it("reparto por precio: 1 a $215 y 1 a $220 produce dos líneas y bruto exacto", () => {
    const key = multi[0].key;
    const selection = resolveSelection(multi, {
      qty: { [key]: "2" },
      byPrice: { [key]: { "21500": "1", "22000": "1" } },
    });
    expect(selection.lines).toEqual([
      { productId: "p_cartera", markedPriceCents: 21500, quantity: 1 },
      { productId: "p_cartera", markedPriceCents: 22000, quantity: 1 },
    ]);
    expect(selection.dimensions).toEqual([{ productId: "p_cartera", quantity: 2 }]);
    expect(selection.grossCents).toBe(43500);
    expect(selection.unpricedUnits).toBe(0);
  });

  it("sin reparto completo queda bruto nulo (Precio por asignar) y piezas sin precio", () => {
    const key = multi[0].key;
    const selection = resolveSelection(multi, { qty: { [key]: "2" }, byPrice: { [key]: { "21500": "1" } } });
    expect(selection.unpricedUnits).toBe(1);
    expect(selection.grossCents).toBeNull();
    expect(selection.lines).toEqual([{ productId: "p_cartera", markedPriceCents: 21500, quantity: 1 }]);
  });

  it("cantidades que no son enteros se señalan y nunca se recortan en silencio (#597 validar enteros)", () => {
    for (const text of ["2.7", "abc", "-3", "1,5"]) {
      const selection = resolveSelection(single, { qty: { [single[0].key]: text }, byPrice: {} });
      expect(selection.problems[0]).toContain("cantidad entera");
      expect(selection.lines).toEqual([]);
      expect(selection.units).toBe(0);
      expect(selection.grossCents).toBe(0);
    }
    // A whole number written with decimals is still whole; empty is zero.
    expect(resolveSelection(single, { qty: { [single[0].key]: "2.0" }, byPrice: {} }).lines).toHaveLength(1);
    expect(resolveSelection(single, { qty: { [single[0].key]: "" }, byPrice: {} }).units).toBe(0);
    // The per-price split follows the same rule.
    const key = multi[0].key;
    const split = resolveSelection(multi, { qty: { [key]: "2" }, byPrice: { [key]: { "21500": "1.5", "22000": "1" } } });
    expect(split.problems.some((problem) => problem.includes("cantidad entera"))).toBe(true);
    expect(split.lines).toEqual([{ productId: "p_cartera", markedPriceCents: 22000, quantity: 1 }]);
  });

  it("disponibilidad insuficiente (p. ej. concurrente) produce problema explícito", () => {
    const key = multi[0].key;
    const selection = resolveSelection(multi, { qty: { [key]: "6" }, byPrice: {} });
    expect(selection.problems[0]).toContain("sólo hay 5");
    // Per-price over-assignment is its own problem.
    const overPrice = resolveSelection(multi, {
      qty: { [key]: "4" },
      byPrice: { [key]: { "21500": "3", "22000": "1" } },
    });
    expect(overPrice.problems.some((problem) => problem.includes("$215"))).toBe(true);
    // Split summing above the row quantity is inconsistent.
    const overSum = resolveSelection(multi, {
      qty: { [key]: "2" },
      byPrice: { [key]: { "21500": "2", "22000": "1" } },
    });
    expect(overSum.problems.some((problem) => problem.includes("suman"))).toBe(true);
  });

  it("un reparto capturado nunca se re-precia solo: si el precio se agota, lo nombra y bloquea (#598)", () => {
    const lotA = (consumedQty = 0) => entry("e1", { quantity: 1, consumedQty, markedPriceCents: 21500 });
    const lotB = () => entry("e2", { quantity: 3, markedPriceCents: 22000 });
    const captured = (key: string) => ({ qty: { [key]: "2" }, byPrice: { [key]: { "21500": "1", "22000": "1" } } });

    const before = buildInventoryRows([lotA(), lotB()], []);
    expect(before[0].distinctPrices).toEqual([21500, 22000]);
    const first = resolveSelection(before, captured(before[0].key));
    expect(first.grossCents).toBe(43500);
    expect(first.lines).toEqual([
      { productId: "p_cartera", markedPriceCents: 21500, quantity: 1 },
      { productId: "p_cartera", markedPriceCents: 22000, quantity: 1 },
    ]);
    expect(first.problems).toEqual([]);

    // Otro movimiento se lleva la única pieza a $215: la fila queda con UN precio.
    const after = buildInventoryRows([lotA(1), lotB()], []);
    expect(after[0].distinctPrices).toEqual([22000]);
    const refreshed = resolveSelection(after, captured(after[0].key));
    // La captura manda: ni el importe ni las líneas cambian solos.
    expect(refreshed.grossCents).toBe(43500);
    expect(refreshed.lines).toEqual(first.lines);
    expect(refreshed.unpricedUnits).toBe(0);
    expect(refreshed.problems).toHaveLength(1);
    expect(refreshed.problems[0]).toContain("$215");
    expect(refreshed.problems[0]).toContain("1 pieza");
    expect(refreshed.problems[0]).toContain("ya no");

    // La operadora quita de su captura el precio agotado: esa pieza queda sin
    // precio esperando su decisión (nunca se le asigna $220 por defecto).
    const key = after[0].key;
    const removed = resolveSelection(after, { qty: { [key]: "2" }, byPrice: { [key]: { "22000": "1" } } });
    expect(removed.problems).toEqual([]);
    expect(removed.lines).toEqual([{ productId: "p_cartera", markedPriceCents: 22000, quantity: 1 }]);
    expect(removed.unpricedUnits).toBe(1);
    expect(removed.grossCents).toBeNull();

    // Ella decide: las dos a $220.
    const decided = resolveSelection(after, { qty: { [key]: "2" }, byPrice: { [key]: { "22000": "2" } } });
    expect(decided.problems).toEqual([]);
    expect(decided.grossCents).toBe(44000);
  });

  it("un precio capturado que ya no está en la fila se nombra aunque la fila siga con varios precios", () => {
    const rows = buildInventoryRows(
      [
        entry("e1", { quantity: 2, consumedQty: 2, markedPriceCents: 21500 }),
        entry("e2", { quantity: 3, markedPriceCents: 22000 }),
        entry("e3", { quantity: 3, markedPriceCents: 23000 }),
      ],
      []
    );
    expect(rows[0].distinctPrices).toEqual([22000, 23000]);
    const selection = resolveSelection(rows, { qty: { [rows[0].key]: "3" }, byPrice: { [rows[0].key]: { "21500": "2", "23000": "1" } } });
    // Fila, precio, piezas capturadas y lo que queda, todo en el problema.
    expect(selection.problems).toEqual(["Cartera de piel: seleccionaste 2 piezas a $215 y ya no queda ninguna a este precio."]);
    // Las líneas capturadas se conservan tal cual.
    expect(selection.lines).toEqual([
      { productId: "p_cartera", markedPriceCents: 21500, quantity: 2 },
      { productId: "p_cartera", markedPriceCents: 23000, quantity: 1 },
    ]);
  });

  it("sin reparto capturado, una fila que quedó con un solo precio se resuelve a ese precio", () => {
    const rows = buildInventoryRows(
      [entry("e1", { quantity: 1, consumedQty: 1, markedPriceCents: 21500 }), entry("e2", { quantity: 3, markedPriceCents: 22000 })],
      []
    );
    // Nada decidió la operadora sobre el precio: no hay captura que proteger.
    const selection = resolveSelection(rows, { qty: { [rows[0].key]: "2" }, byPrice: {} });
    expect(selection.problems).toEqual([]);
    expect(selection.lines).toEqual([{ productId: "p_cartera", markedPriceCents: 22000, quantity: 2 }]);
    expect(selection.unpricedUnits).toBe(0);
  });

  it("en cuanto la operadora tocó el reparto de una fila, sólo ese reparto le pone precio (aunque esté vacío)", () => {
    const rows = buildInventoryRows(
      [entry("e1", { quantity: 1, consumedQty: 1, markedPriceCents: 21500 }), entry("e2", { quantity: 3, markedPriceCents: 22000 })],
      []
    );
    // Borró lo que había escrito: las piezas siguen esperando su decisión.
    const selection = resolveSelection(rows, { qty: { [rows[0].key]: "2" }, byPrice: { [rows[0].key]: { "22000": "" } } });
    expect(selection.problems).toEqual([]);
    expect(selection.lines).toEqual([]);
    expect(selection.unpricedUnits).toBe(2);
    expect(selection.grossCents).toBeNull();
  });
});

describe("rangos compactos", () => {
  it("fechas: mismo mes, meses distintos, años distintos y fecha única", () => {
    expect(compactDateRange("2026-11-03", "2026-11-24")).toBe("3–24 nov");
    expect(compactDateRange("2026-10-31", "2026-11-03")).toBe("31 oct – 3 nov");
    expect(compactDateRange("2025-12-28", "2026-01-02")).toBe("28 dic 25 – 2 ene 26");
    expect(compactDateRange("2026-11-03", "2026-11-03")).toBe("3 nov");
  });

  it("precios y costos: rango o valor único; costo desconocido explícito", () => {
    expect(moneyRangeText(21500, 21500)).toBe("$215");
    expect(moneyRangeText(21500, 22000)).toBe("$215 – $220");
    const known = buildInventoryRows([
      entry("e1", { quantity: 2, markedPriceCents: 21500, unitCostCents: 5800 }),
      entry("e2", { quantity: 2, markedPriceCents: 22000, unitCostCents: 10400 }),
    ], [])[0];
    expect(costSummaryText(known.lots)).toBe("$58 – $104");
    const none = buildInventoryRows([
      entry("e1", { quantity: 2, markedPriceCents: 21500 }),
    ], [])[0];
    expect(costSummaryText(none.lots)).toBe("Costo pendiente");
    const mixed = buildInventoryRows([
      entry("e1", { quantity: 1, markedPriceCents: 21500, unitCostCents: 5800 }),
      entry("e2", { quantity: 2, markedPriceCents: 22000 }),
    ], [])[0];
    expect(costSummaryText(mixed.lots)).toBe("$58 · 2 pend.");
  });
});
