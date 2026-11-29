import { describe, expect, it } from "vitest";
import { hasVisibleText, looseText } from "./text";

describe("hasVisibleText", () => {
  it("un nombre sólo con caracteres invisibles o espacios está vacío", () => {
    for (const blank of ["", "   ", "\u200B", " \u00AD\u200B ", "\u2060", ""]) {
      expect(hasVisibleText(blank), JSON.stringify(blank)).toBe(false);
    }
  });

  it("un nombre con letras sigue valiendo aunque traiga caracteres invisibles", () => {
    expect(hasVisibleText("Vitrina\u200Bnorte")).toBe(true);
    expect(hasVisibleText(" Caja ")).toBe(true);
    expect(hasVisibleText("***")).toBe(true);
  });

  it("no confunde un nombre válido con su forma suelta de búsqueda", () => {
    expect(hasVisibleText("Caja")).toBe(true);
    expect(looseText("Caja")).toBe("caja");
  });
});
