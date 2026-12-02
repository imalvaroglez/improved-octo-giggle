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

/** #581: whether a value carries anything the operator can read. Formatting
 * characters draw nothing (zero-width spaces, soft hyphen), so a name made
 * only of them is empty — the same rule the point identity callable applies. */
export function hasVisibleText(value: string): boolean {
  return value.normalize("NFC").replace(/\p{Cf}/gu, "").trim().length > 0;
}
