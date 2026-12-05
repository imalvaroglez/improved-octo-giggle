// #599 — the cortes history of a point and the detail of one corte: pure
// reads over what the trusted callables saved. Nothing here computes money:
// the detail shows the stored lines, lots (entries) and totals as they were
// registered, so what the operator reads is exactly what was written.
import type { PointEntry, PointOperation } from "../types";

const MONTH_NAMES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

/** Month (YYYY-MM) the corte's effective date belongs to; "" without one. */
export function cortePeriod(corte: Pick<PointOperation, "effectiveDate">): string {
  return (corte.effectiveDate ?? "").slice(0, 7);
}

/** «noviembre 2026» — the store's closings speak in months, so does the history. */
export function periodLabel(period: string): string {
  const [year, month] = period.split("-").map(Number);
  return MONTH_NAMES[month - 1] ? `${MONTH_NAMES[month - 1]} ${year}` : period;
}

/** Periods that have at least one corte, newest first. */
export function corteHistoryPeriods(cortes: Array<Pick<PointOperation, "effectiveDate">>): string[] {
  return [...new Set(cortes.map(cortePeriod).filter(Boolean))].sort().reverse();
}

/**
 * The history the operator asked for. ANNULLED and REPLACED cortes both
 * carry status «anulado» and stay hidden unless the operator asks for them:
 * the list shows the cortes that count, never a pile of superseded captures.
 * `pendingOnly` (#599, UX-01) narrows it to what is still to be collected —
 * the frequent task — and combines with the period the operator chose.
 */
export function visibleCortes<T extends Pick<PointOperation, "effectiveDate" | "status">>(
  cortes: T[],
  period: string,
  includeArchived: boolean,
  pendingOnly = false
): T[] {
  return cortes.filter((corte) =>
    (includeArchived || corte.status !== "anulado") &&
    (!period || cortePeriod(corte) === period) &&
    (!pendingOnly || corte.status === "pendiente_de_cobro")
  );
}

/** «3 piezas + 1 de baja» for the history row; "" when the corte has neither. */
export function cortePieceSummary(corte: Pick<PointOperation, "lines" | "writeOffs">): string {
  const sold = (corte.lines ?? []).reduce((sum, line) => sum + (line.soldQty ?? 0), 0);
  const bajas = (corte.writeOffs ?? []).reduce((sum, writeOff) => sum + (writeOff.qty ?? 0), 0);
  const units = (count: number, noun: string) => (count === 0 ? "" : `${count} ${count === 1 ? noun : noun + "s"}`);
  return [
    units(sold, "pieza"),
    bajas === 0 ? "" : `${units(bajas, "de baja")}`,
  ].filter(Boolean).join(" + ");
}

/** One lot (a merchandise entry) a line took pieces from, as saved. */
export type CorteLot = { entryId: string; quantity: number; entryDate?: string; unitCostCents?: number };

export type CortePieceLine = {
  key: string;
  name: string;
  quantity: number;
  unitPriceCents: number;
  /** quantity × marked price: the piece's share of the GROSS. The commission
   * is never split per line — it rounds once over the whole corte (#599). */
  grossCents: number;
  lots: CorteLot[];
};

export type CorteBajaLine = { key: string; name: string; quantity: number; reason: string; lots: CorteLot[] };

type CorteEvidence = Pick<PointOperation, "lines" | "writeOffs" | "saleAllocations" | "writeOffAllocations">;
type EntryFact = Pick<PointEntry, "productName" | "variantColor" | "entryDate" | "unitCostCents">;

function lotsOf(
  groups: Array<{ lineIndex: number; allocations: Array<{ entryId: string; quantity: number }> }> | undefined,
  lineIndex: number,
  entryById: ReadonlyMap<string, EntryFact>
): CorteLot[] {
  return (groups?.find((group) => group.lineIndex === lineIndex)?.allocations ?? []).map((allocation) => {
    const entry = entryById.get(allocation.entryId);
    return {
      entryId: allocation.entryId,
      quantity: allocation.quantity,
      ...(entry?.entryDate === undefined ? {} : { entryDate: entry.entryDate }),
      ...(entry?.unitCostCents === undefined ? {} : { unitCostCents: entry.unitCostCents }),
    };
  });
}

/**
 * The corte's capture, piece by piece and lot by lot. Names come from the
 * entry the pieces left (or the product catalog); an entry no longer in
 * view simply leaves its lot without date or cost — the saved evidence is
 * never invented forward.
 */
export function corteDetail(
  corte: CorteEvidence,
  entryById: ReadonlyMap<string, EntryFact>,
  productNameOf: (productId: string) => string | undefined
): { sold: CortePieceLine[]; bajas: CorteBajaLine[] } {
  const nameOf = (productId: string, lots: CorteLot[]) => {
    const sample = lots.map((lot) => entryById.get(lot.entryId)).find(Boolean);
    const product = sample?.productName ?? productNameOf(productId) ?? "Producto";
    const variant = sample?.variantColor;
    return variant ? `${product} · ${variant}` : product;
  };
  const sold = (corte.lines ?? []).map((line, index) => {
    const lots = lotsOf(corte.saleAllocations, index, entryById);
    return {
      key: `sold-${index}`,
      name: nameOf(line.productId, lots),
      quantity: line.soldQty,
      unitPriceCents: line.markedPriceCents,
      grossCents: line.soldQty * line.markedPriceCents,
      lots,
    };
  });
  const bajas = (corte.writeOffs ?? []).map((writeOff, index) => {
    const lots = lotsOf(corte.writeOffAllocations, index, entryById);
    return {
      key: `baja-${index}`,
      name: nameOf(writeOff.productId, lots),
      quantity: writeOff.qty,
      reason: writeOff.reason,
      lots,
    };
  });
  return { sold, bajas };
}
