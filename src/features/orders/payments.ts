// Order payments (#123): the money rules behind per-order payment records.
// Received = Σ payment records (plus the still-unmaterialized legacy deposit);
// balance = total − received. The read model recomputes from the records; the
// order DOCUMENT additionally carries `paymentsReceivedCents` (#168) — the same
// Σ maintained transactionally by registerOrderPaymentTx, not a second source
// of truth — so gates and the order card survive a fresh session with no
// records loaded. All numeric coercion flows through parseAmount and the
// exact-cents helpers; NaN never enters the state.
import type { Order, OrderPayment, OrderPaymentMethod } from "../../types";
import { parseAmount } from "../../lib/money";
import { todayIso } from "../../lib/dates";
import { docReceivedCents, incidentsRefundCommittedCents, incidentsSaleAdjustmentCents, orderAmountCents } from "../../lib/orderMoney";
export { docReceivedCents } from "../../lib/orderMoney";
import { creditFieldCents, effectiveOrderStatus, orderItems } from "../../lib/orders";

/** Deterministic id of the one-time materialization of the legacy `deposit`. */
export const INHERITED_DEPOSIT_PAYMENT_ID = "inherited_deposit";

export const PAYMENT_METHOD_LABELS: Record<OrderPaymentMethod, string> = {
  cash: "Efectivo",
  transfer: "Transferencia",
  unknown: "Desconocido",
};

/** Form input for a normal reception (positive amount, known method). */
export type PaymentFormInput = {
  kind: "payment";
  /** Stable per user intent — reused across retries (idempotency key). */
  id: string;
  method: "cash" | "transfer";
  /** YYYY-MM-DD; defaults to today (the real reception moment). */
  date?: string;
  /** Raw form text; coerced via parseAmount. */
  amountText: string;
  note?: string;
  /**
   * Legacy deposit materialization data (#123, PO decision 2026-11-03): the
   * operator supplies the date/method of the old anticipo (estimated when she
   * does not remember). Required with the first payment of an order that still
   * carries an unmaterialized deposit.
   */
  inherited?: { method: "cash" | "transfer"; date: string };
};

/** A correction that adds money keeps the historical unknown method. */
type PositiveAdjustmentFormInput = {
  kind: "adjustment";
  direction: "add";
  id: string;
  amountText: string;
  note: string;
};

/** A refund records the actual method and effective date as evidence. */
type RefundAdjustmentFormInput = {
  kind: "adjustment";
  direction: "subtract";
  id: string;
  amountText: string;
  note: string;
  method: "cash" | "transfer";
  date: string;
};

export type AdjustmentFormInput = PositiveAdjustmentFormInput | RefundAdjustmentFormInput;

export type PaymentRecordInput = PaymentFormInput | AdjustmentFormInput;

/** Exact cents for a signed decimal amount (orderAmountCents rejects negatives). */
export function signedAmountCents(amount: number): number {
  if (!Number.isFinite(amount)) throw new RangeError("Monto inválido");
  const sign = amount < 0 ? -1 : 1;
  const cents = orderAmountCents(Math.abs(amount));
  return cents === 0 ? 0 : sign * cents;
}

function finiteCents(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  try {
    return signedAmountCents(amount);
  } catch (error) {
    // #168 F5: a stored amount beyond safe cents precision is corrupt data —
    // excluded (contributes 0) with a warning instead of a RangeError that
    // would crash the render. Money never guesses, but it never explodes either.
    if (error instanceof RangeError) {
      console.warn("[payments] Monto de cobro fuera de precisión segura, excluido del acumulado:", amount);
      return 0;
    }
    throw error;
  }
}

function normalizeAmount(amountText: string): number {
  const amount = parseAmount(amountText);
  if (amount == null) throw new Error("Captura un monto válido.");
  // #219 (Cobros audit): money moves in whole centavos — a sub-cent figure
  // would silently round in the accumulator while the record keeps the
  // fraction (record ≠ Σ). Fail with a clear capture message instead.
  // Compare in PESOS after canonical rounding: an absolute epsilon on the
  // cents product drifts with magnitude and rejected VALID two-decimal
  // amounts ≥ $131,072.02 (review H1 — 0 false positives swept to $10M).
  if (Math.abs(amount - Math.round(amount * 100) / 100) > 1e-9) {
    throw new Error("Captura el monto en pesos con centavos (máximo dos decimales).");
  }
  return amount;
}

function normalizeDate(input: PaymentFormInput, now: string): string {
  const date = input.date?.trim();
  if (!date) return now.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("La fecha del cobro no es válida.");
  // #219 (Cobros audit): a reception is money ALREADY received — a future
  // date is an impossible capture (today's date is the exact boundary).
  if (date > now.slice(0, 10)) throw new Error("La fecha de recepción no puede ser futura.");
  return date;
}

/** Validate and build a payment record from the form. Throws (es-MX) on bad input. */
export function buildPaymentRecord(
  order: Pick<Order, "id" | "storeId">,
  input: PaymentFormInput,
  by: string,
  now = new Date().toISOString()
): OrderPayment {
  if (input.method !== "cash" && input.method !== "transfer") {
    throw new Error("Selecciona un método de cobro.");
  }
  const amount = normalizeAmount(input.amountText);
  if (amount <= 0) throw new Error("El monto del cobro debe ser mayor a cero.");
  const note = input.note?.trim();
  return {
    id: input.id,
    orderId: order.id,
    storeId: order.storeId,
    date: normalizeDate(input, now),
    method: input.method,
    kind: "payment",
    amount,
    ...(note ? { note } : {}),
    createdAt: now,
    createdBy: by,
  };
}

/** Validate and build a signed adjustment. The note is the evidence — required. */
export function buildAdjustmentRecord(
  order: Pick<Order, "id" | "storeId">,
  input: AdjustmentFormInput,
  by: string,
  now = new Date().toISOString()
): OrderPayment {
  if (/[+-]/.test(input.amountText)) throw new Error("Captura un monto positivo sin signo y elige la dirección.");
  const magnitude = normalizeAmount(input.amountText);
  if (magnitude <= 0) throw new Error("El monto del ajuste debe ser mayor que cero.");
  const amount = input.direction === "subtract" ? -magnitude : magnitude;
  const note = input.note.trim();
  if (!note) throw new Error("Escribe el motivo del ajuste.");
  let date = now.slice(0, 10);
  let method: OrderPaymentMethod = "unknown";
  if (input.direction === "subtract") {
    if (input.method !== "cash" && input.method !== "transfer") {
      throw new Error("Selecciona un método de devolución.");
    }
    date = normalizeAdjustmentDate(input.date, now);
    method = input.method;
  }
  return {
    id: input.id,
    orderId: order.id,
    storeId: order.storeId,
    date,
    method,
    kind: "adjustment",
    amount,
    note,
    createdAt: now,
    createdBy: by,
  };
}

function normalizeAdjustmentDate(dateText: string, now: string): string {
  const date = dateText.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error("Captura una fecha válida para la devolución.");
  }
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error("Captura una fecha válida para la devolución.");
  }
  if (date > todayIso(new Date(now))) {
    throw new Error("La fecha de devolución no puede ser futura.");
  }
  return date;
}

export function todayIsoMexicoCity(now = new Date()): string {
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const part = (type: "year" | "month" | "day") => date.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function isCalendarDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

export function isValidInheritedDepositDate(dateText: string, now = new Date()): boolean {
  const date = dateText.trim();
  return isCalendarDate(date) && date <= todayIsoMexicoCity(now);
}

/**
 * The legacy `deposit` accumulated before per-record payments existed. Its
 * date and method are supplied by the operator when the first payment
 * materializes it — estimated when she does not remember, never "unknown"
 * (PO decision 2026-11-03, overriding the original decision i on #123).
 * Null when there is nothing to register.
 */
export function inheritedDepositRecord(
  orderId: string,
  storeId: string,
  deposit: number,
  by: string,
  input: { method: "cash" | "transfer"; date: string },
  now = new Date().toISOString()
): OrderPayment | null {
  if (!Number.isFinite(deposit) || deposit <= 0) return null;
  if (input.method !== "cash" && input.method !== "transfer") {
    throw new Error("Selecciona el método del anticipo previo.");
  }
  if (!isValidInheritedDepositDate(input.date ?? "", new Date(now))) {
    if (isCalendarDate(input.date ?? "") && input.date > todayIsoMexicoCity(new Date(now))) {
      throw new Error("La fecha del anticipo no puede ser futura.");
    }
    throw new Error("Captura la fecha del anticipo previo (estímala si no la recuerdas).");
  }
  return {
    id: INHERITED_DEPOSIT_PAYMENT_ID,
    orderId,
    storeId,
    date: input.date,
    method: input.method,
    kind: "payment",
    amount: deposit,
    note: "Anticipo previo: fecha y método estimados por la operadora.",
    createdAt: now,
    createdBy: by,
  };
}

export function paymentOperationErrorMessage(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code ?? "") : "";
  const message = error instanceof Error ? error.message.trim() : "";
  if (/functions\/(internal|unavailable|deadline-exceeded|unknown|aborted)/i.test(code)
    || /\b(internal|unavailable|deadline-exceeded|unknown|aborted)\b/i.test(message)) {
    return "No pudimos confirmar el resultado. Revisa los cobros guardados antes de reintentar.";
  }
  if (/permission-denied|unauthenticated|unauthorized/i.test(code)) {
    return "No tienes permiso para completar esta operación.";
  }
  if (message && !/^(permission-denied|unauthenticated|internal|unknown|unavailable)(\b|\s*\[)/i.test(message)) return message;
  return "No se pudo completar la operación. Revisa los cobros guardados antes de reintentar.";
}

/** Σ signed cents over records; corrupt amounts contribute 0 (never NaN). */
export function paymentsCents(payments: OrderPayment[] | undefined | null): number {
  return (payments ?? []).reduce((sum, p) => sum + finiteCents(p.amount), 0);
}

/** The doc-money fields a successful payment registration writes (#168). */
export type OrderMoneyFields = { paymentsReceivedCents: number; inheritedDepositMaterialized?: true };

/**
 * Fold one registration's saved cents into the order's doc money. Used by the
 * Firestore transaction itself and mirrored into the in-memory order so the
 * card reflects an abono without waiting for the listener round-trip.
 * `materializesInherited` flips the marker exactly once (the pending deposit
 * joins the accumulator, so it must never be counted again on top of it).
 */
export function orderMoneyAfterPayments(
  order: Partial<Order> & Record<string, unknown>,
  savedCents: number,
  materializesInherited: boolean
): OrderMoneyFields {
  const acc = order.paymentsReceivedCents ?? 0;
  const total = acc + savedCents;
  if (!Number.isSafeInteger(acc) || !Number.isSafeInteger(savedCents) || !Number.isSafeInteger(total)) {
    throw new RangeError("El total de cobros excede la precisión admitida o contiene centavos inválidos.");
  }
  return {
    paymentsReceivedCents: total,
    ...(order.inheritedDepositMaterialized === true || materializesInherited
      ? { inheritedDepositMaterialized: true as const }
      : {}),
  };
}

/** Store isolation: a payment must match BOTH the order and the store. */
export function orderPaymentsFor(
  payments: OrderPayment[] | undefined | null,
  orderId: string,
  storeId: string
): OrderPayment[] {
  return (payments ?? []).filter((p) => p.orderId === orderId && p.storeId === storeId);
}

/**
 * #270 (PO 2026-11-09): the most a "Restar" adjustment may take — the
 * transactional accumulator itself, clamped at zero. The still-unmaterialized
 * inherited deposit is NOT subtractable here: it is not in the accumulator
 * yet (its repair path is the #218/#271 deposit flow, not a free adjustment).
 * The transaction re-validates against the fresh value; this is the UI's
 * fast, friendly bound.
 */
export function maxAdjustmentSubtractCents(order: Partial<Order> & Record<string, unknown>): number {
  const acc = order.paymentsReceivedCents;
  const accumulatorCeiling = typeof acc === "number" && Number.isFinite(acc) ? Math.max(0, acc) : 0;
  if (effectiveOrderStatus(order as Order) === "cancelled") {
    const refundCommitted = incidentsRefundCommittedCents((order as Order).incidents);
    const consumed = creditFieldCents(order, "creditConsumedCents");
    return Math.max(0, accumulatorCeiling - refundCommitted - consumed);
  }
  // #366 H4 (review): ONLY when this order sustains consumed credit does the
  // honest ceiling subtract the effective total (same invariant as the
  // transaction). Credit-free orders keep the #270/#288 ceiling unchanged.
  const consumed = creditFieldCents(order, "creditConsumedCents");
  if (consumed <= 0) return accumulatorCeiling;
  const received = docReceivedCents(order);
  const items = orderItems(order as Order).reduce((sum, item) => sum + orderAmountCents(item.unitPrice, item.quantity), 0);
  const effective = Math.max(0, items + incidentsSaleAdjustmentCents((order as Order).incidents));
  const refundCommitted = incidentsRefundCommittedCents((order as Order).incidents);
  const coverageCeiling = Math.max(0, received - effective - refundCommitted - consumed);
  return Math.min(accumulatorCeiling, coverageCeiling);
}

/** Merge loaded/saved records by id (replace, never duplicate). */
export function mergePayments(prev: OrderPayment[], incoming: OrderPayment[]): OrderPayment[] {
  const byId = new Map(prev.map((p) => [p.id, p]));
  for (const p of incoming) byId.set(p.id, p);
  return [...byId.values()];
}

export type PaymentSummary = {
  /** Order total in cents (Σ frozen line snapshots). */
  totalCents: number;
  /** Received = Σ records + the still-unmaterialized inherited deposit. */
  receivedCents: number;
  /** total − received − creditApplied, signed: negative means money in the
   * customer's favor. #189: saldo a favor applied from sister orders reduces
   * what she owes here (never counted as received money). #357: the favor side
   * nets exactly like the customer card and ticket (orderTotals().
   * availableCredit) — a surplus consumed by sister orders or committed to a
   * refund is no longer available, so Cobros never shows a stale "A favor". */
  balanceCents: number;
  /** #189: saldo a favor applied TO this order (destination accumulator). */
  creditAppliedCents: number;
  /** Deposit cents not yet materialized as a record (shown as unknown). */
  inheritedPendingCents: number;
  /** The order's records, chronological evidence (earliest first). */
  records: OrderPayment[];
};

/**
 * The single read model for the payments UI. Recomputed from the records every
 * time, so a total change recalculates the balance without touching a single
 * payment (decision iv) and refunds stay visible (decision iii).
 */
export function paymentSummary(
  order: Partial<Order> & Record<string, unknown>,
  payments: OrderPayment[]
): PaymentSummary {
  // #203: the EFFECTIVE total (historical + incident adjustments) — the same
  // figure every other read model shows, so Cobros and the card never
  // contradict each other (review #212 F3).
  const totalCents = Math.max(0, orderItems(order).reduce(
    (sum, item) => sum + orderAmountCents(item.unitPrice, item.quantity),
    0
  ) + incidentsSaleAdjustmentCents(order.incidents));
  const records = orderPaymentsFor(payments, String(order.id ?? ""), String(order.storeId ?? "")).sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  );
  const inheritedMaterialized = order.inheritedDepositMaterialized === true || records.some((p) => p.id === INHERITED_DEPOSIT_PAYMENT_ID);
  const deposit = typeof order.deposit === "number" && Number.isFinite(order.deposit) ? order.deposit : 0;
  const inheritedPendingCents = inheritedMaterialized ? 0 : orderAmountCents(Math.max(0, deposit));
  const receivedCents = typeof order.paymentsReceivedCents === "number" && Number.isFinite(order.paymentsReceivedCents)
    ? docReceivedCents(order)
    : paymentsCents(records) + inheritedPendingCents;
  const creditAppliedCents = typeof order.creditAppliedCents === "number" && Number.isSafeInteger(order.creditAppliedCents)
    ? Math.max(0, order.creditAppliedCents) : 0;
  // #357: split the signed balance into its two sides so the favor side nets
  // EXACTLY like orderTotals().availableCredit (customer card and ticket):
  // surplus of real received money over the effective total, minus what sister
  // orders consumed and refunds already committed. Applied credit is never
  // "received" money, so it cannot mint favor here — its overshoot belongs to
  // the sister order's ledger. The owed side keeps its old arithmetic.
  const owedCents = Math.max(0, totalCents - receivedCents - creditAppliedCents);
  const favorCents = Math.max(
    0,
    Math.max(0, receivedCents - totalCents)
      - creditFieldCents(order, "creditConsumedCents")
      - incidentsRefundCommittedCents(order.incidents)
  );
  return {
    totalCents,
    receivedCents,
    balanceCents: owedCents > 0 ? owedCents : favorCents > 0 ? -favorCents : 0,
    creditAppliedCents,
    inheritedPendingCents,
    records,
  };
}


/** Reconcile independent business and receipt revisions without undoing either. */
export function reconcileOrderPayments(current: Order, canonical: Order): Order {
  if (current.id !== canonical.id || current.storeId !== canonical.storeId) return current;
  const business = (canonical.revision ?? 0) > (current.revision ?? 0) ? canonical : current;
  const money = (canonical.paymentsRevision ?? 0) > (current.paymentsRevision ?? 0) ? canonical : current;
  if (business === current && money === current) return current;
  return {
    ...business,
    paymentsReceivedCents: money.paymentsReceivedCents,
    paymentsRevision: money.paymentsRevision,
    lastPaymentId: money.lastPaymentId,
    inheritedDepositMaterialized: money.inheritedDepositMaterialized,
    installmentsReservedAt: business.installmentsReservedAt ?? money.installmentsReservedAt,
  };
}
