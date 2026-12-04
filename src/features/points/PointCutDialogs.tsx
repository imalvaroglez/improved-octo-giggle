// #599 — dialogs of a point of sale that live apart from the ficha's capture
// flows, so the shared screen only wires them: the point's SUGGESTED
// commission (prospective only) and the detail of a registered corte.
import { useEffect, useRef } from "react";
import { Button, Dialog, Money, StatRow, TextField } from "../../design-system";
import { commissionFromPercent, commissionPercentText } from "../../lib/pointCutCommission";
import { corteDetail, type CorteLot } from "../../lib/pointCutHistory";
import { formatDate } from "../../lib/dates";
import { formatMoneyExact } from "../../lib/money";
import type { PointEntry, PointOperation } from "../../types";

/** Cents → pesos for the money formatters (exact cents kept). */
const pesos = (cents: number): number => Math.round(cents) / 100;
const pieces = (count: number) => `${count} ${count === 1 ? "pieza" : "piezas"}`;

/** «2 de la entrega del 12 nov 2026 · $300.00 por pieza» — the lot as saved. */
function lotLine(lot: CorteLot): string {
  const delivery = lot.entryDate ? `de la entrega del ${formatDate(lot.entryDate)}` : "de una entrega sin datos";
  const cost = lot.unitCostCents === undefined ? "Costo pendiente" : `${formatMoneyExact(pesos(lot.unitCostCents))} por pieza`;
  return `${lot.quantity} ${delivery} · ${cost}`;
}

const PENDING_COST = "Costo pendiente";

/**
 * Explain a registered corte with what the trusted callable saved: each
 * piece with its share of the gross, each lot (entry) it took pieces from
 * with its date and unit cost, the totals — gross, commission at the
 * corte's OWN historic rate, net, cost — and the payments collected. Nothing
 * is recomputed: a missing cost is named, never invented.
 */
export function PointCutDetailDialog({ corte, statusLabel, entryById, payments, undoMotive, storeName, productNameOf, onClose }: {
  /** The corte to explain; null keeps the dialog closed. */
  corte: PointOperation | null;
  statusLabel: string;
  entryById: ReadonlyMap<string, Pick<PointEntry, "productName" | "variantColor" | "entryDate" | "unitCostCents">>;
  payments: Array<{ id: string; date?: string; method?: "cash" | "transfer"; amountCents?: number }>;
  undoMotive?: string;
  storeName: string;
  productNameOf: (productId: string) => string | undefined;
  onClose: () => void;
}) {
  const detail = corte ? corteDetail(corte, entryById, productNameOf) : null;
  const totals = corte?.totals;

  return (
    <Dialog
      open={corte !== null}
      title="Detalle del corte"
      wide
      onClose={onClose}
      footer={<Button variant="ghost" onClick={onClose}>Cerrar</Button>}
    >
      {corte && detail && (
        <div className="space-y-3">
          <p>{formatDate(corte.effectiveDate ?? "")} · {statusLabel}</p>
          <p><span className="font-semibold">Observaciones:</span> {corte.observations?.trim() || "Sin observaciones."}</p>
          <ul className="space-y-2">
            {detail.sold.map((piece) => (
              <li key={piece.key} className="border-b border-rule pb-2">
                <p className="font-semibold text-ink">{piece.name}</p>
                <p>{pieces(piece.quantity)} × {formatMoneyExact(pesos(piece.unitPriceCents))} = {formatMoneyExact(pesos(piece.grossCents))}</p>
                {piece.lots.map((lot) => (
                  <p key={lot.entryId} className="text-xs">{lotLine(lot)}</p>
                ))}
              </li>
            ))}
            {detail.bajas.map((baja) => (
              <li key={baja.key} className="border-b border-rule pb-2">
                <p>Baja · {baja.name} · {pieces(baja.quantity)} · {baja.reason}</p>
                {baja.lots.map((lot) => (
                  <p key={lot.entryId} className="text-xs">{lotLine(lot)}</p>
                ))}
              </li>
            ))}
          </ul>
          {totals && (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <StatRow label="Venta bruta"><Money exact amount={pesos(totals.grossSaleCents)} /></StatRow>
              <StatRow label={`Comisión${corte.commissionRate === undefined ? "" : ` (${commissionPercentText(corte.commissionRate, corte.commissionRateDecimal)}%)`}`}>
                <Money exact amount={pesos(totals.commissionCents)} />
              </StatRow>
              <StatRow label={`Neto para ${storeName}`}><Money exact amount={pesos(totals.netCents)} /></StatRow>
              <StatRow label="Costo de mercancía vendida">
                {totals.soldCostCents === null ? PENDING_COST : <Money exact amount={pesos(totals.soldCostCents)} />}
              </StatRow>
              <StatRow label="Ganancia después de comisión">
                {totals.soldCostCents === null ? PENDING_COST : <Money exact amount={pesos(totals.netCents - totals.soldCostCents)} />}
              </StatRow>
              {detail.bajas.length > 0 && (
                <>
                  <StatRow label="Costo de las bajas">
                    {totals.writeOffCostCents === null ? PENDING_COST : <Money exact amount={pesos(totals.writeOffCostCents)} />}
                  </StatRow>
                  <StatRow label="Resultado después de bajas">
                    {totals.resultCents === null ? PENDING_COST : <Money exact amount={pesos(totals.resultCents)} />}
                  </StatRow>
                </>
              )}
            </div>
          )}
          <p className="font-semibold text-ink">Cobros registrados</p>
          {payments.length === 0 ? (
            <p>Sin cobros registrados.</p>
          ) : payments.map((payment) => (
            <p key={payment.id}>
              {formatDate(payment.date ?? "")} · {payment.method === "cash" ? "Efectivo" : "Transferencia"} ·{" "}
              {payment.amountCents === undefined ? "Importe no guardado" : formatMoneyExact(pesos(payment.amountCents))}
            </p>
          ))}
          {undoMotive && <p><span className="font-semibold">Motivo del cambio:</span> {undoMotive}</p>}
        </div>
      )}
    </Dialog>
  );
}

/**
 * Edit the point's suggested commission. The rule is visible BEFORE saving:
 * the suggestion applies to new cortes only — registered cortes keep the
 * rate they were registered with. Zero is a valid commission. Every
 * refusal — an unreadable percent, or the adapter rejecting the save — is
 * read INSIDE the dialog (floating toasts stay under the veil).
 */
export function PointCommissionDialog({ open, value, error, busy, unchanged, onChange, onSave, onClose }: {
  open: boolean;
  /** Percent text the operator is editing. */
  value: string;
  /** Why the last save was refused, when it was. */
  error: string | null;
  busy: boolean;
  /** The captured percent is the point's current suggestion: nothing to save. */
  unchanged: boolean;
  onChange: (value: string) => void;
  onSave: () => void;
  onClose: () => void;
}) {
  const fieldRef = useRef<HTMLInputElement>(null);
  // A refusal drops the focus when the saving button disables: send it back
  // to the percent, where the operator corrects it (same as «Editar punto»).
  useEffect(() => {
    if (error) fieldRef.current?.focus();
  }, [error]);
  const invalid = commissionFromPercent(value) === null;

  return (
    <Dialog
      open={open}
      title="Comisión del punto"
      onClose={() => { if (!busy) onClose(); }}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>Cancelar</Button>
          <Button disabled={busy || invalid || unchanged} onClick={onSave}>
            {busy ? "Guardando…" : "Guardar"}
          </Button>
        </>
      }
    >
      <TextField
        label="Comisión sugerida (%)"
        inputMode="decimal"
        inputRef={fieldRef}
        disabled={busy}
        aria-invalid={invalid || undefined}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {invalid && <p role="alert" className="text-sm text-danger">Escribe un porcentaje entre 0 y 100.</p>}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <p className="mt-2 text-sm">Se usa como sugerencia en los cortes nuevos. Los cortes ya registrados conservan su comisión.</p>
    </Dialog>
  );
}
