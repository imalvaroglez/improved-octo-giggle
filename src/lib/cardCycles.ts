// #632 — obligaciones de la tarjeta compartida ("Plata") por ciclo NOMINAL
// y disponibilidad para reparto. Contrato:
// - La tarjeta es MIXTA: nunca atribuir todo el saldo a la tienda ni llamar
//   «personal" a la diferencia desconocida.
// - Compra inventariada ≠ gasto operativo: ambos son CARGOS de negocio del
//   ciclo de su fecha; el pago real de la tarjeta reduce deuda y caja, JAMÁS
//   la utilidad ni es un segundo gasto (el costo vive en el inventario).
// - Las fechas de corte nominales son ESTIMACIONES por mes calendario del
//   cargo; el estado de cuenta confirmado (importe de negocio agregado que
//   Fer coteja) prevalece sobre la estimación.
// - Con estado compartido $2,000 y negocio identificado $800, la diferencia
//   $1,200 queda SIN CLASIFICAR: no es deuda de la tienda ni gasto personal.
import type { Purchase, PurchasePaymentMethod } from "../types";

export type CardChargeInput = {
  date: string;
  cents: number;
  kind: "purchase" | "expense";
  paymentMethod?: PurchasePaymentMethod;
};

/** #632 r3 (dictamen M1): a purchase with MIXED-method tickets (#558) has no
 * purchase-level method — its card obligation is the sum of its
 * card-classified tickets. Same authoritative resolution as positionOfStore:
 * the per-ticket override map wins, then the ticket's own method, and the
 * purchase-level method only speaks when there are no tickets. Screens must
 * derive cycle charges THROUGH this helper so the obligation can never
 * silently drop a mixed purchase (which inflated the reparto suggestion). */
export function purchaseCardCharges(purchase: Purchase): CardChargeInput[] {
  if (purchase.tickets?.length) {
    const tickets = purchase.tickets.map((ticket) => ({
      ...ticket,
      paymentMethod: purchase.ticketPaymentMethods?.[ticket.id] ?? ticket.paymentMethod,
    }));
    // Match positionOfStore's historical fallback: purchase-level payment
    // method is authoritative only when no ticket has method evidence.
    if (!tickets.some((ticket) => ticket.paymentMethod !== undefined) && purchase.paymentMethod !== undefined) {
      return [{
        date: purchase.date,
        cents: Math.round(purchase.totalConfirmed * 100),
        kind: "purchase",
        paymentMethod: purchase.paymentMethod,
      }];
    }
    return tickets.map((ticket) => ({
      date: purchase.date,
      cents: Math.round(ticket.totalConfirmed * 100),
      kind: "purchase" as const,
      paymentMethod: ticket.paymentMethod,
    }));
  }
  return [{
    date: purchase.date,
    cents: Math.round(purchase.totalConfirmed * 100),
    kind: "purchase",
    paymentMethod: purchase.paymentMethod,
  }];
}

export type CardPaymentInput = {
  date: string;
  cents: number;
  cyclePeriod?: string;
  cycleEvidence?: string;
};

export type PersonalChargeInput = {
  date: string;
  cents: number;
};

/** Fer's confirmed BUSINESS total of the shared statement for one period. */
export type CardStatementConfirmation = {
  period: string;
  businessCents?: number;
  sharedCents?: number;
  dueDate?: string;
};

export type CardCycle = {
  /** Nominal cycle (YYYY-MM of the charges) — an estimation, clearly labeled. */
  period: string;
  /** Bank due date captured from the statement; null means unknown. */
  dueDate: string | null;
  /** Effective dates of real card payments applied to this cycle FIFO. */
  paymentDates: string[];
  /** Business charges of the cycle: inventory purchases + operating expenses. */
  businessChargedCents: number;
  purchasesCents: number;
  expensesCents: number;
  /** Personal charges marked with motive — OUT of the store's expenses. */
  personalCents: number;
  /** Real payments applied to this cycle (FIFO, oldest cycle first). */
  paymentsCents: number;
  /** max(businessCharged, confirmed statement business) − payments, clamped
   * at 0. The CONFIRMED business total governs the reserve (#632 r2): while
   * the missing tickets are identified the reserve keeps the confirmed
   * amount — identifying them later NEVER duplicates it (max, not sum). */
  pendingCents: number;
  /** Fer's confirmed statement business total, when present. */
  statementBusinessCents: number | null;
  /** Confirmed shared-card statement total, including unknown items. */
  sharedStatementCents: number | null;
  /** statement − businessCharged, SIGNED (#632 r2): the
   * UNCLASSIFIED remainder — never a debt, never personal. Positive =
   * confirmed business still missing its tickets; negative = registered
   * tickets EXCEED the confirmed statement (review). Explicitly personal
   * transactions are reconciled separately. Null while unconfirmed. */
  unclassifiedCents: number | null;
  /** Shared statement less identified business and explicitly personal items. */
  sharedUnclassifiedCents: number | null;
};

export type CardObligations = {
  cycles: CardCycle[];
  /** Σ pending across cycles — the obligation to cover before distributing. */
  pendingObligationCents: number;
  /** Σ unclassified remainders — visible, never attributed. */
  unclassifiedTotalCents: number | null;
  /** Σ unknown portions of shared statements — never attributed as debt. */
  sharedUnclassifiedTotalCents: number | null;
  notes: string[];
};

function periodOf(date: string): string {
  return date.slice(0, 7);
}

/** Pure derivation of nominal card cycles and the pending obligation. */
export function cardObligations(input: {
  charges: CardChargeInput[];
  cardPayments: CardPaymentInput[];
  personalCharges?: PersonalChargeInput[];
  statementConfirmations?: CardStatementConfirmation[];
}): CardObligations {
  const notes: string[] = [
    "Ciclos nominales por mes calendario del cargo: estimación. El estado de cuenta confirmado prevalece.",
  ];
  const byPeriod = new Map<string, { purchases: number; expenses: number; personal: number }>();
  const bump = (period: string, key: "purchases" | "expenses" | "personal", cents: number) => {
    const bucket = byPeriod.get(period) ?? { purchases: 0, expenses: 0, personal: 0 };
    bucket[key] += cents;
    byPeriod.set(period, bucket);
  };
  for (const charge of input.charges) {
    if (charge.paymentMethod !== "credit_card") continue;
    bump(periodOf(charge.date), charge.kind === "purchase" ? "purchases" : "expenses", charge.cents);
  }
  for (const personal of input.personalCharges ?? []) {
    bump(periodOf(personal.date), "personal", personal.cents);
  }

  const confirmations = new Map((input.statementConfirmations ?? []).map((confirmation) => [confirmation.period, confirmation]));
  // An aggregate confirmation may be the only evidence for a legacy cycle
  // (the contract explicitly avoids requiring retrospective ticket entry).
  // Ensure that cycle exists so its confirmed business amount is still
  // reserved even when no individual charges have been identified yet.
  for (const period of confirmations.keys()) {
    if (!byPeriod.has(period)) byPeriod.set(period, { purchases: 0, expenses: 0, personal: 0 });
  }

  // FIFO payments: the oldest cycle's debt is paid first (a December payment
  // covers October's charge before November's).
  const sortedPayments = input.cardPayments.filter((payment) => !payment.cyclePeriod).sort((a, b) => (a.date < b.date ? -1 : 1));
  const explicitPayments = new Map<string, typeof input.cardPayments>();
  for (const payment of input.cardPayments.filter((item) => item.cyclePeriod)) {
    const current = explicitPayments.get(payment.cyclePeriod!) ?? [];
    current.push(payment);
    explicitPayments.set(payment.cyclePeriod!, current);
  }
  let paymentIndex = 0;
  let paymentRemaining = sortedPayments[0]?.cents ?? 0;
  const cycles: CardCycle[] = [...byPeriod.entries()]
    .map(([period, bucket]) => ({ period, ...bucket }))
    .sort((a, b) => (a.period < b.period ? -1 : 1))
    .map((bucket) => {
      const businessCharged = bucket.purchases + bucket.expenses;
      const confirmation = confirmations.get(bucket.period);
      const statement = typeof confirmation?.businessCents === "number" ? confirmation.businessCents : null;
      const sharedStatement = typeof confirmation?.sharedCents === "number" ? confirmation.sharedCents : null;
      // #632 r2: the reserve covers the CONFIRMED business total when it is
      // higher; the identified tickets govern when it is lower.
      const obligationBase = statement !== null ? Math.max(businessCharged, statement) : businessCharged;
      let applied = 0;
      let need = obligationBase;
      const paymentDates: string[] = [];
      for (const payment of explicitPayments.get(bucket.period) ?? []) {
        if (need <= 0) break;
        const take = Math.min(need, payment.cents);
        applied += take;
        need -= take;
        if (take > 0 && !paymentDates.includes(payment.date)) paymentDates.push(payment.date);
      }
      while (need > 0 && paymentIndex < sortedPayments.length) {
        const take = Math.min(need, paymentRemaining);
        applied += take;
        if (take > 0 && !paymentDates.includes(sortedPayments[paymentIndex].date)) paymentDates.push(sortedPayments[paymentIndex].date);
        need -= take;
        paymentRemaining -= take;
        if (paymentRemaining === 0) {
          paymentIndex += 1;
          paymentRemaining = sortedPayments[paymentIndex]?.cents ?? 0;
        }
      }
      return {
        period: bucket.period,
        dueDate: confirmation?.dueDate ?? null,
        paymentDates,
        businessChargedCents: businessCharged,
        purchasesCents: bucket.purchases,
        expensesCents: bucket.expenses,
        personalCents: bucket.personal,
        paymentsCents: applied,
        pendingCents: Math.max(0, obligationBase - applied),
        statementBusinessCents: statement,
        sharedStatementCents: sharedStatement,
        unclassifiedCents: statement === null ? null : statement - businessCharged,
        sharedUnclassifiedCents: sharedStatement === null ? null : sharedStatement - Math.max(businessCharged, statement ?? 0) - bucket.personal,
      };
    })
    // #632 r2 (UX): the operator reads the RECENT cycles first — FIFO still
    // consumes payments oldest-first above; only the list order flips.
    .sort((a, b) => (a.period < b.period ? 1 : -1));

  const pendingObligationCents = cycles.reduce((sum, cycle) => sum + cycle.pendingCents, 0);
  const unclassifiedTotalCents = cycles.every((cycle) => cycle.unclassifiedCents === null)
    ? null
    : cycles.reduce((sum, cycle) => sum + (cycle.unclassifiedCents ?? 0), 0);
  if (unclassifiedTotalCents !== null && unclassifiedTotalCents > 0) {
    notes.push("Parte del importe de negocio confirmado aún no coincide con cargos registrados; se conserva la reserva y no se atribuye a gastos personales.");
  }
  if (unclassifiedTotalCents !== null && unclassifiedTotalCents < 0) {
    notes.push("Los cargos de negocio registrados superan el importe de negocio confirmado: revisa el periodo antes de reservar.");
  }
  const sharedUnclassifiedTotalCents = cycles.every((cycle) => cycle.sharedUnclassifiedCents === null)
    ? null
    : cycles.reduce((sum, cycle) => sum + (cycle.sharedUnclassifiedCents ?? 0), 0);
  if (sharedUnclassifiedTotalCents !== null && sharedUnclassifiedTotalCents !== 0) {
    notes.push("La parte del estado compartido sin clasificar no es deuda de la tienda ni gasto personal: queda visible para revisión.");
  }
  if (cycles.some((cycle) => cycle.statementBusinessCents !== null && cycle.statementBusinessCents > cycle.businessChargedCents + cycle.personalCents)) {
    notes.push("La reserva conserva el importe de negocio confirmado; identificar los tickets después no lo duplica.");
  }
  if (pendingObligationCents > 0) {
    notes.push("La prioridad del negocio es cubrir las obligaciones pendientes antes de autorizar un reparto.");
  }

  return { cycles, pendingObligationCents, unclassifiedTotalCents, sharedUnclassifiedTotalCents, notes };
}

/** #632: the distribution-availability view — confirmed cash vs obligations.
 * The split percentages/losses gates live in #459; this only makes the
 * RESTRICTION explicit: pending card obligation + funds already committed
 * reduce what may be authorized, never silently. */
export function distributionAvailability(input: {
  registeredCashCents: number;
  pendingCardObligationCents: number;
  pendingDistributionCents?: number;
}): {
  availableBeforeObligationsCents: number;
  suggestedMaxDistributionCents: number;
  restrictions: string[];
} {
  const restrictions: string[] = [];
  let suggested = input.registeredCashCents;
  if (input.pendingCardObligationCents > 0) {
    suggested -= input.pendingCardObligationCents;
    restrictions.push(`Obligación de tarjeta pendiente: se sugiere cubrirla antes de repartir.`);
  }
  if ((input.pendingDistributionCents ?? 0) > 0) {
    suggested -= input.pendingDistributionCents ?? 0;
    restrictions.push("Hay fondos ya comprometidos en repartos pendientes de pagar.");
  }
  return {
    availableBeforeObligationsCents: input.registeredCashCents,
    suggestedMaxDistributionCents: Math.max(0, suggested),
    restrictions,
  };
}
