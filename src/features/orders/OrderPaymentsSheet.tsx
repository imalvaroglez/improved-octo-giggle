import { useEffect, useRef, useState } from "react";
import { useStore } from "../../app/StoreProvider";
import {
  Badge,
  Button,
  Money,
  SelectField,
  Sheet,
  StatRow,
  TextField,
  useToast,
} from "../../design-system";
import { todayIso } from "../../lib/dates";
import { isValidInheritedDepositDate, paymentOperationErrorMessage, todayIsoMexicoCity } from "./payments";
import { creditFieldCents, effectiveOrderStatus, orderReference } from "../../lib/orders";
import { uid } from "../../lib/ids";
import { formatMoneyExact, parseAmount, sanitizeMoneyInput } from "../../lib/money";
import { navigate } from "../../lib/router";
import { incidentsRefundCommittedCents, incidentsRefundExecutedCents } from "../../lib/orderMoney";
import type { Order, OrderPayment } from "../../types";
import { PAYMENT_METHOD_LABELS, maxAdjustmentSubtractCents, paymentSummary, paymentsCents, signedAmountCents } from "./payments";
import { PriorDebtsPanel } from "./PriorDebtsPanel";
import { INSTALLMENT_FREQUENCY_LABELS, installmentPlanView } from "./installments";

function paymentDateLabel(p: OrderPayment): string {
  if (!p.date) return "Fecha desconocida";
  return formatDateLabel(p.date);
}

// "T00:00:00" is load-bearing: a bare yyyy-mm-dd parses as UTC and shows the
// previous day in Mexico (UTC-6), same trap OrderCard documents.
function formatDateLabel(iso: string): string {
  const d = new Date(`${iso}T00:00:00`);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("es-MX");
}

const CUOTA_LABELS = { covered: "Cubierta", partial: "Parcial", pending: "Pendiente" } as const;

/**
 * Per-order payments (#123): chronological evidence + received/balance and a
 * minimal registration form. Records are immutable; corrections arrive as new
 * signed adjustments, so nothing here edits or deletes a payment.
 */
export function OrderPaymentsSheet({
  order,
  open,
  onClose,
  prefillAmountCents,
}: {
  order: Order;
  open: boolean;
  onClose: () => void;
  /** #279 r3 B1: the express "Cobrar" opens this sheet with the NET pending
   * amount ready — the operator confirms method and date and the receipt is
   * VALID payment evidence that feeds the caja. Never a silent deposit. */
  prefillAmountCents?: number | null;
}) {
  const { payments, loadOrderPayments, registerOrderPayment, materializeInheritedDeposit, draftOwnerId, state, authUser } = useStore();
  const toast = useToast();
  const [amountText, setAmountText] = useState("");
  useEffect(() => {
    if (open && prefillAmountCents != null && prefillAmountCents > 0) {
      setAmountText((prefillAmountCents / 100).toString());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, prefillAmountCents]);
  const [method, setMethod] = useState<"cash" | "transfer">("cash");
  const [date, setDate] = useState(todayIso());
  const [note, setNote] = useState("");
  // Legacy deposit materialization (#123, PO 2026-11-03): the first payment of
  // an order with a pending old anticipo must carry its date/method, estimated
  // by the operator when she does not remember — never left "desconocido".
  const [inheritedMethod, setInheritedMethod] = useState<"" | "cash" | "transfer">("");
  const [inheritedDate, setInheritedDate] = useState("");
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [adjustAmountText, setAdjustAmountText] = useState("");
  const [adjustDirection, setAdjustDirection] = useState<"subtract" | "add">("subtract");
  const [adjustNote, setAdjustNote] = useState("");
  const [adjustMethod, setAdjustMethod] = useState<"" | "cash" | "transfer">("");
  const [adjustDate, setAdjustDate] = useState(todayIso());
  // #474: money LEAVING needs an explicit, two-step confirmation — the first
  // tap only ARMS with the exact amount; any edit disarms. Mirrors the
  // card-overpay confirmation (#279 B2).
  const [adjustArmed, setAdjustArmed] = useState<number | null>(null);
  // #455 r5: dating the TOTAL anticipo captured at creation (no cobro will
  // ever ride it) is its own save.
  const [dating, setDating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState(0);
  // #369: a cancelled order admits NO new cobros (the money has no exit
  // path); the sheet stays as evidence, and signed adjustments remain the
  // record with which Fer documents anything handed back.
  const cancelled = effectiveOrderStatus(order) === "cancelled";
  // #524: a converted order's money lives at its point of sale — this sheet
  // is READ-ONLY evidence (the reviewer's forensic path: an editable sheet
  // here resurrected the order as collectible).
  const converted = !!order.convertedToPointId;
  // #474 (QA 18-nov): on a CANCELLED order the refund (negative adjustment) is
  // the OWNER's call alone — UI hides it for members; the transaction and the
  // rules re-validate for any other client.
  const storeDoc = state?.stores?.find((st) => st.id === order.storeId);
  const isOwnerOrAdmin = authUser?.role === "super_admin" || (storeDoc?.ownerUid != null && storeDoc.ownerUid === authUser?.uid);
  const view = useRef({ open, orderId: order.id, owner: draftOwnerId, generation: 0, mounted: true });
  if (view.current.open !== open || view.current.orderId !== order.id || view.current.owner !== draftOwnerId) {
    view.current = { ...view.current, open, orderId: order.id, owner: draftOwnerId, generation: view.current.generation + 1 };
  }
  useEffect(() => {
    view.current.mounted = true;
    return () => { view.current.mounted = false; view.current.generation += 1; };
  }, []);

  // One stable record id per user intent: a retry after an error reuses it, so
  // the same cobro can never be registered twice (idempotent registration).
  const intentIdRef = useRef<{ payment: string | null; adjust: string | null }>({
    payment: null,
    adjust: null,
  });

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setLoadFailed(false);
    loadOrderPayments(order.id).catch(() => {
      if (!active) return;
      setLoadFailed(true);
      toast.error("No se pudieron cargar los cobros.");
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, order.id, order.paymentsRevision, draftOwnerId, reload]);

  const summary = paymentSummary(order, payments);
  const owed = summary.balanceCents > 0;
  // #357: a fully-consumed surplus reads "Saldo $0.00", never "A favor $0.00".
  const favor = summary.balanceCents < 0;
  const refundRecordedCents = cancelled
    ? Math.max(0, -paymentsCents(summary.records.filter((payment) => payment.kind === "adjustment" && payment.amount < 0)))
    : 0;
  const totalReceivedCents = cancelled ? summary.receivedCents + refundRecordedCents : summary.receivedCents;
  const incidentRefundExecutedCents = cancelled ? incidentsRefundExecutedCents(order.incidents) : 0;
  const incidentRefundCommitted = cancelled ? incidentsRefundCommittedCents(order.incidents) : 0;
  const refundOwedCents = cancelled
    ? Math.max(0, summary.receivedCents - incidentRefundExecutedCents - creditFieldCents(order, "creditConsumedCents"))
    : 0;
  const totalRefundedCents = refundRecordedCents + incidentRefundExecutedCents;
  const refundBreakdownUnavailable = cancelled && (loading || loadFailed);
  const refundBreakdownPlaceholder = loadFailed ? "No disponible" : "Cargando…";
  // #165/#168: the expected calendar for plan orders. The calendar's money
  // comes from the order DOC (transactional accumulator) — by construction the
  // same Σ as the records listed below; the breakdown loads with this sheet.
  const plan = installmentPlanView(order);

  async function save(input: Parameters<typeof registerOrderPayment>[1], onDone: () => void) {
    const generation = view.current.generation;
    const active = () => view.current.mounted && view.current.open && view.current.generation === generation;
    setSaving(true);
    try {
      await registerOrderPayment(order, input);
      if (!active()) return;
      toast.success(input.kind === "adjustment" && input.direction === "subtract" ? "Devolución registrada" : "Cobro registrado");
      onDone();
    } catch (error) {
      if (!active()) return;
      toast.error(paymentOperationErrorMessage(error));
    } finally {
      if (view.current.mounted) setSaving(false);
    }
  }

  async function submitPayment() {
    if (summary.inheritedPendingCents > 0 && !inheritedMethod) {
      toast.error("Selecciona el método del anticipo previo.");
      return;
    }
    if (summary.inheritedPendingCents > 0 && !isValidInheritedDepositDate(inheritedDate)) {
      toast.error("Captura la fecha del anticipo previo (estímala si no la recuerdas).");
      return;
    }
    // #455 r4 (UX): the pending anticipo is ALREADY-received money that this
    // same write materializes. A collection bigger than what is actually
    // missing registers the same money twice and mints saldo a favor — the
    // dialog must close that case by itself, not guide into it.
    if (summary.inheritedPendingCents > 0) {
      const collectCents = Math.round((Number(sanitizeMoneyInput(amountText)) || 0) * 100);
      // summary.receivedCents ALREADY includes the pending anticipo when it
      // is unmaterialized (payments.ts) — subtracting it again would double-
      // count and let the very duplication this gate exists to stop.
      const stillOwedCents = Math.max(0, summary.totalCents - summary.receivedCents);
      if (collectCents > stillOwedCents) {
        toast.error(
          stillOwedCents === 0
            ? "El anticipo previo ya cubre el total: no hay nada nuevo que cobrar aquí. Su fecha y método quedan al registrar cualquier otro movimiento del pedido."
            : `El anticipo previo de ${formatMoneyExact(summary.inheritedPendingCents / 100)} ya está recibido y se registra junto con este cobro. Captura solo lo que falte: hasta ${formatMoneyExact(stillOwedCents / 100)}.`
        );
        return;
      }
    }
    const id = intentIdRef.current.payment ?? uid("pay");
    intentIdRef.current.payment = id;
    await save(
      {
        kind: "payment",
        id,
        method,
        date,
        amountText,
        note: note.trim() || undefined,
        ...(summary.inheritedPendingCents > 0
          ? { inherited: { method: inheritedMethod as "cash" | "transfer", date: inheritedDate } }
          : {}),
      },
      () => {
        setAmountText("");
        setNote("");
        intentIdRef.current.payment = null;
      }
    );
  }

  async function submitAdjustment() {
    // #270 (PO 2026-11-09): a "Restar" is capped at what THIS order received.
    // Fast, friendly rejection without losing the capture; the transaction
    // re-validates against the fresh accumulator (the authoritative guard).
    if (adjustDirection === "subtract") {
      const maxCents = maxAdjustmentSubtractCents(order);
      let cents: number | null = null;
      try {
        const amount = parseAmount(adjustAmountText);
        cents = amount == null ? null : signedAmountCents(amount);
      } catch {
        cents = null; // malformed or out-of-precision: the save path reports it
      }
      if (cents != null && cents > maxCents) {
        toast.error(cancelled && incidentRefundCommitted > 0
          ? `El importe supera lo disponible para devolver. Considerando los reembolsos ya comprometidos en incidencias, puedes restar hasta ${formatMoneyExact(maxCents / 100)}.`
          : `El ajuste excede lo recibido en este pedido. Puedes restar hasta ${formatMoneyExact(maxCents / 100)}.`);
        return;
      }
    }
    // #474: money LEAVING needs an explicit, two-step confirmation — the
    // first tap only ARMS with the exact amount (cap already cleared above);
    // any edit disarms, so an edited figure never confirms. Mirrors the
    // card-overpay confirmation (#279 B2).
    if (adjustDirection === "subtract") {
      const amount = parseAmount(adjustAmountText);
      const centsNow = amount == null ? null : Math.round(amount * 100);
      if (adjustArmed == null) {
        // #474 (QA menor): the first tap explains WHY it does not arm —
        // no silent dead button while the capture is incomplete.
        if (centsNow == null || centsNow <= 0) {
          toast.error("Escribe un monto válido para el ajuste.");
          return;
        }
        if (!adjustNote.trim()) {
          toast.error("Escribe el motivo del ajuste.");
          return;
        }
      if (adjustDirection === "subtract" && adjustMethod !== "cash" && adjustMethod !== "transfer") {
        toast.error("Selecciona el método de devolución.");
        return;
      }
      if (adjustDirection === "subtract" && !adjustDate) {
        toast.error("Captura la fecha de devolución.");
        return;
      }
        setAdjustArmed(centsNow);
        return; // armed only; nothing registered
      }
      if (adjustArmed !== centsNow) { setAdjustArmed(null); return; }
    }
    setAdjustArmed(null);
    const id = intentIdRef.current.adjust ?? uid("adj");
    intentIdRef.current.adjust = id;
    const adjustmentInput = adjustDirection === "subtract"
      ? { kind: "adjustment" as const, id, direction: "subtract" as const, amountText: adjustAmountText, note: adjustNote, method: adjustMethod as "cash" | "transfer", date: adjustDate }
      : { kind: "adjustment" as const, id, direction: "add" as const, amountText: adjustAmountText, note: adjustNote };
    await save(adjustmentInput, () => {
      setAdjustAmountText("");
      setAdjustDirection("subtract");
      setAdjustNote("");
      setAdjustMethod("");
      setAdjustDate(todayIso());
      setAdjustOpen(false);
      intentIdRef.current.adjust = null;
    });
  }

  return (
    <Sheet
      open={open}
      onClose={() => {
        // #474 (QA MAYOR): closing the sheet must also disarm a pending
        // confirmation — reopening can never inherit a one-tap money exit.
        setAdjustArmed(null);
        setAdjustOpen(false);
        onClose();
      }}
      title={`Cobros del pedido #${orderReference(order.id)}`}
    >
      <div className="space-y-4">
        <p className="text-sm text-on-surface-soft" data-order-context>
          Cliente: {order.customerName?.trim() || "Sin cliente"}
        </p>
        <div className={cancelled ? "grid grid-cols-2 gap-3 md:grid-cols-4" : "grid grid-cols-3 gap-3"}>
          <StatRow label="Total">
            <Money exact amount={summary.totalCents / 100} />
          </StatRow>
          <StatRow label={cancelled ? "Total recibido" : "Recibido"}>
            {refundBreakdownUnavailable ? refundBreakdownPlaceholder : <Money exact amount={totalReceivedCents / 100} />}
          </StatRow>
          {cancelled && (
            <StatRow label="Devuelto">
              {refundBreakdownUnavailable ? refundBreakdownPlaceholder : <Money exact amount={totalRefundedCents / 100} />}
            </StatRow>
          )}
          <StatRow
            label={cancelled ? "Por devolver" : favor ? "A favor" : "Saldo"}
            tone={cancelled ? refundOwedCents > 0 ? "danger" : "default" : owed ? "danger" : favor ? "success" : "default"}
          >
            <Money exact amount={cancelled ? refundOwedCents / 100 : Math.abs(summary.balanceCents) / 100} />
          </StatRow>
        </div>

        {/* #559: how much of this saldo is TODAY's order and how much comes
            from her previous ones — the cobro registered below still targets
            THIS order only, under the standing per-order contract. */}
        <PriorDebtsPanel
          storeId={order.storeId}
          customerId={order.customerId}
          currentOrderId={order.id}
          currentPendingCents={cancelled ? 0 : Math.max(0, summary.balanceCents)}
          currentCreditCents={cancelled ? 0 : Math.max(0, -summary.balanceCents)}
          expanded
          onVisitOrder={(orderId) => {
            onClose();
            navigate(`/pedidos/${orderId}`);
          }}
        />

        {!cancelled && summary.creditAppliedCents > 0 && (
          <div className="space-y-1 rounded-xl bg-surface p-3 ring-1 ring-edge">
            <p className="text-sm">
              Total del pedido: <Money exact amount={summary.totalCents / 100} />
              {" "}· Saldo a favor aplicado: <Money exact amount={summary.creditAppliedCents / 100} />
              {" "}· Pendiente por pagar: <Money exact amount={Math.max(0, summary.balanceCents) / 100} />
            </p>
            {(order.creditLedger ?? []).filter((entry) => entry.kind === "application").length > 0 && (
              <ul className="text-xs text-on-surface-soft space-y-0.5">
                {(order.creditLedger ?? []).filter((entry) => entry.kind === "application").map((entry) => (
                  <li key={entry.id}>
                    <Money exact amount={entry.amountCents / 100} /> del pedido{" "}
                    {orderReference(entry.fromOrderId)} · {new Date(entry.at).toLocaleDateString("es-MX")}
                  </li>
                ))}
              </ul>
            )}
            <p className="text-xs text-on-surface-soft">
              El saldo a favor sale de otro pedido de la clienta con dinero de más; no es un cobro nuevo.
            </p>
          </div>
        )}

        {summary.inheritedPendingCents > 0 && (
          <div className="space-y-2 rounded-xl bg-surface p-3 ring-1 ring-edge">
            <p className="text-xs text-on-surface-soft">
              Anticipo previo: <Money exact amount={summary.inheritedPendingCents / 100} /> recibido
              antes de llevar registro — ese dinero ya está en tus manos. {cancelled
                ? "Registra su fecha y método antes de devolverlo; si no los recuerdas, puedes estimarlos."
                : "Se registra (fecha y método, estímalos si no los recuerdas) junto con el primer cobro nuevo; el monto de abajo es SOLO lo que falte cobrar hoy, nunca el total del pedido."}
            </p>
            <div className="grid grid-cols-2 gap-3">
              <SelectField
                label="Método del anticipo"
                value={inheritedMethod}
                onChange={(m) => setInheritedMethod(m === "cash" || m === "transfer" ? m : "")}
                placeholder="Selecciona un método"
                options={[
                  { value: "cash", label: PAYMENT_METHOD_LABELS.cash },
                  { value: "transfer", label: PAYMENT_METHOD_LABELS.transfer },
                ]}
              />
              <TextField
                label="Fecha del anticipo"
                type="date"
                value={inheritedDate}
                max={todayIsoMexicoCity()}
                onChange={(e) => setInheritedDate(e.target.value)}
              />
            </div>
          </div>
        )}

        {plan && (
          <section className="space-y-2" aria-label="Calendario previsto">
            <div className="flex items-center justify-between gap-3">
              <h4 className="text-sm font-semibold text-on-surface">Calendario previsto</h4>
              <Badge tone={plan.coveredCount === plan.cuotas.length ? "success" : "neutral"}>
                {plan.coveredCount} de {plan.cuotas.length} cubiertas
              </Badge>
            </div>
            <p className="text-xs text-on-surface-soft">
              {INSTALLMENT_FREQUENCY_LABELS[plan.plan.frequency]} · última fecha {formatDateLabel(plan.lastDueDate)}
              {plan.lateCount > 0 && ` · ${plan.lateCount} ${plan.lateCount === 1 ? "cuota atrasada" : "cuotas atrasadas"} (informativo)`}
            </p>
            <ul className="divide-y divide-edge">
              {plan.cuotas.map((cuota) => (
                <li key={cuota.index} className="py-2 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm text-on-surface">
                      Cuota {cuota.index} · {formatDateLabel(cuota.dueDate)}
                    </p>
                    <p className="text-xs text-on-surface-soft">
                      Cubierto: <Money exact amount={cuota.coveredCents / 100} /> de{" "}
                      <Money exact amount={cuota.amountCents / 100} />
                    </p>
                  </div>
                  <div className="flex flex-col items-end gap-1 shrink-0">
                    <span className="serif-display tnum">
                      <Money exact amount={cuota.amountCents / 100} />
                    </span>
                    {cuota.late ? (
                      <Badge tone="warning">Atrasada</Badge>
                    ) : (
                      <Badge tone={cuota.status === "covered" ? "success" : cuota.status === "partial" ? "warning" : "neutral"}>
                        {CUOTA_LABELS[cuota.status]}
                      </Badge>
                    )}
                  </div>
                </li>
              ))}
            </ul>
            <p className="text-xs text-on-surface-soft">
              {plan.reserved
                ? "Piezas apartadas desde el primer abono confirmado."
                : "El pedido se aparta con el primer abono confirmado."}
              {plan.deliveryBlocked
                ? " La entrega se habilita al liquidar el total."
                : " Total liquidado: puedes confirmar la entrega manualmente."}
            </p>
          </section>
        )}

        {loading ? (
          <p role="status" className="text-sm text-on-surface-soft">Cargando cobros…</p>
        ) : loadFailed ? (
          <div className="space-y-2">
            <p role="alert" className="text-sm text-danger">No se pudo cargar el detalle. El total recibido y devuelto no está disponible; vuelve a cargar antes de registrar otra devolución.</p>
            <Button variant="secondary" onClick={() => setReload((value) => value + 1)}>Volver a cargar cobros</Button>
          </div>
        ) : summary.records.length > 0 ? (
          <ul className="divide-y divide-edge" aria-label="Cobros registrados">
            {summary.records.map((p) => (
              <li key={p.id} className="py-2 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm text-on-surface">
                    {paymentDateLabel(p)} · {PAYMENT_METHOD_LABELS[p.method] ?? p.method}
                    {p.kind === "adjustment" && (
                      <span className="ml-1 align-middle">
                        <Badge tone="warning">{p.amount < 0 ? "Devolución" : "Ajuste"}</Badge>
                      </span>
                    )}
                  </p>
                  {p.note && <p className="text-xs text-on-surface-soft">{p.note}</p>}
                </div>
                <span
                  className={`serif-display tnum shrink-0 ${
                    p.amount < 0 ? "text-danger" : "text-on-surface"
                  }`}
                >
                  <Money exact amount={p.amount} />
                </span>
              </li>
            ))}
          </ul>
        ) : (
          summary.inheritedPendingCents === 0 && (
            <p className="text-sm text-on-surface-soft">Sin cobros registrados.</p>
          )
        )}

        {order.depositCorrections?.length ? (
          <div className="space-y-1 rounded-xl bg-surface p-3 ring-1 ring-edge">
            <p className="text-xs font-semibold text-on-surface">Correcciones del anticipo</p>
            {order.depositCorrections.map((correction, index) => (
              <p key={`${correction.at}-${index}`} className="text-xs text-on-surface-soft">
                {formatMoneyExact(correction.from)} → {formatMoneyExact(correction.to)} — {correction.note} ·{" "}
                {formatDateLabel(correction.at.slice(0, 10))}
              </p>
            ))}
          </div>
        ) : null}

        {summary.inheritedPendingCents > 0
          && (summary.totalCents - summary.receivedCents <= 0 || cancelled) ? (
          <div className="space-y-2 border-t border-edge pt-4">
            {cancelled ? (
              <>
                <p className="text-sm text-on-surface">El pedido está cancelado. Registra arriba la fecha y el método del anticipo previo para habilitar su devolución.</p>
                <p className="text-xs text-on-surface-soft">Este paso documenta dinero ya recibido; no agrega otro cobro. Si no recuerdas esos datos, puedes estimarlos.</p>
              </>
            ) : (
              <>
                <p className="text-sm text-on-surface">
                  El anticipo previo ya cubre el total — no hay nada nuevo que cobrar en este pedido.
                </p>
                <p className="text-xs text-on-surface-soft">
                  Registra arriba su fecha y método para que el cierre mensual cuadre con tu caja;
                  estímalos si no los recuerdas. Duplicar el cobro crearía saldo a favor por error.
                </p>
              </>
            )}
            <Button
              variant="secondary"
              disabled={dating || !inheritedMethod || !isValidInheritedDepositDate(inheritedDate)}
              onClick={() => {
                if (!inheritedMethod || !isValidInheritedDepositDate(inheritedDate)) return;
                setDating(true);
                materializeInheritedDeposit(order, { method: inheritedMethod, date: inheritedDate })
                  .then(() => toast.success("Anticipo registrado."))
                  .catch((error: unknown) => {
                    toast.error(paymentOperationErrorMessage(error));
                  })
                  .finally(() => setDating(false));
              }}
            >
              {dating ? "Registrando…" : "Registrar fecha y método del anticipo"}
            </Button>
          </div>
        ) : (
        <div className="space-y-3 border-t border-edge pt-4">
          {converted ? (
            <div className="space-y-1">
              <p className="text-sm font-semibold text-on-surface">Mercancía en punto de venta: no se registran cobros aquí.</p>
              <p className="text-xs text-on-surface-soft">
                Este pedido surtió un punto de venta; su venta y su cobro se registran en el corte del punto.
                Los cobros ya registrados quedan como evidencia.
              </p>
            </div>
          ) : cancelled ? (
            <div className="space-y-1">
              <p className="text-sm font-semibold text-on-surface">Pedido cancelado: no se pueden registrar cobros.</p>
              <p className="text-xs text-on-surface-soft">
                Los cobros ya registrados quedan como evidencia. La devolución de dinero ya recibido la registra
                la dueña de la tienda con un ajuste firmado (con motivo).
              </p>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-3">
                <TextField
                  label="Monto"
                  inputMode="decimal"
                  placeholder="0.00"
                  value={amountText}
                  onChange={(e) => setAmountText(sanitizeMoneyInput(e.target.value))}
                />
                <SelectField
                  label="Método"
                  value={method}
                  onChange={(m) => setMethod(m)}
                  options={[
                    { value: "cash", label: PAYMENT_METHOD_LABELS.cash },
                    { value: "transfer", label: PAYMENT_METHOD_LABELS.transfer },
                  ]}
                />
              </div>
              <TextField
                label="Fecha de recepción"
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
              />
              <TextField
                label="Nota (opcional)"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="p. ej. abono en efectivo"
              />
              <Button full disabled={saving || loading || loadFailed} onClick={submitPayment}>
                Registrar cobro
              </Button>
            </>
          )}

          {!converted && (isOwnerOrAdmin || !cancelled) && (
          adjustOpen ? (
            <div className="space-y-3 rounded-xl bg-surface p-3 ring-1 ring-edge">
              <p className="text-xs text-on-surface-soft">
                Los ajustes no borran cobros: quedan como registros con signo y motivo.
              </p>
              {adjustDirection === "subtract" && (
                <p className="text-xs text-on-surface-soft">
                  Puedes restar hasta {formatMoneyExact(maxAdjustmentSubtractCents(order) / 100)} — {cancelled && incidentRefundCommitted > 0
                    ? "descontando los reembolsos ya comprometidos en incidencias."
                    : "lo cobrado en este pedido."}{" "}
                  {/* #288: with a pending legacy anticipo, Recibido shows accumulator +
                      anticipo while the cap counts only cobros — same screen, two
                      numbers. One line connects them instead of reading like a bug. */}
                  {summary.inheritedPendingCents > 0 && (
                    <>
                      El tope es menor que Recibido porque el anticipo previo de{" "}
                      {formatMoneyExact(summary.inheritedPendingCents / 100)} se cuenta al recibir,
                      no al restar; se materializa con el primer cobro.{" "}
                    </>
                  )}
                  Para devolver más, usa el botón «Incidencia» de este pedido
                  {summary.inheritedPendingCents > 0
                    ? // #288 UX mission: the motive is only demanded when the order has
                      // payment evidence — with a bare pending anticipo the edit is free,
                      // and the parenthetical must not over-promise.
                      `; y para corregir el anticipo, edítalo en el pedido${
                        summary.records.length > 0 || (order.paymentsReceivedCents ?? 0) > 0 ? " (te pedirá el motivo)" : ""
                      }.`
                    : "."}
                </p>
              )}
              <SelectField
                label="Dirección"
                value={adjustDirection}
                onChange={(d) => { setAdjustArmed(null); setAdjustDirection(d); }}
                options={[
                  { value: "subtract", label: "Restar (devolución)" },
                  { value: "add", label: "Sumar" },
                ]}
              />
              <TextField
                label="Monto del ajuste"
                inputMode="decimal"
                placeholder="150 para devolver"
                value={adjustAmountText}
                onChange={(e) => { setAdjustArmed(null); setAdjustAmountText(sanitizeMoneyInput(e.target.value.replace(/[+-]/g, ""))); }}
              />
              <TextField
                label="Motivo (obligatorio)"
                value={adjustNote}
                onChange={(e) => { setAdjustArmed(null); setAdjustNote(e.target.value); }}
                placeholder="p. ej. devolución en efectivo"
              />
              {adjustDirection === "subtract" && (
                <div className="grid grid-cols-2 gap-3">
                  <SelectField
                    label="Método de devolución"
                    value={adjustMethod}
                    onChange={(value) => { setAdjustArmed(null); setAdjustMethod(value); }}
                    options={[
                      { value: "", label: "Selecciona método" },
                      { value: "cash", label: PAYMENT_METHOD_LABELS.cash },
                      { value: "transfer", label: PAYMENT_METHOD_LABELS.transfer },
                    ]}
                  />
                  <TextField
                    label="Fecha de devolución"
                    type="date"
                    value={adjustDate}
                    onChange={(event) => { setAdjustArmed(null); setAdjustDate(event.target.value); }}
                  />
                </div>
              )}
              <div className="flex gap-2">
                <Button
                  variant="secondary"
                  full
                  disabled={saving}
                  onClick={() => {
                    // #474 (QA MAYOR): cancel disarms — reopening starts from
                    // "Guardar ajuste", never a one-tap confirmation.
                    setAdjustArmed(null);
                    setAdjustOpen(false);
                  }}
                >
                  Cancelar
                </Button>
                <Button
                  full
                  variant={adjustArmed != null ? "danger" : "primary"}
                  disabled={saving || loading || loadFailed}
                  onClick={submitAdjustment}
                >
                  {adjustArmed != null
                    ? `Confirmar devolución de ${formatMoneyExact(adjustArmed / 100)}`
                    : "Guardar ajuste"}
                </Button>
              </div>
            </div>
          ) : cancelled && summary.inheritedPendingCents > 0 ? (
            <p className="text-xs text-on-surface-soft">Registra primero la fecha y el método del anticipo previo para habilitar la devolución.</p>
          ) : (
            <Button variant="ghost" full disabled={saving || loading || loadFailed} onClick={() => {
              setAdjustMethod("");
              setAdjustDate(todayIso());
              setAdjustOpen(true);
            }}>
              Registrar ajuste o devolución
            </Button>
          ))}
        </div>
        )}
      </div>
    </Sheet>
  );
}
