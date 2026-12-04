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
 * Characters that draw nothing, whatever their Unicode class: format and
 * non-whitespace control characters, unassigned/surrogates, variation
 * selectors and the
 * Hangul fillers — letters on paper only: a card full of them is a blank
 * card. NOT the plain space: whitespace keeps its own collapse rule in
 * comparable names. Shared reading rule with functions/src/pointIdentity.mjs.
 */
const INVISIBLE = /[\u0000-\u0008\u000E-\u001F\u007F\u0080-\u009F\p{Cf}\p{Cs}\p{Co}\p{Cn}\u115F\u1160\u3164\uFFA0\uFE00-\uFE0F\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF\u034F\u17B4\u17B5\u180B-\u180D\u2800\u{E0100}-\u{E01EF}]/gu;

/** #581/#611: whether a value carries anything the operator can read. A name
 * made only of invisible characters (in any Unicode flavour) is empty — the
 * same rule the point identity callable applies. */
export function hasVisibleText(value: string): boolean {
  return value.normalize("NFC").replace(INVISIBLE, "").trim().length > 0;
}
