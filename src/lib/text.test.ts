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

describe("hasVisibleText (#611: nada legible, ningún carácter invisible)", () => {
  it("un relleno hangul, un selector de variación o un control no forman un nombre", () => {
    for (const blank of ["\u3164", "\u3164\u3164", "\uFE00", "A\uFE00".slice(1), "\u0007", "\u0007\u0007", "\u115F", "\uFFA0"]) {
      expect(hasVisibleText(blank), JSON.stringify(blank)).toBe(false);
    }
  });

  it("las letras siguen valiendo aunque acompañen caracteres invisibles", () => {
    expect(hasVisibleText("Vitrina\u3164norte")).toBe(true);
    expect(hasVisibleText("Caf\u00E9")).toBe(true);
  });

  it("r3: toda la familia de selectores de variación y formatos, por propiedad", () => {
    // Devolución de Testing: U+180F (selector de variación mongol 4, Unicode 14)
    // pasaba la validación pese a ser invisible — categoría Mn, no Cf. La lista
    // manual de rangos omitía miembros; ahora la familia entera se cubre por
    // \p{Variation_Selector} y \p{Cf} (paridad persistida en
    // text-server-parity.test.ts).
    for (const blank of [
      "\u180F", // FVS4: el miembro omitido que devolvió la historia
      "\u180B", // FVS1
      "\u180E", // separador vocálico mongol (Cf)
      "\u061C", // marca árabe (Cf, cubierto por propiedad)
      "\uFE0F", // VS16
      "\u{E01EF}", // último VS256
    ]) {
      expect(hasVisibleText(blank), `U+${blank.codePointAt(0)!.toString(16)}`).toBe(false);
    }
  });
});
