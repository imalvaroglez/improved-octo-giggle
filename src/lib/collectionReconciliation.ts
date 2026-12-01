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
  status: "sin_cotejar" | "cuadra" | "diferencia_pendiente";
};

export type CollectionsReconciliation = {
  media: MediumReconciliation[];
  undatedCents: number;
  personalCardChargesCents: number;
  priorDistributionTransfers: PriorDistributionTransfer[];
  /** Transfers whose declared distribution could not be resolved. */
  unresolvedDistributionLinks: string[];
  notes: string[];
};

const MEDIUM_LABELS: Record<"cash" | "transfer", string> = {
  cash: "Efectivo",
  transfer: "Transferencia",
};

/** Pure derivation — never writes, never invents a classification. */
export function reconcileCollections(input: ReconciliationInput): CollectionsReconciliation {
  const notes: string[] = [];
  const media: MediumReconciliation[] = (["cash", "transfer"] as const).map((medium) => {
    const registeredCents = medium === "cash" ? input.registered.cashCents : input.registered.transferCents;
    const observed = medium === "cash" ? input.observed?.cashCents : input.observed?.transferCents;
    const observedCents = typeof observed === "number" && Number.isFinite(observed) ? Math.round(observed) : null;
    const differenceCents = observedCents === null ? null : observedCents - registeredCents;
    return {
      medium,
      label: MEDIUM_LABELS[medium],
      registeredCents,
      observedCents,
      differenceCents,
      status: observedCents === null ? "sin_cotejar" : differenceCents === 0 ? "cuadra" : "diferencia_pendiente",
    };
  });

  if (media.some((row) => row.status === "diferencia_pendiente")) {
    notes.push("Hay diferencias pendientes entre lo observado y lo registrado. Confirmar la clasificación es una decisión del periodo: no se ajusta automáticamente.");
  }
  if (input.registered.undatedCents > 0) {
    notes.push("Los cobros «Fecha por confirmar» no entran al cotejo hasta registrar su fecha real.");
  }

  const personal = input.personalCardCharges ?? [];
  const personalCardChargesCents = personal.reduce((sum, charge) => sum + charge.amountCents, 0);
  if (personal.length > 0) {
    notes.push("Los cargos personales de la tarjeta quedan fuera de los gastos de tienda, con su motivo y responsable.");
  }

  const transfers = input.priorDistributionTransfers ?? [];
  // Link resolution runs ONLY when the caller provides the store's
  // distributions; without them a declared link stays informational (the UI
  // may not have loaded every historical period).
  const providedDistributions = input.distributions;
  const unresolvedDistributionLinks = providedDistributions
    ? transfers
        .filter((transfer) => transfer.distributionId && !new Set(providedDistributions.map((distribution) => distribution.id)).has(transfer.distributionId))
        .map((transfer) => transfer.id)
    : [];
  if (transfers.length > 0) {
    notes.push("Las transferencias de repartos previos no son gasto ni venta del periodo.");
  }
  if (unresolvedDistributionLinks.length > 0) {
    notes.push("Una transferencia enlaza un reparto que ya no se encuentra: revisa el enlace.");
  }

  return {
    media,
    undatedCents: input.registered.undatedCents,
    personalCardChargesCents,
    priorDistributionTransfers: transfers,
    unresolvedDistributionLinks,
    notes,
  };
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
  cardStatement?: { businessCents: number };
  personalCardCharges?: PersonalCardCharge[];
  priorDistributionTransfers?: PriorDistributionTransfer[];
  /** #373 idiom: a save from a stale clone is rejected, never silently won. */
  revision: number;
  updatedBy: string;
  updatedAt: string;
};

export function closeReconciliationDocId(storeId: string, period: string): string {
  return `${storeId}__${period}`;
}
