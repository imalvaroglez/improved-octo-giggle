// #524 — planCorte lockstep: the functions-side port must produce plans
// identical to the app's TypeScript source of truth for every fixture
// (creditMath idiom). If they diverge, the trusted callable would compute a
// different corte than the preview Fer approved — the test fails and the
// port must not ship.
// #599 — the commission math is EXACT DECIMAL on both sides: the rate is
// read as its exact decimal representation (historic stored number → its
// shortest round-trip decimal; or decimal text supplied by the caller),
// multiplied against the integer gross cents and rounded ONCE half up.
// Binary floats never touch the multiplication: 25¢ × 58% = 14.5¢ → 15¢,
// where Math.round(25 × 0.58) read 14.499999999999998 → 14.
import { describe, expect, it } from "vitest";
import { planCorte, type CorteLineInput, type CorteWriteOffInput } from "./pointOfSale";
import { commissionCentsOf, correctionRate, storedCommissionRate } from "./pointCutCommission";
import { commissionCentsOf as commissionCentsOfPort, planCortePort } from "../../functions/src/pointCutMath.mjs";

type PortEntry = Parameters<typeof planCortePort>[0][number];
type PortLine = CorteLineInput;
type PortWriteOff = CorteWriteOffInput;

const NOW = "2026-11-21T12:00:00.000Z";
const entry = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  pointId: "pt1",
  productId: "p1",
  productName: "Reloj",
  entryDate: "2026-11-01",
  quantity: 10,
  consumedQty: 0,
  markedPriceCents: 10000,
  unitCostCents: 5000,
  createdAt: NOW,
  ...over,
});

describe("planCorte TS ↔ mjs port lockstep (#524)", () => {
  const cases: Array<{ name: string; entries: PortEntry[]; lines: PortLine[]; writeOffs: PortWriteOff[]; rate: number | string }> = [
    { name: "ejemplo de la issue", entries: [entry("e1")], lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 5 }], writeOffs: [{ productId: "p1", markedPriceCents: 10000, qty: 1, reason: "Dañada" }], rate: 0.2 },
    { name: "dos entradas FIFO con venta y baja cruzadas", entries: [entry("e1", { quantity: 3 }), entry("e2", { entryDate: "2026-11-10", quantity: 3 })], lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 2 }], writeOffs: [{ productId: "p1", markedPriceCents: 10000, qty: 2, reason: "Robo" }], rate: 0.2 },
    { name: "precios mezclados con precio elegido", entries: [entry("e100", { quantity: 3, markedPriceCents: 10000 }), entry("e120", { quantity: 4, entryDate: "2026-11-02", markedPriceCents: 12000 })], lines: [{ productId: "p1", markedPriceCents: 12000, soldQty: 2 }], writeOffs: [{ productId: "p1", markedPriceCents: 10000, qty: 1, reason: "Perdida" }], rate: 0.2 },
    { name: "costo faltante", entries: [entry("e1", { unitCostCents: undefined })], lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1 }], writeOffs: [], rate: 0.2 },
    { name: "stock insuficiente", entries: [entry("e1")], lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 11 }], writeOffs: [], rate: 0.2 },
    { name: "cantidades fraccionarias", entries: [entry("e1")], lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 1.5 }], writeOffs: [{ productId: "p1", markedPriceCents: 10000, qty: 0.5, reason: "Prueba" }], rate: 0.2 },
    { name: "comisión con centavos impares", entries: [entry("e1", { quantity: 3, markedPriceCents: 9999 })], lines: [{ productId: "p1", markedPriceCents: 9999, soldQty: 3 }], writeOffs: [], rate: 0.2 },
    { name: "variante y consumo previo", entries: [entry("e1", { variantId: "v-cafe", quantity: 8, consumedQty: 2 }), entry("e2", { variantId: "v-negra", quantity: 5, entryDate: "2026-11-05" })], lines: [{ productId: "p1", variantId: "v-cafe", markedPriceCents: 10000, soldQty: 4 }], writeOffs: [{ productId: "p1", variantId: "v-negra", markedPriceCents: 10000, qty: 2, reason: "Rayada" }], rate: 0.15 },
    // #599 — exact decimal commission, same plan on both sides.
    { name: "#599 comisión exacta: 25¢ al 58% → 15¢ (el flotante daba 14)", entries: [entry("e1", { quantity: 3, markedPriceCents: 25, unitCostCents: 10 })], lines: [{ productId: "p1", markedPriceCents: 25, soldQty: 1 }], writeOffs: [], rate: 0.58 },
    { name: "#599 texto decimal «0.58» = número 0.58", entries: [entry("e1", { quantity: 3, markedPriceCents: 25, unitCostCents: 10 })], lines: [{ productId: "p1", markedPriceCents: 25, soldQty: 1 }], writeOffs: [], rate: "0.58" },
    { name: "#599 límite inferior: comisión 0%", entries: [entry("e1")], lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 2 }], writeOffs: [], rate: 0 },
    { name: "#599 límite superior: comisión 100% entrega todo el bruto", entries: [entry("e1")], lines: [{ productId: "p1", markedPriceCents: 10000, soldQty: 2 }], writeOffs: [], rate: 1 },
  ];

  for (const testCase of cases) {
    it(`produjo el mismo plan: ${testCase.name}`, () => {
      const ts = planCorte(testCase.entries, testCase.lines, testCase.writeOffs, testCase.rate);
      const port = planCortePort(testCase.entries, testCase.lines, testCase.writeOffs, testCase.rate);
      expect(port).toEqual(ts);
    });
  }

  it("#599: 25¢ al 58% registran comisión 15 y neto 10 en cliente y servidor", () => {
    const e = [entry("e1", { quantity: 3, markedPriceCents: 25, unitCostCents: 10 })];
    const lines = [{ productId: "p1", markedPriceCents: 25, soldQty: 1 }];
    const ts = planCorte(e, lines, [], 0.58);
    const port = planCortePort(e, lines, [], 0.58);
    expect(ts.totals.commissionCents).toBe(15);
    expect(ts.totals.netCents).toBe(10);
    expect(port.totals.commissionCents).toBe(15);
    expect(port.totals.netCents).toBe(10);
  });

  it("#599: el redondeo es UNO sobre el bruto — dos líneas de 25¢ al 58% dan 29 en cliente y servidor (no 15 + 15)", () => {
    const lots = [
      entry("e-dulce", { quantity: 2, markedPriceCents: 25, unitCostCents: 10 }),
      entry("e-goma", { productId: "p2", quantity: 2, markedPriceCents: 25, unitCostCents: 10, entryDate: "2026-12-02" }),
    ];
    const lines = [
      { productId: "p1", markedPriceCents: 25, soldQty: 1 },
      { productId: "p2", markedPriceCents: 25, soldQty: 1 },
    ];
    const ts = planCorte(lots, lines, [], "0.58");
    const port = planCortePort(lots, lines, [], "0.58");
    expect(port).toEqual(ts);
    // 50¢ × 58% = 29¢; per line it would read 15 + 15 = 30.
    expect(ts.totals.commissionCents).toBe(29);
    expect(port.totals.commissionCents).toBe(29);
  });

  it("#599: tres piezas de 25¢ al 58% dan 44 (43.5) en un solo redondeo, no 15 × 3", () => {
    const lots = [entry("e1", { quantity: 3, markedPriceCents: 25, unitCostCents: 10 })];
    const lines = [{ productId: "p1", markedPriceCents: 25, soldQty: 3 }];
    expect(planCorte(lots, lines, [], "0.58").totals.commissionCents).toBe(44);
    expect(planCortePort(lots, lines, [], "0.58").totals.commissionCents).toBe(44);
  });
});

describe("comisión decimal exacta (#599): mismo centavo en cliente y servidor", () => {
  const cases: Array<{ name: string; gross: number; rate: number | string; expected: number }> = [
    { name: "25¢ al 58%: 14.5 se redondea a 15 (el producto flotante era 14.499…8 → 14)", gross: 25, rate: 0.58, expected: 15 },
    { name: "50¢ al 29%: 14.5 → 15", gross: 50, rate: 0.29, expected: 15 },
    { name: "100¢ al 14.5%: 14.5 → 15 con tasa de tres decimales", gross: 100, rate: 0.145, expected: 15 },
    { name: "0% no comisiona", gross: 50000, rate: 0, expected: 0 },
    { name: "15% histórico sigue leyéndose igual", gross: 10000, rate: 0.15, expected: 1500 },
    { name: "20% del piloto sigue leyéndose igual", gross: 50000, rate: 0.2, expected: 10000 },
    { name: "tasa tope 100% entrega todo el bruto", gross: 12345, rate: 1, expected: 12345 },
    { name: "bruto 0 no comisiona", gross: 0, rate: 0.58, expected: 0 },
    { name: "bruto grande queda dentro de precisión segura (99999999 × 0.58 = 57999999.42 → 57999999)", gross: 99999999, rate: 0.58, expected: 57999999 },
    { name: "la fracción baja redondea hacia abajo: 29997 al 20% = 5999.4 → 5999", gross: 29997, rate: 0.2, expected: 5999 },
    // #599 (PO 30-nov): la tasa histórica guardada como NÚMERO se lee por su
    // decimal más corto (String(19.9/100) = "0.19899999999999998"); el porcentaje
    // que se muestra (19.9%) es OTRO valor exacto. Ambos lados leen igual.
    { name: "PO 30-nov: el número 19.9/100 sobre 500¢ → 99 (el neto es 401)", gross: 500, rate: 19.9 / 100, expected: 99 },
    { name: "PO 30-nov: el texto «0.199» (19.9% escrito) sobre 500¢ → 100 (el neto es 400)", gross: 500, rate: "0.199", expected: 100 },
    // #599 (hallazgo Moderado): dos textos que el flotante iguala dan centavos distintos.
    { name: "hallazgo Moderado: el texto «0.579999999999999999999» sobre 25¢ → 14 (el número 0.58 da 15)", gross: 25, rate: "0.579999999999999999999", expected: 14 },
  ];

  for (const { name, gross, rate, expected } of cases) {
    it(`cliente: ${name}`, () => {
      expect(commissionCentsOf(gross, rate)).toBe(expected);
    });
    it(`servidor: ${name}`, () => {
      expect(commissionCentsOfPort(gross, rate)).toBe(expected);
    });
  }

  it("el texto decimal «0.58» y el número 0.58 son la misma tasa exacta (ambos lados)", () => {
    expect(commissionCentsOf(25, "0.58")).toBe(15);
    expect(commissionCentsOfPort(25, "0.58")).toBe(15);
  });

  it("una tasa corrupta se rechaza con RangeError, nunca un centavo inventado (ambos lados)", () => {
    for (const bad of [Number.NaN, -0.2, "abc", "", "   ", "0,58"] as Array<number | string>) {
      expect(() => commissionCentsOf(100, bad)).toThrow(RangeError);
      expect(() => commissionCentsOfPort(100, bad)).toThrow(RangeError);
    }
  });

  it("una comisión fuera de precisión segura se rechaza en vez de perder centavos en silencio (ambos lados)", () => {
    expect(() => commissionCentsOf(Number.MAX_SAFE_INTEGER, 2)).toThrow(RangeError);
    expect(() => commissionCentsOfPort(Number.MAX_SAFE_INTEGER, 2)).toThrow(RangeError);
  });

  it("#599 (PO 30-nov): la tasa guardada que el cliente lee del corte entra al math del servidor con el mismo centavo", () => {
    // A historic corte: only the number, no decimal text (shown as 19.9%).
    const corte = { commissionRate: 19.9 / 100 };
    const untouched = correctionRate(false, "19.9", corte);
    expect(untouched.applies).toBe("stored");
    if (untouched.applies !== "stored") return;
    // What the client previews and what the callable computes read the SAME value.
    expect(commissionCentsOf(500, untouched.rate)).toBe(99);
    expect(commissionCentsOfPort(500, untouched.rate)).toBe(99);
    expect(planCorte([entry("e1", { quantity: 3, markedPriceCents: 500 })], [{ productId: "p1", markedPriceCents: 500, soldQty: 1 }], [], untouched.rate).totals).toMatchObject({ commissionCents: 99, netCents: 401 });
    expect(planCortePort([entry("e1", { quantity: 3, markedPriceCents: 500 })], [{ productId: "p1", markedPriceCents: 500, soldQty: 1 }], [], untouched.rate).totals).toMatchObject({ commissionCents: 99, netCents: 401 });

    // An explicit edit to 19.9% is the exact decimal 0.199: another value.
    const edited = correctionRate(true, "19.9", corte);
    expect(edited.applies).toBe("edited");
    if (edited.applies !== "edited") return;
    expect(commissionCentsOf(500, edited.rate)).toBe(100);
    expect(commissionCentsOfPort(500, edited.rate)).toBe(100);
    expect(planCortePort([entry("e1", { quantity: 3, markedPriceCents: 500 })], [{ productId: "p1", markedPriceCents: 500, soldQty: 1 }], [], edited.rate).totals).toMatchObject({ commissionCents: 100, netCents: 400 });

    // A corte WITH decimal text keeps that text (the number and the text read the same).
    expect(storedCommissionRate({ commissionRate: 0.585, commissionRateDecimal: "0.58500000000000000000000001" })).toBe("0.58500000000000000000000001");
    expect(commissionCentsOfPort(100, storedCommissionRate({ commissionRate: 0.585, commissionRateDecimal: "0.58500000000000000000000001" })!)).toBe(59);
  });
});

describe("planCorte TS ↔ mjs port lockstep (#605 H2: presupuesto de escrituras)", () => {
  const NOW = "2026-12-01T12:00:00.000Z";
  const lots = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `lot${i}`, pointId: "pt1", productId: "p1", productName: "Reloj",
      entryDate: "2026-11-01", quantity: 1, consumedQty: 0, markedPriceCents: 10000,
      unitCostCents: 5000, createdAt: NOW,
    }));

  it("el límite de 500 escrituras se rehúsa igual en ambos lados (497 entregas)", () => {
    const entries = lots(497);
    const line = { productId: "p1", markedPriceCents: 10000, soldQty: 497 };
    const ts = planCorte(entries as never, [line], [], 0.2);
    const port = planCortePort(entries as never, [line], [], 0.2);
    expect(port).toEqual(ts);
    expect(ts.errors[0]).toMatch(/497 entregas distintas/);
  });

  it("496 entregas caben en ambos lados", () => {
    const entries = lots(496);
    const line = { productId: "p1", markedPriceCents: 10000, soldQty: 496 };
    const ts = planCorte(entries as never, [line], [], 0.2);
    const port = planCortePort(entries as never, [line], [], 0.2);
    expect(port).toEqual(ts);
    expect(ts.errors).toEqual([]);
  });
});
