// #597 — Inventario consolidado por variante y selección contextual. One
// self-contained view over the point's ALREADY-LOADED entries and operations:
// a row per product + variant (deliveries grouped with their details
// retained), Vendidas derived from active cortes only (the link lands on the
// cut that sold them; the parent marks every cut of that variety), search +
// view + ordering, integer quantities with a default of one, selection that
// survives the search, a per-price split for
// rows with coexisting prices (FIFO at the chosen price stays in the trusted
// callable), and a Pedidos-style context bar with «Limpiar», «Retirar al
// almacén» and «Registrar corte». The parent owns every money/stock move:
// it receives the resolved selection, awaits its callable and bumps
// `clearSignal` ONLY on confirmed success. No queries of its own.
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button, CheckboxField, Money, SelectField, TextField } from "../../design-system";
import { formatDate } from "../../lib/dates";
import { formatMoneyExact, formatMoneyPlain } from "../../lib/money";
import { looseText } from "../../lib/text";
import {
  availableAtPrice,
  buildInventoryRows,
  centsToPesos,
  compactDateRange,
  costSummaryText,
  resolveSelection,
  splitPricesOf,
  type InventoryRow,
  type PointSelection,
} from "./pointInventoryModel";
import type { PointEntry, PointOperation } from "../../types";

type ViewFilter = "existencia" | "vendidas" | "todo";
type SortOrder = "nombre" | "nombre-desc" | "cantidad" | "cantidad-desc" |
  "fecha" | "fecha-desc" | "precio" | "precio-desc" | "costo" | "costo-desc";

const VIEW_OPTIONS: { value: ViewFilter; label: string }[] = [
  { value: "existencia", label: "En existencia" },
  { value: "vendidas", label: "Vendidas" },
  { value: "todo", label: "Todo" },
];

const ORDER_OPTIONS: { value: SortOrder; label: string }[] = [
  { value: "nombre", label: "Nombre de A a Z" },
  { value: "nombre-desc", label: "Nombre de Z a A" },
  { value: "cantidad", label: "Menos piezas primero" },
  { value: "cantidad-desc", label: "Más piezas primero" },
  { value: "fecha", label: "Fecha más antigua" },
  { value: "fecha-desc", label: "Fecha más reciente" },
  { value: "precio", label: "Precio más bajo" },
  { value: "precio-desc", label: "Precio más alto" },
  { value: "costo", label: "Costo menor" },
  { value: "costo-desc", label: "Costo mayor" },
];

function count(n: number, singular: string, plural: string): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

/** The context bar and the spacer that keeps its passage over the mobile nav
 * clear: ONE definition for the selection bar and for the bar that carries a
 * pending attempt when nothing is selected (#598). */
const BAR_SURFACE = "rounded-xl bg-surface p-3 ring-1 ring-edge shadow-lift";
const STICKY_BAR = `sticky z-20 bottom-[calc(var(--bottom-nav-height,calc(3.5rem+env(safe-area-inset-bottom)))+0.5rem)] md:bottom-2 ${BAR_SURFACE}`;
const FLOW_BAR = `relative z-0 ${BAR_SURFACE}`;
const BAR_SPACER = "h-[calc(var(--bottom-nav-height,calc(3.5rem+env(safe-area-inset-bottom)))+1.5rem)] md:hidden";

/** Precio de la fila: uno, o rango cuando coexisten (#597). */
function PriceCell({ row }: { row: InventoryRow }) {
  if (row.distinctPrices.length === 0) return <span className="text-on-surface-soft">—</span>;
  if (row.distinctPrices.length === 1) {
    return <Money exact amount={centsToPesos(row.distinctPrices[0])} />;
  }
  const last = row.distinctPrices[row.distinctPrices.length - 1];
  return (
    <span>
      <Money exact amount={centsToPesos(row.distinctPrices[0])} /> – <Money exact amount={centsToPesos(last)} />
    </span>
  );
}

/** #598: the last corte or retiro got no answer. Its attempt stays reachable
 * here — whatever the stock did meanwhile («Registrar corte» may be blocked,
 * or its rows may have left the selection) — so the operator asks the server
 * about the SAME intention instead of starting a second one. */
export function PendingAttemptNotice({ what, onReview }: { what: "corte" | "retiro"; onReview: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-on-surface">
      <p role="status" className="min-w-0 flex-1">No llegó la respuesta del último {what}.</p>
      <Button size="sm" variant="secondary" onClick={onReview}>
        Revisar ese {what}
      </Button>
    </div>
  );
}

/** The proposed value is a starting point, not a prefix: focusing selects it, and
 * the click or tap that focused the field must not fold that selection back into
 * a caret (then typing 2 would leave 21). Once the operator owns the caret or the
 * selection, a click behaves as always. */
function selectProposedOnFocus(event: React.FocusEvent<HTMLInputElement>) {
  event.currentTarget.select();
  // Armed for the click or tap that focused the field only.
  event.currentTarget.dataset.selectArmed = "1";
}

/** The mouseup of the click that focused the field must not fold the selection
 * back into a caret. Armed by the focus; once the operator has clicked, a
 * further click places the caret as always. */
function keepProposedSelection(event: React.MouseEvent<HTMLInputElement>) {
  const field = event.currentTarget;
  const armed = field.dataset.selectArmed === "1";
  delete field.dataset.selectArmed;
  if (armed && field.value !== "" && field.selectionStart === 0 && field.selectionEnd === field.value.length) event.preventDefault();
}

export function PointInventory({
  entries,
  operations,
  onRegisterCut,
  onWithdraw,
  onViewCut,
  onSelectionCleared,
  onSelectionLost,
  onSelectionChanged,
  pendingAttempt,
  clearSignal = 0,
  busy = false,
}: {
  /** The point's entries, already scoped by the parent (no queries here). */
  entries: PointEntry[];
  /** The point's operations, already scoped by the parent. */
  operations: PointOperation[];
  /** The parent runs its corte callable with this resolved selection. */
  onRegisterCut: (selection: PointSelection) => void;
  /** The parent runs its retreat callable; price lines don't travel. */
  onWithdraw: (selection: PointSelection) => void;
  /** «Vendidas» opens Cortes on `corteId` (it keeps the focus) and names the
   * variety: the parent marks every cut that sold it (#597). */
  onViewCut: (target: { corteId: string; productId: string; variantId?: string; label: string }) => void;
  /** The operator discarded the selection («Limpiar», or unchecking its last
   * row): the parent ends the attempt it had open for it. Not called when the
   * parent itself clears it through `clearSignal`. */
  onSelectionCleared?: () => void;
  /** Every selected row lost its pieces by itself (another session sold or
   * withdrew them all): the selection is gone, but the operator did NOT
   * discard it (#598). The parent keeps an attempt whose outcome is unknown
   * reachable, and treats the next capture as another operation. */
  onSelectionLost?: () => void;
  /** Keep route discard protection in sync with the component-owned capture. */
  onSelectionChanged?: (selected: boolean) => void;
  /** #598: the parent's way back to an attempt that got no answer. It rides
   * INSIDE the selection bar — next to the actions it may leave blocked, where
   * the operator is looking — or takes the bar's place when nothing is
   * selected. Absent when no attempt is pending. */
  pendingAttempt?: ReactNode;
  /** #597 explicit success-clear: the parent bumps this AFTER the operation
   * is confirmed successful — never on attempt — and the selection resets. */
  clearSignal?: number;
  /** True while the parent awaits its callable: actions wait with it. */
  busy?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [view, setView] = useState<ViewFilter>("existencia");
  const [order, setOrder] = useState<SortOrder>("nombre");
  // The selection lives by row key, so hiding rows (search/filters) never
  // drops what the operator already chose — #597 "conservar selección".
  const [losses, setLosses] = useState<Record<string, { qty: string; reason: string }>>({});
  const [qty, setQty] = useState<Record<string, string>>({});
  const [byPrice, setByPrice] = useState<Record<string, Record<string, string>>>({});
  const [automaticSinglePrice, setAutomaticSinglePrice] = useState<Record<string, true>>({});
  const [comparisonGrossCents, setComparisonGrossCents] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  // Said when another session took the pieces of a selected row.
  const [droppedNotice, setDroppedNotice] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // Ran-out prices already brought into view: each one, once.
  const broughtIntoView = useRef(new Set<string>());

  useEffect(() => {
    setQty({});
    setByPrice({});
    setAutomaticSinglePrice({});
    setComparisonGrossCents(null);
    setExpanded({});
    setLosses({});
    setDroppedNotice(null);
    broughtIntoView.current.clear();
  }, [clearSignal]);
  useEffect(() => {
    onSelectionChanged?.(Object.keys(qty).length > 0);
    return () => onSelectionChanged?.(false);
  }, [qty, onSelectionChanged]);

  const rows = useMemo(() => buildInventoryRows(entries, operations), [entries, operations]);
  const rowsByKey = useMemo(() => new Map(rows.map((row) => [row.key, row])), [rows]);

  // Names of the rows the operator has seen: a row that vanishes entirely
  // (its entries were withdrawn) must still be nameable in the notice.
  const lastLabels = useRef(new Map<string, string>());
  for (const row of rows) lastLabels.current.set(row.key, row.label);

  // A selected row that lost its pieces meanwhile (another session sold or
  // withdrew them) leaves the selection by itself, with a word: the other rows
  // keep their capture and no «Limpiar» is needed.
  useEffect(() => {
    const byKey = new Map(rows.map((row) => [row.key, row]));
    const lost = Object.keys(qty).filter((key) => !byKey.has(key) || byKey.get(key)!.available <= 0);
    if (lost.length === 0) return;
    const forget = <T,>(prev: Record<string, T>) => {
      const next = { ...prev };
      for (const key of lost) delete next[key];
      return next;
    };
    setQty(forget);
    setByPrice(forget);
    setAutomaticSinglePrice(forget);
    setLosses(forget);
    // Not the operator's doing: this is not a discard, even when nothing is
    // left selected (#598 — an attempt without answer must stay reachable).
    if (Object.keys(qty).length === lost.length) {
      onSelectionLost?.();
      setComparisonGrossCents(null);
      // The fields the operator may have been on just left with the selection:
      // the focus goes to the search instead of the top of the document. Never
      // while a dialog or the bar itself holds it.
      // A dialog keeps its own focus; the bar, which leaves with the selection, does not.
      const active = document.activeElement as HTMLElement | null;
      if (!active?.closest('[role="dialog"]')) requestAnimationFrame(() => { if (document.activeElement === document.body) searchRef.current?.focus(); });
    }
    setDroppedNotice(`${lastLabels.current.get(lost[lost.length - 1]) ?? "Una variedad"} ya no tiene piezas en el punto y salió de la selección.`);
  }, [rows, qty, onSelectionLost]);

  // A captured price that ran out of pieces opens its row by itself: the
  // quantity and the way out («Quitar», or another price) must be in reach,
  // never behind «Detalles» (#598).
  const ranOutRows = useMemo(() => {
    const byKey = new Map(rows.map((row) => [row.key, row]));
    return Object.keys(qty).filter((key) => {
      const row = byKey.get(key);
      // A row without pieces leaves the selection (the effect above).
      return !!row && row.available > 0 && splitPricesOf(row, byPrice[key]).length > row.distinctPrices.length;
    });
  }, [rows, qty, byPrice]);
  useEffect(() => {
    if (ranOutRows.length === 0) return;
    setExpanded((prev) => (ranOutRows.every((key) => prev[key]) ? prev : { ...prev, ...Object.fromEntries(ranOutRows.map((key) => [key, true])) }));
  }, [ranOutRows]);
  // A multi-price row with pieces not yet priced: the split is what stands
  // between the operator and the cut (#598). It opens by itself and comes into
  // view above the bar — UX: the bar hid the very fields the notice asks for.
  const splitNeededRows = useMemo(() => {
    const byKey = new Map(rows.map((row) => [row.key, row]));
    return Object.keys(qty).filter((key) => {
      const row = byKey.get(key);
      // The split is shown while the row has coexisting prices OR the operator
      // already split it (a captured price that ran out stays until removed).
      if (!row || row.available <= 0 || (row.distinctPrices.length <= 1 && Object.keys(byPrice[key] ?? {}).length === 0)) return false;
      const pieces = Number(qty[key]);
      if (!Number.isSafeInteger(pieces) || pieces <= 0) return false;
      const assigned = Object.entries(byPrice[key] ?? {}).reduce(
        (sum, [price, text]) => (row.distinctPrices.includes(Number(price)) ? sum + (Number(text) || 0) : sum), 0);
      return pieces > assigned;
    });
  }, [rows, qty, byPrice]);
  useEffect(() => {
    if (splitNeededRows.length === 0) return;
    setExpanded((prev) => (splitNeededRows.every((key) => prev[key]) ? prev : { ...prev, ...Object.fromEntries(splitNeededRows.map((key) => [key, true])) }));
  }, [splitNeededRows]);
  // …and its field is brought into view when it appears BEHIND the sticky bar
  // or the nav (a phone with a long list): the alert says what happened; the
  // quantity and «Quitar» must be in reach without a hunt. Once per price —
  // afterwards the scroll belongs to the operator.
  useEffect(() => {
    // A split is brought once per quantity the operator puts: each new number
    // may come with a taller bar (the notice that asks for the split).
    const wanted = new Set(splitNeededRows.map((key) => `${key}|split|${qty[key] ?? ""}`));
    for (const id of broughtIntoView.current) {
      if (id.includes("|split|") && !wanted.has(id)) broughtIntoView.current.delete(id);
    }
    const section = sectionRef.current;
    if (!section || (ranOutRows.length === 0 && splitNeededRows.length === 0)) return;
    // Measured once the layout settled: the bar may have just grown.
    const frame = requestAnimationFrame(() => {
      const limit = (section.querySelector<HTMLElement>(".sticky")?.getBoundingClientRect().top ?? window.innerHeight) - 8;
      // The phone's fixed header: what is placed "in view" starts under it, not behind it.
      const header = document.querySelector<HTMLElement>("header.sticky");
      const top = header && header.getClientRects().length > 0 ? header.getBoundingClientRect().bottom + 8 : 0;
      for (const element of section.querySelectorAll<HTMLElement>("[data-ran-out-price], [data-split-fields]")) {
        const splitRow = element.dataset.splitFields;
        // Only a split that is still needed comes into view; a complete one
        // stays where the operator left it.
        if (splitRow !== undefined && !splitNeededRows.includes(splitRow)) continue;
        const id = splitRow !== undefined
          ? `${splitRow}|split|${qty[splitRow] ?? ""}`
          : `${element.dataset.ranOutRow}|${element.dataset.ranOutPrice}`;
        // Both layouts render the row; only one is on screen.
        if (broughtIntoView.current.has(id) || element.getClientRects().length === 0) continue;
        broughtIntoView.current.add(id);
        // The whole phone row (name, «Piezas» and its split) when it fits; else the block itself.
        const card = splitRow !== undefined
          ? [...section.querySelectorAll<HTMLElement>("[data-row-card]")].find((node) => node.dataset.rowCard === splitRow)
          : undefined;
        const box = card && card.getClientRects().length > 0 && card.getBoundingClientRect().height <= limit - top
          ? card.getBoundingClientRect()
          : element.getBoundingClientRect();
        // Centred in the space that is FREE between the header and the bar — not
        // in the whole viewport: on a small phone both take a third of it.
        if (box.top < top || box.bottom > limit) {
          window.scrollBy({ top: box.top - ((top + limit) / 2 - box.height / 2), behavior: "smooth" });
        }
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [ranOutRows, expanded, splitNeededRows, qty]);

  // The search reads like the list's (#574): no case or accent distinction.
  const visibleRows = useMemo(() => {
    const needle = looseText(query);
    return rows
      .filter((row) =>
        view === "existencia" ? row.available > 0 : view === "vendidas" ? row.soldQty > 0 : true
      )
      .filter(
        (row) =>
          needle === "" ||
          looseText(row.productName).includes(needle) ||
          looseText(row.variantColor ?? "").includes(needle)
      )
      .sort((a, b) => {
        const descending = order.endsWith("-desc");
        const direction = descending ? -1 : 1;
        const key = order.replace("-desc", "");
        const nameOrder = a.label.localeCompare(b.label, "es");
        if (key === "nombre") return direction * nameOrder;
        if (key === "cantidad") {
          return direction * (view === "vendidas" ? a.soldQty - b.soldQty : a.available - b.available) || nameOrder;
        }
        if (key === "fecha") {
          const date = (row: InventoryRow) => view === "vendidas" ? row.lastSoldDate ?? "" : row.lots[0]?.entryDate ?? "";
          return direction * date(a).localeCompare(date(b)) || nameOrder;
        }
        const value = (row: InventoryRow) => key === "precio"
          ? row.distinctPrices[0]
          : row.lots.reduce<number | undefined>((lowest, lot) => lot.unitCostCents === undefined
            ? lowest : Math.min(lowest ?? lot.unitCostCents, lot.unitCostCents), undefined);
        const left = value(a);
        const right = value(b);
        if (left === undefined) return right === undefined ? nameOrder : 1;
        if (right === undefined) return -1;
        return direction * (left - right) || nameOrder;
      });
  }, [rows, view, query, order]);

  // Availability is re-resolved from the CURRENT entries on every render, so
  // a concurrent cut that lowered the stock surfaces as an explicit problem.
  const selection = resolveSelection(rows, { qty, byPrice });
  const selectedCount = Object.keys(qty).length;
  const hiddenCount = selectedCount - visibleRows.filter((row) => Object.prototype.hasOwnProperty.call(qty, row.key)).length;

  const isChecked = (key: string) => Object.prototype.hasOwnProperty.call(qty, key);
  const selectableVisible = visibleRows.filter((row) => row.available > 0);
  const allChecked = selectableVisible.length > 0 && selectableVisible.every((row) => isChecked(row.key));
  const someChecked = selectableVisible.some((row) => isChecked(row.key));

  function setRowQty(key: string, value: string) {
    setDroppedNotice(null);
    setQty((prev) => ({ ...prev, [key]: value }));
    if (automaticSinglePrice[key]) {
      setByPrice((prev) => {
        const prices = prev[key];
        if (!prices || Object.keys(prices).length !== 1) return prev;
        const price = Object.keys(prices)[0]!;
        return { ...prev, [key]: { ...prices, [price]: value } };
      });
    }
  }

  function setPriceQty(key: string, priceCents: number, value: string) {
    if (comparisonGrossCents === null && selection.grossCents !== null) {
      setComparisonGrossCents(selection.grossCents);
    }
    setByPrice((prev) => ({ ...prev, [key]: { ...(prev[key] ?? {}), [String(priceCents)]: value } }));
    setAutomaticSinglePrice((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  /** #598: the operator drops a captured price from the row. Its pieces stay
   * in the capture without a price — waiting for hers, never a default one. */
  function removePriceQty(key: string, priceCents: number) {
    if (comparisonGrossCents === null && selection.grossCents !== null) {
      setComparisonGrossCents(selection.grossCents);
    }
    setByPrice((prev) => {
      const split = prev[key];
      if (!split) return prev;
      const next = { ...prev, [key]: { ...split } };
      if (!rowsByKey.get(key)?.distinctPrices.includes(priceCents)) next[key][String(priceCents)] = "0";
      else delete next[key][String(priceCents)];
      return next;
    });
    setAutomaticSinglePrice((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  function toggleRow(row: InventoryRow) {
    setDroppedNotice(null);
    const wasChecked = isChecked(row.key);
    if (wasChecked && Object.keys(qty).length === 1) {
      onSelectionCleared?.();
      setComparisonGrossCents(null);
    }
    setQty((prev) => {
      const next = { ...prev };
      if (wasChecked) delete next[row.key];
      else next[row.key] = "1"; // cantidad inicial 1 (#597)
      return next;
    });
    if (wasChecked) {
      setAutomaticSinglePrice((prev) => {
        if (!prev[row.key]) return prev;
        const next = { ...prev };
        delete next[row.key];
        return next;
      });
      setLosses((prev) => {
        const next = { ...prev };
        delete next[row.key];
        return next;
      });
      setByPrice((prev) => {
        if (!Object.prototype.hasOwnProperty.call(prev, row.key)) return prev;
        const next = { ...prev };
        delete next[row.key];
        return next;
      });
    } else if (row.distinctPrices.length > 1) {
      // Coexisting prices: the pickers must be in reach the moment the row
      // enters the selection — the split is a decision, never a default.
      setExpanded((prev) => ({ ...prev, [row.key]: true }));
    } else if (row.distinctPrices.length === 1) {
      const price = row.distinctPrices[0]!;
      setByPrice((prev) => ({ ...prev, [row.key]: { [String(price)]: "1" } }));
      setAutomaticSinglePrice((prev) => ({ ...prev, [row.key]: true }));
    }
  }

  function toggleHeader() {
    setDroppedNotice(null);
    const keys = selectableVisible.map((row) => row.key);
    const selecting = !allChecked;
    if (!selecting && Object.keys(qty).every((key) => keys.includes(key))) {
      onSelectionCleared?.();
      setComparisonGrossCents(null);
    }
    setQty((prev) => {
      const next = { ...prev };
      for (const key of keys) {
        if (selecting) {
          if (!Object.prototype.hasOwnProperty.call(next, key)) next[key] = "1";
        } else delete next[key];
      }
      return next;
    });
    if (!selecting) {
      setAutomaticSinglePrice((prev) => {
        const next = { ...prev };
        for (const key of keys) delete next[key];
        return next;
      });
      setByPrice((prev) => {
        const next = { ...prev };
        for (const key of keys) delete next[key];
        return next;
      });
      setLosses((prev) => {
        const next = { ...prev };
        for (const key of keys) delete next[key];
        return next;
      });
      return;
    }
    setByPrice((prev) => {
      const next = { ...prev };
      for (const row of selectableVisible) {
        if (Object.prototype.hasOwnProperty.call(qty, row.key)) continue;
        if (row.distinctPrices.length === 1 && row.distinctPrices[0]! > 0) next[row.key] = { [String(row.distinctPrices[0]!)]: "1" };
      }
      return next;
    });
    setAutomaticSinglePrice((prev) => {
      const next = { ...prev };
      for (const row of selectableVisible) {
        if (Object.prototype.hasOwnProperty.call(qty, row.key)) continue;
        if (row.distinctPrices.length === 1 && row.distinctPrices[0]! > 0) next[row.key] = true;
      }
      return next;
    });
    setExpanded((prev) => {
      const next = { ...prev };
      for (const row of selectableVisible) {
        if (row.distinctPrices.length > 1) next[row.key] = true;
      }
      return next;
    });
  }

  const activeLosses = rows.flatMap((row) => {
    const loss = losses[row.key];
    if (!isChecked(row.key) || !loss || (!loss.qty && !loss.reason)) return [];
    return [{ row, count: Number(loss.qty), reason: loss.reason.trim() }];
  });
  const badLoss = activeLosses.find(({ row, count, reason }) =>
    !reason || !Number.isSafeInteger(count) || count <= 0 || count + Number(qty[row.key]) > row.available
  );
  // The clash with the row's own sale has its own explanation: quantity and
  // motive are fine, the two together exceed what the row holds.
  const lossClash = activeLosses.find(
    ({ row, count, reason }) =>
      reason && Number.isSafeInteger(count) && count > 0 && count + Number(qty[row.key]) > row.available
  );
  const writeOffs = activeLosses.map(({ row, count, reason }) => ({
    productId: row.productId,
    ...(row.variantId ? { variantId: row.variantId } : {}),
    markedPriceCents: row.distinctPrices[0] ?? 0,
    qty: count,
    reason,
  }));
  const canAct = !busy && selection.problems.length === 0 && selection.units > 0;
  const canCut = !busy && selection.problems.length === 0 && !badLoss && selection.unpricedUnits === 0 && (selection.units > 0 || writeOffs.length > 0);
  const canWithdraw = canAct && !activeLosses.length;
  const selectedWithoutPrice = Object.keys(qty).flatMap((key) => {
    const row = rowsByKey.get(key);
    const pieces = Number(qty[key]);
    return row && Number.isSafeInteger(pieces) && pieces > 0 && !row.distinctPrices.some((price) => price > 0)
      ? [{ label: row.label, units: pieces }]
      : [];
  });
  const splitPriceGaps = splitNeededRows.flatMap((key) => {
    const row = rowsByKey.get(key);
    if (!row) return [];
    const pieces = Number(qty[key]);
    const assigned = Object.entries(byPrice[key] ?? {}).reduce((sum, [price, text]) =>
      (row.distinctPrices.includes(Number(price)) ? sum + (Number(text) || 0) : sum), 0);
    const unassigned = Math.max(0, pieces - assigned);
    const remainingPriced = Math.max(0, row.lots
      .filter((lot) => lot.markedPriceCents > 0)
      .reduce((sum, lot) => sum + lot.left, 0) - assigned);
    const withoutPrice = Math.max(0, unassigned - remainingPriced);
    return unassigned > 0 ? [{ label: row.label, unassigned, withoutPrice, assigned }] : [];
  });
  const unpricedMessages = [
    ...selectedWithoutPrice.map(({ label, units }) => `${label}: ${count(units, "pieza", "piezas")} sin precio de venta. Cambia Piezas a 0 para excluirla del corte.`),
    ...splitPriceGaps.map(({ label, unassigned, withoutPrice, assigned }) => withoutPrice > 0
      ? `${label}: ${count(withoutPrice, "pieza", "piezas")} sin precio de venta. Reduce Piezas a ${assigned} para incluir solo piezas con precio válido.`
      : `${label}: ${count(unassigned, "pieza", "piezas")} por asignar entre precios válidos para registrar el corte.`),
  ];

  function clearSelection() {
    onSelectionCleared?.();
    setDroppedNotice(null);
    setComparisonGrossCents(null);
    setQty({});
    setByPrice({});
    setAutomaticSinglePrice({});
    setLosses({});
  }

  /** Said when another session took the pieces of a selected row. */
  function droppedNoticeLine(className = "") {
    return <p role="status" className={`text-sm text-on-surface-soft ${className}`}>{droppedNotice}</p>;
  }

  function changeLoss(key: string, update: Partial<{ qty: string; reason: string }>) {
    setLosses((current) => ({ ...current, [key]: { ...(current[key] ?? { qty: "", reason: "" }), ...update } }));
  }

  /** Expanded detail: the per-price split (only for selected multi-price
   * rows) and the retained lots, FIFO, with explicit unknown costs. */
  function rowDetails(row: InventoryRow) {
    const checked = isChecked(row.key);
    const captured = byPrice[row.key] ?? {};
    const capturedPriceExpired = Object.keys(captured).some((price) => !row.distinctPrices.includes(Number(price)));
    // The split shows while the row has coexisting prices OR the operator
    // already split it: a price she captured that ran out stays here, with
    // its quantity, until she removes or corrects it (#598 — the refresh
    // never re-prices her capture).
    const split = checked && (row.distinctPrices.length > 1 || capturedPriceExpired);
    return (
      <div className="space-y-2 rounded-xl bg-paper p-3 ring-1 ring-edge">
        {split ? (
          <div className="space-y-2" data-split-fields={row.key}>
            <p className="text-xs font-semibold text-on-surface">¿A qué precio van las piezas?</p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {splitPricesOf(row, captured).map((priceCents) => {
                const money = formatMoneyPlain(centsToPesos(priceCents));
                if (!row.distinctPrices.includes(priceCents)) {
                  // A price the operator captured that the row no longer
                  // holds: it stays with what she wrote, and leaves in one tap.
                  return (
                    <div key={priceCents} className="flex items-center gap-2" data-ran-out-row={row.key} data-ran-out-price={priceCents}>
                      <div className="min-w-0 flex-1">
                        <TextField
                          label={`Piezas a ${money}`}
                          aria-label={`Piezas de ${row.label} a ${money}`}
                          hint="Ya no quedan piezas a este precio"
                          inputMode="numeric"
                          placeholder="0"
                          value={captured[String(priceCents)] ?? ""}
                          onFocus={selectProposedOnFocus}
                          onMouseUp={keepProposedSelection}
                          onChange={(e) => setPriceQty(row.key, priceCents, e.target.value)}
                        />
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Quitar de la selección las piezas de ${row.label} a ${money}`}
                        title="Quitar este precio de la selección"
                        onClick={() => removePriceQty(row.key, priceCents)}
                      >
                        Quitar
                      </Button>
                    </div>
                  );
                }
                return (
                  <TextField
                    key={priceCents}
                    label={`Piezas a ${money}`}
                    aria-label={`Piezas de ${row.label} a ${money}`}
                    hint={`${availableAtPrice(row, priceCents)} disponibles a este precio`}
                    inputMode="numeric"
                    placeholder="0"
                    value={byPrice[row.key]?.[String(priceCents)] ?? ""}
                    onFocus={selectProposedOnFocus}
                    onMouseUp={keepProposedSelection}
                    onChange={(e) => setPriceQty(row.key, priceCents, e.target.value)}
                  />
                );
              })}
            </div>
          </div>
        ) : null}
        {checked && (
          <div className="grid gap-2 sm:grid-cols-2">
            <TextField label="Piezas de baja" inputMode="numeric" value={losses[row.key]?.qty ?? ""}
              onChange={(event) => changeLoss(row.key, { qty: event.target.value })} />
            <TextField label="Motivo de la baja" value={losses[row.key]?.reason ?? ""}
              onChange={(event) => changeLoss(row.key, { reason: event.target.value })} />
          </div>
        )}
        {row.lots.length > 0 ? (
          <div className="space-y-1">
            <p className="text-xs font-semibold text-on-surface">Entregas (la más antigua se va primero)</p>
            {row.lots.map((lot) => (
              <p key={lot.entryId} className="text-xs text-on-surface-soft">
                {formatDate(lot.entryDate)} · {lot.left} de {lot.quantity} pzas · {formatMoneyPlain(centsToPesos(lot.markedPriceCents))} ·{" "}
                {lot.unitCostCents !== undefined ? `costo ${formatMoneyPlain(centsToPesos(lot.unitCostCents))}` : "costo pendiente"}
              </p>
            ))}
          </div>
        ) : (
          <p className="text-xs text-on-surface-soft">Todas las piezas de esta variedad ya salieron del punto.</p>
        )}
      </div>
    );
  }

  /** Shared per-row pieces: qty field (selected rows) and the vendidas link. */
  function qtyField(row: InventoryRow) {
    return (
      <div className="w-20 shrink-0">
        <TextField
          label="Piezas"
          aria-label={`Piezas de ${row.label}`}
          inputMode="numeric"
          placeholder="1"
          value={qty[row.key] ?? ""}
          // The proposed 1 is a starting point, not a prefix: focusing selects it,
          // so typing 2 leaves 2 (never 12).
          onFocus={selectProposedOnFocus}
          onMouseUp={keepProposedSelection}
          onChange={(e) => setRowQty(row.key, e.target.value)}
        />
      </div>
    );
  }

  function vendidasLink(row: InventoryRow) {
    if (row.soldQty <= 0 || !row.lastSoldCorteId) return null;
    return (
      <Button
        variant="ghost"
        size="sm"
        className="px-2 text-xs"
        title="Ver el corte que vendió estas piezas"
        onClick={() => onViewCut({
          corteId: row.lastSoldCorteId!,
          productId: row.productId,
          ...(row.variantId ? { variantId: row.variantId } : {}),
          label: row.label,
        })}
      >
        {row.soldQty} {row.soldQty === 1 ? "vendida" : "vendidas"}
      </Button>
    );
  }

  function detallesToggle(row: InventoryRow) {
    const open = expanded[row.key] === true;
    return (
      <Button
        variant="ghost"
        size="sm"
        className="px-2 text-xs"
        aria-expanded={open}
        onClick={() => setExpanded((prev) => ({ ...prev, [row.key]: !open }))}
      >
        {open ? "Ocultar detalles" : "Detalles"}
      </Button>
    );
  }

  function summaryCell(row: InventoryRow) {
    if (row.lots.length === 0) return <span className="text-on-surface-soft">—</span>;
    return compactDateRange(row.lots[0].entryDate, row.lots[row.lots.length - 1].entryDate);
  }

  return (
    <section ref={sectionRef} aria-label="Inventario del punto" className="space-y-3">
      {/* With no selection there is no bar: the word is said where the reading starts. */}
      {droppedNotice && selectedCount === 0 && droppedNoticeLine()}
      {badLoss && (
        <p role="alert" className="text-sm text-danger">
          {lossClash
            ? `La venta y la baja de ${lossClash.row.label} suman ${count(lossClash.count + Number(qty[lossClash.row.key]), "pieza", "piezas")} y sólo hay ${count(lossClash.row.available, "disponible", "disponibles")}.`
            : `Revisa la cantidad y el motivo de la baja de ${badLoss.row.label}.`}
        </p>
      )}
      <div className="grid grid-cols-2 gap-2">
        <div className="col-span-2">
          <TextField
            label="Buscar en el punto"
            placeholder="Producto o variante…"
            inputRef={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <SelectField label="Ver" value={view} onChange={(value) => setView(value)} options={VIEW_OPTIONS} />
        <SelectField label="Ordenar" value={order} onChange={(value) => setOrder(value)} options={ORDER_OPTIONS} />
      </div>

      {rows.length === 0 ? (
        <p className="text-sm text-on-surface-soft">Este punto todavía no tiene mercancía.</p>
      ) : visibleRows.length === 0 ? (
        <p className="text-sm text-on-surface-soft">
          {query.trim() !== "" ? "Sin resultados para esta búsqueda." : "No hay variedades en esta vista."}
        </p>
      ) : (
        <>
          {/* Escritorio: selección · producto · disponibles · fecha · precio · costo. */}
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-rule text-left text-xs text-on-surface-soft">
                  <th scope="col" className="w-12 py-2 pr-2 align-top">
                    {selectableVisible.length > 0 ? (
                      <CheckboxField
                        hideLabel
                        label="Seleccionar todas las filas visibles"
                        checked={allChecked}
                        indeterminate={someChecked && !allChecked}
                        onChange={toggleHeader}
                      />
                    ) : null}
                  </th>
                  <th scope="col" className="px-2 py-2 font-medium">Producto y variante</th>
                  <th scope="col" className="px-2 py-2 text-right font-medium">Disponibles</th>
                  <th scope="col" className="px-2 py-2 text-right font-medium">Fecha de entrega</th>
                  <th scope="col" className="px-2 py-2 text-right font-medium">Precio de venta</th>
                  <th scope="col" className="py-2 pl-2 text-right font-medium">Costo unitario</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row) => {
                  const checked = isChecked(row.key);
                  return (
                    <Fragment key={row.key}>
                      <tr className="border-b border-rule last:border-0">
                        <td className="py-2 pr-2 align-top">
                          <CheckboxField
                            hideLabel
                            label={`Seleccionar ${row.label}`}
                            checked={checked}
                            disabled={row.available === 0}
                            onChange={() => toggleRow(row)}
                          />
                          {checked ? <div className="mt-1">{qtyField(row)}</div> : null}
                        </td>
                        <td className="px-2 py-2">
                          <p className="font-medium text-on-surface">{row.productName}</p>
                          {row.variantColor ? (
                            <p className="text-xs text-on-surface-soft">{row.variantColor}</p>
                          ) : null}
                          <span className="flex flex-wrap items-center gap-1">
                            {vendidasLink(row)}
                            {detallesToggle(row)}
                          </span>
                        </td>
                        <td className="px-2 py-2 text-right text-on-surface">{row.available}</td>
                        <td className="px-2 py-2 text-right text-on-surface-soft">{summaryCell(row)}</td>
                        <td className="px-2 py-2 text-right font-semibold text-on-surface">
                          <PriceCell row={row} />
                        </td>
                        <td className="py-2 pl-2 text-right text-on-surface-soft">
                          {row.lots.length > 0 ? costSummaryText(row.lots) : "—"}
                        </td>
                      </tr>
                      {expanded[row.key] ? (
                        <tr className="border-b border-rule last:border-0">
                          <td colSpan={6} className="px-2 py-3">
                            {rowDetails(row)}
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Móvil: renglones etiquetados, sin scroll extra (#597). */}
          <div className="space-y-2 md:hidden">
            {selectableVisible.length > 0 && (
              <CheckboxField
                label="Seleccionar filas visibles"
                checked={allChecked}
                indeterminate={someChecked && !allChecked}
                onChange={toggleHeader}
              />
            )}
            {visibleRows.map((row) => {
              const checked = isChecked(row.key);
              return (
                <div key={row.key} data-row-card={row.key} className="border-b border-rule pb-2 last:border-0">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <CheckboxField
                        label={row.label}
                        checked={checked}
                        disabled={row.available === 0}
                        className="min-h-10 items-center"
                        onChange={() => toggleRow(row)}
                      />
                      <span className="flex flex-wrap items-center gap-1">
                        {vendidasLink(row)}
                        {detallesToggle(row)}
                      </span>
                    </div>
                    {checked ? qtyField(row) : null}
                  </div>
                  <div className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 text-xs">
                    <p className="text-on-surface-soft">Disponibles</p>
                    <p className="text-right font-semibold text-on-surface">{row.available}</p>
                    <p className="text-on-surface-soft">Fecha de entrega</p>
                    <p className="text-right text-on-surface-soft">{summaryCell(row)}</p>
                    <p className="text-on-surface-soft">Precio de venta</p>
                    <p className="text-right font-semibold text-on-surface">
                      <PriceCell row={row} />
                    </p>
                    <p className="text-on-surface-soft">Costo unitario</p>
                    <p className="text-right text-on-surface-soft">
                      {row.lots.length > 0 ? costSummaryText(row.lots) : "—"}
                    </p>
                  </div>
                  {expanded[row.key] ? <div className="mt-2">{rowDetails(row)}</div> : null}
                </div>
              );
            })}
          </div>
        </>
      )}

      {selectedCount > 0 ? (
        <>
          {/* Barra de Pedidos: sigue el nav móvil medido y nunca tapa la
              última fila (el espaciador reserva su paso). */}
          <div className={unpricedMessages.length > 0 || selection.problems.length > 0 ? FLOW_BAR : STICKY_BAR}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-on-surface">
                  {count(selectedCount, "producto", "productos")} · {count(selection.units + writeOffs.reduce((sum, item) => sum + (item.qty || 0), 0), "pieza", "piezas")}
                </p>
                <p className="text-sm text-on-surface">
                  <span className="text-on-surface-soft">Importe </span>
                  {selection.grossCents === null ? (
                    <span className="font-semibold text-on-surface">Precio por asignar</span>
                  ) : (
                    <span className="font-semibold text-on-surface">
                      <Money exact amount={centsToPesos(selection.grossCents)} />
                    </span>
                  )}
                </p>
                {comparisonGrossCents !== null && selection.grossCents !== null && comparisonGrossCents !== selection.grossCents ? (
                  <p className="text-xs font-medium text-on-surface-soft">
                    Antes {formatMoneyExact(centsToPesos(comparisonGrossCents))} · Ahora {formatMoneyExact(centsToPesos(selection.grossCents))} · Diferencia {selection.grossCents > comparisonGrossCents ? "+" : "−"}{formatMoneyExact(centsToPesos(Math.abs(selection.grossCents - comparisonGrossCents)))}
                  </p>
                ) : null}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button variant="ghost" size="sm" onClick={clearSelection}>
                  Limpiar
                </Button>
                <Button variant="secondary" size="sm" disabled={!canWithdraw} onClick={() => onWithdraw(selection)}>
                  Retirar al almacén
                </Button>
                <Button size="sm" disabled={!canCut} onClick={() => onRegisterCut({ ...selection, ...(comparisonGrossCents !== null ? { comparisonGrossCents } : {}), ...(writeOffs.length ? { writeOffs } : {}) })}>
                  Registrar corte
                </Button>
              </div>
            </div>
            {hiddenCount > 0 && <div className="flex items-center justify-between gap-2">
              <p className="text-sm">{hiddenCount} fuera de la vista</p>
              <Button variant="ghost" size="sm" onClick={() => { setQuery(""); setView("todo"); }}>Ver selección</Button>
            </div>}
            {/* The selection speaks in its bar: the count changed here, so the reason reads here. */}
            {droppedNotice && droppedNoticeLine("mt-2")}
            {pendingAttempt && <div className="mt-2">{pendingAttempt}</div>}
            {selection.problems.length > 0 ? (
              <p role="alert" className="mt-1 text-xs text-danger">{selection.problems.join(" ")}</p>
            ) : selection.unpricedUnits > 0 ? (
              <p aria-live="polite" className="mt-1 text-xs text-on-surface-soft">
                {unpricedMessages.join(" ")}
              </p>
            ) : null}
          </div>
          {unpricedMessages.length === 0 && selection.problems.length === 0 ? <div aria-hidden="true" className={BAR_SPACER} /> : null}
        </>
      ) : pendingAttempt ? (
        <>
          {/* Nothing selected: the pending attempt takes the bar's place and
              stays in view (#598) instead of leaving it to the operator. */}
          <div className={STICKY_BAR}>{pendingAttempt}</div>
          <div aria-hidden="true" className={BAR_SPACER} />
        </>
      ) : null}
    </section>
  );
}
