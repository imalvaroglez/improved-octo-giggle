// #631 — conciliación guiada de cobros por medio: lo REGISTRADO en Store OS
// frente al importe OBSERVADO por Fer (estado de cuenta / arqueo, agregado
// por medio). Contrato (PO):
// - Sin importar estados de cuenta ni capturar gastos personales uno a uno:
//   Fer confirma importes AGREGADOS por medio y, cuando aplica, marca cargos
//   de tarjeta compartida como personales y enlaza transferencias que
//   corresponden a repartos previos.
// - Una diferencia es una DIFERENCIA: queda pendiente con su importe y su
//   cobertura. NUNCA se clasifica automáticamente como efectivo (la
//   clasificación de noviembre fue una decisión explícita de un solo periodo)
//   y nunca crea ingresos/gastos ficticios.
// - Los cargos personales de la tarjeta quedan EXCLUIDOS de los gastos de
//   tienda anotados con motivo y responsable — sin ajuste manual en la
//   utilidad.
// - Las transferencias de reparto previo enlazan el reparto existente y
//   conservan fecha, importe y medio; no son gasto ni venta.
import type { ProfitDistributionDoc } from "./profitDistribution";

/** What the period's own evidence says, per medium (exact cents). */
export type RegisteredByMedium = {
  cashCents: number;
  transferCents: number;
  /** Cobros «Fecha por confirmar»: fuera del cotejo, visibles. */
  undatedCents: number;
  /** Dated corrective adjustments whose medium is unknowable — they explain
   * the gap between the per-medium rows and the period's total (signed). */
  adjustmentsCents?: number;
};

/** Fer's aggregated observation of the period, per medium. Absent = sin cotejar. */
export type ObservedByMedium = {
  cashCents?: number;
  transferCents?: number;
};

/** One personal charge on the SHARED card, marked out of the store's expenses. */
export type PersonalCardCharge = {
  id: string;
  date: string;
  amountCents: number;
  motive: string;
  confirmedBy: string;
  confirmedAt: string;
};

/** One transfer that corresponds to a PRIOR profit distribution. */
export type PriorDistributionTransfer = {
  id: string;
  date: string;
  amountCents: number;
  medium: "transfer";
  /** The distribution this transfer pays out, when identified. */
  distributionId?: string;
  note?: string;
  confirmedBy: string;
  confirmedAt: string;
};

export type ReconciliationInput = {
  registered: RegisteredByMedium;
  observed?: ObservedByMedium;
  personalCardCharges?: PersonalCardCharge[];
  priorDistributionTransfers?: PriorDistributionTransfer[];
  /** The store's authorized distributions, to resolve transfer links. */
  distributions?: ProfitDistributionDoc[];
};

export type MediumReconciliation = {
  medium: "cash" | "transfer";
  label: string;
  registeredCents: number;
  /** null = Fer todavía no coteja este medio. */
  observedCents: number | null;
  /** observed − registered; null while unconfirmed. */
  differenceCents: number | null;
  /** #631 r2: the part of this medium's difference ATTRIBUTED to resolved
   * prior-distribution transfers — money that reached the statement but is
   * not a collection of this period. */
  attributedCents: number;
  status: "sin_cotejar" | "cuadra" | "diferencia_pendiente";
};

export type CollectionsReconciliation = {
  media: MediumReconciliation[];
  registered: RegisteredByMedium;
  undatedCents: number;
  personalCardChargesCents: number;
  priorDistributionTransfers: PriorDistributionTransfer[];
  /** Transfers whose declared distribution could not be resolved. */
  unresolvedDistributionLinks: string[];
  /** Transfers whose linked distribution is over-attributed (the linked
   * transfers together exceed what that reparto authorized) — attributing
   * them would pay the same distribution twice. */
  overattributedDistributionLinks: string[];
  /** Periods of the distributions that absorbed attributed transfers. */
  attributedPeriods: string[];
  notes: string[];
};

const MEDIUM_LABELS: Record<"cash" | "transfer", string> = {
  cash: "Efectivo",
  transfer: "Transferencia",
};

/** Pure derivation — never writes, never invents a classification. */
export function reconcileCollections(input: ReconciliationInput): CollectionsReconciliation {
  const notes: string[] = [];

  const transfers = input.priorDistributionTransfers ?? [];
  // Link resolution runs ONLY when the caller provides the store's
  // distributions; without them a declared link stays informational (the UI
  // may not have loaded every historical period).
  const providedDistributions = input.distributions;
  const distributionsById = new Map((providedDistributions ?? []).map((distribution) => [distribution.id, distribution]));
  const unresolvedDistributionLinks = providedDistributions
    ? transfers
        .filter((transfer) => transfer.distributionId && !distributionsById.has(transfer.distributionId))
        .map((transfer) => transfer.id)
    : [];
  // #631 r2 (hallazgo de revisión): transfers linked to the SAME distribution
  // may not together exceed what that reparto authorized — attributing the
  // excess would pay the same distribution twice. An over-attributed link
  // attributes NOTHING for that distribution (exact or nothing).
  const sumsByDistribution = new Map<string, number>();
  for (const transfer of transfers) {
    if (!transfer.distributionId || !distributionsById.has(transfer.distributionId)) continue;
    sumsByDistribution.set(transfer.distributionId, (sumsByDistribution.get(transfer.distributionId) ?? 0) + transfer.amountCents);
  }
  const overattributedIds = new Set(
    [...sumsByDistribution.entries()]
      .filter(([id, sum]) => (distributionsById.get(id)?.authorizedAmountCents ?? 0) < sum)
      .map(([id]) => id)
  );
  const overattributedDistributionLinks = transfers
    .filter((transfer) => transfer.distributionId && overattributedIds.has(transfer.distributionId))
    .map((transfer) => transfer.id);
  const attributedTransfers = transfers.filter(
    (transfer) =>
      transfer.distributionId &&
      distributionsById.has(transfer.distributionId) &&
      !overattributedIds.has(transfer.distributionId)
  );
  const attributedCents = attributedTransfers.reduce((sum, transfer) => sum + transfer.amountCents, 0);
  const attributedPeriods = [...new Set(attributedTransfers.map((transfer) => distributionsById.get(transfer.distributionId!)!.period))];

  const media: MediumReconciliation[] = (["cash", "transfer"] as const).map((medium) => {
    const registeredCents = medium === "cash" ? input.registered.cashCents : input.registered.transferCents;
    const observed = medium === "cash" ? input.observed?.cashCents : input.observed?.transferCents;
    const observedCents = typeof observed === "number" && Number.isFinite(observed) ? Math.round(observed) : null;
    const differenceCents = observedCents === null ? null : observedCents - registeredCents;
    // Attribution only lives on the transfer medium (a reparto payout is a
    // transfer) and only covers a difference EXACTLY: partial attribution
    // keeps the remainder visible as pending.
    const mediumAttributed = medium === "transfer" ? attributedCents : 0;
    const coveredByAttribution =
      medium === "transfer" && differenceCents !== null && mediumAttributed > 0 && differenceCents === mediumAttributed;
    return {
      medium,
      label: MEDIUM_LABELS[medium],
      registeredCents,
      observedCents,
      differenceCents,
      attributedCents: mediumAttributed,
      status:
        observedCents === null
          ? "sin_cotejar"
          : differenceCents === 0 || coveredByAttribution
            ? "cuadra"
            : "diferencia_pendiente",
    };
  });

  if (media.some((row) => row.status === "diferencia_pendiente")) {
    notes.push("Hay diferencias pendientes entre lo observado y lo registrado. Confirmar la clasificación es una decisión del periodo: no se ajusta automáticamente.");
  }
  if (input.registered.undatedCents > 0) {
    notes.push("Los cobros «Fecha por confirmar» no entran al cotejo hasta registrar su fecha real.");
  }
  const adjustmentsCents = input.registered.adjustmentsCents ?? 0;
  if (adjustmentsCents !== 0) {
    notes.push(`Los ajustes correctivos sin medio (${signedMoneyText(adjustmentsCents)}) participan en el total registrado del periodo.`);
  }

  const personal = input.personalCardCharges ?? [];
  const personalCardChargesCents = personal.reduce((sum, charge) => sum + charge.amountCents, 0);
  if (personal.length > 0) {
    notes.push("Los cargos personales de la tarjeta quedan fuera de los gastos de tienda, con su motivo y responsable.");
  }

  if (transfers.length > 0) {
    notes.push("Las transferencias de repartos previos no son gasto ni venta del periodo.");
  }
  if (unresolvedDistributionLinks.length > 0) {
    notes.push("Una transferencia enlaza un reparto que ya no se encuentra: revisa el enlace.");
  }
  if (overattributedDistributionLinks.length > 0) {
    const periods = [...overattributedIds].map((id) => distributionsById.get(id)!.period).join(", ");
    notes.push(`Las transferencias enlazadas al reparto de ${periods} suman más que el reparto: revisa los enlaces para no pagar dos veces.`);
  }
  if (attributedCents > 0) {
    notes.push(`La diferencia de transferencia está atribuida a los repartos de ${attributedPeriods.join(", ")}: ese dinero no es cobro de este periodo.`);
  }

  return {
    media,
    registered: { ...input.registered, adjustmentsCents },
    undatedCents: input.registered.undatedCents,
    personalCardChargesCents,
    priorDistributionTransfers: transfers,
    unresolvedDistributionLinks,
    overattributedDistributionLinks,
    attributedPeriods,
    notes,
  };
}

/** Signed cents as a es-MX money text for notes (no import on formatMoney). */
function signedMoneyText(cents: number): string {
  const sign = cents < 0 ? "−$" : "$";
  return `${sign}${(Math.abs(cents) / 100).toLocaleString("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** #631: the persisted reconciliation of ONE store + period — Fer's observed
 * totals per medium and the annotations (personal card charges, prior
 * distribution transfers). Deterministic id `${storeId}__${period}`; the doc
 * is EDITABLE while the period lives (unlike closes) with revision-based
 * optimistic concurrency; actor and timestamp ride on every save. */
export type CloseReconciliationDoc = {
  id: string;
  storeId: string;
  period: string;
  /** Fer's observed statement totals for the period, exact cents. */
  observed?: ObservedByMedium;
  /** #632: the BUSINESS total of the shared card statement for the period —
   * the aggregate Fer confirms; the unclassified remainder stays visible. */
  cardStatement?: {
    sharedCents?: number;
    businessCents?: number;
    confirmedBy?: string;
    confirmedAt?: string;
    dueDate?: string;
    dueDateHistory?: Array<{
      event: "due_date_changed" | "due_date_removed";
      previousDueDate: string | null;
      nextDueDate: string | null;
      reason?: string;
      changedBy: string;
      changedAt: string;
    }>;
    confirmationRetirements?: Array<{
      event: "statement_confirmation_retired";
      previousSharedCents?: number;
      previousBusinessCents?: number;
      previousConfirmedBy?: string;
      previousConfirmedAt?: string;
      reason: string;
      retiredBy: string;
      retiredAt: string;
    }>;
  };
  personalCardCharges?: PersonalCardCharge[];
  priorDistributionTransfers?: PriorDistributionTransfer[];
  /** #631 r2: fingerprint of the collection SOURCES this verification
   * cotejó (see collectionsSourcesFingerprint). When the current sources
   * hash differently, the saved verification is STALE — it must be shown as
   * invalidated, never as «Guardada», and it blocks the close. A doc without
   * one (pre-fix saves) also reads as stale: fail closed. */
  sourceFingerprint?: string;
  /** #373 idiom: a save from a stale clone is rejected, never silently won. */
  revision: number;
  updatedBy: string;
  updatedAt: string;
};

export function closeReconciliationDocId(storeId: string, period: string): string {
  return `${storeId}__${period}`;
}
