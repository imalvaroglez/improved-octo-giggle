// #598 — the commission field of the corte dialog, read as the operator typed
// it: empty = the point's suggested rate, a rate from 0 to 100 with comma or
// dot, and an ERROR for anything else — never a silent rate she did not type.
import { describe, it, expect } from "vitest";
import { readCommission, percentText } from "./cutCommission";

describe("readCommission · la comisión tal como se escribió (#598)", () => {
  it("vacía significa «la comisión sugerida del punto»", () => {
    expect(readCommission("")).toEqual({ kind: "suggested" });
    expect(readCommission("   ")).toEqual({ kind: "suggested" });
  });

  it("un número de 0 a 100, con punto o con coma, es la tasa del corte", () => {
    expect(readCommission("20")).toEqual({ kind: "rate", rate: 0.2, pct: 20 });
    expect(readCommission("12.5")).toEqual({ kind: "rate", rate: 0.125, pct: 12.5 });
    expect(readCommission("12,5")).toEqual({ kind: "rate", rate: 0.125, pct: 12.5 });
    expect(readCommission(" 30 ")).toEqual({ kind: "rate", rate: 0.3, pct: 30 });
    expect(readCommission("0")).toEqual({ kind: "rate", rate: 0, pct: 0 });
    expect(readCommission("100")).toEqual({ kind: "rate", rate: 1, pct: 100 });
  });

  it("lo que no es una tasa válida es un error: nunca vuelve a la sugerida en silencio", () => {
    for (const text of ["veinte", "20%", "101", "-5", "12.5.5", "1.234,5", "Infinity", "NaN"]) {
      expect(readCommission(text), text).toEqual({ kind: "invalid" });
    }
  });
});

describe("percentText · la tasa que el campo y el resumen nombran", () => {
  it("sin ceros de más ni ruido de decimales", () => {
    expect(percentText(0.2)).toBe("20");
    expect(percentText(0.125)).toBe("12.5");
    expect(percentText(0)).toBe("0");
    expect(percentText(1)).toBe("100");
    expect(percentText(0.3333)).toBe("33.33");
  });
});
