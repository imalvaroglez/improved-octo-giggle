/** #219: the ONE loose text normalization — diacritics folded (NFD),
 * letters+digits only, es-MX lowercase. Shared by the search match pass
 * (#302) and duplicate-name detection so they can never drift. */
export function looseText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .toLocaleLowerCase("es-MX");
}

/**
 * Characters that draw nothing, whatever their Unicode class. Families are
 * covered by Unicode PROPERTIES, not hand-listed ranges: \p{Cf} (formats:
 * ZWSP, soft hyphen, Mongolian vowel separator, joiners, BOM) and
 * \p{Variation_Selector} (FE00–FE0F, 180B–180D AND 180F, E0100–E01EF — all
 * category Mn, which is why "Cf + manual ranges" kept missing members; the
 * #611 return cause). Three Mn joiners that draw nothing (034F, 17B4,
 * 17B5) and the blank-looking fillers (Hangul, braille) stay explicit. NOT the plain space: whitespace keeps its own collapse rule in
 * comparable names. Mirrors FORMATTING in functions/src/pointIdentity.mjs;
 * text-server-parity.test.ts pins both to the same battery.
 */
const INVISIBLE = /[\u0000-\u0008\u000E-\u001F\u007F\u0080-\u009F\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Variation_Selector}\u034F\u17B4\u17B5\u115F\u1160\u3164\uFFA0\u2800]/gu;

/** #581/#611: whether a value carries anything the operator can read. A name
 * made only of invisible characters (in any Unicode flavour) is empty — the
 * same rule the point identity callable applies. */
export function hasVisibleText(value: string): boolean {
  return value.normalize("NFC").replace(INVISIBLE, "").trim().length > 0;
}
