import type { Order, PointEntry, Product } from "../types";
import { orderAmountCents } from "./orderMoney";
import { orderItems } from "./orders";
import { pendingDeliveryPieces } from "./deliveries";
import { findCombination, isVariantProduct } from "./variants";

// #524 — physical points of sale. Pure model + rules for the FIRST surtido
// (the "Usar como surtido inicial" conversion of a confirmed order and the
// warehouse stocking that precedes it). Money is integer cents here; callers
// write state. Cut #2 (corte/cobro/anulación) builds on these entries.

/** Why a single order line cannot travel to the point (operator Spanish). */
export type ConversionLineIssue = {
  lineId?: string;
  productName: string;
  reason: string;
};

/** Full eligibility verdict for «Usar como surtido inicial». */
export type ConversionCheck = {
  canConvert: boolean;
  reasons: string[];
  lineIssues: ConversionLineIssue[];
};

function mexicoMonthKey(value: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value.slice(0, 7);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: "America/Mexico_City", year: "numeric", month: "2-digit",
  }).formatToParts(date);
  return `${parts.find((part) => part.type === "year")?.value}-${parts.find((part) => part.type === "month")?.value}`;
}

const ORDER_STATUS_LABEL: Partial<Record<string, string>> = {
  asked: "Preguntó",
  quoted: "Cotizado",
  confirmed: "Confirmado",
  preparing: "Preparando",
  ready: "Listo",
  delivered: "Entregado",
  cancelled: "Cancelado",
};

/**
 * Can this order become a point's first surtido? The rules (#524): the order
 * must be confirmed and free of money (anticipos, cobros, crédito aplicado),
 * incidents and a prior conversion; every line must name an
 * existing product (and color, for variant designs) whose shelf is not
 * negative; a stale revision (concurrent edit) stops the whole conversion.
 * #568 (PO 28-nov): a COMPLETE delivery ledger no longer blocks — the pieces
 * stayed at the point to sell later — but pending pieces do (a converted
 * order takes no further deliveries, #563). A «Entregado» order whose ledger
 * is complete is eligible too (the Pedidos flow flips the status when the
 * last piece is registered): BOTH cases require Fer's explicit confirmation
 * (`piecesStayedAtPoint`) — status and delivered quantities alone do not
 * prove where the merchandise ended up. Nothing is mutated — the caller
 * decides what to do with the verdict.
 */
export function orderConversionImpediments(
  order: Order,
  products: Product[],
  opts: { latestOrderRevision?: number; piecesStayedAtPoint?: boolean; physicalDate?: string; sealedPeriods?: ReadonlySet<string> } = {}
): ConversionCheck {
  const reasons: string[] = [];
  const lineIssues: ConversionLineIssue[] = [];
  const hasDeliveryLedger = (order.deliveries ?? []).length > 0;

  if (order.orderStatus !== "confirmed" && order.orderStatus !== "delivered") {
    reasons.push(
      `El pedido debe estar confirmado — o entregado con su registro completo — para usarse como surtido (estado actual: ${
        ORDER_STATUS_LABEL[order.orderStatus ?? ""] ?? order.orderStatus
      }).`
    );
  }

  if (order.convertedToPointId) {
    reasons.push("El pedido ya fue convertido a un punto de venta; solo puede convertirse una vez.");
  }
  if ((order.deposit ?? 0) > 0) {
    reasons.push("El pedido tiene un anticipo registrado; conviértelo solo cuando no tenga dinero recibido.");
  }
  if ((order.paymentsReceivedCents ?? 0) > 0 || order.paymentStatus === "partial" || order.paymentStatus === "paid") {
    reasons.push("El pedido ya tiene cobros registrados.");
  }
  if ((order.paymentsRevision ?? 0) > 0) {
    reasons.push("El pedido ya tiene cobros registrados, aunque su saldo neto actual sea cero.");
  }
  if ((order.creditAppliedCents ?? 0) > 0) {
    reasons.push("El pedido tiene crédito aplicado desde otro pedido.");
  }
  // #568 (PO 28-nov): a delivered order CAN become the first surtido when
  // its pieces stayed at the point to sell later — but only with the ledger
  // COMPLETE: a converted order takes no further deliveries (#563), so
  // pending pieces would strand. The operator registers first what also
  // arrived; pieces that never reached the point remain a Producto decision.
  const pendingPieces = hasDeliveryLedger ? pendingDeliveryPieces(order) : 0;
  if (pendingPieces > 0) {
    reasons.push(
      `Al pedido le faltan ${pendingPieces} ${pendingPieces === 1 ? "pieza" : "piezas"} por registrar su entrega. ` +
        "Regístralas primero desde el pedido si también quedaron en el punto; si no llegaron al punto, su tratamiento sigue pendiente de Producto."
    );
  }
  // #568 (contrato 28-nov): with a delivery ledger on the table, the state
  // and the delivered quantities do NOT prove the destination of the pieces —
  // Fer's explicit confirmation is part of the save-time guard, both for
  // «Confirmado» with a complete ledger and for «Entregado».
  if ((hasDeliveryLedger || order.orderStatus === "delivered") && opts.piecesStayedAtPoint !== true) {
    reasons.push(
      "Confirma que todas las piezas quedaron en este punto para venderse después; sin esa confirmación el pedido no se convierte."
    );
  }
  if (opts.sealedPeriods?.size) {
    const dates = [opts.physicalDate, ...(order.deliveries ?? []).map((delivery) => delivery.deliveredAt)].filter(
      (date): date is string => typeof date === "string"
    );
    if (order.orderStatus === "delivered" && !hasDeliveryLedger) {
      reasons.push("La fecha de entrega de este pedido no se puede comprobar; revisa el cierre autorizado antes de convertirlo.");
    }
    if (dates.some((date) => {
      const period = mexicoMonthKey(date);
      return period !== null && opts.sealedPeriods!.has(period);
    })) {
      reasons.push("Ese mes ya está cerrado y autorizado; no se puede convertir la entrega del pedido.");
    }
  }
  if (order.incidents && order.incidents.length > 0) {
    reasons.push("El pedido tiene incidencias registradas.");
  }
  if (
    typeof opts.latestOrderRevision === "number" &&
    typeof order.revision === "number" &&
    order.revision !== opts.latestOrderRevision
  ) {
    reasons.push("La información del pedido cambió mientras se revisaba (revisión desactualizada); abre de nuevo la vista previa.");
  }

  const byId = new Map(products.map((p) => [p.id, p]));
  for (const item of orderItems(order)) {
    const productName = item.productName || "Pieza sin nombre";
    if (!item.productId) {
      lineIssues.push({ lineId: item.lineId, productName, reason: "La línea no tiene un producto identificable del catálogo." });
      continue;
    }
    const product = byId.get(item.productId);
    if (!product) {
      lineIssues.push({ lineId: item.lineId, productName, reason: "El producto de la línea ya no existe en el catálogo." });
      continue;
    }
    if (isVariantProduct(product)) {
      const variant = product.variants!.find((v) => v.id === item.variantId);
      if (!variant) {
        lineIssues.push({ lineId: item.lineId, productName, reason: "La línea no indica un color existente del diseño." });
        continue;
      }
      // #461: a line with a talla must find its EXACT combination — a talla
      // deleted (or a color that no longer sells by talla) is an impediment
      // naming what to fix, never a silent fusion with another dimension.
      if (item.variantSizeId) {
        const combination = findCombination(product, item.variantId!, item.variantSizeId);
        if (!combination) {
          lineIssues.push({
            lineId: item.lineId,
            productName,
            reason: `La línea pide la talla ${item.variantSize ?? item.variantSizeId} que ya no existe en este diseño; corrige el pedido antes de convertir.`,
          });
          continue;
        }
        if (typeof combination.quantityOnHand === "number" && combination.quantityOnHand < 0) {
          lineIssues.push({
            lineId: item.lineId,
            productName,
            reason: `La talla ${combination.size} del color ${variant.color} tiene existencias negativas; revisa el inventario antes de convertir.`,
          });
        }
      } else if (typeof variant.quantityOnHand === "number" && variant.quantityOnHand < 0) {
        lineIssues.push({
          lineId: item.lineId,
          productName,
          reason: `El color ${variant.color} tiene existencias negativas; revisa el inventario antes de convertir.`,
        });
      }
    } else if (typeof product.quantityOnHand === "number" && product.quantityOnHand < 0) {
      lineIssues.push({ lineId: item.lineId, productName, reason: "El producto tiene existencias negativas; revisa el inventario antes de convertir." });
    }
  }

  return { canConvert: reasons.length === 0 && lineIssues.length === 0, reasons, lineIssues };
}

/** A first-surtido entry proposal, before ids/store/point are assigned. */
export type FirstSurtidoEntry = Omit<PointEntry, "id" | "storeId" | "pointId" | "createdAt" | "updatedAt">;

/**
 * Build the point entries a converted order contributes (#524): one entry per
 * product + color + talla + marked price (+ known cost), quantities merged
 * across identical lines. The marked price and the historical cost come from
 * the order line (pesos, order precision) converted to exact cents — nothing
 * is recaptured. A missing line cost stays undefined = pending valuation.
 * #461: lines that carry a talla keep its exact identity; two tallas of the
 * same color NEVER merge, and a talla that no longer exists is skipped here
 * only because orderConversionImpediments already stopped the conversion.
 */
export function buildFirstSurtidoFromOrder(order: Order, products: Product[], physicalDate: string): FirstSurtidoEntry[] {
  const byId = new Map(products.map((p) => [p.id, p]));
  const entries = new Map<string, FirstSurtidoEntry>();
  for (const item of orderItems(order)) {
    if (!item.productId) continue;
    const product = byId.get(item.productId);
    if (!product) continue;
    if (isVariantProduct(product) && !product.variants!.some((v) => v.id === item.variantId)) continue;
    if (item.variantSizeId && !findCombination(product, item.variantId!, item.variantSizeId)) continue;
    const markedPriceCents = orderAmountCents(item.unitPrice, 1);
    const unitCostCents = typeof item.cost === "number" ? orderAmountCents(item.cost, 1) : undefined;
    const key = [item.productId, item.variantId ?? "", item.variantSizeId ?? "", markedPriceCents, unitCostCents ?? "-"].join("|");
    const existing = entries.get(key);
    if (existing) {
      existing.quantity += item.quantity;
      continue;
    }
    entries.set(key, {
      productId: item.productId,
      ...(item.variantId ? { variantId: item.variantId } : {}),
      ...(item.variantSizeId ? { variantSizeId: item.variantSizeId } : {}),
      productName: item.productName || product.name,
      ...(item.variantColor ? { variantColor: item.variantColor } : {}),
      ...(item.variantSize ? { variantSize: item.variantSize } : {}),
      ...(item.variantSizeSku ? { variantSizeSku: item.variantSizeSku } : {}),
      entryDate: physicalDate,
      quantity: item.quantity,
      consumedQty: 0,
      markedPriceCents,
      ...(unitCostCents !== undefined ? { unitCostCents } : {}),
      originOrderId: order.id,
    });
  }
  return [...entries.values()];
}

/** Pieces an entry still holds. */
function remaining(entry: { quantity: number; consumedQty: number }): number {
  return Math.max(0, entry.quantity - entry.consumedQty);
}

/** FIFO order: oldest physical date, then creation, then id (stable). */
function fifoKey(entry: { entryDate: string; createdAt?: string; id?: string }): string {
  return [entry.entryDate, entry.createdAt ?? "", entry.id ?? ""].join("|");
}

export type FifoAllocation = { entryId: string; quantity: number };

/**
 * Which entries pieces leave from when a sale/write-off consumes `quantity`
 * (#524): oldest entry first among identical units. When several marked
 * prices coexist the operator chooses which price sold, so `priceCents`
 * restricts consumption to entries at exactly that price (still oldest
 * first). `shortUnits` reports what the point could not cover.
 */
export function consumeFromEntries(
  entries: Array<Pick<PointEntry, "id" | "entryDate" | "quantity" | "consumedQty" | "markedPriceCents"> & { createdAt?: string }>,
  quantity: number,
  opts: { priceCents?: number } = {}
): { allocations: FifoAllocation[]; shortUnits: number } {
  const candidates = entries
    .filter((entry) => (opts.priceCents === undefined || entry.markedPriceCents === opts.priceCents) && remaining(entry) > 0)
    .sort((a, b) => fifoKey(a).localeCompare(fifoKey(b)));

  let left = quantity;
  const allocations: FifoAllocation[] = [];
  for (const entry of candidates) {
    if (left <= 0) break;
    const take = Math.min(remaining(entry), left);
    allocations.push({ entryId: entry.id, quantity: take });
    left -= take;
  }
  return { allocations, shortUnits: Math.max(0, left) };
}

export type PointValuation = {
  units: number;
  markedValueCents: number;
  costValueCents: number;
  pendingCostUnits: number;
  costComplete: boolean;
};

/**
 * What the point holds (#524): pieces, value at the marked price and value at
 * cost. Entries without a known cost count as pending units and leave the
 * cost valuation explicitly incomplete — a missing cost is never zero.
 */
export function pointValuation(
  entries: Array<Pick<PointEntry, "quantity" | "consumedQty" | "markedPriceCents" | "unitCostCents">>
): PointValuation {
  let units = 0;
  let markedValueCents = 0;
  let costValueCents = 0;
  let pendingCostUnits = 0;
  for (const entry of entries) {
    const left = remaining(entry);
    units += left;
    markedValueCents += left * entry.markedPriceCents;
    if (typeof entry.unitCostCents === "number") costValueCents += left * entry.unitCostCents;
    else pendingCostUnits += left;
  }
  return { units, markedValueCents, costValueCents, pendingCostUnits, costComplete: pendingCostUnits === 0 };
}

/**
 * Estimated antiquity of the point's oldest remaining pieces (#524): the
 * physical date of the oldest entry that still holds merchandise. Estimated
 * because FIFO consumption is recorded per entry, not per piece.
 */
export function oldestRemainingDate(
  entries: Array<Pick<PointEntry, "entryDate" | "quantity" | "consumedQty">>
): string | null {
  let oldest: string | null = null;
  for (const entry of entries) {
    if (remaining(entry) <= 0) continue;
    if (oldest === null || entry.entryDate < oldest) oldest = entry.entryDate;
  }
  return oldest;
}

export type PointSummary = {
  units: number;
  markedValueCents: number;
  costValueCents: number;
  pendingCostUnits: number;
  oldestEntryDate: string | null;
};

/**
 * #524 UI: what each point holds, derived from its entries — pieces, value
 * at the marked price, value at cost (pending units counted apart, never as
 * zero) and the estimated antiquity of its oldest remaining pieces. Points
 * without entries simply do not appear here (the empty ficha is the
 * first-surtido invitation).
 */
export function pointSummaries(
  entries: Array<Pick<PointEntry, "pointId" | "entryDate" | "quantity" | "consumedQty" | "markedPriceCents" | "unitCostCents">>
): Map<string, PointSummary> {
  const byPoint = new Map<string, Array<typeof entries[number]>>();
  for (const entry of entries) {
    const list = byPoint.get(entry.pointId);
    if (list) list.push(entry);
    else byPoint.set(entry.pointId, [entry]);
  }
  const summaries = new Map<string, PointSummary>();
  for (const [pointId, list] of byPoint as Map<string, PointEntry[]>) {
    const valuation = pointValuation(list);
    summaries.set(pointId, {
      units: valuation.units,
      markedValueCents: valuation.markedValueCents,
      costValueCents: valuation.costValueCents,
      pendingCostUnits: valuation.pendingCostUnits,
      oldestEntryDate: oldestRemainingDate(list),
    });
  }
  return summaries;
}

export type CorteUndoCheck = {
  canUndo: boolean;
  reasons: string[];
  reductionOnly: boolean;
};

/** A point operation as the undo check reads it. */
type UndoOperation = {
  id: string;
  kind: string;
  status?: string;
  confirmedAt?: string;
  corteId?: string;
  replacesCorteId?: string;
};

/**
 * Where a cut stands in the point's sequence: its own confirmation time or,
 * for a replacement, the ORIGINAL's at the root of its `replacesCorteId`
 * chain — the same chain the server resolves in correctPointCut. The chain's
 * own ids come back so its steps never count as later movements of one
 * another.
 */
export function cutChain(
  corteId: string,
  corte: { replacesCorteId?: string },
  operationsById: ReadonlyMap<string, UndoOperation>
): { positionAt: string; own: Set<string> } {
  const own = new Set<string>([corteId]);
  let root: { confirmedAt?: string; replacesCorteId?: string } = corte;
  while (root.replacesCorteId && !own.has(root.replacesCorteId)) {
    const parent = operationsById.get(root.replacesCorteId);
    if (!parent) break;
    own.add(root.replacesCorteId);
    root = parent;
  }
  return { positionAt: root.confirmedAt ?? "", own };
}

/** Historical edits may only release pieces recorded in the original cut. */
export function corteUndoImpediments(
  corte: { id: string; status?: string; confirmedAt?: string; effectiveDate?: string; replacesCorteId?: string },
  pointOperations: UndoOperation[],
  sealedPeriods: ReadonlySet<string>
): CorteUndoCheck {
  const reasons: string[] = [];
  if (corte.status === "anulado") reasons.push("Este corte ya está anulado.");
  if (corte.status === "cobrado" || pointOperations.some((op) => op.kind === "cobro" && op.corteId === corte.id)) {
    reasons.push("El corte ya tiene su cobro registrado.");
  }
  const period = (corte.effectiveDate ?? "").slice(0, 7);
  if (period && sealedPeriods.has(period)) {
    reasons.push("El mes de este corte ya tiene un cierre autorizado; el ajuste se registra en la revisión de ajustes de ese cierre.");
  }
  // A replacement stands where the ORIGINAL stood: what was confirmed after
  // that place limits the edit to reducing pieces. The chain's own steps (the
  // annulled originals and the corrections that replaced them) do not count.
  const { positionAt, own } = cutChain(corte.id, corte, new Map(pointOperations.map((op) => [op.id, op] as const)));
  const reductionOnly = pointOperations.some((op) =>
    op.kind !== "cobro" &&
    !own.has(op.id) &&
    !(op.kind === "correccion" && op.corteId !== undefined && own.has(op.corteId)) &&
    (op.confirmedAt ?? "") > positionAt
  );
  return { canUndo: reasons.length === 0, reasons, reductionOnly };
}

export type CorteLineInput = {
  productId: string;
  variantId?: string;
  /** #461: the exact color×talla combination the sale reports. Consumption
   * only touches entries of THAT combination — two tallas of one color at the
   * same price never merge, and a line without talla never touches sized
   * entries (they are different stock dimensions). */
  variantSizeId?: string;
  /** When several marked prices coexist, the operator chooses which price
   * the sold pieces carry (#524); consumption targets entries at that price. */
  markedPriceCents: number;
  soldQty: number;
};

export type CorteWriteOffInput = {
  productId: string;
  variantId?: string;
  /** #461: the exact combination being written off — its own talla's shelf. */
  variantSizeId?: string;
  markedPriceCents: number;
  qty: number;
  reason: string;
};

export type CorteAllocation = { entryId: string; quantity: number };
export type CorteLineAllocation = { lineIndex: number; allocations: CorteAllocation[] };

export type CorteTotals = {
  /** Σ sold × marked price, cents. */
  grossSaleCents: number;
  /** Rounded ONCE to the cent over the gross sale (#524). */
  commissionCents: number;
  /** gross − commission: what the point owes the store. */
  netCents: number;
  /** FIFO cost of the sold pieces; null when any consumed cost is unknown. */
  soldCostCents: number | null;
  pendingCostUnits: number;
  /** Cost of the written-off pieces (the loss); null when unknown. */
  writeOffCostCents: number | null;
  writeOffPendingUnits: number;
  /** net − soldCost − writeOffCost; null while a cost stays pending. */
  resultCents: number | null;
  remainingUnits: number;
};

export type CortePlan = {
  saleAllocations: CorteLineAllocation[];
  writeOffAllocations: CorteLineAllocation[];
  totals: CorteTotals;
  /** Operator Spanish, one per offending line; a non-empty list voids the plan. */
  errors: string[];
};

/**
 * Plan a corte (#524): which entries the SALES consume (FIFO, oldest first,
 * restricted to the chosen marked price), then which entries the WRITE-OFFS
 * consume (FIFO over whatever remains, any price — a loss is cost, not
 * revenue). Totals in exact cents; commission rounds ONCE. A missing cost
 * leaves its figure null and counts pending units — never zero, never
 * invented. Insufficient stock produces errors naming the line and voids the
 * allocations; the caller does not write anything on errors.
 */
export function planCorte(
  entries: Array<Pick<PointEntry, "id" | "entryDate" | "productId" | "quantity" | "consumedQty" | "markedPriceCents" | "unitCostCents"> & { variantId?: string; variantSizeId?: string; variantColor?: string; variantSize?: string; productName?: string; createdAt?: string }>,
  lines: CorteLineInput[],
  writeOffs: CorteWriteOffInput[],
  commissionRate: number,
  effectiveDate?: string
): CortePlan {
  const errors: string[] = [];
  // Working copies: consumption accumulates so sales and write-offs share
  // one coherent view of what remains.
  const state = new Map(
    entries.map((entry) => [
      entry.id,
      {
        entry,
        left: Math.max(0, entry.quantity - entry.consumedQty),
      },
    ])
  );
  const fifoSorted = entries.filter((entry) => !effectiveDate || entry.entryDate <= effectiveDate).sort(
    (a, b) => [a.entryDate, a.createdAt ?? "", a.id].join("|").localeCompare([b.entryDate, b.createdAt ?? "", b.id].join("|"))
  );
  // #461: the stock dimension is product + color + talla — an entry with a
  // talla never answers for its color's «sin talla» pieces nor a sibling talla.
  const dimension = (
    productId: string,
    variantId: string | undefined,
    variantSizeId: string | undefined,
    entry: { productId: string; variantId?: string; variantSizeId?: string }
  ) =>
    entry.productId === productId &&
    (entry.variantId ?? "") === (variantId ?? "") &&
    (entry.variantSizeId ?? "") === (variantSizeId ?? "");
  // Operator-facing name of a dimension (for shortfall errors): built from the
  // FIRST fifo entry of that dimension — snapshots, no invented labels.
  const dimensionLabel = (productId: string, variantId: string | undefined, variantSizeId: string | undefined): string | null => {
    const entry = fifoSorted.find((candidate) => dimension(productId, variantId, variantSizeId, candidate));
    if (!entry) return null;
    return `${entry.productName ?? ""}${entry.variantColor ? ` · ${entry.variantColor}` : ""}${entry.variantSize ? ` · talla ${entry.variantSize}` : ""}`;
  };

  function consume(productId: string, variantId: string | undefined, variantSizeId: string | undefined, priceCents: number | undefined, qty: number) {
    const allocations: CorteAllocation[] = [];
    let need = qty;
    for (const entry of fifoSorted) {
      if (need <= 0) break;
      if (!dimension(productId, variantId, variantSizeId, entry)) continue;
      if (priceCents !== undefined && entry.markedPriceCents !== priceCents) continue;
      const cell = state.get(entry.id)!;
      if (cell.left <= 0) continue;
      const take = Math.min(cell.left, need);
      cell.left -= take;
      allocations.push({ entryId: entry.id, quantity: take });
      need -= take;
    }
    return { allocations, short: need };
  }

  const saleAllocations: CorteLineAllocation[] = [];
  lines.forEach((line, index) => {
    if (line.soldQty <= 0) return;
    const { allocations, short } = consume(line.productId, line.variantId, line.variantSizeId, line.markedPriceCents, line.soldQty);
    if (short > 0) {
      const label = dimensionLabel(line.productId, line.variantId, line.variantSizeId);
      errors.push(
        `${label ? `${label}: ` : ""}No hay suficientes piezas a ese precio para vender ${line.soldQty}: faltan ${short}.`
      );
      return;
    }
    saleAllocations.push({ lineIndex: index, allocations });
  });

  const writeOffAllocations: CorteLineAllocation[] = [];
  writeOffs.forEach((writeOff, index) => {
    if (writeOff.qty <= 0) return;
    // A write-off consumes the OLDEST remaining pieces of the dimension at
    // ANY price (loss = cost), after sales already took theirs.
    const { allocations, short } = consume(writeOff.productId, writeOff.variantId, writeOff.variantSizeId, undefined, writeOff.qty);
    if (short > 0) {
      const label = dimensionLabel(writeOff.productId, writeOff.variantId, writeOff.variantSizeId);
      errors.push(`${label ? `${label}: ` : ""}No hay suficientes piezas para dar de baja ${writeOff.qty}: faltan ${short}.`);
      return;
    }
    writeOffAllocations.push({ lineIndex: index, allocations });
  });

  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const costOf = (allocations: CorteAllocation[]) => {
    let cents = 0;
    let pendingUnits = 0;
    let unknown = false;
    for (const allocation of allocations) {
      const entry = byId.get(allocation.entryId);
      if (!entry) continue;
      if (typeof entry.unitCostCents === "number") cents += entry.unitCostCents * allocation.quantity;
      else {
        pendingUnits += allocation.quantity;
        unknown = true;
      }
    }
    return { cents, pendingUnits, unknown };
  };

  let grossSaleCents = 0;
  const soldFlat: CorteAllocation[] = [];
  lines.forEach((line, index) => {
    if (line.soldQty <= 0) return;
    const allocation = saleAllocations.find((candidate) => candidate.lineIndex === index);
    if (!allocation) return;
    grossSaleCents += line.markedPriceCents * line.soldQty;
    soldFlat.push(...allocation.allocations);
  });
  const writeOffFlat: CorteAllocation[] = writeOffAllocations.flatMap((candidate) => candidate.allocations);

  const soldCost = costOf(soldFlat);
  const writeOffCost = costOf(writeOffFlat);
  const commissionCents = Math.round(grossSaleCents * commissionRate);
  const netCents = grossSaleCents - commissionCents;
  const costComplete = !soldCost.unknown && !writeOffCost.unknown;

  return {
    saleAllocations,
    writeOffAllocations,
    totals: {
      grossSaleCents,
      commissionCents,
      netCents,
      soldCostCents: soldCost.unknown ? null : soldCost.cents,
      pendingCostUnits: soldCost.pendingUnits,
      writeOffCostCents: writeOffCost.unknown ? null : writeOffCost.cents,
      writeOffPendingUnits: writeOffCost.pendingUnits,
      resultCents: costComplete ? netCents - soldCost.cents - writeOffCost.cents : null,
      remainingUnits: [...state.values()].reduce((sum, cell) => sum + cell.left, 0),
    },
    errors,
  };
}
