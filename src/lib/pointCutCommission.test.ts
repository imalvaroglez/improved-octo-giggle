import { describe, expect, it } from "vitest";
import { commissionCentsOf, commissionFromPercent, commissionPercentText } from "./pointCutCommission";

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
