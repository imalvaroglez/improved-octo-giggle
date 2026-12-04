import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// #611 r3: cliente (src/lib/text.ts, INVISIBLE) y servidor
// (functions/src/pointIdentity.mjs, FORMATTING) definen el MISMO conjunto de
// caracteres sin dibujo. Las devoluciones de Testing nacieron de espejos que
// divergían en silencio (U+180F rechazado por ninguno). Este contrato extrae
// ambas clases de los fuentes y les corre la misma batería: si un lado
// acepta lo que el otro rechaza — o una futura ampliación olvida un miembro
// de una familia invisible — la divergencia falla aquí, no en producción.

function extractCharClass(file: string, constName: string): RegExp {
  const source = readFileSync(file, "utf8");
  const line = source.split("\n").find((l) => l.includes(`const ${constName}`));
  if (line === undefined) throw new Error(`${constName} no está declarado en ${file}`);
  const literal = line.match(/\/(\[[^\n]+])\/gu/);
  if (literal === null) throw new Error(`${constName} de ${file} no es /[...]/gu`);
  // Sin "g": el original es replace-all (seguro), pero un .test() sobre una
  // regex con /g encadena lastIndex y alterna verdades.
  return new RegExp(literal[1], "u");
}

const CLIENT = extractCharClass("src/lib/text.ts", "INVISIBLE");
const SERVER = extractCharClass("functions/src/pointIdentity.mjs", "FORMATTING");

// Debe desaparecer: formatos (Cf), selectores de variación (VS), controles,
// no asignados/surrogados/privados COMO CLASE (con al menos un miembro real
// de cada familia en la batería — borrar la propiedad de ambos lados debe
// fallar aquí), y los rellenos visuales.
const INVISIBLE_BATTERY = [
  "\u00AD", "\u200B", "\u200E", "\u202E", "\u2060", "\uFEFF", // Cf clásicos
  "\u034F", "\u17B4", "\u17B5", "\u061C", // Mn invisibles explícitos + Cf
  "\u180B", "\u180D", "\u180E", "\u180F", // FVS1/3 + separador + FVS4
  "\uFE00", "\uFE0F", "\u{E0100}", "\u{E01EF}", // VS1..VS256
  "\u0007", "\u0085", "\u007F", // controles
  "\u{0378}", // Cn: sin asignar — tofu válido si sobrevive
  "\u{E000}", // Co: uso privado
  "\uD800", // Cs: surrogado huérfano (bajo /u no toca pares bien formados)
  "\u3164", "\u115F", "\u1160", "\uFFA0", "\u2800", // rellenos visuales
];

// Debe sobrevivir: letras y dígitos de distintos alfabetos, signos útiles,
// una marca combinante VISIBLE (e + acento agudo) y un astral (emoji) para
// que una clase futura que partiera pares surrogados falle aquí.
const VISIBLE_BATTERY = ["A", "ñ", "中", "7", "*", "—", "«", "e\u0301", "\u{1F600}"];

describe("paridad cliente/servidor de nombres visibles (#611)", () => {
  it("ambas clases declaran las propiedades de familia, no rangos manuales", () => {
    for (const regex of [CLIENT, SERVER]) {
      expect(regex.source).toContain("\\p{Cf}");
      expect(regex.source).toContain("\\p{Variation_Selector}");
    }
  });

  it("toda la batería invisible se elimina IGUAL en cliente y servidor", () => {
    for (const blank of INVISIBLE_BATTERY) {
      expect(CLIENT.test(blank), `cliente debería eliminar U+${blank.codePointAt(0)!.toString(16)}`).toBe(true);
      expect(SERVER.test(blank), `servidor debería eliminar U+${blank.codePointAt(0)!.toString(16)}`).toBe(true);
    }
  });

  it("ningún carácter visible es eliminado por ninguno de los dos lados", () => {
    for (const visible of VISIBLE_BATTERY) {
      expect(CLIENT.test(visible), `cliente no debería tocar ${JSON.stringify(visible)}`).toBe(false);
      expect(SERVER.test(visible), `servidor no debería tocar ${JSON.stringify(visible)}`).toBe(false);
    }
  });
});
