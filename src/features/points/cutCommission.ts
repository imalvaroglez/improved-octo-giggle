// #598 — the commission field of the corte dialog, read as the operator typed
// it. EMPTY means "the point's suggested rate"; anything else must be a rate
// from 0 to 100 with comma or dot. A text that is not a rate is an ERROR that
// blocks the cut: it never turns into a rate she did not type.
export type CommissionInput =
  | { kind: "suggested" }
  | { kind: "rate"; rate: number; pct: number }
  | { kind: "invalid" };

/** Said under the field while its text is not a rate. */
export const COMMISSION_ERROR = "Escribe un porcentaje entre 0 y 100, por ejemplo 20 o 12.5.";

export function readCommission(text: string): CommissionInput {
  const raw = text.trim();
  if (raw === "") return { kind: "suggested" };
  const pct = Number(raw.replace(",", "."));
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return { kind: "invalid" };
  return { kind: "rate", rate: pct / 100, pct };
}

/** A rate as the field and the summary name it: 0.2 → "20", 0.125 → "12.5". */
export function percentText(rate: number): string {
  return String(Number((rate * 100).toFixed(2)));
}
