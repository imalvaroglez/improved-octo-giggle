import type { Order, Product, Purchase } from "../types";

export type ProductHistoryEvent = {
  id: string;
  kind: "purchase" | "delivery" | "incident";
  title: string;
  quantity: number;
  direction: "entrada" | "salida" | "cuarentena" | "baja";
  variantId?: string;
  variantLabel?: string;
  effectiveAt?: string;
  recordedAt?: string;
  sourceId: string;
  sourceLabel: string;
  sourcePath: string;
  note?: string;
};

function positiveQuantity(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function variantLabel(product: Product, variantId?: string, snapshot?: string): string | undefined {
  if (!variantId) return snapshot;
  return product.variants?.find((variant) => variant.id === variantId)?.color ?? snapshot ?? "Variante sin nombre guardado";
}

/** Builds only traceable source events. It deliberately does not infer stock adjustments or reservation transitions. */
export function productHistoryEvents(product: Product, purchases: Purchase[], orders: Order[]): ProductHistoryEvent[] {
  const events: ProductHistoryEvent[] = [];

  for (const purchase of purchases) {
    if (purchase.storeId !== product.storeId) continue;
    const received = purchase.status === "received" || purchase.status === undefined;
    if (!received) continue;
    for (const [index, line] of purchase.lines.entries()) {
      if (line.productId !== product.id) continue;
      const quantity = positiveQuantity(line.quantity);
      if (quantity === null) continue;
      const variantId = line.variantId;
      events.push({
        id: `purchase:${purchase.id}:${line.lineId ?? index}`,
        kind: "purchase",
        title: "Compra recibida",
        quantity,
        direction: "entrada",
        ...(variantId ? { variantId, variantLabel: variantLabel(product, variantId, line.variant) } : {}),
        effectiveAt: purchase.date || undefined,
        recordedAt: purchase.receivedAt,
        sourceId: purchase.id,
        sourceLabel: purchase.name?.trim() || `Compra ${purchase.id.slice(0, 6)}`,
        sourcePath: `/productos/compras?abrir=${encodeURIComponent(purchase.id)}`,
        note: purchase.status === undefined
          ? "Compra heredada; el inventario se aplicó al guardarla y no se conserva la fecha de registro. La fecha mostrada es la fecha de compra."
          : purchase.receivedAt
            ? "La fecha indicada en la compra es la fecha de compra; la fecha de recepción corresponde al registro guardado."
            : "Este registro no conserva la fecha de recepción; la fecha mostrada es la fecha de compra.",
      });
    }
  }

  for (const order of orders) {
    if (order.storeId !== product.storeId) continue;
    const seenDeliveries = new Set<string>();
    for (const delivery of order.deliveries ?? []) {
      if (delivery.storeId !== product.storeId || seenDeliveries.has(delivery.id)) continue;
      seenDeliveries.add(delivery.id);
      for (const [lineIndex, line] of delivery.lines.entries()) {
        if (line.productId !== product.id) continue;
        const quantity = positiveQuantity(line.quantity);
        if (quantity === null) continue;
        events.push({
          id: `delivery:${delivery.id}:${lineIndex}`,
          kind: "delivery",
          title: "Entrega a clienta",
          quantity,
          direction: "salida",
          ...(line.variantId ? { variantId: line.variantId, variantLabel: variantLabel(product, line.variantId) } : {}),
          effectiveAt: delivery.deliveredAt || undefined,
          recordedAt: delivery.recordedAt || undefined,
          sourceId: order.id,
          sourceLabel: `Pedido ${order.id.slice(0, 6)}`,
          sourcePath: `/pedidos/${encodeURIComponent(order.id)}/ver`,
        });
      }
    }

    for (const incident of order.incidents ?? []) {
      for (const event of incident.events ?? []) {
        const quantity = positiveQuantity(incident.quantity);
        if (quantity === null) continue;
        const base = {
          id: `incident:${order.id}:${incident.id}:${event.id}`,
          kind: "incident" as const,
          quantity,
          ...(incident.variantId ? { variantId: incident.variantId, variantLabel: variantLabel(product, incident.variantId, incident.variantColor) } : {}),
          effectiveAt: event.at || undefined,
          sourceId: order.id,
          sourceLabel: `Pedido ${order.id.slice(0, 6)} · incidencia`,
          sourcePath: `/pedidos/${encodeURIComponent(order.id)}/ver`,
        };
        if (event.kind === "confirmed" && incident.productId === product.id) {
          events.push({ ...base, title: "Pieza recibida en cuarentena", direction: "cuarentena", note: "No se suma a existencia disponible." });
        }
        if (event.kind === "confirmed" && incident.replacement?.productId === product.id) {
          events.push({
            ...base,
            id: `${base.id}:replacement`,
            title: "Reemplazo entregado",
            direction: "salida",
            ...(incident.replacement.variantId ? { variantId: incident.replacement.variantId, variantLabel: variantLabel(product, incident.replacement.variantId, incident.replacement.variantColor) } : {}),
          });
        }
        if (incident.productId !== product.id) continue;
        if (event.kind === "provider_replacement") events.push({ ...base, title: "Reemplazo recibido del proveedor", direction: "entrada" });
        if (event.kind === "returned_to_sale") events.push({ ...base, title: "Pieza devuelta a existencia", direction: "entrada" });
        if (event.kind === "written_off") events.push({ ...base, title: "Pieza dada de baja", direction: "baja", note: "Se retiró de cuarentena; no modifica la existencia disponible." });
      }
    }
  }

  return events.sort((a, b) => (b.recordedAt ?? b.effectiveAt ?? "").localeCompare(a.recordedAt ?? a.effectiveAt ?? ""));
}
