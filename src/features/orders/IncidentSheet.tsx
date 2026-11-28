// #203 — the after-sales ficha: one incident per problem, linked to the
// order that sold the piece. Facts are registered as they happen (PO design:
// acciones directas, no cadena de estados obligatoria). Mobile-first, every
// action one tap away, errors explain themselves in Spanish.
import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../../app/StoreProvider";
import {
  Badge,
  Button,
  Card,
  CheckboxField,
  Dialog,
  Money,
  SearchSelect,
  SelectField,
  Sheet,
  TextField,
  useToast,
} from "../../design-system";
import { orderItems } from "../../lib/orders";
import { formatDate } from "../../lib/dates";
import { uid } from "../../lib/ids";
import { orderAmountCents } from "../../lib/orderMoney";
import { combinationSku, totalStock, variantHasSizes, variantSku, variantStock } from "../../lib/variants";
import { agreedSolutionStuckReason, incidentState, type IncidentPieceLocation } from "./incidents";
import { pendingRestitutionCents, reconcileIncidentMoney } from "./incidentMoney";
import type { IncidentResolutionKind, Order, OrderIncident, ProductVariant } from "../../types";

const PIECE_LABEL: Record<IncidentPieceLocation, string> = {
  with_customer: "Pieza con la clienta",
  quarantined: "En cuarentena (no vendible)",
  repaired_held: "Reparada — autoriza la venta para liberarla",
  back_in_stock: "De vuelta en inventario",
  written_off: "Dada de baja",
};

const RESOLUTION_LABEL: Record<IncidentResolutionKind, string> = {
  replacement_equivalent: "Reemplazo equivalente",
  replacement_with_difference: "Otra pieza con diferencia de precio",
  wait_restock: "Esperar reposición",
  refund: "Reembolso",
};

export function IncidentSheet({ order, open, onClose }: { order: Order; open: boolean; onClose: () => void }) {
  const { state, activeStore, openIncident } = useStore();
  const toast = useToast();
  const items = useMemo(() => orderItems(order), [order]);
  const [lineId, setLineId] = useState<string>("");
  const [quantityText, setQuantityText] = useState("1");
  const [reason, setReason] = useState("");
  const [opening, setOpening] = useState(false);
  const [agreeingId, setAgreeingId] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [closingId, setClosingId] = useState<string | null>(null);

  const incidents = order.incidents ?? [];
  const products = activeStore
    ? state.products.filter((product) => product.storeId === activeStore.id).sort((a, b) => a.name.localeCompare(b.name, "es-MX"))
    : [];

  // #380 QA r2: run() reports whether the action landed. A failed confirm must
  // NOT look like success — its outcome decides whether the attempt id (the
  // restitution self-heal key) stays alive for the retry.
  async function run(action: () => Promise<void>, success: string): Promise<boolean> {
    try {
      await action();
      toast.success(success);
      return true;
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "No se pudo registrar. Intenta de nuevo.");
      return false;
    }
  }

  async function submitOpen() {
    const item = items.find((candidate) => (candidate.lineId ?? "") === lineId) ?? items[0];
    if (!item) {
      toast.error("Elige la pieza con problema.");
      return;
    }
    const quantity = Math.round(Number(quantityText));
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > item.quantity) {
      toast.error(`La cantidad debe estar entre 1 y ${item.quantity}.`);
      return;
    }
    if (!reason.trim()) {
      toast.error("Escribe el motivo del problema.");
      return;
    }
    setOpening(true);
    await run(async () => {
      await openIncident(order, {
        id: uid("inc"),
        lineId: item.lineId,
        productId: item.productId,
        // #124/#203: the incident conserves the line's exact color.
        ...(item.variantId ? { variantId: item.variantId, variantColor: item.variantColor, variantSku: item.variantSku } : {}),
        // #461: …and its exact talla — the piece is color × talla.
        ...(item.variantSizeId
          ? { variantSizeId: item.variantSizeId, variantSize: item.variantSize, variantSizeSku: item.variantSizeSku }
          : {}),
        productName: item.productName,
        quantity,
        reason: reason.trim(),
        originalUnitPriceCents: orderAmountCents(item.unitPrice),
      });
      setLineId("");
      setQuantityText("1");
      setReason("");
    }, "Problema registrado.");
    setOpening(false);
  }

  return (
    <Sheet open={open} onClose={onClose} title="Incidencia del pedido">
      <div className="space-y-4">
        {incidents.length === 0 && (
          <p className="text-sm text-on-surface-soft">
            Registra el problema apenas lo reporte la clienta: pieza, cantidad y motivo. Después acuerdas la solución y,
            cuando ocurra, confirmas la recepción de la pieza dañada junto con la entrega.
          </p>
        )}

        {incidents.map((incident) => (
          <IncidentCard
            key={incident.id}
            order={order}
            incident={incident}
            products={products}
            agreeing={agreeingId === incident.id}
            confirming={confirmingId === incident.id}
            closing={closingId === incident.id}
            onAgreeing={setAgreeingId}
            onConfirming={setConfirmingId}
            onClosing={setClosingId}
            run={run}
          />
        ))}

        <Card className="space-y-3 p-3!">
          <h3 className="font-semibold text-ink">Registrar problema</h3>
          <SelectField
            label="Pieza"
            value={lineId || items[0]?.lineId || ""}
            onChange={setLineId}
            options={items.map((item) => ({
              value: item.lineId ?? "",
              // #461: two tallas of one color are two different pieces.
              label: `${item.quantity} × ${item.productName}${item.variantColor ? ` · ${item.variantColor}` : ""}${
                item.variantSize ? ` · ${item.variantSize}` : ""
              }`,
            }))}
          />
          <div className="grid grid-cols-2 gap-3">
            <TextField label="Cantidad" inputMode="numeric" value={quantityText} onChange={(event) => setQuantityText(event.target.value)} />
            <TextField label="Motivo" placeholder="p. ej. piedra fallada" value={reason} onChange={(event) => setReason(event.target.value)} />
          </div>
          <Button full disabled={opening} onClick={() => void submitOpen()}>
            {opening ? "Registrando…" : "Registrar problema"}
          </Button>
        </Card>
      </div>
    </Sheet>
  );
}

function IncidentCard({
  order,
  incident,
  products,
  agreeing,
  confirming,
  closing,
  onAgreeing,
  onConfirming,
  onClosing,
  run,
}: {
  order: Order;
  incident: OrderIncident;
  products: { id: string; name: string; sku?: string; quantityOnHand?: number; cost?: number; price?: number; prices?: Record<string, number>; variants?: ProductVariant[] }[];
  agreeing: boolean;
  confirming: boolean;
  closing: boolean;
  onAgreeing: (id: string | null) => void;
  onConfirming: (id: string | null) => void;
  onClosing: (id: string | null) => void;
  run: (action: () => Promise<void>, success: string) => Promise<boolean>;
}) {
  const { applyIncidentEvent } = useStore();
  // #380 (revisión r2, MAYOR): one STABLE event id per confirmation intent —
  // a retry after a failed post-commit restitution must hit the same id (the
  // self-heal key); a fresh confirmation after success gets a new one.
  const confirmEventIdRef = useRef<string | null>(null);
  const info = incidentState(incident);
  // #461 (review 23-nov): the agreed solution may have become impossible after
  // the fact — its color now sells by talla without one, or the talla/color
  // vanished. Say so and let Fer agree again; it is never confirmed as is.
  const stuckReason = info.resolution && !info.confirmed ? agreedSolutionStuckReason(incident, products) : null;
  const [reagree, setReagree] = useState(false);
  useEffect(() => {
    if (!stuckReason) setReagree(false);
  }, [stuckReason]);
  // #380 QA r2: a confirmed incident with credit that did NOT make it back to
  // the clienta's saldo a favor stays visible and retryable — the pending
  // figure is the SAME arithmetic the data layer uses to self-heal.
  const storedConfirmEvent = (incident.events ?? []).find((event) => event.kind === "confirmed");
  const pendingRestitution = info.confirmed && storedConfirmEvent
    ? pendingRestitutionCents(order, incident)
    : 0;
  // #212 F6: the settle button only exists while money is actually pending
  // (executing at confirm already settles it once).
  const owedCents = typeof incident.resolution?.refundOwedCents === "number"
    ? Math.max(0, incident.resolution.refundOwedCents)
    : incident.resolution?.kind === "refund"
      ? Math.max(0, incident.resolution.refundUnitPriceCents ?? 0) * Math.max(1, incident.quantity)
      : 0;
  const refundStillPending = (incident.resolution?.kind === "refund" || (incident.resolution?.destination === "refund_pending" && (incident.resolution.refundOwedCents ?? 0) > 0))
    && owedCents > info.refundExecutedCents;
  const compensationDone = (incident.events ?? []).some((saved) => saved.kind === "provider_compensation");
  const [kind, setKind] = useState<IncidentResolutionKind>("replacement_equivalent");
  // r3: the clienta's explicit choice for money in her favor — required before
  // agreeing (the transaction rejects a missing destination server-side too).
  const [destination, setDestination] = useState<"refund_pending" | "credit_accepted" | "">("");
  const [replacementQuery, setReplacementQuery] = useState("");
  const [replacementPick, setReplacementPick] = useState<{ id: string; name: string; sku?: string; priceCents: number; cost: number; variants?: ProductVariant[] } | null>(null);
  // #364: the exact color handed over — required when the replacement design
  // sells per color (its shelf moves; the transaction fails closed without it).
  const [replacementVariantId, setReplacementVariantId] = useState("");
  // #461: the exact talla handed over — required when the replacement's color
  // sells by size (its combination moves; the transaction fails closed without it).
  const [replacementSizeId, setReplacementSizeId] = useState("");
  const pickedVariant = replacementPick?.variants?.find((v) => v.id === replacementVariantId);
  const pickedSize = pickedVariant?.sizes?.find((s) => s.id === replacementSizeId);
  const replacementNeedsSize = !!pickedVariant && variantHasSizes(pickedVariant) && replacementSizeId === "";
  /** Same piece and color as the incident → its own talla is the natural
   * equivalent replacement. Proposed only while it still has pieces; always
   * reviewable before agreeing. */
  function proposeSize(variantId: string): string {
    if (replacementPick?.id !== incident.productId || variantId !== incident.variantId || !incident.variantSizeId) return "";
    const size = replacementPick?.variants?.find((v) => v.id === variantId)?.sizes?.find((s) => s.id === incident.variantSizeId);
    return size && (typeof size.quantityOnHand !== "number" || size.quantityOnHand > 0) ? size.id : "";
  }
  // #461 (UX misión, bloqueo): the exact combination to hand over is tracked
  // and EMPTY — say so HERE, not at the final confirm, and offer waiting for
  // restock as the one-tap alternative.
  const replacementOutOfStock = (() => {
    if (kind !== "replacement_equivalent" && kind !== "replacement_with_difference") return null;
    if (!replacementPick) return null;
    if (pickedSize) {
      return typeof pickedSize.quantityOnHand === "number" && pickedSize.quantityOnHand <= 0
        ? { what: `La talla ${pickedSize.size}`, adj: "agotada", talla: true } : null;
    }
    if (pickedVariant) {
      return !variantHasSizes(pickedVariant) && typeof pickedVariant.quantityOnHand === "number" && pickedVariant.quantityOnHand <= 0
        ? { what: `El color ${pickedVariant.color}`, adj: "agotado", talla: false } : null;
    }
    if (!replacementPick.variants) {
      const onHand = products.find((candidate) => candidate.id === replacementPick.id)?.quantityOnHand;
      return typeof onHand === "number" && onHand <= 0 ? { what: "Esta pieza", adj: "agotada", talla: false } : null;
    }
    return null;
  })();
  const [chargeDifference, setChargeDifference] = useState(true);
  const [waitUntil, setWaitUntil] = useState("");
  const [dialog, setDialog] = useState<"confirm" | "no_change" | "none">("none");
  // #560: the mandatory motive behind a «Sin cambio» close.
  const [noChangeReason, setNoChangeReason] = useState("");
  const [refundExecuted, setRefundExecuted] = useState(false);
  const [compensationText, setCompensationText] = useState("");

  // Money in the clienta's favor: a refund, or a cheaper replacement.
  // Money in her favor exists only when the CHEAPER difference is CHARGED
  // (an absorbed difference moves no money — no destination, r3 F2).
  const downgradeDifference = kind === "replacement_with_difference" && chargeDifference
    && !!replacementPick && replacementPick.priceCents < incident.originalUnitPriceCents;
  const needsDestination = kind === "refund" || downgradeDifference;
  // ESTIMATE only — the transaction recomputes the authoritative amounts
  // against the fresh document when agreeing.
  const estimate = needsDestination
    ? reconcileIncidentMoney(order, {
        ...incident,
        resolution: { kind },
        ...(replacementPick && kind === "replacement_with_difference"
          ? { replacement: { productId: replacementPick.id, productName: replacementPick.name, unitPriceCents: replacementPick.priceCents, unitCostCents: orderAmountCents(pickedSize?.cost ?? pickedVariant?.cost ?? replacementPick.cost), chargeDifference, ...(pickedVariant ? { variantId: pickedVariant.id, ...(pickedSize ? { variantSizeId: pickedSize.id } : {}) } : {}) } }
          : {}),
      })
    : null;

  async function agree() {
    onAgreeing(incident.id);
    // #212 F2: a replacement ALWAYS names the real piece leaving stock, with
    // its real stored cost — no invented figures, no stock-less defaults.
    // #364: a design sold per color names its COLOR too — the confirm
    // transaction moves that color's shelf and fails closed without it.
    // #461: a color that sells by size names its TALLA too.
    const replacement = kind === "replacement_equivalent" || kind === "replacement_with_difference"
      ? (replacementPick
        ? {
            productId: replacementPick.id,
            productName: replacementPick.name,
            unitPriceCents: replacementPick.priceCents,
            // #461: the cost of the exact combination handed over.
            unitCostCents: orderAmountCents(pickedSize?.cost ?? pickedVariant?.cost ?? replacementPick.cost),
            chargeDifference: kind === "replacement_with_difference" && chargeDifference,
            ...(pickedVariant
              ? { variantId: pickedVariant.id, variantColor: pickedVariant.color, variantSku: variantSku(replacementPick.sku, pickedVariant) }
              : {}),
            ...(pickedSize
              ? {
                  variantSizeId: pickedSize.id,
                  variantSize: pickedSize.size,
                  variantSizeSku: pickedSize.sku ?? combinationSku(replacementPick.sku, pickedVariant!, pickedSize),
                }
              : {}),
          }
        : undefined)
      : undefined;
    if ((kind === "replacement_equivalent" || kind === "replacement_with_difference")
      && (!replacement || replacementNeedsSize || (replacementPick?.variants?.length && !replacementVariantId))) {
      onAgreeing(null);
      return; // the button is disabled; this guards programmatic calls
    }
    const resolution = kind === "wait_restock"
      ? { kind, waitUntil: waitUntil || undefined }
      : kind === "refund"
        ? { kind, destination: destination as "refund_pending" | "credit_accepted" }
        : kind === "replacement_with_difference" && downgradeDifference
          ? { kind, destination: destination as "refund_pending" | "credit_accepted" }
          : { kind };
    await run(
      () => applyIncidentEvent(order, incident.id, { id: uid("iev"), kind: "resolution_agreed" }, { resolution, replacement }),
      "Resolución acordada."
    );
    onAgreeing(null);
  }

  async function confirm() {
    setDialog("none");
    onConfirming(incident.id);
    const detail: Record<string, string | number> | undefined =
      info.resolution?.kind === "refund" && refundExecuted
        ? { refundExecutedCents: owedCents }
        : undefined;
    confirmEventIdRef.current ??= uid("iev");
    const eventId = confirmEventIdRef.current;
    const landed = await run(
      () => applyIncidentEvent(order, incident.id, { id: eventId, kind: "confirmed", ...(detail ? { detail } : {}) }),
      "Recepción y entrega registradas."
    );
    // #380 QA r2: only SUCCESS closes the intent — after a failed post-commit
    // restitution the retry must replay the SAME event id (the self-heal key);
    // a fresh id would die on the transaction's duplicate guard.
    if (landed) confirmEventIdRef.current = null;
    onConfirming(null);
  }

  // #380 QA r2: a confirmed incident whose credit restitution did not land
  // keeps a VISIBLE, retryable pending notice — the failure is audible at the
  // confirmation point and the retry replays the stored confirm event (same
  // identity → the release callable completes or reports the shortfall again).
  async function retryRestitution(confirmEvent: { id: string; detail?: Record<string, string | number> }) {
    onConfirming(incident.id);
    await run(
      () => applyIncidentEvent(order, incident.id, { id: confirmEvent.id, kind: "confirmed", ...(confirmEvent.detail ? { detail: confirmEvent.detail } : {}) }),
      "Saldo a favor restituido."
    );
    onConfirming(null);
  }

  // #560: close the incident with NO change — the clienta backed out before
  // any fact. Evidence only (who/when/why); the agreed-but-unexecuted
  // resolution stops having effects and the line becomes editable again.
  // One STABLE event id per intent (the #380 confirm pattern): a retry after
  // a lost response replays the same id instead of dying on «ya está cerrada».
  const closeEventIdRef = useRef<string | null>(null);
  async function closeNoChange() {
    setDialog("none");
    onClosing(incident.id);
    closeEventIdRef.current ??= uid("iev");
    const landed = await run(
      () => applyIncidentEvent(order, incident.id, {
        id: closeEventIdRef.current!,
        kind: "closed_no_change",
        detail: { reason: noChangeReason.trim() },
      }),
      "Incidencia cerrada sin cambio."
    );
    if (landed) closeEventIdRef.current = null;
    onClosing(null);
  }

  async function later(kindLater: "repaired" | "provider_replacement" | "written_off" | "returned_to_sale" | "refund_executed" | "provider_compensation") {
    const detail: Record<string, string | number> | undefined =
      kindLater === "refund_executed"
        ? { refundExecutedCents: Math.max(0, owedCents - info.refundExecutedCents) }
        : kindLater === "provider_compensation" && compensationText.trim()
          ? { amountCents: orderAmountCents(Number(compensationText) || 0) }
          : undefined;
    await run(
      () => applyIncidentEvent(order, incident.id, { id: uid("iev"), kind: kindLater, ...(detail ? { detail } : {}) }),
      "Registrado."
    );
  }

  return (
    <Card className="space-y-3 p-3!">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold text-ink">
          {incident.quantity} × {incident.productName}
          {incident.variantColor ? ` · ${incident.variantColor}` : ""}
          {incident.variantSize ? ` · ${incident.variantSize}` : ""}
        </h3>
        <Badge tone={info.pieceLocation === "quarantined" ? "warning" : info.pieceLocation === "written_off" ? "neutral" : "info"}>
          {PIECE_LABEL[info.pieceLocation]}
        </Badge>
      </div>
      <p className="text-xs text-ink-soft">{incident.reason} · precio histórico <Money exact amount={incident.originalUnitPriceCents / 100} /></p>
      {info.resolution && (
        <p className="text-sm">
          {RESOLUTION_LABEL[info.resolution.kind]}
          {(info.resolution.kind === "replacement_with_difference" || info.resolution.kind === "replacement_equivalent") && incident.replacement && (
            <>: {incident.replacement.productName}
              {([incident.replacement.variantColor, incident.replacement.variantSize].filter(Boolean) as string[]).length > 0
                ? ` (${[incident.replacement.variantColor, incident.replacement.variantSize].filter(Boolean).join(" · ")})`
                : ""} (<Money exact amount={incident.replacement.unitPriceCents / 100} />
            {info.resolution.kind === "replacement_with_difference"
              ? incident.replacement.chargeDifference ? " · diferencia por cobrar" : " · diferencia absorbida"
              : ""})</>
          )}
          {info.resolution.waitUntil && <> · acordado para {info.resolution.waitUntil}</>}
        </p>
      )}

      {stuckReason && !reagree && (
        <div className="space-y-2 rounded-xl bg-danger/5 p-3 ring-1 ring-danger/20">
          <p className="text-sm" role="alert">
            {stuckReason}. No se puede confirmar esta solución tal como quedó acordada.
          </p>
          <Button size="sm" variant="secondary" onClick={() => setReagree(true)}>
            Volver a acordar la solución
          </Button>
        </div>
      )}
      {(!info.resolution || reagree) && !info.closedNoChange && (
        <div className="space-y-3 border-t border-edge pt-3">
          <SelectField
            label="Solución acordada con la clienta"
            value={kind}
            onChange={(next) => setKind(next as IncidentResolutionKind)}
            options={(Object.keys(RESOLUTION_LABEL) as IncidentResolutionKind[]).map((value) => ({ value, label: RESOLUTION_LABEL[value] }))}
          />
          {(kind === "replacement_equivalent" || kind === "replacement_with_difference") && (
            <div className="space-y-2">
              <SearchSelect
                label="Pieza alternativa"
                value={replacementQuery}
                onChange={(value) => { setReplacementQuery(value); setReplacementPick(null); setReplacementVariantId(""); setReplacementSizeId(""); }}
                onSelect={(option) => {
                  const product = products.find((candidate) => candidate.id === option.value);
                  setReplacementQuery(option.label);
                  setReplacementPick({
                    id: option.value,
                    name: option.label,
                    sku: product?.sku,
                    // #461 (UX misión): replacing the SAME piece proposes the
                    // price the clienta paid (an equivalent swaps no money), not
                    // the cheapest tier. Any other piece keeps today's
                    // suggestion; both stay editable.
                    priceCents: product?.id === incident.productId
                      ? incident.originalUnitPriceCents
                      : orderAmountCents(product?.price ?? Math.min(...Object.values(product?.prices ?? { base: 0 }).map(Number).filter((value) => Number.isFinite(value) && value >= 0))),
                    cost: product?.cost ?? 0,
                    variants: product?.variants,
                  });
                  setReplacementVariantId("");
                  setReplacementSizeId("");
                }}
                options={products.map((product) => ({
                  value: product.id,
                  label: product.name,
                  // #364: honest existence — the colors' aggregate for designs
                  // sold per color (the design-level field is dead there).
                  detail: (() => {
                    const total = totalStock(product);
                    if (total == null) return "Existencia: sin rastreo";
                    return product.variants?.length
                      ? `Existencia: ${total} en ${product.variants.length} ${product.variants.length === 1 ? "color" : "colores"}`
                      : `Existencia: ${total}`;
                  })(),
                  keywords: product.sku,
                }))}
                placeholder="Buscar por nombre o clave…"
              />
              {replacementPick?.variants?.length ? (
                <div className="space-y-1">
                  <SelectField
                    label="Color del reemplazo"
                    value={replacementVariantId}
                    onChange={(value) => { setReplacementVariantId(value); setReplacementSizeId(proposeSize(value)); }}
                    options={[
                      { value: "", label: "Elige el color…" },
                      ...replacementPick.variants.map((v) => {
                        // #461: a color that sells by size shows its combinations' sum.
                        const stock = variantHasSizes(v) ? variantStock(v) : v.quantityOnHand;
                        return {
                          value: v.id,
                          label: typeof stock === "number"
                            ? `${v.color} — ${stock <= 0 ? "agotado" : stock === 1 ? "queda 1" : `quedan ${stock}`}`
                            : `${v.color} — sin rastreo`,
                        };
                      }),
                    ]}
                  />
                  {pickedVariant && variantHasSizes(pickedVariant) && (
                    <SelectField
                      label="Talla del reemplazo"
                      aria-required="true"
                      value={replacementSizeId}
                      onChange={setReplacementSizeId}
                      hint={pickedSize?.sku ? `Clave: ${pickedSize.sku}.` : undefined}
                      options={[
                        { value: "", label: "Elige la talla…" },
                        ...pickedVariant.sizes!.map((size) => ({
                          value: size.id,
                          label: `${size.size} (${
                            typeof size.quantityOnHand !== "number"
                              ? "sin rastreo"
                              : size.quantityOnHand <= 0
                                ? "agotada"
                                : size.quantityOnHand === 1
                                  ? "queda 1"
                                  : `quedan ${size.quantityOnHand}`
                          })`,
                        })),
                      ]}
                    />
                  )}
                  <p className="text-xs text-on-surface-soft">Elige el color que entregas: sale del estante de ese color.</p>
                </div>
              ) : null}
              {kind === "replacement_with_difference" && (
                <>
                  <p className="text-xs text-on-surface-soft">El precio de la alternativa se captura al confirmar la diferencia con la clienta.</p>
                  <CheckboxField
                    label="Cobrar la diferencia a la clienta"
                    caption="Si la absorbes como atención comercial, la venta no cambia."
                    checked={chargeDifference}
                    onChange={setChargeDifference}
                  />
                </>
              )}
              {kind === "replacement_equivalent" && (
                <p className="text-xs text-on-surface-soft">Un reemplazo equivalente no cambia el dinero de la venta.</p>
              )}
              {replacementOutOfStock && (
                <div role="alert" className="space-y-2 rounded-xl bg-warning/5 p-3 ring-1 ring-warning/30">
                  <p className="text-sm">
                    {replacementOutOfStock.what} está {replacementOutOfStock.adj}: no hay piezas que entregar.
                  </p>
                  <Button size="sm" variant="secondary" onClick={() => { setKind("wait_restock"); setWaitUntil(""); }}>
                    {replacementOutOfStock.talla ? "Esperar reposición por la talla agotada" : "Esperar reposición"}
                  </Button>
                </div>
              )}
            </div>
          )}
          {kind === "wait_restock" && (
            <TextField label="Fecha acordada" type="date" value={waitUntil} onChange={(event) => setWaitUntil(event.target.value)} />
          )}
          {kind === "refund" && (
            <p className="text-sm text-on-surface-soft">
              Se devuelve <Money exact amount={(incident.originalUnitPriceCents * Math.max(1, incident.quantity)) / 100} /> a su precio
              histórico. La cantidad a devolver se concilia con lo que realmente pagó; queda pendiente (no se usa como saldo a favor) hasta que devuelvas el dinero.
            </p>
          )}
          {needsDestination && estimate && (
            <div className="space-y-2 rounded-xl bg-surface p-3 ring-1 ring-edge">
              <p className="text-sm">
                {estimate.saleAdjustmentCents < 0 && kind === "refund"
                  ? <>Venta ajustada −<Money exact amount={-estimate.saleAdjustmentCents / 100} /></>
                  : <>Diferencia a favor de la clienta <Money exact amount={estimate.reconciledCents / 100} /></>}
                {" "}· se le deben <strong><Money exact amount={estimate.reconciledCents / 100} /></strong>
                {estimate.restitutionCents > 0 && <> (de los cuales <Money exact amount={estimate.restitutionCents / 100} /> vuelven como crédito de su otro pedido)</>}
              </p>
              <p className="text-xs text-on-surface-soft">Elige con la clienta el destino (monto definitivo al guardar):</p>
              <div className="grid grid-cols-1 gap-2">
                <Button
                  variant={destination === "refund_pending" ? "primary" : "secondary"}
                  onClick={() => setDestination("refund_pending")}
                >
                  Reembolso pendiente ({estimate.refundOwedCents("refund_pending") > 0 ? <Money exact amount={estimate.refundOwedCents("refund_pending") / 100} /> : "sin efectivo"})
                </Button>
                <Button
                  variant={destination === "credit_accepted" ? "primary" : "secondary"}
                  onClick={() => setDestination("credit_accepted")}
                >
                  Crédito para sus pedidos (aceptado por la clienta)
                </Button>
              </div>
            </div>
          )}
          <Button
            full
            disabled={agreeing
              || ((kind === "replacement_equivalent" || kind === "replacement_with_difference")
                && (!replacementPick || (!!replacementPick.variants?.length && replacementVariantId === "") || replacementNeedsSize || !!replacementOutOfStock))
              || (needsDestination && destination === "")}
            onClick={() => void agree()}
          >
            {agreeing ? "Guardando…" : "Acordar resolución"}
          </Button>
          {(kind === "replacement_equivalent" || kind === "replacement_with_difference") && !replacementPick && (
            <p className="text-xs text-on-surface-soft">Elige la pieza que entregas (y su color, si se vende por color): sale de tu inventario con su costo real.</p>
          )}
        </div>
      )}

      {info.resolution && !info.confirmed && !stuckReason && !info.closedNoChange && (
        <div className="space-y-2 border-t border-edge pt-3">
          <Button full variant="secondary" disabled={confirming} onClick={() => setDialog("confirm")}>
            Confirmar recepción de la pieza + entrega
          </Button>
          <p className="text-xs text-on-surface-soft">
            Se registra junto: la pieza dañada entra en cuarentena (no vendible) y la solución sale de inventario con su costo real.
          </p>
        </div>
      )}

      {info.confirmed && pendingRestitution > 0 && storedConfirmEvent && (
        <div className="space-y-2 border-t border-edge pt-3 rounded-xl bg-terracotta-soft/60 ring-1 ring-terracotta/20 p-3">
          <p className="text-sm text-terracotta">
            Quedan <Money exact amount={pendingRestitution / 100} /> por devolver al saldo a favor de la clienta. El
            movimiento no se completó solo; reinténtalo y, si no termina, revisa los pedidos origen del saldo.
          </p>
          <Button size="sm" variant="secondary" disabled={confirming} onClick={() => void retryRestitution(storedConfirmEvent)}>
            Reintentar restitución
          </Button>
        </div>
      )}

      {info.confirmed && (info.pieceLocation === "quarantined" || info.pieceLocation === "repaired_held") && (
        <div className="flex flex-wrap gap-2 border-t border-edge pt-3">
          <Button size="sm" variant="secondary" onClick={() => void later("repaired")}>Reparado</Button>
          <Button size="sm" variant="secondary" onClick={() => void later("provider_replacement")}>Proveedor entregó reemplazo</Button>
          <Button size="sm" variant="secondary" onClick={() => void later("written_off")}>Dar de baja</Button>
          <Button size="sm" variant="ghost" onClick={() => void later("returned_to_sale")}>Volver a venta</Button>
        </div>
      )}
      {info.confirmed && incident.resolution?.kind === "refund" && refundStillPending && (
        <div className="border-t border-edge pt-3">
          <Button size="sm" variant="secondary" onClick={() => void later("refund_executed")}>Devolví el dinero</Button>
        </div>
      )}
      {info.confirmed && !compensationDone && (
        <div className="border-t border-edge pt-3">
          <TextField
            label="Compensación recibida del proveedor (opcional)"
            inputMode="decimal"
            placeholder="0.00"
            value={compensationText}
            onChange={(event) => setCompensationText(event.target.value)}
          />
          <Button
            size="sm"
            variant="ghost"
            className="mt-2"
            disabled={!compensationText.trim() || compensationDone}
            onClick={() => void later("provider_compensation").then(() => setCompensationText(""))}
          >
            {compensationDone ? "Compensación registrada" : "Registrar compensación"}
          </Button>
        </div>
      )}

      {!info.confirmed && !info.closedNoChange && (
        <div className="border-t border-edge pt-3">
          <Button size="sm" variant="ghost" disabled={closing} onClick={() => setDialog("no_change")}>
            Cerrar sin cambio
          </Button>
          <p className="text-xs text-on-surface-soft mt-1">
            La clienta desistió y el cambio no llegó a ocurrir: nada se recibió ni se entregó. Queda en el historial con el motivo.
          </p>
        </div>
      )}

      {info.closedNoChange && (() => {
        const closeEvent = (incident.events ?? []).find((event) => event.kind === "closed_no_change");
        return (
          <div className="space-y-1 border-t border-edge pt-3">
            <Badge tone="neutral">Cerrada sin cambio · {formatDate(closeEvent?.at)}</Badge>
            <p className="text-xs text-ink-soft">
              {closeEvent?.detail?.reason ? String(closeEvent.detail.reason) : "Sin motivo registrado"}
            </p>
            <p className="text-xs text-on-surface-soft">
              El cambio no llegó a ocurrir: no se movieron piezas ni dinero. Si este pedido cargó una pieza sólo
              para ese cambio, ya puedes retirarla o corregirla desde el editor del pedido.
            </p>
          </div>
        );
      })()}

      <Dialog
        open={dialog === "confirm"}
        title="Confirmar recepción y entrega"
        onClose={() => setDialog("none")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDialog("none")}>Cancelar</Button>
            <Button onClick={() => void confirm()}>Confirmar</Button>
          </>
        }
      >
        <p className="text-sm text-on-surface-soft">
          Confirma sólo cuando ya ocurrió: recibiste la pieza dañada de {incident.productName}
          {info.resolution?.kind === "refund"
            ? " y entregaste el reembolso."
            : info.resolution?.kind === "wait_restock"
              ? " y entregaste la reposición."
              : " y entregaste el reemplazo."}
        </p>
        {info.resolution?.kind === "refund" && (
          <CheckboxField
            label="Ya devolví el dinero a la clienta"
            checked={refundExecuted}
            onChange={setRefundExecuted}
          />
        )}
      </Dialog>

      <Dialog
        open={dialog === "no_change"}
        title="Cerrar sin cambio"
        onClose={() => setDialog("none")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDialog("none")}>Cancelar</Button>
            <Button disabled={!noChangeReason.trim() || closing} onClick={() => void closeNoChange()}>
              Cerrar sin cambio
            </Button>
          </>
        }
      >
        <p className="text-sm text-on-surface-soft">
          Registra que el cambio no se realizó: no se recibió la pieza dañada, no se entregó reemplazo y no hubo
          reembolso. {info.resolution ? "El acuerdo registrado queda sin efecto." : ""} El motivo queda firmado en el
          historial.
        </p>
        <TextField
          label="Motivo"
          placeholder="p. ej. la clienta ya no quiere el cambio"
          value={noChangeReason}
          onChange={(event) => setNoChangeReason(event.target.value)}
        />
        <p className="text-xs text-on-surface-soft">
          Si este pedido cargó una pieza sólo para ese cambio, al cerrar podrás retirarla desde el editor y el total
          se corrige con el efecto a la vista.
        </p>
      </Dialog>
    </Card>
  );
}
