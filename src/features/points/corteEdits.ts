import type { PointOperation } from "../../types";

/** #594: the pieces an annulment hands back, in the operator's words. Null
 * when the record carries no lines to summarize (older evidence). */
export function annulSummary(
  corte: Pick<PointOperation, "lines" | "writeOffs">
): { detail: string; returns: string } | null {
  const sold = (corte.lines ?? []).reduce((sum, line) => sum + (line.soldQty ?? 0), 0);
  const bajas = (corte.writeOffs ?? []).reduce((sum, line) => sum + (line.qty ?? 0), 0);
  const total = sold + bajas;
  if (total === 0) return null;
  const detail = [
    sold > 0 ? `${sold} ${sold === 1 ? "vendida" : "vendidas"}` : "",
    bajas > 0 ? `${bajas} de baja` : "",
  ].filter(Boolean).join(" + ");
  const returns = total === 1
    ? "La pieza vuelve exactamente como estaba y podrás capturar el corte de nuevo."
    : `Las ${total} piezas vuelven exactamente como estaban y podrás capturar el corte de nuevo.`;
  return { detail, returns };
}

/** The reason a cut edit was refused, as the dialog shows it: the error's own
 * message (the callable explains itself in Spanish; a network error keeps its
 * text), except for an opaque internal failure or no message at all. The
 * Functions SDK appends the HTTP status to every message ("… [400]"); the
 * operator never needs that. */
export function corteRefusal(error: unknown, fallback: string): string {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (code === "functions/internal" || typeof message !== "string" || !message.trim()) return fallback;
  return message.replace(/\s+\[\d{3}\]$/, "");
}
