import type { LooseExpense, Order, OrderPayment, PointOperation } from "../types";
import { orderAmountCents } from "./orderMoney";
import { effectiveOrderStatus, orderItems } from "./orders";
import { LOOSE_EXPENSE_CATEGORY_LABEL } from "../types";
import { incidentSaleAdjustmentCents } from "./orderMoney";
import { stockDimensionKey } from "./inventory";

// #129 — etapa lista: vista previa de cierre mensual (SOLO LECTURA).
// Una sola fuente de cálculo, por mes calendario de CDMX, en centavos:
// - Ventas y costo histórico se reconocen por ENTREGAS verificables (#333:
//   cada evento con su fecha efectiva y sus piezas por línea). Ni la fecha de
//   captura, ni la promesa, ni el cobro, ni la última edición producen venta.
// - Cobros en su FECHA REAL (el registro por id y fecha; uno heredado sin
//   fecha queda «Fecha por confirmar», fuera del total mensual).
// - Gastos reconocidos UNA sola vez por su fecha; las asignaciones a pedidos
//   o compras son reparto del mismo importe, nunca un segundo gasto.
// El resultado por periodo es la entrada de la propuesta de reparto (#128).

export type CloseMonth = { year: number; month: number };

export type MonthlyCloseCoverage = {
  /** Entregados legados sin evidencia de fecha: NO entran a las ventas. */
  deliveredWithoutDate: Array<{ orderId: string; reference: string }>;
  /** Líneas vendidas sin costo conocido: la venta cuenta, el costo no se inventa. */
  linesWithoutCost: Array<{ orderId: string; reference: string; productName: string; quantity: number }>;
  /** Cobros sin fecha verificable («Fecha por confirmar»), fuera del total. */
  unconfirmedCollections: Array<{ orderId: string; reference: string; paymentId: string; amountCents: number; convertedOrder?: boolean }>;
  /** #129 r2: delivered pieces whose line left the order (evidence kept) and
   *  data too corrupt to interpret — BOTH visible, never silent. */
  deliveredWithoutLine: Array<{ orderId: string; reference: string; quantity: number }>;
  unreadableData: Array<{ orderId: string; reference: string; reason: string }>;
  /** Expenses with an invalid stored date stay outside the period and block
   *  authorization until their source record can be reviewed. */
  unreadableExpenses: Array<{ expenseId: string; reason: string }>;
  /** #524: cortes whose sold (or written-off) pieces carry no known cost —
   * the sale counts, the cost/loss stays pending, never invented. */
  pointCortesWithoutCost: Array<{ corteId: string; pointName?: string; pendingUnits: number }>;
  /** #630: lines that adopted the catalog cost as a TRANSITION base — the
   * merchandise was registered before the historical-cost policy existed and
   * no capture is ever coming. Informational (visible procedence), never a
   * pending: the PO-approved exception to #457 rule 4. */
  linesWithInheritedCost: Array<{ orderId: string; reference: string; productName: string; quantity: number; unitCost: number; productId?: string; variantId?: string }>;
  /** false = hay vacíos a la vista; NO habilita un cierre oficial. */
  complete: boolean;
};

/** #456: one traceable money row — the drilldown's unit. Signed semantics:
 * sales/collections positive, costs/expenses negative, so `sum(details) ==
 * ±figure` reconciles to the exact cent. */
export type CloseContribution = {
  /** Effective date (YYYY-MM-DD): entrega para venta/costo, fecha real para
   * cobro, fecha del gasto — never updatedAt nor capture. */
  date: string;
  kind: "sale" | "cost" | "expense" | "collection";
  reference: string;
  orderId?: string;
  /** Exact source identity for a collection; not displayed in the close UI. */
  sourceId?: string;
  /** Per-source medium so compensating changes still invalidate a cotejo. */
  collectionMethod?: "cash" | "transfer" | "unknown";
  /** #456 r2: the human behind the row (orders carry a clienta; gastos no). */
  customerName?: string;
  /** Product/concept legible (venta/costo/gasto) o método del cobro. */
  concept: string;
  productName?: string;
  amountCents: number;
  evidence: "verified" | "pending" | "inherited";
};

export type CollectionGroupKey = "anticipos_del_mes" | "liquidaciones_del_mes" | "pagos_de_ventas_previas" | "sin_clasificar" | "reembolsos_posventa" | "cobros_de_puntos";

export const COLLECTION_GROUP_LABELS: Record<CollectionGroupKey, string> = {
  anticipos_del_mes: "Anticipos del mes",
  liquidaciones_del_mes: "Liquidaciones del mes",
  pagos_de_ventas_previas: "Pagos de ventas previas",
  sin_clasificar: "Origen pendiente de clasificar",
  reembolsos_posventa: "Reembolso de posventa (salida)",
  cobros_de_puntos: "Cobros de puntos físicos",
};

export type CollectionGroup = { group: CollectionGroupKey; label: string; totalCents: number; count: number };

export type CloseDetails = {
  sales: CloseContribution[];
  costs: CloseContribution[];
  expenses: CloseContribution[];
  collections: CloseContribution[];
  /** Money that STAYS OUT of every monthly total, with its explicit cause. */
  excludedCollections: Array<{ reference: string; orderId: string; sourceId?: string; amountCents: number; cause: string }>;
};

export type MonthlyClose = {
  month: CloseMonth;
  monthLabel: string;
  salesCents: number;
  /** #455 r3 (UX): the NET effect of confirmed posventa adjustments this
   * month (refunds/replacements deltas) — the number the dashboard surfaces
   * so net sales never look unexplained against the operadora's notebook. */
  posventaAdjustmentCents: number;
  costCents: number;
  grossMarginCents: number;
  expensesCents: number;
  operatingResultCents: number;
  collectionsCents: number;
  coverage: MonthlyCloseCoverage;
  /** #456: traceable rows per figure (same loops as the totals — no second
   * source of truth; sums reconcile exactly). */
  details: CloseDetails;
  /** Collections grouped by origin — groups reconcile to collectionsCents. */
  collectionGroups: CollectionGroup[];
  /** True when pieces were sold with UNKNOWN cost: the operating result is a
   * partial estimate, never presented as final. */
  costCoverage: { partialByMissingCost: boolean };
  /** #631: the period's dated collections split by MEDIUM — what Fer
   * reconciles against her observed statement totals. Undated ones stay out
   * (visible in coverage), never guessed into a medium. */
  collectionsByMedium: { cashCents: number; transferCents: number; undatedCents: number; adjustmentsCents: number };
  /** #524: sales split by channel — delivered orders vs physical points —
   * reconciling to salesCents exactly. */
  salesByChannel: Array<{ channel: "pedidos" | "puntos_fisicos"; label: string; totalCents: number }>;
};

export type CloseInputs = {
  storeId: string;
  month: CloseMonth;
  orders: Order[];
  /** Payment records per order id (subcollections, loaded on demand). */
  paymentsByOrder: Record<string, OrderPayment[] | undefined>;
  expenses: LooseExpense[];
  /** #456 r2: clienta names for the traceable rows (optional — Sin clienta). */
  customers?: Array<{ id: string; name: string }>;
  /** #524: point-of-sale evidence (cortes/cobros) and point names. */
  pointOperations?: PointOperation[];
  points?: Array<{ id: string; name: string }>;
  /** #630: the store's catalog — ONLY to resolve the transition cost base of
   * merchandise registered before the historical-cost policy (createdAt +
   * current cost). Never a price source, never a substitution for a captured
   * historical cost. */
  products?: Array<TransitionCostProduct>;
  /** #630 r2 (hallazgo Testing): bases ALREADY ADOPTED for this store — a
   * frozen (product, variant) → cost map. When present for a line's
   * dimension it GOVERNS: editing the catalog afterwards never rewrites the
   * utility of an already-recognized sale. */
  adoptedCostBases?: Array<{ productId: string; variantId?: string; unitCost: number }>;
};

/** What #630 needs from a product to adopt a transition cost base. */
export type TransitionCostProduct = {
  id: string;
  storeId: string;
  createdAt?: string;
  cost?: number;
  variants?: Array<{ id: string; cost?: number }>;
};

/** #630 — the strict historical-cost policy (#457 rule 4) shipped with
 * 1.21.0 on 2026-11-18 (tag ec6e9e6e): from then on, a sold piece without
 * captured cost stays a pending incidence — never an automatic catalog
 * substitution. Merchandise REGISTERED before that date predates per-capture
 * cost evidence entirely: its existing catalog cost is accepted as the
 * transition base (PO decision, 30-nov-2026). The product's own createdAt is
 * the registration signal — the sale/delivery date says nothing about when
 * the stock entered the system. */
const HISTORICAL_COST_POLICY_SINCE = "2026-11-18";

const MONTH_NAMES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

/**
 * Calendar month (YYYY-MM) in America/Mexico_City. A date-only string
 * (YYYY-MM-DD — the effective LOCAL dates deliveries and cobros carry, per
 * #333/#123) IS its own CDMX date: reading it as UTC midnight would shift day
 * 1 to the previous month. Only full instants resolve through the zone.
 */
export function cdmxMonthKey(iso: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso.slice(0, 7);
  // en-CA yields YYYY-MM-DD; slicing keeps it stable across engines.
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit" }).format(new Date(iso));
  return date.slice(0, 7);
}

/** Full DATE (YYYY-MM-DD) in America/Mexico_City for a date-only string or an
 * instant — the same resolution rule as cdmxMonthKey, keeping a row's date
 * consistent with the month it was bucketed into (#458 r5). */
export function cdmxDateOf(iso: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}

/** Today's DATE (YYYY-MM-DD) in America/Mexico_City — never the UTC slice
 * (the UTC day rolls 6h before CDMX midnight; #458 r2 review MAYOR-1). */
export function cdmxToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

/** Key of the queried month (YYYY-MM). */
export function monthKeyOf(month: CloseMonth): string {
  return `${month.year}-${String(month.month).padStart(2, "0")}`;
}

function orderReference(order: Order): string {
  return `#${order.id.replace(/^order_?/, "").slice(0, 6).toUpperCase() || order.id.slice(0, 6)}`;
}

/** #630: the transition base of a delivered line with no captured cost — the
 * catalog cost of the EXACT product/variant, only when the merchandise was
 * registered before the historical-cost policy. Undefined = nothing to adopt
 * (the pending stands, per #457 rule 4). */
function transitionCostBaseOf(
  products: TransitionCostProduct[] | undefined,
  adopted: Array<{ productId: string; variantId?: string; unitCost: number }> | undefined,
  storeId: string,
  productId: string | undefined,
  variantId: string | undefined
): number | undefined {
  if (!products || !productId) return undefined;
  const product = products.find((candidate) => candidate.id === productId && candidate.storeId === storeId);
  if (!product?.createdAt || product.createdAt.slice(0, 10) >= HISTORICAL_COST_POLICY_SINCE) return undefined;
  // #630 r2: the ADOPTED base is frozen evidence — it governs over the live
  // catalog so a later catalog edit never rewrites a recognized sale's cost.
  const frozen = (adopted ?? []).find((base) =>
    base.productId === productId && (base.variantId ?? undefined) === (variantId ?? undefined)
  );
  if (frozen && typeof frozen.unitCost === "number" && Number.isFinite(frozen.unitCost) && frozen.unitCost >= 0) {
    return frozen.unitCost;
  }
  const variants = product.variants ?? [];
  if (variants.length > 0) {
    const variant = variantId ? variants.find((candidate) => candidate.id === variantId) : undefined;
    const cost = variant?.cost;
    return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
  }
  const cost = product.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

/** Read-only monthly close preview. Pure — never writes, never closes. */
export function monthlyClose(inputs: CloseInputs): MonthlyClose {
  const { storeId, month, orders, paymentsByOrder, expenses } = inputs;
  const customerNameOf = (customerId: string | undefined) =>
    inputs.customers?.find((c) => c.id === customerId)?.name ?? "Sin clienta";
  const monthKey = monthKeyOf(month);
  const coverage: MonthlyCloseCoverage = {
    deliveredWithoutDate: [],
    linesWithoutCost: [],
    unconfirmedCollections: [],
    deliveredWithoutLine: [],
    unreadableData: [],
    unreadableExpenses: [],
    pointCortesWithoutCost: [],
    linesWithInheritedCost: [],
    complete: true,
  };

  let salesCents = 0;
  let costCents = 0;
  let collectionsCents = 0;
  let posventaAdjustmentCents = 0;
  // #631: dated collections per medium, for the guided reconciliation.
  let cashCollectionsCents = 0;
  let transferCollectionsCents = 0;
  let undatedCollectionsCents = 0;
  let adjustmentsWithoutMediumCents = 0;
  const details: CloseDetails = { sales: [], costs: [], expenses: [], collections: [], excludedCollections: [] };
  const groupTotals = new Map<CollectionGroupKey, { totalCents: number; count: number }>();

  const recordUnconfirmedDeposit = (order: Order) => {
    const materializedDeposit =
      (paymentsByOrder[order.id] ?? []).some((payment) => payment.id === "inherited_deposit") ||
      order.inheritedDepositMaterialized === true;
    if (order.deposit > 0 && !materializedDeposit) {
      const convertedOrder = Boolean(order.convertedToPointId);
      const cause = convertedOrder
        ? "anticipo heredado pendiente de conciliación en pedido convertido"
        : "anticipo sin recibo (sin fecha verificable)";
      undatedCollectionsCents += orderAmountCents(order.deposit);
      coverage.unconfirmedCollections.push({
        orderId: order.id,
        reference: orderReference(order),
        paymentId: "anticipo_sin_recibo",
        amountCents: orderAmountCents(order.deposit),
        ...(convertedOrder ? { convertedOrder: true } : {}),
      });
      details.excludedCollections.push({
        reference: orderReference(order),
        orderId: order.id,
        sourceId: "anticipo_sin_recibo",
        amountCents: orderAmountCents(order.deposit),
        cause,
      });
    }
  };

  for (const order of orders) {
    if (order.storeId !== storeId) continue;
    const items = orderItems(order);

    // ── Ventas: entregas verificables, cada evento UNA vez (id idempotente).
    // #129 r2: corrupt amounts/dates degrade THIS order into coverage instead
    // of throwing RangeError and killing the whole preview.
    const convertedToPoint = Boolean(order.convertedToPointId);
    // #568: once the reservation moved to a physical point, its point cuts
    // are the sales source. Old order payment/incident ledgers must not be
    // recognized a second time from the converted order.
    if (convertedToPoint) {
      // Preserve an undated legacy deposit as a review exception; the point
      // cut remains the only sales/collection source for the converted order.
      recordUnconfirmedDeposit(order);
      continue;
    }
    if (!convertedToPoint) {
      let unreadable = false;
      const seenDeliveryIds = new Set<string>();
      for (const delivery of order.deliveries ?? []) {
        if (seenDeliveryIds.has(delivery.id)) continue; // retry of the same intent
        seenDeliveryIds.add(delivery.id);
        if (typeof delivery.deliveredAt !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(delivery.deliveredAt)) {
          unreadable = true;
          continue;
        }
        if (cdmxMonthKey(delivery.deliveredAt) !== monthKey) continue;
        for (const line of delivery.lines) {
          if (!Number.isInteger(line.quantity) || line.quantity <= 0) continue;
          const item = items.find((candidate) => stockDimensionKey(candidate.productId ?? "", candidate.variantId) === stockDimensionKey(line.productId, line.variantId));
          if (!item) {
            // The delivery declares pieces whose line left the order: the
            // evidence stays VISIBLE (review r2: never silently dropped).
            coverage.deliveredWithoutLine.push({ orderId: order.id, reference: orderReference(order), quantity: line.quantity });
            continue;
          }
          if (typeof item.unitPrice !== "number" || !Number.isFinite(item.unitPrice)) {
            unreadable = true;
            continue;
          }
          salesCents += orderAmountCents(item.unitPrice, line.quantity);
          details.sales.push({
            date: delivery.deliveredAt.slice(0, 10),
            kind: "sale",
            reference: orderReference(order),
            orderId: order.id,
            customerName: customerNameOf(order.customerId),
            concept: `Venta entregada · ${item.productName}`,
            productName: item.productName,
            amountCents: orderAmountCents(item.unitPrice, line.quantity),
            evidence: "verified",
          });
          if (typeof item.cost === "number" && Number.isFinite(item.cost)) {
            const costAmount = orderAmountCents(item.cost, line.quantity);
            costCents += costAmount;
            details.costs.push({
              date: delivery.deliveredAt.slice(0, 10),
              kind: "cost",
              reference: orderReference(order),
              orderId: order.id,
              customerName: customerNameOf(order.customerId),
              concept: `Costo de ${item.productName}`,
              productName: item.productName,
              amountCents: -costAmount,
              evidence: "verified",
            });
          } else {
            // #630: merchandise registered before the historical-cost policy may
            // never have had a capturable cost — its EXISTING catalog cost is
            // the transition base (PO, 30-nov). Post-policy pieces keep rule 4:
            // a missing cost stays a pending incidence, never catalog-substituted.
            const transitionCost = transitionCostBaseOf(inputs.products, inputs.adoptedCostBases, storeId, line.productId, line.variantId);
            if (transitionCost !== undefined) {
              const costAmount = orderAmountCents(transitionCost, line.quantity);
              costCents += costAmount;
              coverage.linesWithInheritedCost.push({
                orderId: order.id,
                reference: orderReference(order),
                productName: item.productName,
                quantity: line.quantity,
                unitCost: transitionCost,
                // #630 r2: the dimension the adopted base freezes (screen seals
                // it the first time the recognized line adopts).
                productId: line.productId,
                variantId: line.variantId,
              });
              details.costs.push({
                date: delivery.deliveredAt.slice(0, 10),
                kind: "cost",
                reference: orderReference(order),
                orderId: order.id,
                customerName: customerNameOf(order.customerId),
                concept: `Costo de ${item.productName} · base heredada de transición`,
                productName: item.productName,
                amountCents: -costAmount,
                evidence: "inherited",
              });
            } else {
              coverage.linesWithoutCost.push({ orderId: order.id, reference: orderReference(order), productName: item.productName, quantity: line.quantity });
            }
          }
        }
      }
      if (unreadable) {
        coverage.unreadableData.push({ orderId: order.id, reference: orderReference(order), reason: "monto o fecha no interpretable" });
      }

      // Legacy «Entregado» without delivery evidence: no verifiable date —
      // stays OUT of the sales and VISIBLE (never silently recognized).
      if ((order.deliveries ?? []).length === 0 && effectiveOrderStatus(order) === "delivered") {
        coverage.deliveredWithoutDate.push({ orderId: order.id, reference: orderReference(order) });
      }
    }

    // ── Cobros: su fecha real. Sin fecha = «Fecha por confirmar» (fuera del total).
    // Delivery evidence (valid dates only) classifies the origin of each in-month
    // payment: money before ANY delivery = anticipo; after a delivery in an
    // EARLIER month = pago de venta previa; after a same-month delivery =
    // liquidación. No evidence = origen pendiente de clasificar (never guessed).
    const deliveryDates = (order.deliveries ?? [])
      .filter((d) => typeof d.deliveredAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(d.deliveredAt))
      .map((d) => d.deliveredAt.slice(0, 10))
      .sort();
    for (const payment of paymentsByOrder[order.id] ?? []) {
      // #458 r3 (UX review): a dated ADJUSTMENT participates SIGNED in its
      // date month — the operadora's own corrective path discounts. Skipping
      // them left duplicated collections standing after a repair.
      if (payment.kind !== "payment" && payment.kind !== "adjustment") continue;
      if (payment.kind === "adjustment" && payment.date) {
        if (monthKeyOf({ year: Number(payment.date.slice(0, 4)), month: Number(payment.date.slice(5, 7)) }) === monthKey) {
          const amount = signedCents(payment.amount);
          collectionsCents += amount;
          // #631 r2: a dated adjustment belongs to the by-medium cotejo too —
          // otherwise the per-medium rows cannot explain the period's total.
          // An unknowable medium is reported apart, never guessed.
          if (payment.method === "transfer") transferCollectionsCents += amount;
          else if (payment.method === "cash") cashCollectionsCents += amount;
          else adjustmentsWithoutMediumCents += amount;
          details.collections.push({
            date: payment.date,
            kind: "collection",
            reference: orderReference(order),
            orderId: order.id,
            sourceId: payment.id,
            collectionMethod: payment.method,
            customerName: customerNameOf(order.customerId),
            concept: "Ajuste correctivo de cobros",
            amountCents: amount,
            evidence: "verified",
          });
          const adjBucket = groupTotals.get("sin_clasificar") ?? { totalCents: 0, count: 0 };
          adjBucket.totalCents += amount;
          adjBucket.count += 1;
          groupTotals.set("sin_clasificar", adjBucket);
        }
        continue;
      }
      if (!payment.date) {
        undatedCollectionsCents += signedCents(payment.amount);
        coverage.unconfirmedCollections.push({ orderId: order.id, reference: orderReference(order), paymentId: payment.id, amountCents: signedCents(payment.amount) });
        details.excludedCollections.push({ reference: orderReference(order), orderId: order.id, sourceId: payment.id, amountCents: signedCents(payment.amount), cause: "sin fecha verificable" });
        continue;
      }
      if (monthKeyOf({ year: Number(payment.date.slice(0, 4)), month: Number(payment.date.slice(5, 7)) }) === monthKey) {
        const amount = signedCents(payment.amount);
        collectionsCents += amount;
        if (payment.method === "transfer") transferCollectionsCents += amount;
        else if (payment.method === "cash") cashCollectionsCents += amount;
        let group: CollectionGroupKey;
        if (deliveryDates.length === 0) {
          group = "sin_clasificar";
        } else if (payment.date < deliveryDates[0]) {
          group = "anticipos_del_mes";
        } else if (deliveryDates.every((d) => cdmxMonthKey(d) < monthKey)) {
          group = "pagos_de_ventas_previas";
        } else {
          group = "liquidaciones_del_mes";
        }
        const bucket = groupTotals.get(group) ?? { totalCents: 0, count: 0 };
        bucket.totalCents += amount;
        bucket.count += 1;
        groupTotals.set(group, bucket);
        details.collections.push({
          date: payment.date,
          kind: "collection",
          reference: orderReference(order),
          orderId: order.id,
          sourceId: payment.id,
          collectionMethod: payment.method,
          customerName: customerNameOf(order.customerId),
          concept: COLLECTION_GROUP_LABELS[group],
          amountCents: amount,
          evidence: "verified",
        });
      }
    }

    // ── #456 r2: posventa CONFIRMADA ajusta el mes de su confirmación
    // (#203/#212): a refund reverses the sale AND the reversible cost (the
    // piece returns to the shelf); a charged replacement books its delta.
    // An agreed-but-unconfirmed refund stays OUT (compromised ≠ confirmed).
    for (const incident of order.incidents ?? []) {
      const confirmedAt = (incident.events ?? []).find((event) => event.kind === "confirmed")?.at;
      if (!confirmedAt || cdmxMonthKey(confirmedAt) !== monthKey) continue;
      const adjustment = incidentSaleAdjustmentCents(incident);
      if (!adjustment) continue;
      salesCents += adjustment;
      posventaAdjustmentCents += adjustment;
      details.sales.push({
        date: confirmedAt.slice(0, 10),
        kind: "sale",
        reference: orderReference(order),
        orderId: order.id,
        customerName: customerNameOf(order.customerId),
        concept: "Ajuste de posventa confirmado (devolución o reemplazo)",
        amountCents: adjustment,
        evidence: "verified",
      });
      // Reversible cost: the refunded piece's line, when its cost is KNOWN.
      if (adjustment < 0 && typeof incident.quantity === "number") {
        const item = items.find(
          (candidate) => stockDimensionKey(candidate.productId ?? "", candidate.variantId) === stockDimensionKey(incident.productId ?? "", incident.variantId)
        );
        if (item && typeof item.cost === "number" && Number.isFinite(item.cost)) {
          const costReversal = orderAmountCents(item.cost, incident.quantity);
          costCents -= costReversal;
          details.costs.push({
            date: confirmedAt.slice(0, 10),
            kind: "cost",
            reference: orderReference(order),
            orderId: order.id,
            concept: `Costo reversible de ${item.productName} (pieza devuelta)`,
            productName: item.productName,
            amountCents: costReversal,
            evidence: "verified",
          });
        }
      }
    }

    // #455 r4 (UX) + #458 r5: each EXECUTED refund nets "Dinero recibido" as
    // a signed outflow in the month the money actually LEFT — the EVENT's own
    // CDMX month, not the confirmation's (a devolución confirmed 28-nov and
    // handed back 3-dic belongs to December; November never sees it). The
    // confirm event's own figure lands in its confirmation month by
    // construction (money returned in the same act), and executions split
    // across months each land in theirs.
    for (const incident of order.incidents ?? []) {
      for (const execEvent of incident.events ?? []) {
        const cents = (execEvent.kind === "confirmed" || execEvent.kind === "refund_executed")
          && typeof execEvent.detail?.refundExecutedCents === "number"
          && Number.isSafeInteger(execEvent.detail.refundExecutedCents)
          ? execEvent.detail.refundExecutedCents
          : 0;
        if (cents <= 0) continue;
        if (cdmxMonthKey(execEvent.at) !== monthKey) continue;
        collectionsCents -= cents;
        const refundBucket = groupTotals.get("reembolsos_posventa") ?? { totalCents: 0, count: 0 };
        refundBucket.totalCents -= cents;
        refundBucket.count += 1;
        groupTotals.set("reembolsos_posventa", refundBucket);
        details.collections.push({
          date: cdmxDateOf(execEvent.at),
          kind: "collection",
          reference: orderReference(order),
          orderId: order.id,
          sourceId: execEvent.id,
          customerName: customerNameOf(order.customerId),
          concept: "Reembolso de posventa entregado",
          amountCents: -cents,
          evidence: "verified",
        });
      }
    }

    recordUnconfirmedDeposit(order);
  }

  // ── Gastos: UNA sola vez por su fecha (las asignaciones reparten, no suman).
  let expensesCents = 0;
  for (const expense of expenses) {
    if (expense.storeId !== storeId) continue;
    if (!isDateOnlyString(expense.date)) {
      coverage.unreadableExpenses.push({
        expenseId: typeof expense.id === "string" ? expense.id : "",
        reason: "fecha no interpretable",
      });
      continue;
    }
    if (monthKeyOf({ year: Number(expense.date.slice(0, 4)), month: Number(expense.date.slice(5, 7)) }) === monthKey) {
      const amount = orderAmountCents(expense.amount);
      expensesCents += amount;
      details.expenses.push({
        date: expense.date.slice(0, 10),
        kind: "expense",
        reference: `#${expense.id.slice(0, 6).toUpperCase()}`,
        concept: LOOSE_EXPENSE_CATEGORY_LABEL[expense.category] ?? "Gasto",
        amountCents: -amount,
        evidence: "verified",
      });
    }
  }

  // ── #524 Puntos de venta: la venta bruta entra al mes EFECTIVO del corte
  // (con su canal), la comisión es gasto operativo, la baja una pérdida
  // identificable, el costo de lo vendido entra UNA vez — y el cobro sólo
  // existe en su fecha real, por más que la venta quedara en otro mes.
  let pointSalesCents = 0;
  const pointNameOf = (pointId: string) => inputs.points?.find((p) => p.id === pointId)?.name;
  const METHOD_LABEL: Record<string, string> = { cash: "efectivo", transfer: "transferencia" };
  for (const op of inputs.pointOperations ?? []) {
    if (op.storeId !== storeId) continue;
    if (op.kind === "corte" && op.status !== "anulado" && op.effectiveDate && cdmxMonthKey(op.effectiveDate) === monthKey) {
      const pointName = pointNameOf(op.pointId) ?? "punto";
      const totals = op.totals;
      if (!totals) continue;
      salesCents += totals.grossSaleCents;
      pointSalesCents += totals.grossSaleCents;
      details.sales.push({
        date: op.effectiveDate,
        kind: "sale",
        reference: op.id,
        concept: `Punto · ${pointName}`,
        amountCents: totals.grossSaleCents,
        evidence: "verified",
      });
      if (typeof totals.soldCostCents === "number") {
        costCents += totals.soldCostCents;
        details.costs.push({
          date: op.effectiveDate,
          kind: "cost",
          reference: op.id,
          concept: `Costo de venta en punto · ${pointName}`,
          amountCents: -totals.soldCostCents,
          evidence: "verified",
        });
      } else {
        coverage.pointCortesWithoutCost.push({ corteId: op.id, pointName, pendingUnits: totals.pendingCostUnits });
      }
      expensesCents += totals.commissionCents;
      details.expenses.push({
        date: op.effectiveDate,
        kind: "expense",
        reference: op.id,
        concept: `Comisión de punto · ${pointName}`,
        amountCents: -totals.commissionCents,
        evidence: "verified",
      });
      if (typeof totals.writeOffCostCents === "number") {
        expensesCents += totals.writeOffCostCents;
        details.expenses.push({
          date: op.effectiveDate,
          kind: "expense",
          reference: op.id,
          concept: `Pérdida por bajas en punto · ${pointName}`,
          amountCents: -totals.writeOffCostCents,
          evidence: "verified",
        });
      } else if (totals.writeOffPendingUnits > 0) {
        coverage.pointCortesWithoutCost.push({ corteId: op.id, pointName, pendingUnits: totals.writeOffPendingUnits });
      }
    }
    if (op.kind === "cobro" && op.date && cdmxMonthKey(op.date) === monthKey && typeof op.amountCents === "number") {
      collectionsCents += op.amountCents;
      if (op.method === "transfer") transferCollectionsCents += op.amountCents;
      else if (op.method === "cash") cashCollectionsCents += op.amountCents;
      const bucket = groupTotals.get("cobros_de_puntos") ?? { totalCents: 0, count: 0 };
      bucket.totalCents += op.amountCents;
      bucket.count += 1;
      groupTotals.set("cobros_de_puntos", bucket);
      details.collections.push({
        date: op.date,
        kind: "collection",
        reference: `Cobro en ${pointNameOf(op.pointId) ?? "punto"} · ${op.date}`,
        sourceId: op.id,
        collectionMethod: op.method,
        concept: `${COLLECTION_GROUP_LABELS.cobros_de_puntos} · ${METHOD_LABEL[op.method ?? ""] ?? ""}`.trim(),
        amountCents: op.amountCents,
        evidence: "verified",
      });
    }
  }

  coverage.complete =
    coverage.deliveredWithoutDate.length === 0 &&
    coverage.linesWithoutCost.length === 0 &&
    coverage.unconfirmedCollections.length === 0 &&
    coverage.deliveredWithoutLine.length === 0 &&
    coverage.unreadableData.length === 0 &&
    coverage.unreadableExpenses.length === 0 &&
    coverage.pointCortesWithoutCost.length === 0;

  return {
    month,
    monthLabel: `${MONTH_NAMES[month.month - 1]} ${month.year}`,
    salesCents,
    posventaAdjustmentCents,
    costCents,
    grossMarginCents: salesCents - costCents,
    expensesCents,
    operatingResultCents: salesCents - costCents - expensesCents,
    collectionsCents,
    coverage,
    details,
    collectionGroups: [...groupTotals.entries()].map(([group, bucket]) => ({
      group,
      label: COLLECTION_GROUP_LABELS[group],
      totalCents: bucket.totalCents,
      count: bucket.count,
    })),
    costCoverage: { partialByMissingCost: coverage.linesWithoutCost.length > 0 || coverage.pointCortesWithoutCost.length > 0 },
    collectionsByMedium: { cashCents: cashCollectionsCents, transferCents: transferCollectionsCents, undatedCents: undatedCollectionsCents, adjustmentsCents: adjustmentsWithoutMediumCents },
    salesByChannel: [
      { channel: "pedidos", label: "Pedidos entregados", totalCents: salesCents - pointSalesCents },
      { channel: "puntos_fisicos", label: "Puntos de venta", totalCents: pointSalesCents },
    ],
  };
}

function isDateOnlyString(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function signedCents(pesos: number): number {
  // Adjustments carry NEGATIVE pesos; orderAmountCents rejects them. Exact
  // cents with the sign preserved — a −$15.00 adjustment is −1500 cents.
  if (!Number.isFinite(pesos)) throw new Error("Invalid order amount");
  return Math.round(pesos * 100);
}
