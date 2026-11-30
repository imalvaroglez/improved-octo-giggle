// #598 — the commission field of the corte dialog, read as the operator typed
// it. EMPTY means "the point's suggested rate"; anything else must be a rate
// from 0 to 100 with comma or dot. A text that is not a rate is an ERROR that
// blocks the cut: it never turns into a rate she did not type.
import { commissionFromPercent } from "../../lib/pointCutCommission";

export type CommissionInput =
  | { kind: "suggested" }
  | { kind: "rate"; rate: number; pct: number }
  | { kind: "invalid" };

/** Said under the field while its text is not a rate. */
export const COMMISSION_ERROR = "Escribe un porcentaje entre 0 y 100, por ejemplo 20 o 12.5.";

/** One reading path (#599): the same exact-decimal parser the corte uses, so a
 * text the field accepts is exactly the rate the server multiplies by. */
export function readCommission(text: string): CommissionInput {
  const raw = text.trim();
  if (raw === "") return { kind: "suggested" };
  const fraction = commissionFromPercent(raw);
  if (!fraction) return { kind: "invalid" };
  return { kind: "rate", rate: fraction.rate, pct: Number(raw.replace(",", ".")) };
}
