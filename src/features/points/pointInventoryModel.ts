// #597 — pure model behind PointInventory: the consolidated view of one
// point's merchandise. One row per product + variant (deliveries/lots are
// retained inside the row), sold quantities derived ONLY from active cortes,
// and the contextual selection the operator builds before «Registrar corte»
// or «Retirar al almacén». Money is integer cents; quantities are integers.
// Everything derives from the props the parent already holds — no queries.
import type { PointEntry, PointOperation } from "../../types";
import { formatMoneyPlain } from "../../lib/money";

/** Cents → pesos (display only; exact cents never round away). */
export const centsToPesos = (cents: number): number => cents / 100;

/** One delivery lot inside a consolidated row (FIFO: oldest first). */
export type InventoryLot = {
  entryId: string;
  /** Physical entry date (YYYY-MM-DD). */
  entryDate: string;
  /** Pieces the lot still holds. */
  left: number;
  /** Pieces that entered on this lot. */
  quantity: number;
  markedPriceCents: number;
  /** Known unit cost, cents; absent = pending valuation. */
  unitCostCents?: number;
};

/** A consolidated inventory row: one per product + variant. */
export type InventoryRow = {
  /** `${productId}|${variantId ?? ""}` — stable across filters and re-renders. */
  key: string;
  productId: string;
  variantId?: string;
  productName: string;
  variantColor?: string;
  /** `${productName}${variantColor ? ` · ${variantColor}` : ""}`. */
  label: string;
  /** Lots still holding pieces, FIFO order — the consolidated detail. */
  lots: InventoryLot[];
  /** Σ lot.left — absolute availability. */
  available: number;
  /** Pieces sold by ACTIVE cortes of this dimension (any price). */
  soldQty: number;
  /** Latest active corte that sold this dimension (the Vendidas link). */
  lastSoldCorteId?: string;
  lastSoldDate?: string;
  /** Distinct marked prices across lots with pieces left, ascending. */
  distinctPrices: number[];
};

/** Pieces an entry still holds (negative never leaks out). */
function remaining(entry: Pick<PointEntry, "quantity" | "consumedQty">): number {
  return Math.max(0, entry.quantity - entry.consumedQty);
}

/** FIFO order: oldest physical date, then creation, then id (stable). */
/**
 * Build the consolidated rows (#597): group the point's entries by product +
 * variant — coexisting prices stay in their own lots inside the row — and
 * derive Vendidas from ACTIVE cortes only (an annulled corte's pieces came
 * back, so they never count). `lastSoldCorteId` targets the most recent
 * active corte that sold the dimension, so the link lands on the cut that
 * actually moved those pieces.
 */
export function buildInventoryRows(entries: PointEntry[], operations: PointOperation[]): InventoryRow[] {
  const byKey = new Map<string, InventoryRow>();
  for (const entry of entries) {
    const key = `${entry.productId}|${entry.variantId ?? ""}`;
    let row = byKey.get(key);
    if (!row) {
      // The entry snapshot names the row even when every piece is gone — a
      // sold-out variant stays visible under «Vendidas» with its corte link.
      row = {
        key,
        productId: entry.productId,
        ...(entry.variantId ? { variantId: entry.variantId } : {}),
        productName: entry.productName,
        ...(entry.variantColor ? { variantColor: entry.variantColor } : {}),
        label: `${entry.productName}${entry.variantColor ? ` · ${entry.variantColor}` : ""}`,
        lots: [],
        available: 0,
        soldQty: 0,
        distinctPrices: [],
      };
      byKey.set(key, row);
    }
    const left = remaining(entry);
    if (left <= 0) continue;
    row.lots.push({
      entryId: entry.id,
      entryDate: entry.entryDate,
      left,
      quantity: entry.quantity,
      markedPriceCents: entry.markedPriceCents,
      ...(entry.unitCostCents !== undefined ? { unitCostCents: entry.unitCostCents } : {}),
    });
    row.available += left;
  }

  // Sold quantities from active cortes, newest cut winning the link.
  const activeCortes = operations
    .filter((op) => op.kind === "corte" && op.status !== "anulado")
    .sort((a, b) => (b.effectiveDate ?? b.confirmedAt).localeCompare(a.effectiveDate ?? a.confirmedAt) || b.id.localeCompare(a.id));
  for (const corte of activeCortes) {
    for (const line of corte.lines ?? []) {
      const key = `${line.productId}|${line.variantId ?? ""}`;
      const row = byKey.get(key);
      if (!row) continue;
      row.soldQty += line.soldQty;
      if (!row.lastSoldCorteId) {
        row.lastSoldCorteId = corte.id;
        row.lastSoldDate = corte.effectiveDate ?? corte.confirmedAt.slice(0, 10);
      }
    }
  }

  for (const row of byKey.values()) {
    row.lots.sort((a, b) => `${a.entryDate}|${a.entryId}`.localeCompare(`${b.entryDate}|${b.entryId}`));
    row.distinctPrices = [...new Set(row.lots.map((lot) => lot.markedPriceCents))].sort((a, b) => a - b);
  }
  // A dimension keeps its row while it holds pieces OR active sales remember
  // it; entries fully consumed without active sales (retreats, write-offs)
  // simply leave the consolidated view.
  return [...byKey.values()].filter((row) => row.available > 0 || row.soldQty > 0);
}

/** #597: the pieces an ACTIVE corte sold of one product + variant — lines at
 * several prices add up. 0 when it sold none of that variety or was annulled
 * (its pieces came back), exactly like the «Vendidas» count. */
export function soldInCorte(
  corte: Pick<PointOperation, "lines" | "status">,
  productId: string,
  variantId?: string
): number {
  if (corte.status === "anulado") return 0;
  return (corte.lines ?? [])
    .filter((line) => line.productId === productId && (line.variantId || undefined) === (variantId || undefined))
    .reduce((sum, line) => sum + (line.soldQty ?? 0), 0);
}

/** Pieces available at an exact marked price (per-price FIFO capacity). */
export function availableAtPrice(row: InventoryRow, priceCents: number): number {
  return row.lots.filter((lot) => lot.markedPriceCents === priceCents).reduce((sum, lot) => sum + lot.left, 0);
}

/** Prices the split of a row shows (#598): the ones the row holds now, then
 * every captured price that ran out of pieces — a captured price stays on
 * screen, with its quantity, until the operator removes it or corrects it to
 * zero (an invalid quantity stays listed so it can be fixed). */
export function splitPricesOf(row: InventoryRow, split: Record<string, string> | undefined): number[] {
  const ranOut = Object.entries(split ?? {})
    .filter(([price, text]) => {
      const cents = Number(price);
      return Number.isSafeInteger(cents) && cents > 0 && !row.distinctPrices.includes(cents) && wholeQty(text) !== 0;
    })
    .map(([price]) => Number(price))
    .sort((a, b) => a - b);
  return [...row.distinctPrices.filter((price) => price > 0), ...ranOut];
}

/** One resolved selection line — exactly what a corte line needs (#524 shape). */
export type PointSelectionLine = {
  productId: string;
  variantId?: string;
  markedPriceCents: number;
  quantity: number;
};

/** A dimension (product + variant) with its total selected pieces — what a
 * retiro needs, where the marked price does not travel. */
export type PointSelectionDimension = {
  productId: string;
  variantId?: string;
  quantity: number;
};

/** The contextual selection handed to the parent (#597). */
export type PointSelection = {
  /** Last reviewed total when the operator explicitly reallocates stale-price pieces. */
  comparisonGrossCents?: number;
  writeOffs?: Array<{ productId: string; variantId?: string; markedPriceCents: number; qty: number; reason: string }>;
  /** One line per product + variant + price with assigned pieces. The
   * callable consumes them FIFO at that price — allocation stays server-side. */
  lines: PointSelectionLine[];
  /** Per-dimension totals (any price) for the warehouse retreat. */
  dimensions: PointSelectionDimension[];
  /** Distinct product + variant rows in the selection, hidden by search or not. */
  products: number;
  /** Total selected pieces, priced or not. */
  units: number;
  /** Σ quantity × price over assigned pieces; null while any piece awaits its price. */
  grossCents: number | null;
  /** Pieces on multi-price rows still without a price pick. */
  unpricedUnits: number;
  /** Operator Spanish, one per offending row; a non-empty list voids actions. */
  problems: string[];
};

/** The component's raw capture: text per row (digits only) and, for multi-price
 * rows, the per-price split. Strings keep the field editable mid-capture. */
export type SelectionDraft = {
  qty: Record<string, string>;
  byPrice: Record<string, Record<string, string>>;
};

/** Digits text → whole pieces ≥ 0; empty is 0. Null when the text is not a
 * whole number (#597 «validar enteros»): a capture is never floored in
 * silence — it is named as a problem so the operator corrects it. */
function wholeQty(text: string | undefined): number | null {
  const raw = (text ?? "").trim();
  if (raw === "") return 0;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Resolve the operator's capture against the CURRENT rows (#597): single-price
 * rows resolve directly; multi-price rows need the per-price split (the
 * unassigned remainder stays unpriced → gross null, corte blocked). Availability
 * is re-checked on every call, so a concurrent cut that lowered the stock
 * surfaces as an explicit problem instead of a silent oversell.
 *
 * #598: the split the operator captured is the reference for as long as it is
 * in the draft. A row that lost one of its prices is NOT re-resolved at the
 * remaining one — each captured price is checked against the pieces the row
 * still holds AT THAT PRICE, and a price with none left is named as a problem
 * (row, price, captured pieces). Only the operator moves a piece to another
 * price; a refresh never does.
 */
export function resolveSelection(rows: InventoryRow[], draft: SelectionDraft): PointSelection {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const lines: PointSelectionLine[] = [];
  const dimensionTotals = new Map<string, PointSelectionDimension>();
  const problems: string[] = [];
  let units = 0;
  let unpricedUnits = 0;

  for (const [key, qtyText] of Object.entries(draft.qty)) {
    const row = byKey.get(key);
    if (!row) continue;
    const qty = wholeQty(qtyText);
    if (qty === null) {
      problems.push(`${row.label}: escribe una cantidad entera (dice «${(qtyText ?? "").trim()}»).`);
      continue;
    }
    if (qty <= 0) continue;
    units += qty;
    const dimension = dimensionTotals.get(row.key) ?? {
      productId: row.productId,
      ...(row.variantId ? { variantId: row.variantId } : {}),
      quantity: 0,
    };
    dimension.quantity += qty;
    dimensionTotals.set(row.key, dimension);

    if (qty > row.available) {
      problems.push(`${row.label}: sólo hay ${row.available} disponibles (pediste ${qty}).`);
    }

    const split = draft.byPrice[key] ?? {};
    const salePrices = row.distinctPrices.filter((price) => price > 0);
    if (salePrices.length <= 1 && Object.keys(split).length === 0) {
      // One price and nothing captured by price: the row resolves directly.
      const markedPriceCents = salePrices[0] ?? 0;
      if (markedPriceCents > 0) {
        const pricedCapacity = availableAtPrice(row, markedPriceCents);
        const pricedQty = Math.min(qty, pricedCapacity);
        if (pricedQty > 0) lines.push({ productId: row.productId, ...(row.variantId ? { variantId: row.variantId } : {}), markedPriceCents, quantity: pricedQty });
        unpricedUnits += qty - pricedQty;
      } else {
        unpricedUnits += qty;
      }
      continue;
    }

    // The per-price split assigns each piece its price.
    let assigned = 0;
    for (const priceText of Object.keys(split)) {
      const priceCents = Number(priceText);
      const priceQty = wholeQty(split[priceText]);
      if (priceQty === null) {
        problems.push(`${row.label}: escribe una cantidad entera (dice «${split[priceText].trim()}»).`);
        continue;
      }
      if (priceQty <= 0) continue;
      assigned += priceQty;
      if (priceCents <= 0) {
        unpricedUnits += priceQty;
        continue;
      }
      const capacity = availableAtPrice(row, priceCents);
      if (priceQty > capacity) {
        const money = formatMoneyPlain(centsToPesos(priceCents));
        problems.push(capacity === 0
          ? `${row.label}: seleccionaste ${priceQty} ${priceQty === 1 ? "pieza" : "piezas"} a ${money} y ya no queda ninguna a este precio.`
          : `${row.label}: a ${money} sólo hay ${capacity} ${capacity === 1 ? "pieza" : "piezas"}.`);
      }
      lines.push({ productId: row.productId, ...(row.variantId ? { variantId: row.variantId } : {}), markedPriceCents: priceCents, quantity: priceQty });
    }
    if (assigned > qty) {
      problems.push(`${row.label}: los precios suman ${assigned} y seleccionaste ${qty}.`);
    } else {
      unpricedUnits += qty - assigned;
    }
  }

  return {
    lines,
    dimensions: [...dimensionTotals.values()],
    products: dimensionTotals.size,
    units,
    grossCents: unpricedUnits > 0 ? null : lines.reduce((sum, line) => sum + line.markedPriceCents * line.quantity, 0),
    unpricedUnits,
    problems,
  };
}

const MONTHS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

function partsOf(iso: string): { day: number; month: number; year: number } {
  const [y, m, d] = iso.split("-").map(Number);
  return { day: d, month: m, year: y };
}

/** Compact lot-date range (#597): "3 nov", "3–24 nov", "31 oct – 3 nov",
 * "28 dic 25 – 2 ene 26" — years only when they differ. */
export function compactDateRange(minIso: string, maxIso: string): string {
  const min = partsOf(minIso);
  const max = partsOf(maxIso);
  if (minIso === maxIso) return `${min.day} ${MONTHS[min.month - 1]}`;
  if (min.year === max.year && min.month === max.month) {
    return `${min.day}–${max.day} ${MONTHS[min.month - 1]}`;
  }
  if (min.year === max.year) {
    return `${min.day} ${MONTHS[min.month - 1]} – ${max.day} ${MONTHS[max.month - 1]}`;
  }
  return `${min.day} ${MONTHS[min.month - 1]} ${String(min.year).slice(-2)} – ${max.day} ${MONTHS[max.month - 1]} ${String(max.year).slice(-2)}`;
}

/** Compact cents range for money columns: "$215" or "$215 – $220". */
export function moneyRangeText(minCents: number, maxCents: number): string {
  const min = formatMoneyPlain(centsToPesos(minCents));
  return minCents === maxCents ? min : `${min} – ${formatMoneyPlain(centsToPesos(maxCents))}`;
}

/** Compact cost range with EXPLICIT unknowns: "$58 – $104", "$58 · 2 pend.",
 * "Costo pendiente" — a missing cost is never zero and never invented. */
export function costSummaryText(lots: InventoryLot[]): string {
  const known = lots.filter((lot) => lot.unitCostCents !== undefined).map((lot) => lot.unitCostCents!);
  const pendingUnits = lots.filter((lot) => lot.unitCostCents === undefined).reduce((sum, lot) => sum + lot.left, 0);
  if (known.length === 0) return "Costo pendiente";
  const range = moneyRangeText(Math.min(...known), Math.max(...known));
  if (pendingUnits === 0) return range;
  return `${range} · ${pendingUnits} pend.`;
}
