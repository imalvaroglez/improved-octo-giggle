import type { Order, PointEntry, PointOfSale, PointOperation, Product, Purchase } from "../types";
import { orderReference } from "./orders";

export type ProductHistoryEvent = {
  id: string;
  kind: "purchase" | "delivery" | "incident" | "point" | "cancellation";
  title: string;
  quantity?: number;
  direction: "entrada" | "salida" | "cuarentena" | "baja" | "estado";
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
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function purchaseSourceLabel(purchase: Purchase): string {
  const name = purchase.name?.trim();
  if (name) return name;
  const folio = [purchase.supplierOrder, ...(purchase.tickets ?? []).map((ticket) => ticket.folio)]
    .map((value) => value?.trim())
    .find((value) => Boolean(value));
  return folio || "Compra sin folio";
}

function orderSourceLabel(orderId: string): string {
  return `Pedido #${orderReference(orderId)}`;
}

function pointSourceLabel(pointId: string, storeId: string, points: PointOfSale[]): string {
  const point = points.find((candidate) => candidate.id === pointId && candidate.storeId === storeId);
  const name = typeof point?.name === "string" ? point.name.trim() : "";
  if (!name) return `Punto sin nombre guardado (${pointId})`;
  const duplicateName = points.some((candidate) =>
    candidate.storeId === storeId && candidate.id !== pointId && typeof candidate.name === "string" && candidate.name.trim() === name
  );
  return duplicateName ? `${name} (${pointId})` : name;
}

function pointOperationKindLabel(kind: PointOperation["kind"]): string {
  const labels: Record<PointOperation["kind"], string> = {
    first_surtido: "Primer surtido",
    surtido: "Surtido",
    retiro: "Retiro",
    corte: "Corte",
    cobro: "Cobro",
    anulacion: "Anulación",
    correccion: "Corrección",
  };
  return labels[kind];
}

function variantLabel(product: Product, variantId?: string, snapshot?: string): string | undefined {
  if (!variantId) return snapshot;
  return product.variants?.find((variant) => variant.id === variantId)?.color ?? snapshot ?? "Variante sin nombre guardado";
}

/** Builds only traceable source events. It deliberately does not infer stock adjustments or reservation transitions. */
export function productHistoryEvents(
  product: Product,
  purchases: Purchase[],
  orders: Order[],
  pointEntries: PointEntry[] = [],
  pointOperations: PointOperation[] = [],
  points: PointOfSale[] = [],
): ProductHistoryEvent[] {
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
        sourceLabel: purchaseSourceLabel(purchase),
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
    if (order.orderStatus === "cancelled") {
      for (const [index, item] of order.items.entries()) {
        if (item.productId !== product.id) continue;
        events.push({
          id: `cancellation:${order.id}:${item.lineId ?? index}`,
          kind: "cancellation",
          title: "Pedido cancelado",
          direction: "estado",
          ...(item.variantId ? { variantId: item.variantId, variantLabel: variantLabel(product, item.variantId, item.variantColor) } : {}),
          sourceId: order.id,
          sourceLabel: orderSourceLabel(order.id),
          sourcePath: `/pedidos/${encodeURIComponent(order.id)}/ver`,
          note: "El pedido conserva el estado cancelado, pero no registra el momento exacto ni si las piezas se liberaron; este dato no representa un movimiento físico.",
        });
      }
    }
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
          sourceLabel: orderSourceLabel(order.id),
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
          sourceLabel: `${orderSourceLabel(order.id)} · incidencia`,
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

  const entriesById = new Map(pointEntries.filter((entry) => entry.storeId === product.storeId).map((entry) => [entry.id, entry]));
  for (const entry of entriesById.values()) {
    const quantity = positiveQuantity(entry.quantity);
    if (entry.productId !== product.id || quantity === null) continue;
    const fromOrder = entry.originOrderId ? orders.find((order) => order.id === entry.originOrderId && order.storeId === product.storeId) : undefined;
    events.push({
      id: `point-entry:${entry.id}`,
      kind: "point",
      title: "Surtido en punto",
      quantity,
      direction: "salida",
      ...(entry.variantId ? { variantId: entry.variantId, variantLabel: variantLabel(product, entry.variantId, entry.variantColor) } : {}),
      effectiveAt: entry.entryDate || undefined,
      recordedAt: entry.createdAt || undefined,
      sourceId: fromOrder?.id ?? entry.id,
      sourceLabel: fromOrder ? orderSourceLabel(fromOrder.id) : pointSourceLabel(entry.pointId, product.storeId, points),
      sourcePath: fromOrder ? `/pedidos/${encodeURIComponent(fromOrder.id)}/ver` : `/ventas/puntos/${encodeURIComponent(entry.pointId)}`,
      note: "Piezas trasladadas del inventario de la tienda al punto de venta; no se cuentan como venta al surtir.",
    });
  }

  const replacedCuts = new Set(pointOperations.map((operation) => operation.replacesCorteId).filter((id): id is string => Boolean(id)));
  const cutsById = new Map(pointOperations.filter((operation) => operation.kind === "corte").map((operation) => [operation.id, operation]));
  const addPointEvent = (operation: PointOperation, id: string, title: string, quantity: number | undefined, direction: ProductHistoryEvent["direction"], variantId?: string, variantColor?: string, note?: string) => {
    events.push({
      id,
      kind: "point",
      title,
      ...(quantity === undefined ? {} : { quantity }),
      direction,
      ...(variantId ? { variantId, variantLabel: variantLabel(product, variantId, variantColor) } : {}),
      effectiveAt: operation.effectiveDate || operation.physicalDate || undefined,
      recordedAt: operation.confirmedAt || undefined,
      sourceId: operation.id,
      sourceLabel: `${pointSourceLabel(operation.pointId, product.storeId, points)} · ${pointOperationKindLabel(operation.kind)}`,
      sourcePath: `/ventas/puntos/${encodeURIComponent(operation.pointId)}`,
      ...(note ? { note } : {}),
    });
  };

  for (const operation of pointOperations) {
    if (operation.storeId !== product.storeId) continue;
    if (operation.kind === "corte" && operation.status !== "anulado" && !operation.replacedByCorteId && !replacedCuts.has(operation.id)) {
      for (const [index, line] of (operation.lines ?? []).entries()) {
        if (line.productId === product.id && positiveQuantity(line.soldQty) !== null) {
          addPointEvent(operation, `point-sale:${operation.id}:${index}`, "Venta en punto", line.soldQty, "salida", line.variantId);
        }
      }
      for (const [index, writeOff] of (operation.writeOffs ?? []).entries()) {
        if (writeOff.productId === product.id && positiveQuantity(writeOff.qty) !== null) {
          addPointEvent(operation, `point-writeoff:${operation.id}:${index}`, "Baja en punto", writeOff.qty, "baja", writeOff.variantId, undefined, writeOff.reason);
        }
      }
    }
    if (operation.kind === "retiro") {
      for (const [index, allocation] of (operation.entryAllocations ?? []).entries()) {
        const entry = entriesById.get(allocation.entryId);
        if (!entry || entry.productId !== product.id || positiveQuantity(allocation.quantity) === null) continue;
        addPointEvent(operation, `point-withdrawal:${operation.id}:${index}`, "Retiro de punto", allocation.quantity, "entrada", entry.variantId, entry.variantColor, "Las piezas regresaron del punto al inventario de la tienda.");
      }
    }
    if (operation.kind === "anulacion") {
      const cancelledCut = operation.corteId ? cutsById.get(operation.corteId) : undefined;
      if (!cancelledCut || cancelledCut.storeId !== product.storeId) continue;
      const matchingLine = cancelledCut.lines?.find((line) => line.productId === product.id);
      const matchingWriteOff = cancelledCut.writeOffs?.find((line) => line.productId === product.id);
      if (matchingLine || matchingWriteOff) {
        addPointEvent(operation, `point-annulment:${operation.id}:${product.id}`, "Corte anulado", undefined, "estado", matchingLine?.variantId ?? matchingWriteOff?.variantId, undefined, "El registro indica que el corte fue anulado; no se infiere una cantidad devuelta al inventario.");
      }
    }
  }

  return events.sort((a, b) => (b.recordedAt ?? b.effectiveAt ?? "").localeCompare(a.recordedAt ?? a.effectiveAt ?? ""));
}
