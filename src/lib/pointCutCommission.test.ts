import { describe, expect, it } from "vitest";
import {
  commissionCentsOf, commissionFromPercent, commissionPercentText, correctionRate, sameCommissionRate, storedCommissionRate,
} from "./pointCutCommission";

// #599 — contrato de la comisión: cómo se lee el porcentaje que captura la
// operadora, cómo se muestra de nuevo una tasa guardada y el redondeo
// EXACTO y único sobre el bruto. El par cliente-servidor se prueba en
// pointCutMathPort.test.ts; aquí se fija el comportamiento del cliente.

describe("commissionFromPercent (#599): el porcentaje que captura la operadora", () => {
  it("acepta enteros, decimales con punto o coma, espacios alrededor y cero", () => {
    expect(commissionFromPercent("20")).toEqual({ rate: 0.2, decimal: "0.20" });
    expect(commissionFromPercent("0")).toEqual({ rate: 0, decimal: "0.00" });
    expect(commissionFromPercent("58,5")).toEqual({ rate: 0.585, decimal: "0.585" });
    expect(commissionFromPercent(" 15 ")).toEqual({ rate: 0.15, decimal: "0.15" });
    expect(commissionFromPercent("100")).toEqual({ rate: 1, decimal: "1.00" });
    expect(commissionFromPercent("100,00")).toEqual({ rate: 1, decimal: "1.0000" });
  });

  it("rechaza todo lo que no es un porcentaje entre 0 y 100", () => {
    for (const bad of ["", "   ", "abc", "101", "100,5", "-5", "+5", "58.", ".5", "1e2", "1 000", "58,5.5", "١٠٠"]) {
      expect(commissionFromPercent(bad), bad).toBeNull();
    }
  });

  it("conserva los decimales tal cual: la fracción que viaja es el texto exacto", () => {
    // El número binario no puede guardar 24 decimales; el texto sí.
    const long = commissionFromPercent("12,34567890123456789012");
    expect(long?.decimal).toBe("0.1234567890123456789012");
    // La tasa máxima de decimales que acepta el servidor (26 en la fracción).
    expect(commissionFromPercent("12,3456789012345678901234")?.decimal).toBe("0.123456789012345678901234");
    expect(commissionFromPercent("12,345678901234567890123456789")).toBeNull();
  });
});

describe("commissionPercentText (#599): una tasa guardada se muestra como se capturó", () => {
  it("lee el texto decimal guardado, sin colas de ceros", () => {
    expect(commissionPercentText(0.2, "0.20")).toBe("20");
    expect(commissionPercentText(0.58, "0.58")).toBe("58");
    expect(commissionPercentText(0.145, "0.145")).toBe("14.5");
    expect(commissionPercentText(0, "0.00")).toBe("0");
    expect(commissionPercentText(1, "1.00")).toBe("100");
    expect(commissionPercentText(0.005, "0.005")).toBe("0.5");
    expect(commissionPercentText(0.58, "0.58500000000000000000000001")).toBe("58.500000000000000000000001");
  });

  it("sin texto decimal, lee el número histórico por su decimal más corto", () => {
    expect(commissionPercentText(0.2)).toBe("20");
    expect(commissionPercentText(0.58)).toBe("58");
    expect(commissionPercentText(0.145)).toBe("14.5");
    expect(commissionPercentText(0.005)).toBe("0.5");
    // Un texto ilegible cae al número, nunca a basura.
    expect(commissionPercentText(0.58, "58%")).toBe("58");
  });

  it("ida y vuelta: toda tasa válida vuelve a mostrarse con el mismo porcentaje", () => {
    for (const percent of ["0", "20", "58", "58,5", "14,50", "100", "0,5", "33,3333333333333", "99,99"]) {
      const parsed = commissionFromPercent(percent);
      expect(parsed, percent).not.toBeNull();
      // El porcentaje canónico: coma por punto y sin ceros a la derecha del decimal.
      const canonical = percent.replace(",", ".").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
      expect(commissionPercentText(parsed!.rate, parsed!.decimal), percent).toBe(canonical);
    }
  });
});

describe("commissionCentsOf (#599): un solo redondeo, al centavo, sobre el bruto", () => {
  it("$0.25 al 58% = $0.15 (1.24.4 entregaba $0.14)", () => {
    expect(commissionCentsOf(25, 0.58)).toBe(15);
    expect(commissionCentsOf(25, "0.58")).toBe(15);
  });

  it("se redondea UNA vez sobre el bruto: no por línea ni por pieza", () => {
    // Dos piezas de 25¢: bruto 50¢ × 58% = 29¢ (por línea serían 15 + 15 = 30).
    expect(commissionCentsOf(50, "0.58")).toBe(29);
    // Tres piezas de 25¢: 75¢ × 58% = 43.5 → 44 (por línea 15 × 3 = 45).
    expect(commissionCentsOf(75, "0.58")).toBe(44);
    // 29997 × 20% = 5999.4 → 5999 (una sola vez).
    expect(commissionCentsOf(29997, 0.2)).toBe(5999);
  });

  it("0% no comisiona, 100% entrega todo el bruto y el bruto cero no comisiona", () => {
    expect(commissionCentsOf(50000, 0)).toBe(0);
    expect(commissionCentsOf(50000, "0.00")).toBe(0);
    expect(commissionCentsOf(12345, 1)).toBe(12345);
    expect(commissionCentsOf(12345, "1.00")).toBe(12345);
    expect(commissionCentsOf(0, "0.58")).toBe(0);
  });

  it("una tasa o un bruto corrupto lanza RangeError en vez de inventar centavos", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -0.2, "abc", "", "  ", "0,58", "58%", "-0.5"]) {
      expect(() => commissionCentsOf(100, bad as string | number), String(bad)).toThrow(RangeError);
    }
    expect(() => commissionCentsOf(-5, 0.2)).toThrow(RangeError);
    expect(() => commissionCentsOf(12.5, 0.2)).toThrow(RangeError);
  });
});

// #599 — decisión del PO del 30 de noviembre: al corregir un corte antiguo,
// si la operadora deja la tasa sin editar se conserva la tasa histórica
// guardada, y la vista previa y la escritura leen ESE mismo valor.
describe("la tasa de una corrección (#599, PO 30-nov): una sola tasa en la vista previa y al guardar", () => {
  it("storedCommissionRate: la tasa guardada se lee como la lee el callable — su texto decimal, o el número por su decimal más corto", () => {
    // El número histórico sin texto: tal cual (19.9/100 NO es el double de 0.199).
    expect(storedCommissionRate({ commissionRate: 19.9 / 100 })).toBe(19.9 / 100);
    expect(String(storedCommissionRate({ commissionRate: 19.9 / 100 }))).toBe("0.19899999999999998");
    // Con texto decimal: el texto, verbatim.
    expect(storedCommissionRate({ commissionRate: 0.58, commissionRateDecimal: "0.58" })).toBe("0.58");
    expect(storedCommissionRate({ commissionRate: 0.2, commissionRateDecimal: "0.20" })).toBe("0.20");
    // Cero es una tasa válida con y sin texto.
    expect(storedCommissionRate({ commissionRate: 0 })).toBe(0);
    expect(storedCommissionRate({ commissionRate: 0, commissionRateDecimal: "0.00" })).toBe("0.00");
    expect(storedCommissionRate({ commissionRate: 1, commissionRateDecimal: "1.00" })).toBe("1.00");
    // Lo que el callable acepta se lee tal cual: ceros a la derecha y hasta 26 decimales.
    expect(storedCommissionRate({ commissionRate: 0.58, commissionRateDecimal: "0.580" })).toBe("0.580");
    expect(storedCommissionRate({ commissionRate: 0.1234567890123456789012345, commissionRateDecimal: "0.12345678901234567890123456" })).toBe("0.12345678901234567890123456");
  });

  it("storedCommissionRate: una tasa ausente o que el callable rechazaría no se usa (null)", () => {
    expect(storedCommissionRate(null)).toBeNull();
    expect(storedCommissionRate(undefined)).toBeNull();
    expect(storedCommissionRate({})).toBeNull();
    for (const bad of [
      { commissionRate: Number.NaN },
      { commissionRate: -0.2 },
      { commissionRate: 1.5 },
      // El texto no lee lo mismo que el número.
      { commissionRate: 0.58, commissionRateDecimal: "0.59" },
      { commissionRate: 0.58, commissionRateDecimal: "58%" },
      { commissionRate: 0.58, commissionRateDecimal: ".58" },
      { commissionRate: 0.58, commissionRateDecimal: 58 },
      // Más decimales de los que el servidor acepta (27).
      { commissionRate: 0.1234567890123456789012345, commissionRateDecimal: "0.123456789012345678901234567" },
    ] as Array<{ commissionRate?: number; commissionRateDecimal?: unknown }>) {
      expect(storedCommissionRate(bad as { commissionRate?: number; commissionRateDecimal?: string }), JSON.stringify(bad)).toBeNull();
    }
  });

  it("reproducción del hallazgo: el 19.9/100 guardado se muestra 19.9%; sobre $5.00 el guardado da 99/401 y el 19.9% escrito da 100/400", () => {
    const guardada = storedCommissionRate({ commissionRate: 19.9 / 100 })!;
    const escrita = commissionFromPercent("19.9")!.decimal;
    expect(commissionPercentText(19.9 / 100)).toBe("19.9");
    expect(commissionCentsOf(500, guardada)).toBe(99);
    expect(commissionCentsOf(500, escrita)).toBe(100);
    // 500 − 99 y 500 − 100.
    expect(500 - commissionCentsOf(500, guardada)).toBe(401);
    expect(500 - commissionCentsOf(500, escrita)).toBe(400);
  });

  it("correctionRate: sin escribir en el campo se conserva la guardada; al escribir se usa la escrita aunque diga lo mismo", () => {
    const corte = { commissionRate: 19.9 / 100 };
    expect(correctionRate(false, "19.9", corte)).toEqual({ applies: "stored", rate: 19.9 / 100 });
    expect(correctionRate(true, "19.9", corte)).toEqual({
      applies: "edited", rate: "0.199", commissionRate: 0.199, commissionRateDecimal: "0.199",
    });
    // Con texto decimal guardado: sin tocar viaja el texto; tocado, lo escrito.
    const conTexto = { commissionRate: 0.145, commissionRateDecimal: "0.145" };
    expect(correctionRate(false, "14.5", conTexto)).toEqual({ applies: "stored", rate: "0.145" });
    expect(correctionRate(true, "14.50", conTexto)).toEqual({
      applies: "edited", rate: "0.1450", commissionRate: 0.145, commissionRateDecimal: "0.1450",
    });
  });

  it("correctionRate: una edición a otra tasa viaja como el decimal exacto escrito", () => {
    expect(correctionRate(true, "10", { commissionRate: 0.2 })).toEqual({
      applies: "edited", rate: "0.10", commissionRate: 0.1, commissionRateDecimal: "0.10",
    });
    expect(correctionRate(true, "0", { commissionRate: 0.2 })).toEqual({
      applies: "edited", rate: "0.00", commissionRate: 0, commissionRateDecimal: "0.00",
    });
  });

  it("correctionRate: sin tasa guardada usable no hay tasa hasta que la operadora escribe una válida", () => {
    expect(correctionRate(false, "", null)).toEqual({ applies: "none", rate: null });
    expect(correctionRate(false, "", {})).toEqual({ applies: "none", rate: null });
    expect(correctionRate(false, "58", { commissionRate: 0.58, commissionRateDecimal: "0.59" })).toEqual({ applies: "none", rate: null });
    // Tocada pero ilegible: tampoco (el diálogo explica y no se confirma).
    for (const invalido of ["", "abc", "-5", "120", "58."]) {
      expect(correctionRate(true, invalido, { commissionRate: 0.2 }), invalido).toEqual({ applies: "none", rate: null });
    }
    // En cuanto escribe una válida, esa aplica.
    expect(correctionRate(true, "58,5", {})).toEqual({
      applies: "edited", rate: "0.585", commissionRate: 0.585, commissionRateDecimal: "0.585",
    });
  });

  it("cero guardado sin texto se conserva sin tocar el campo (no se confunde con «sin tasa»)", () => {
    expect(correctionRate(false, "0", { commissionRate: 0 })).toEqual({ applies: "stored", rate: 0 });
    expect(commissionCentsOf(500, correctionRate(false, "0", { commissionRate: 0 }).rate!)).toBe(0);
  });
});

// #599 — hallazgo «Moderado» de la revisión de código: «Guardar» debe distinguir
// decimales exactos que difieren en centavos. Dos tasas son «la misma» cuando su
// decimal exacto normalizado coincide; nunca cuando sólo coincide el número
// binario. TODA comparación de tasas del cliente pasa por este helper.
describe("sameCommissionRate (#599, hallazgo Moderado): el mismo valor decimal exacto", () => {
  it("«0.580» y «58» son el mismo valor; 57.999999999999999999% NO es 58% aunque el flotante sea 0.58", () => {
    // El número binario no los distingue: por eso no se comparan números.
    expect(commissionFromPercent("57.999999999999999999")?.rate).toBe(0.58);
    expect(sameCommissionRate("0.580", "0.58")).toBe(true);
    expect(sameCommissionRate("0.580", 0.58)).toBe(true);
    expect(sameCommissionRate(0.58, "0.58")).toBe(true);
    expect(sameCommissionRate("0.57999999999999999999", "0.58")).toBe(false);
    expect(sameCommissionRate("0.57999999999999999999", 0.58)).toBe(false);
    expect(sameCommissionRate("0.58", "0.57999999999999999999")).toBe(false);
  });

  it("sobre 25 centavos esas dos tasas comisionan 15 y 14: por eso no son la misma", () => {
    expect(commissionCentsOf(25, "0.58")).toBe(15);
    expect(commissionCentsOf(25, "0.57999999999999999999")).toBe(14);
  });

  it("el número histórico y el porcentaje que muestra pueden ser otro valor exacto", () => {
    expect(commissionPercentText(19.9 / 100)).toBe("19.9");
    expect(sameCommissionRate(19.9 / 100, "0.199")).toBe(false);
    expect(sameCommissionRate(19.9 / 100, 19.9 / 100)).toBe(true);
    expect(sameCommissionRate(storedCommissionRate({ commissionRate: 19.9 / 100 }), "0.199")).toBe(false);
  });

  it("normaliza exponente, ceros a la izquierda y ceros a la derecha", () => {
    expect(sameCommissionRate(1e-7, "0.0000001")).toBe(true);
    expect(sameCommissionRate(1.5e-7, "0.00000015")).toBe(true);
    expect(sameCommissionRate(0, "0.00")).toBe(true);
    expect(sameCommissionRate(1, "1.000")).toBe(true);
    expect(sameCommissionRate("00.580", "0.58")).toBe(true);
    expect(sameCommissionRate("0.58 ", "0.5800")).toBe(true);
    expect(sameCommissionRate(0.2, 0.2)).toBe(true);
    expect(sameCommissionRate("0.20", "0.2")).toBe(true);
  });

  it("una tasa ausente o ilegible sólo es «la misma» que otra ausente o ilegible idéntica", () => {
    // Un punto histórico sin sugerencia: nada cambió.
    expect(sameCommissionRate(null, null)).toBe(true);
    expect(sameCommissionRate(undefined, null)).toBe(true);
    expect(sameCommissionRate(storedCommissionRate({}), storedCommissionRate(undefined))).toBe(true);
    expect(sameCommissionRate(null, "0.58")).toBe(false);
    expect(sameCommissionRate("0.58", null)).toBe(false);
    expect(sameCommissionRate("abc", "0.58")).toBe(false);
    expect(sameCommissionRate(Number.NaN, 0.58)).toBe(false);
    expect(sameCommissionRate(-0.2, 0.2)).toBe(false);
    expect(sameCommissionRate("", 0)).toBe(false);
  });

  it("las dos lecturas del cliente — la guardada y la escrita — pasan por aquí", () => {
    const guardada = storedCommissionRate({ commissionRate: 0.58, commissionRateDecimal: "0.58" })!;
    expect(sameCommissionRate(commissionFromPercent("58.0")!.decimal, guardada)).toBe(true);
    expect(sameCommissionRate(commissionFromPercent("57.999999999999999999")!.decimal, guardada)).toBe(false);
    // Un punto con la tasa sólo como número.
    expect(sameCommissionRate(commissionFromPercent("58")!.decimal, storedCommissionRate({ commissionRate: 0.58 })!)).toBe(true);
    expect(sameCommissionRate(commissionFromPercent("58.000001")!.decimal, storedCommissionRate({ commissionRate: 0.58 })!)).toBe(false);
  });
});
