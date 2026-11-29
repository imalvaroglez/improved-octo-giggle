// #599 — dialogs of a point of sale that live apart from the ficha's capture
// flows, so the shared screen only wires them: the point's SUGGESTED
// commission (prospective only) and the detail of a registered corte.
import { useEffect, useRef } from "react";
import { Button, Dialog, TextField } from "../../design-system";
import { commissionFromPercent } from "../../lib/pointCutCommission";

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
